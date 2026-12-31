/**
 * store.test.js —— CashbookStore 本地账务内核测试
 *
 * 说明：
 * - 大部分用 ':memory:' 内存数据库测试，关闭即消失，不产生磁盘文件。
 * - 测试“持久化与备份”时会用 mkdtempSync 在操作系统临时目录创建独立目录。
 *   遵守项目删除纪律：测试代码【绝不调用 rmSync / unlinkSync 删除任何文件】，
 *   临时测试文件留在系统临时目录由操作系统自行管理。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { CashbookStore } from '../src/store.js'
import { CashbookError } from '../src/money.js'

/** 造一个建好三类典型账户的内存账本，方便每个用例直接记账。 */
function makeStore() {
  const store = new CashbookStore({ dbPath: ':memory:' })
  store.createAccount({ name: '微信零钱', type: 'cash', initialBalanceCents: 50000 }) // 初始 500 元
  store.createAccount({ name: '招行储蓄卡', type: 'bank', initialBalanceCents: 1000000 }) // 初始 10000 元
  store.createAccount({
    name: '招行信用卡',
    type: 'credit',
    initialBalanceCents: 0,
    creditLimitCents: 1000000, // 额度 10000 元
    billingDay: 5,
    dueDay: 23,
  })
  return store
}

function balanceOf(store, name) {
  return store.listAccounts().find((a) => a.name === name).balance_cents
}

test('账户创建校验：同名冲突、信用参数越界、非信用账户设账单日均被拒绝', () => {
  const store = makeStore()
  try {
    assert.throws(() => store.createAccount({ name: '微信零钱', type: 'cash' }), CashbookError)
    assert.throws(() => store.createAccount({ name: '坏账户', type: 'unknown' }), CashbookError)
    assert.throws(
      () => store.createAccount({ name: '储蓄卡2', type: 'bank', creditLimitCents: 1000 }),
      CashbookError,
    )
    assert.throws(
      () => store.createAccount({ name: '储蓄卡3', type: 'bank', billingDay: 10 }),
      CashbookError,
    )
    assert.throws(
      () => store.createAccount({ name: '透支现金', type: 'cash', initialBalanceCents: -100 }),
      CashbookError,
    )
  } finally {
    store.close()
    store.close() // 验证 close 幂等，重复关闭不抛错
  }
})

test('支出/收入/转账余额计算准确：信用卡消费增欠款，还款转账清欠款且不重复计支出', () => {
  const store = makeStore()
  try {
    // 1. 微信零钱消费 32.58 元
    store.recordTransaction({
      kind: 'expense', amountCents: 3258, account: '微信零钱', category: '餐饮',
      idempotencyKey: 'tx-1', occurredOn: '2026-12-10',
    })
    assert.equal(balanceOf(store, '微信零钱'), 50000 - 3258)

    // 2. 刷信用卡买电子产品 200 元：信用账户净额变成 -20000（欠款 200），可用额度减少 200
    store.recordTransaction({
      kind: 'expense', amountCents: 20000, account: '招行信用卡', category: '购物',
      idempotencyKey: 'tx-2', occurredOn: '2026-12-12',
    })
    assert.equal(balanceOf(store, '招行信用卡'), -20000)
    const creditAfterSpend = store.listAccounts().find((a) => a.name === '招行信用卡')
    assert.equal(creditAfterSpend.available_credit_cents, 1000000 - 20000, '可用额度 = 总额度 - 欠款')

    // 3. 从招行储蓄卡转账 200 元还信用卡
    store.recordTransaction({
      kind: 'transfer', amountCents: 20000, fromAccount: '招行储蓄卡', toAccount: '招行信用卡',
      idempotencyKey: 'repay-1', occurredOn: '2026-12-20',
    })
    assert.equal(balanceOf(store, '招行信用卡'), 0, '还款后信用卡欠款清零')
    assert.equal(balanceOf(store, '招行储蓄卡'), 1000000 - 20000, '储蓄卡减少 200 元还款额')

    // 关键断言：还款是转账（transfer），不能算成新的一笔支出！
    // 本月支出仍只有 32.58 + 200 = 232.58 元，而不是 432.58 元。
    const sum = store.summary({ month: '2026-12' })
    assert.equal(sum.expense_cents, 23258, '信用卡还款绝不能重复计入本月支出')
    assert.equal(sum.expense_count, 2)
  } finally {
    store.close()
  }
})

test('幂等防重：同一 idempotencyKey 重复提交不会二次扣款；同键不同金额给出 mismatch 警告标记', () => {
  const store = makeStore()
  try {
    const first = store.recordTransaction({
      kind: 'expense', amountCents: 1500, account: '微信零钱', category: '交通',
      idempotencyKey: 'same-key-001', occurredOn: '2026-12-05',
    })
    const second = store.recordTransaction({
      kind: 'expense', amountCents: 1500, account: '微信零钱', category: '交通',
      idempotencyKey: 'same-key-001', occurredOn: '2026-12-05',
    })
    assert.equal(first.duplicated, false)
    assert.equal(second.duplicated, true)
    assert.equal(first.transaction.id, second.transaction.id, '返回同一笔交易记录')
    assert.equal(balanceOf(store, '微信零钱'), 50000 - 1500, '余额只扣了一次')

    // 模型误把另一个 99 元的消费也用了同一个 key：不能静默入账，也不能静默改余额，标记 mismatch
    const conflict = store.recordTransaction({
      kind: 'expense', amountCents: 9900, account: '微信零钱', category: '餐饮',
      idempotencyKey: 'same-key-001', occurredOn: '2026-12-06',
    })
    assert.equal(conflict.duplicated, true)
    assert.equal(conflict.idempotencyMismatch, true)
    assert.equal(conflict.transaction.amount_cents, 1500, '保持原记录金额不变')
  } finally {
    store.close()
  }
})

test('跨字段参数约束与账户异常提示清晰', () => {
  const store = makeStore()
  try {
    // transfer 却传了 account -> 报错并提示用 from/to
    assert.throws(
      () => store.recordTransaction({ kind: 'transfer', amountCents: 100, account: '微信零钱', fromAccount: '招行储蓄卡', toAccount: '招行信用卡', idempotencyKey: 'e1' }),
      /fromAccount/,
    )
    // 自己转给自己 -> 报错
    assert.throws(
      () => store.recordTransaction({ kind: 'transfer', amountCents: 100, fromAccount: '微信零钱', toAccount: '微信零钱', idempotencyKey: 'e2' }),
      /不能是同一个/,
    )
    // 账户名写错 -> 错误信息里列出可用账户名供模型自我纠正
    assert.throws(
      () => store.recordTransaction({ kind: 'expense', amountCents: 100, account: '不存在的卡', idempotencyKey: 'e3' }),
      (err) => err instanceof CashbookError && err.message.includes('微信零钱') && err.message.includes('cashbook_manage_account'),
    )

    // 归档后不能再记新账，但历史记录仍在
    store.updateAccount({ name: '微信零钱', archived: true })
    assert.throws(
      () => store.recordTransaction({ kind: 'expense', amountCents: 100, account: '微信零钱', idempotencyKey: 'e4' }),
      /已归档/,
    )
    assert.equal(store.listAccounts().length, 2, '默认列表不显示已归档账户')
    assert.equal(store.listAccounts({ includeArchived: true }).length, 3)
  } finally {
    store.close()
  }
})

test('月度汇总：半开区间边界精确、预算计算与超支判断正确、分类合并上限生效', () => {
  const store = makeStore()
  try {
    // 上个月最后一天不计入 12 月；12 月 1 号计入；次年 1 月 1 号不计入 12 月
    store.recordTransaction({ kind: 'expense', amountCents: 10000, account: '微信零钱', category: '餐饮', idempotencyKey: 'd-nov', occurredOn: '2026-11-30' })
    store.recordTransaction({ kind: 'expense', amountCents: 60000, account: '微信零钱', category: '餐饮', idempotencyKey: 'd-dec1', occurredOn: '2026-12-01' })
    store.recordTransaction({ kind: 'expense', amountCents: 20000, account: '微信零钱', category: '交通', idempotencyKey: 'd-dec31', occurredOn: '2026-12-31' })
    store.recordTransaction({ kind: 'income', amountCents: 500000, account: '招行储蓄卡', category: '工资', idempotencyKey: 'inc-dec', occurredOn: '2026-12-15' })
    store.recordTransaction({ kind: 'expense', amountCents: 99900, account: '微信零钱', category: '其他', idempotencyKey: 'd-jan1', occurredOn: '2027-01-01' })

    store.setBudget({ category: '*', amountCents: 100000 }) // 总预算 1000 元
    store.setBudget({ category: '餐饮', amountCents: 50000 }) // 餐饮预算 500 元 -> 实际 600 元，超支 100 元

    const s = store.summary({ month: '2026-12' })
    assert.equal(s.expense_cents, 80000, '11-30 和 2027-01-01 都不计入 12 月')
    assert.equal(s.income_cents, 500000)
    assert.equal(s.net_cents, 420000)

    const totalBudget = s.budgets.find((b) => b.category === '*')
    assert.equal(totalBudget.spent_cents, 80000)
    assert.equal(totalBudget.remaining_cents, 20000)
    assert.equal(totalBudget.over_budget, false)

    const foodBudget = s.budgets.find((b) => b.category === '餐饮')
    assert.equal(foodBudget.spent_cents, 60000)
    assert.equal(foodBudget.remaining_cents, -10000)
    assert.equal(foodBudget.over_budget, true)

    // 转账类预算被拒绝（避免用户把信用卡还款设成预算目标）
    assert.throws(() => store.setBudget({ category: '转账', amountCents: 1000 }), CashbookError)
  } finally {
    store.close()
  }
})

test('recent 条数范围校验与排序', () => {
  const store = makeStore()
  try {
    assert.throws(() => store.recent({ limit: 0 }), CashbookError)
    assert.throws(() => store.recent({ limit: 51 }), CashbookError)
    for (let i = 1; i <= 5; i += 1) {
      store.recordTransaction({ kind: 'expense', amountCents: i * 100, account: '微信零钱', idempotencyKey: `r-${i}`, occurredOn: '2026-12-01' })
    }
    const recent = store.recent({ limit: 3 })
    assert.equal(recent.count, 3)
    assert.deepEqual(recent.items.map((t) => t.amount_cents), [500, 400, 300], '同一天按写入先后倒序排列')
  } finally {
    store.close()
  }
})

test('账单日/还款日提醒：未来 N 天筛选准确，31 号遇小月自动收敛到月末最后一天', () => {
  const store = makeStore() // 招行信用卡 billingDay=5, dueDay=23
  try {
    store.recordTransaction({ kind: 'expense', amountCents: 50000, account: '招行信用卡', idempotencyKey: 'bill-1', occurredOn: '2026-01-02' })
    // 从 2026-01-20 起看 10 天（到 01-30）：不含 01-23？含！01-23 距 01-20 为 3 天。
    const ev = store.upcomingBills({ days: 10, fromDateIso: '2026-01-20' })
    assert.equal(ev.count, 1)
    assert.equal(ev.events[0].date, '2026-01-23')
    assert.equal(ev.events[0].event_type, 'due')
    assert.equal(ev.events[0].days_left, 3)
    assert.equal(ev.events[0].debt_cents, 50000)

    // 新建一个账单日为 31 号的信用账户，在 2 月应落到 2026-02-28
    store.createAccount({ name: '月末卡', type: 'credit', billingDay: 31, dueDay: 31 })
    const feb = store.upcomingBills({ days: 28, fromDateIso: '2026-02-01' })
    const monthEndDates = feb.events.filter((e) => e.account === '月末卡').map((e) => e.date)
    assert.ok(monthEndDates.includes('2026-02-28'), '2 月没有 31 号，账单/还款日应收敛到 2 月 28 日')
  } finally {
    store.close()
  }
})

test('文件持久化 + VACUUM INTO 备份一致性 + 拒绝覆盖已有备份文件', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cashbook-test-'))
  const dbPath = path.join(dir, 'main.sqlite')
  const backupPath = path.join(dir, 'backup-copy.sqlite')

  const store1 = new CashbookStore({ dbPath })
  store1.createAccount({ name: '测试钱包', type: 'cash', initialBalanceCents: 100000 })
  store1.recordTransaction({ kind: 'expense', amountCents: 1234, account: '测试钱包', category: '零食', idempotencyKey: 'persist-1', occurredOn: '2026-12-25' })

  // 在未关闭连接（WAL 模式开启中）直接做 VACUUM INTO 备份
  store1.backup({ destPath: backupPath })

  // 目标已存在时必须拒绝覆盖，保护旧备份
  assert.throws(() => store1.backup({ destPath: backupPath }), (err) => err.code === 'BACKUP_EXISTS')
  store1.close()

  // 重新打开主库，验证数据持久化
  const store2 = new CashbookStore({ dbPath })
  assert.equal(balanceOf(store2, '测试钱包'), 100000 - 1234)
  store2.close()

  // 打开备份库，验证快照完整一致
  const backupStore = new CashbookStore({ dbPath: backupPath })
  assert.equal(balanceOf(backupStore, '测试钱包'), 100000 - 1234)
  assert.equal(backupStore.summary({ month: '2026-12' }).expense_cents, 1234)
  backupStore.close()
})
