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
import { DatabaseSync } from 'node:sqlite'
import { CashbookStore } from '../src/store.js'
import { CashbookError, localTodayIso, convertToBaseCents } from '../src/money.js'
import { buildAnnualWorkbook, buildAnnualHtml } from '../src/report.js'
import { readXlsxRows } from '../src/import.js'
import { LedgerManager } from '../src/ledgers.js'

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

// ---------- v0.3.0 新增能力的测试 ----------

test('v0.2 旧账本无损升级：自动补列建索引、历史数据不变、可继续作废与设置定期规则', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cashbook-migrate-'))
  const dbPath = path.join(dir, 'legacy-v02.sqlite')

  // 用 v0.2 的原始建表语句手工造一个“旧账本”：transactions 没有 voided_at / void_reason / updated_at / source 列，
  // 也没有 categories 与 recurring_rules 两张新表。
  const legacy = new DatabaseSync(dbPath)
  legacy.exec(`
    CREATE TABLE accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL CHECK (type IN ('cash', 'bank', 'credit', 'other')),
      initial_balance_cents INTEGER NOT NULL DEFAULT 0,
      credit_limit_cents INTEGER CHECK (credit_limit_cents IS NULL OR credit_limit_cents >= 0),
      billing_day INTEGER CHECK (billing_day IS NULL OR (billing_day BETWEEN 1 AND 31)),
      due_day INTEGER CHECK (due_day IS NULL OR (due_day BETWEEN 1 AND 31)),
      archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE transactions (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL CHECK (kind IN ('expense', 'income', 'transfer')),
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      account_id TEXT REFERENCES accounts(id),
      from_account_id TEXT REFERENCES accounts(id),
      to_account_id TEXT REFERENCES accounts(id),
      category TEXT NOT NULL,
      merchant TEXT,
      note TEXT,
      occurred_on TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE budgets (
      category TEXT NOT NULL,
      period TEXT NOT NULL DEFAULT 'monthly' CHECK (period = 'monthly'),
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (category, period)
    ) STRICT;
    INSERT INTO accounts VALUES ('acc-old', '旧钱包', 'cash', 100000, NULL, NULL, NULL, 0, '2026-12-01T00:00:00.000Z');
    INSERT INTO transactions VALUES ('tx-old', 'legacy-key-1', 'expense', 3258, 'acc-old', NULL, NULL, '餐饮', '旧商户', '旧备注', '2026-12-10', '2026-12-10T00:00:00.000Z');
  `)
  legacy.close()

  const store = new CashbookStore({ dbPath })
  try {
    const cols = store.db.prepare('PRAGMA table_info(transactions)').all().map((c) => c.name)
    for (const col of ['voided_at', 'void_reason', 'updated_at', 'source']) {
      assert.ok(cols.includes(col), `迁移后 transactions 应有 ${col} 列`)
    }
    const indexes = store.db.prepare('PRAGMA index_list(transactions)').all().map((i) => i.name)
    assert.ok(indexes.includes('idx_tx_voided'), '迁移后应补建 voided_at 索引')

    // 历史数据原样保留，且新字段有合理默认值
    assert.equal(balanceOf(store, '旧钱包'), 100000 - 3258)
    const recent = store.recent({ limit: 5 })
    assert.equal(recent.count, 1)
    assert.equal(recent.items[0].id, 'tx-old')
    assert.equal(recent.items[0].source, 'manual')
    assert.equal(recent.items[0].voided, false)
    assert.equal(store.summary({ month: '2026-12' }).expense_cents, 3258)

    // 内置分类已补齐，旧账本立刻可以使用分类别名
    assert.ok(store.listCategories().length >= 18)
    assert.equal(store.normalizeCategory('expense', '吃饭'), '餐饮')

    // 旧交易可以正常作废与恢复
    store.setTransactionVoid({ id: 'tx-old', voided: true, reason: '迁移后测试' })
    assert.equal(balanceOf(store, '旧钱包'), 100000)
    store.setTransactionVoid({ id: 'tx-old', voided: false })
    assert.equal(balanceOf(store, '旧钱包'), 100000 - 3258)

    // 旧账本也能直接新增定期规则
    const rule = store.addRecurringRule({ title: '旧库房租', kind: 'expense', amountCents: 1000, dayOfMonth: 5, account: '旧钱包', startMonth: '2027-01' })
    assert.equal(rule.active, true)
  } finally {
    store.close()
  }

  // 再打开一次：验证迁移幂等（列/索引已存在时不报错、数据仍在）
  const reopened = new CashbookStore({ dbPath })
  assert.equal(balanceOf(reopened, '旧钱包'), 100000 - 3258)
  reopened.close()
})

test('编辑、作废与恢复：余额和统计随状态正确变化，作废交易不可编辑', () => {
  const store = makeStore()
  try {
    const rec = store.recordTransaction({
      kind: 'expense', amountCents: 5000, account: '微信零钱', category: '餐饮',
      idempotencyKey: 'edit-1', occurredOn: '2026-12-10',
    })
    const id = rec.transaction.id

    // 修改金额 + 分类别名归并（吃饭 -> 餐饮）+ 换账户
    const upd = store.updateTransaction({ id, patch: { amountCents: 6000, category: '吃饭', account: '招行储蓄卡' } })
    assert.equal(upd.transaction.amount_cents, 6000)
    assert.equal(upd.transaction.category, '餐饮')
    assert.equal(upd.transaction.account, '招行储蓄卡')
    assert.equal(balanceOf(store, '微信零钱'), 50000, '原账户余额恢复')
    assert.equal(balanceOf(store, '招行储蓄卡'), 1000000 - 6000)

    // 作废必须填写原因
    assert.throws(() => store.setTransactionVoid({ id, voided: true }), CashbookError)
    const voided = store.setTransactionVoid({ id, voided: true, reason: '记错了' })
    assert.equal(voided.transaction.voided, true)
    assert.equal(balanceOf(store, '招行储蓄卡'), 1000000, '作废后余额不再扣除')
    assert.equal(store.summary({ month: '2026-12' }).expense_cents, 0)
    assert.equal(store.recent({ limit: 10 }).count, 0, 'recent 只返回有效交易')
    assert.equal(store.query({}).count, 0)
    assert.throws(() => store.updateTransaction({ id, patch: { amountCents: 100 } }), /作废/)
    assert.throws(() => store.setTransactionVoid({ id, voided: true, reason: '再作废' }), /已经处于作废/)

    // 恢复后重新计入余额与统计
    const restored = store.setTransactionVoid({ id, voided: false })
    assert.equal(restored.transaction.voided, false)
    assert.equal(balanceOf(store, '招行储蓄卡'), 1000000 - 6000)
    assert.equal(store.summary({ month: '2026-12' }).expense_cents, 6000)
    assert.throws(() => store.setTransactionVoid({ id, voided: false }), /未被作废/)
  } finally {
    store.close()
  }
})

test('余额校准：差额生成余额调整交易，只改余额不计入收支与预算，一致时不写库', () => {
  const store = makeStore()
  const today = localTodayIso()
  const month = today.slice(0, 7)
  try {
    store.recordTransaction({ kind: 'expense', amountCents: 3258, account: '微信零钱', category: '餐饮', idempotencyKey: 'rec-base', occurredOn: today })

    // 账面 467.42，实际 500.00 -> 调增 32.58
    const r1 = store.reconcileAccount({ account: '微信零钱', actualBalanceCents: 50000, idempotencyKey: 'reconcile-1' })
    assert.equal(r1.changed, true)
    assert.equal(r1.delta_cents, 3258)
    assert.equal(r1.transaction.source, 'reconcile')
    assert.equal(r1.transaction.category, '余额调整')
    assert.equal(balanceOf(store, '微信零钱'), 50000)

    // 统计：支出仍只有 32.58；调整额 +32.58 单列，不计入收入/支出
    const sum = store.summary({ month })
    assert.equal(sum.expense_cents, 3258)
    assert.equal(sum.income_cents, 0)
    assert.equal(sum.adjustment_cents, 3258)

    // 预算执行同样不受余额调整影响
    store.setBudget({ category: '*', amountCents: 10000 })
    assert.equal(store.summary({ month }).budgets[0].spent_cents, 3258)

    // 信用账户：欠款 200 -> 实际欠 150（净资产 -15000 分）-> 调增 50 元
    store.recordTransaction({ kind: 'expense', amountCents: 20000, account: '招行信用卡', category: '购物', idempotencyKey: 'rec-cc', occurredOn: today })
    const r2 = store.reconcileAccount({ account: '招行信用卡', actualBalanceCents: -15000, idempotencyKey: 'reconcile-2' })
    assert.equal(r2.delta_cents, 5000)
    assert.equal(balanceOf(store, '招行信用卡'), -15000)

    // 账面与实际一致时不生成任何交易
    const before = store.recent({ limit: 50 }).count
    const r3 = store.reconcileAccount({ account: '微信零钱', actualBalanceCents: 50000, idempotencyKey: 'reconcile-3' })
    assert.equal(r3.changed, false)
    assert.equal(r3.delta_cents, 0)
    assert.equal(store.recent({ limit: 50 }).count, before, '差额为 0 不应写入记录')
  } finally {
    store.close()
  }
})

test('定期规则：按月补齐生成、幂等不重复、未到记账日不提前推进、停用与删除', () => {
  const store = makeStore()
  try {
    const rent = store.addRecurringRule({
      title: '房租', kind: 'expense', amountCents: 250000, dayOfMonth: 1,
      account: '招行储蓄卡', category: '房租', startMonth: '2026-10',
    })
    assert.equal(rent.category, '居住', '分类别名“房租”应归并到“居住”')

    // 今天是 2026-12-15：10/1、11/1、12/1 三个月都已到期
    const first = store.applyDueRecurring({ todayIso: '2026-12-15' })
    assert.equal(first.generated_count, 3)
    assert.deepEqual(first.generated.map((t) => t.occurred_on), ['2026-10-01', '2026-11-01', '2026-12-01'])
    assert.ok(first.generated.every((t) => t.source === 'recurring'))
    assert.equal(store.listRecurringRules()[0].last_generated_month, '2026-12')

    // 重复同步不会重复入账
    const second = store.applyDueRecurring({ todayIso: '2026-12-15' })
    assert.equal(second.generated_count, 0)
    assert.equal(store.summary({ month: '2026-11' }).expense_cents, 250000)

    // 每月 20 号的规则：12-15 还没到记账日，不能生成，也不能把 last_generated_month 提前推进
    const fixed = store.addRecurringRule({
      title: '固定扣款', kind: 'expense', amountCents: 3000, dayOfMonth: 20,
      account: '微信零钱', startMonth: '2026-12',
    })
    const early = store.applyDueRecurring({ todayIso: '2026-12-15' })
    assert.equal(early.generated_count, 0)
    const afterEarly = store.listRecurringRules().find((r) => r.id === fixed.id)
    assert.equal(afterEarly.last_generated_month, '', '未到期时不能提前标记已生成')

    // 到了 20 号再同步就能补上这一笔
    const onDay = store.applyDueRecurring({ todayIso: '2026-12-20' })
    assert.equal(onDay.generated_count, 1)
    assert.equal(onDay.generated[0].occurred_on, '2026-12-20')
    assert.equal(onDay.generated[0].amount_cents, 3000)

    // 停用房租规则后不再生成；修改固定扣款金额只影响后续月份
    store.updateRecurringRule({ id: rent.id, patch: { active: false } })
    store.updateRecurringRule({ id: fixed.id, patch: { amountCents: 4000 } })
    const jan = store.applyDueRecurring({ todayIso: '2027-01-25' })
    assert.equal(jan.generated_count, 1)
    assert.equal(jan.generated[0].amount_cents, 4000)
    assert.equal(jan.generated[0].occurred_on, '2027-01-20')

    // 删除规则：规则消失，但此前生成的历史交易保留
    const txBefore = store.recent({ limit: 50 }).count
    store.deleteRecurringRule({ id: rent.id })
    assert.equal(store.listRecurringRules({ includeInactive: true }).some((r) => r.id === rent.id), false)
    assert.equal(store.recent({ limit: 50 }).count, txBefore)
    assert.throws(() => store.deleteRecurringRule({ id: rent.id }), CashbookError)
  } finally {
    store.close()
  }
})

test('分类别名归并：口语分类自动归到标准分类，自定义分类与别名生效', () => {
  const store = makeStore()
  try {
    assert.equal(store.normalizeCategory('expense', '吃饭'), '餐饮')
    assert.equal(store.normalizeCategory('expense', '外卖'), '餐饮')
    assert.equal(store.normalizeCategory('expense', '打车'), '交通')
    assert.equal(store.normalizeCategory('income', '薪水'), '工资')
    assert.equal(store.normalizeCategory('expense', '自创分类'), '自创分类', '未匹配的原样保留')

    store.addCategory({ name: '学习', kind: 'expense', aliases: ['买书', '网课'] })
    assert.equal(store.normalizeCategory('expense', '买书'), '学习')
    store.addCategoryAlias({ name: '餐饮', alias: '食堂' })
    assert.equal(store.normalizeCategory('expense', '食堂'), '餐饮')

    const rec = store.recordTransaction({
      kind: 'expense', amountCents: 1500, account: '微信零钱', category: '食堂',
      idempotencyKey: 'cat-1', occurredOn: '2026-12-08',
    })
    assert.equal(rec.transaction.category, '餐饮')
    // 用别名查也能查到标准分类下的记录
    assert.equal(store.query({ category: '吃饭' }).count, 1)
    // 预算设置同样走别名归并
    const b = store.setBudget({ category: '吃饭', amountCents: 100000 })
    assert.equal(b.category, '餐饮')
    assert.throws(() => store.addCategoryAlias({ name: '不存在的分类', alias: 'x' }), CashbookError)
  } finally {
    store.close()
  }
})

test('条件查询与导出：组合筛选、totals 不受 limit 截断、关键词按字面量匹配、作废记录排除', () => {
  const store = makeStore()
  try {
    store.recordTransaction({ kind: 'expense', amountCents: 1000, account: '微信零钱', category: '餐饮', merchant: 'A 咖啡店', note: '100%纯咖啡', idempotencyKey: 'q-1', occurredOn: '2026-12-01' })
    store.recordTransaction({ kind: 'expense', amountCents: 2000, account: '微信零钱', category: '交通', merchant: '地铁', idempotencyKey: 'q-2', occurredOn: '2026-12-10' })
    store.recordTransaction({ kind: 'expense', amountCents: 3000, account: '招行信用卡', category: '餐饮', merchant: 'B 餐厅', idempotencyKey: 'q-3', occurredOn: '2026-12-20' })
    store.recordTransaction({ kind: 'income', amountCents: 500000, account: '招行储蓄卡', category: '工资', idempotencyKey: 'q-4', occurredOn: '2026-12-15' })
    store.recordTransaction({ kind: 'transfer', amountCents: 5000, fromAccount: '招行储蓄卡', toAccount: '招行信用卡', idempotencyKey: 'q-5', occurredOn: '2026-12-21' })
    const voided = store.recordTransaction({ kind: 'expense', amountCents: 9999, account: '微信零钱', category: '餐饮', idempotencyKey: 'q-6', occurredOn: '2026-12-12' })
    store.setTransactionVoid({ id: voided.transaction.id, voided: true, reason: '测试作废' })

    // 日期范围（半开区间两端都包含）
    const byDate = store.query({ dateFrom: '2026-12-05', dateTo: '2026-12-15' })
    assert.deepEqual(byDate.items.map((t) => t.amount_cents).sort((a, b) => a - b), [2000, 500000])

    // 类型 + 分类（写别名“吃饭”自动归并到“餐饮”）
    const food = store.query({ kind: 'expense', category: '吃饭' })
    assert.equal(food.count, 2)
    assert.equal(food.totals.expense_cents, 4000)

    // 账户筛选：转账的转出/转入匹配都算
    const cc = store.query({ account: '招行信用卡' })
    assert.equal(cc.count, 2, '信用卡消费 + 还款转账都应命中')

    // 关键词：% 和 _ 按字面量匹配，不能当 SQL 通配符
    const kw = store.query({ keyword: '100%' })
    assert.equal(kw.count, 1)
    assert.equal(store.query({ keyword: '%' }).count, 1, '百分号只匹配含字面 % 的记录')
    assert.equal(store.query({ keyword: '_' }).count, 0, '下划线不能匹配任意单个字符')

    // limit 只截断明细，totals 统计全部匹配记录
    const limited = store.query({ kind: 'expense', limit: 1 })
    assert.equal(limited.count, 1)
    assert.equal(limited.totals.expense_cents, 6000)

    // 导出数据源：按日期升序、排除已作废、可按日期范围过滤
    const all = store.exportRows()
    assert.equal(all.length, 5)
    assert.ok(all.every((t) => t.voided === false))
    const dates = all.map((t) => t.occurred_on)
    assert.deepEqual(dates, [...dates].sort())
    assert.equal(store.exportRows({ dateFrom: '2026-12-10', dateTo: '2026-12-20' }).length, 3)
  } finally {
    store.close()
  }
})

test('回归：分类归并按 kind 区分、addCategory 不覆盖原有别名、跨类型同名报错', () => {
  const store = makeStore()
  try {
    // 支出传“红包”应归并到支出分类“人情”（别名），不能命中收入分类“红包”
    assert.equal(store.normalizeCategory('expense', '红包'), '人情')
    // 收入传“红包”精确命中收入分类
    assert.equal(store.normalizeCategory('income', '红包'), '红包')
    const rec = store.recordTransaction({
      kind: 'expense', amountCents: 1000, account: '微信零钱', category: '红包', idempotencyKey: 'cat-kind-1',
    })
    assert.equal(rec.transaction.category, '人情')

    // addCategory 对已存在且同类型的分类：合并追加别名，保留原有内置别名
    const before = store.listCategories().find((c) => c.name === '餐饮').aliases
    const added = store.addCategory({ name: '餐饮', kind: 'expense', aliases: ['食堂'] })
    assert.ok(added.aliases.includes('食堂'))
    for (const old of before) assert.ok(added.aliases.includes(old), `原有别名“${old}”不能丢失`)
    assert.equal(store.normalizeCategory('expense', '食堂'), '餐饮')
    assert.equal(store.normalizeCategory('expense', '外卖'), '餐饮')

    // 同名但 kind 不一致：明确报错，不能静默改坏已有分类
    assert.throws(
      () => store.addCategory({ name: '餐饮', kind: 'income', aliases: ['午餐'] }),
      (e) => e instanceof CashbookError && e.code === 'CATEGORY_KIND_CONFLICT',
    )
  } finally {
    store.close()
  }
})

test('回归：updateAccount 不允许给非信用账户写信用字段', () => {
  const store = makeStore()
  try {
    assert.throws(
      () => store.updateAccount({ name: '微信零钱', billingDay: 5 }),
      (e) => e instanceof CashbookError && e.code === 'INVALID_PARAM',
    )
    assert.throws(
      () => store.updateAccount({ name: '招行储蓄卡', creditLimitCents: 100000 }),
      (e) => e instanceof CashbookError && e.code === 'INVALID_PARAM',
    )
    // 信用账户仍可正常更新
    const cc = store.updateAccount({ name: '招行信用卡', dueDay: 25 })
    assert.equal(cc.due_day, 25)
  } finally {
    store.close()
  }
})

test('回归：reconcileAccount 同幂等键重试返回原调整、不撞唯一索引；被其他交易占用时报业务错误', () => {
  const store = makeStore()
  try {
    store.recordTransaction({ kind: 'expense', amountCents: 3258, account: '微信零钱', category: '餐饮', idempotencyKey: 'rc-base' })
    const first = store.reconcileAccount({ account: '微信零钱', actualBalanceCents: 50000, idempotencyKey: 'rc-key' })
    assert.equal(first.changed, true)
    assert.equal(first.delta_cents, 3258)
    const countAfterFirst = store.recent({ limit: 50 }).count

    // 首次对账后又发生新交易，再用同一个幂等键重试：必须幂等返回原调整，不能再写一笔或抛 SQLite 错误
    store.recordTransaction({ kind: 'expense', amountCents: 1000, account: '微信零钱', category: '餐饮', idempotencyKey: 'rc-new' })
    const retry = store.reconcileAccount({ account: '微信零钱', actualBalanceCents: 50000, idempotencyKey: 'rc-key' })
    assert.equal(retry.changed, true)
    assert.equal(retry.duplicated, true)
    assert.equal(retry.transaction.id, first.transaction.id)
    assert.equal(retry.delta_cents, 3258)
    assert.equal(store.recent({ limit: 50 }).count, countAfterFirst + 1, '重试不应新增交易')
    assert.equal(balanceOf(store, '微信零钱'), 50000 - 1000)

    // 幂等键被非对账交易占用：抛出可识别的业务错误
    assert.throws(
      () => store.reconcileAccount({ account: '微信零钱', actualBalanceCents: 100, idempotencyKey: 'rc-base' }),
      (e) => e instanceof CashbookError && e.code === 'IDEMPOTENCY_CONFLICT',
    )
  } finally {
    store.close()
  }
})

test('v0.5.0 信用卡账期：按账单周期汇总、还款日顺延、非信用账户与缺账单日拒绝', () => {
  const store = makeStore()
  try {
    // 2026-12-20 消费 100 元、12-25 退款 10 元、2027-01-03 还款 50 元 → 都属于 2027-01 账单
    store.recordTransaction({ kind: 'expense', amountCents: 10000, account: '招行信用卡', category: '购物', idempotencyKey: 'st-1', occurredOn: '2026-12-20' })
    store.recordTransaction({ kind: 'income', amountCents: 1000, account: '招行信用卡', category: '其他收入', idempotencyKey: 'st-2', occurredOn: '2026-12-25' })
    store.recordTransaction({ kind: 'transfer', amountCents: 5000, fromAccount: '招行储蓄卡', toAccount: '招行信用卡', idempotencyKey: 'st-3', occurredOn: '2027-01-03' })
    // 2027-01-10 消费 200 元 → 属于 2027-02 账单
    store.recordTransaction({ kind: 'expense', amountCents: 20000, account: '招行信用卡', category: '餐饮', idempotencyKey: 'st-4', occurredOn: '2027-01-10' })

    const jan = store.creditStatement({ account: '招行信用卡', statementMonth: '2027-01' })
    assert.equal(jan.period_start, '2026-12-06')
    assert.equal(jan.period_end, '2027-01-05')
    assert.equal(jan.due_date, '2027-01-23')
    assert.equal(jan.purchases_cents, 10000)
    assert.equal(jan.refunds_cents, 1000)
    assert.equal(jan.payments_cents, 5000)
    assert.equal(jan.closing_balance_cents, -4000, '欠款 40 元（100 - 10 - 50）')
    assert.equal(jan.statement_due_cents, 4000)
    assert.equal(jan.statement_due_yuan, '40.00')

    const feb = store.creditStatement({ account: '招行信用卡', statementMonth: '2027-02' })
    assert.equal(feb.period_start, '2027-01-06')
    assert.equal(feb.period_end, '2027-02-05')
    assert.equal(feb.due_date, '2027-02-23')
    assert.equal(feb.opening_balance_cents, -4000)
    assert.equal(feb.purchases_cents, 20000)
    assert.equal(feb.closing_balance_cents, -24000)
    assert.equal(feb.statement_due_cents, 24000)

    // 还款日 ≤ 账单日：还款日顺延到次月
    store.createAccount({ name: '还款日后置卡', type: 'credit', creditLimitCents: 500000, billingDay: 25, dueDay: 10 })
    const shifted = store.creditStatement({ account: '还款日后置卡', statementMonth: '2027-02' })
    assert.equal(shifted.period_start, '2027-01-26')
    assert.equal(shifted.period_end, '2027-02-25')
    assert.equal(shifted.due_date, '2027-03-10')

    assert.throws(() => store.creditStatement({ account: '微信零钱' }), (e) => e.code === 'INVALID_ACCOUNT_TYPE')
    store.createAccount({ name: '无账单日卡', type: 'credit' })
    assert.throws(() => store.creditStatement({ account: '无账单日卡' }), (e) => e.code === 'CREDIT_DAYS_MISSING')
    assert.throws(() => store.creditStatement({ account: '招行信用卡', statementMonth: '2027-13' }), (e) => e.code === 'INVALID_MONTH')
  } finally {
    store.close()
  }
})

test('v0.5.0 应收应付：登记/核销/作废、资金交易 source=iou 不计收支、超核销与重复作废拒绝', () => {
  const store = makeStore()
  try {
    // 应收：替同事垫付 500 元，从微信零钱流出
    const rec = store.createIou({
      kind: 'receivable', title: '垫付聚餐', counterparty: '张三', amountCents: 50000,
      account: '微信零钱', occurredOn: '2027-01-02',
    })
    assert.equal(rec.iou.remaining_cents, 50000)
    assert.equal(rec.iou.status, 'open')
    assert.equal(rec.transaction.source, 'iou')
    assert.equal(rec.transaction.kind, 'expense')
    assert.equal(balanceOf(store, '微信零钱'), 0)
    assert.equal(store.summary({ month: '2027-01' }).expense_cents, 0, '应收垫付不能计入支出统计')

    // 部分核销 300 元：钱回到微信零钱，不计收入
    const s1 = store.settleIou({ id: rec.iou.id, amountCents: 30000, account: '微信零钱', occurredOn: '2027-01-02' })
    assert.equal(s1.iou.remaining_cents, 20000)
    assert.equal(s1.iou.status, 'open')
    assert.equal(balanceOf(store, '微信零钱'), 30000)
    assert.equal(store.summary({ month: '2027-01' }).income_cents, 0, '收回垫付不能计入收入统计')

    // 超额核销被拒绝；剩余 200 元核销后结清
    assert.throws(() => store.settleIou({ id: rec.iou.id, amountCents: 20001 }), (e) => e.code === 'IOU_OVER_SETTLE')
    const s2 = store.settleIou({ id: rec.iou.id, amountCents: 20000, account: '微信零钱', occurredOn: '2027-01-02' })
    assert.equal(s2.iou.status, 'settled')
    assert.equal(balanceOf(store, '微信零钱'), 50000)
    assert.throws(() => store.settleIou({ id: rec.iou.id, amountCents: 1 }), (e) => e.code === 'IOU_SETTLED')
    // 已有核销记录不能作废
    assert.throws(() => store.voidIou({ id: rec.iou.id, reason: 'x' }), (e) => e.code === 'IOU_HAS_SETTLEMENTS')

    // 应付：借入 100 元入微信零钱，还款后余额还原；均不计收支
    const pay = store.createIou({ kind: 'payable', title: '借入周转', counterparty: '李四', amountCents: 10000, account: '微信零钱', occurredOn: '2027-01-02' })
    assert.equal(pay.transaction.kind, 'income')
    assert.equal(balanceOf(store, '微信零钱'), 60000)
    store.settleIou({ id: pay.iou.id, amountCents: 10000, account: '微信零钱', occurredOn: '2027-01-02' })
    assert.equal(balanceOf(store, '微信零钱'), 50000)
    assert.equal(store.summary({ month: '2027-01' }).expense_cents, 0)
    assert.equal(store.summary({ month: '2027-01' }).income_cents, 0)

    // 不传 account 的报销台账：不影响余额，作废也安全
    const reimb = store.createIou({ kind: 'receivable', title: '待报销差旅', counterparty: '公司', amountCents: 20000, occurredOn: '2027-01-02' })
    assert.equal(reimb.transaction, undefined)
    assert.equal(balanceOf(store, '微信零钱'), 50000)
    const voided = store.voidIou({ id: reimb.iou.id, reason: '报销已到账，改记收入' })
    assert.equal(voided.iou.status, 'voided')
    assert.throws(() => store.voidIou({ id: reimb.iou.id, reason: 'x' }), (e) => e.code === 'IOU_VOIDED')

    // 带资金交易的应收作废：同时作废创建交易，余额还原
    const rec2 = store.createIou({ kind: 'receivable', title: '垫付门票', amountCents: 8000, account: '微信零钱', occurredOn: '2027-01-02' })
    assert.equal(balanceOf(store, '微信零钱'), 42000)
    store.voidIou({ id: rec2.iou.id, reason: '记错了' })
    assert.equal(balanceOf(store, '微信零钱'), 50000)

    const list = store.listIous({ status: 'open' })
    assert.equal(list.items.length, 0)
    assert.equal(list.summary.receivable_remaining_cents, 0)
    assert.equal(list.summary.payable_remaining_cents, 0)
  } finally {
    store.close()
  }
})

test('v0.5.0 月度结账：锁定后拒绝记账/改账/作废，reopen 解锁；定期规则跳过已结账月份', () => {
  const store = makeStore()
  try {
    const tx = store.recordTransaction({ kind: 'expense', amountCents: 1000, account: '微信零钱', category: '餐饮', idempotencyKey: 'cl-1', occurredOn: '2026-12-10' })
    const closed = store.closeMonth({ month: '2026-12', note: '十二月对账完成' })
    assert.equal(closed.month, '2026-12')
    assert.equal(closed.summary.expense_cents, 1000)
    assert.equal(store.isMonthClosed('2026-12'), true)
    assert.equal(store.listClosedMonths()[0].expense_cents, 1000)

    // 锁定后各类写操作均被拒绝
    assert.throws(
      () => store.recordTransaction({ kind: 'expense', amountCents: 100, account: '微信零钱', idempotencyKey: 'cl-2', occurredOn: '2026-12-11' }),
      (e) => e.code === 'PERIOD_CLOSED',
    )
    assert.throws(
      () => store.updateTransaction({ id: tx.transaction.id, patch: { amountCents: 2000 } }),
      (e) => e.code === 'PERIOD_CLOSED',
    )
    assert.throws(
      () => store.setTransactionVoid({ id: tx.transaction.id, voided: true, reason: '测试' }),
      (e) => e.code === 'PERIOD_CLOSED',
    )
    // 不能把交易从已结账月份挪走，也不能把别处的交易挪进已结账月份
    assert.throws(
      () => store.updateTransaction({ id: tx.transaction.id, patch: { occurredOn: '2027-01-05' } }),
      (e) => e.code === 'PERIOD_CLOSED',
    )
    // 重复结账与未来月份结账被拒绝
    assert.throws(() => store.closeMonth({ month: '2026-12' }), (e) => e.code === 'PERIOD_ALREADY_CLOSED')
    assert.throws(() => store.closeMonth({ month: '2099-01' }), (e) => e.code === 'INVALID_MONTH')

    // 定期规则：2026-12 已结账 → 跳过并推进，2027-01 正常生成
    store.addRecurringRule({ title: '房租', kind: 'expense', amountCents: 100000, dayOfMonth: 1, account: '招行储蓄卡', category: '居住', startMonth: '2026-12' })
    const sync = store.applyDueRecurring({ todayIso: '2027-01-15' })
    assert.equal(sync.generated_count, 1)
    assert.equal(sync.generated[0].occurred_on, '2027-01-01')
    assert.ok(sync.skipped.some((s) => /2026-12/.test(s.reason) && /已结账/.test(s.reason)))

    // reopen 后恢复可写
    assert.throws(() => store.reopenMonth({ month: '2026-12' }), (e) => e.code === 'INVALID_PARAM', 'reopen 必须填原因')
    const reopened = store.reopenMonth({ month: '2026-12', reason: '需要补记一笔' })
    assert.equal(reopened.reopened, true)
    assert.equal(store.isMonthClosed('2026-12'), false)
    store.recordTransaction({ kind: 'expense', amountCents: 100, account: '微信零钱', idempotencyKey: 'cl-3', occurredOn: '2026-12-11' })
  } finally {
    store.close()
  }
})

test('v0.5.0 每日摘要：账单/预算预警/临期应收应付/月末结账提醒汇总', () => {
  const store = makeStore()
  try {
    store.setBudget({ category: '餐饮', amountCents: 10000 })
    store.recordTransaction({ kind: 'expense', amountCents: 9000, account: '微信零钱', category: '餐饮', idempotencyKey: 'dg-1', occurredOn: '2027-01-02' })
    store.createIou({
      kind: 'receivable', title: '垫付聚餐', counterparty: '张三', amountCents: 5000,
      occurredOn: '2027-01-02', dueOn: '2027-01-05',
    })
    // 2027-01-03：未来 7 天含 1/5 账单日（招行信用卡账单日 5 号）、预算 90% 预警、1/5 到期的应收
    const d = store.digest({ todayIso: '2027-01-03', days: 7 })
    assert.equal(d.date, '2027-01-03')
    assert.equal(d.month, '2027-01')
    assert.equal(d.month_closed, false)
    assert.ok(d.bills.some((b) => b.account === '招行信用卡' && b.event_type === 'billing' && b.date === '2027-01-05'))
    assert.ok(d.budget_alerts.some((b) => b.category === '餐饮' && b.used_percent === 90))
    assert.ok(d.iou_due.some((i) => i.title === '垫付聚餐' && i.overdue === false))
    assert.ok(d.reminders.some((r) => /信用卡账单日\/还款日/.test(r)))
    assert.ok(d.reminders.some((r) => /预算已用超 80%/.test(r)))

    // 2027-01-30：应收已逾期 + 本月即将结束尚未结账
    const late = store.digest({ todayIso: '2027-01-30', days: 7 })
    assert.ok(late.iou_due.some((i) => i.title === '垫付聚餐' && i.overdue === true))
    assert.ok(late.reminders.some((r) => /已逾期/.test(r)))
    assert.ok(late.reminders.some((r) => /尚未结账/.test(r)))

    // 结账后不再提示本月未结账
    store.closeMonth({ month: '2027-01' })
    const afterClose = store.digest({ todayIso: '2027-01-30', days: 7 })
    assert.equal(afterClose.month_closed, true)
    assert.ok(!afterClose.reminders.some((r) => /本月即将结束/.test(r)))
  } finally {
    store.close()
  }
})

test('v0.6.0 预算增强：年度预算、按账户预算、结转、80%/100% 预警与变更历史', () => {
  const store = makeStore()
  try {
    // 月度分类预算 1000 元，开启结转
    const b1 = store.setBudget({ category: '餐饮', amountCents: 100000, rollover: true })
    assert.equal(b1.period, 'monthly')
    assert.equal(b1.rollover, true)
    // 上月（2027-02）花 400 元 → 剩余 600 结转到 3 月，3 月有效额度 1600
    store.recordTransaction({ kind: 'expense', amountCents: 40000, account: '微信零钱', category: '餐饮', idempotencyKey: 'bg-1', occurredOn: '2027-02-10' })
    store.recordTransaction({ kind: 'expense', amountCents: 90000, account: '微信零钱', category: '餐饮', idempotencyKey: 'bg-2', occurredOn: '2027-03-10' })
    const mar = store.summary({ month: '2027-03' })
    const food = mar.budgets.find((b) => b.category === '餐饮' && b.period === 'monthly')
    assert.equal(food.budget_cents, 100000)
    assert.equal(food.effective_budget_cents, 160000, '1000 + 上月剩余 600 = 1600')
    assert.equal(food.spent_cents, 90000)
    assert.equal(food.remaining_cents, 70000)
    assert.equal(food.alert_level, 'ok', '已用 56.3% 未到 80%')
    // 80% 预警：再花 700 元 → 已用 1600/1600 = 100%（剩余 0 不超支）→ warning
    store.recordTransaction({ kind: 'expense', amountCents: 70000, account: '微信零钱', category: '餐饮', idempotencyKey: 'bg-3', occurredOn: '2027-03-11' })
    const warn = store.summary({ month: '2027-03' }).budgets.find((b) => b.category === '餐饮')
    assert.equal(warn.alert_level, 'warning')
    assert.equal(warn.used_percent, 100)
    // 超支 → exceeded
    store.recordTransaction({ kind: 'expense', amountCents: 100, account: '微信零钱', category: '餐饮', idempotencyKey: 'bg-4', occurredOn: '2027-03-12' })
    const over = store.summary({ month: '2027-03' }).budgets.find((b) => b.category === '餐饮')
    assert.equal(over.alert_level, 'exceeded')
    assert.equal(over.over_budget, true)

    // 年度总预算 12000 元：统计当年 1/1 至查询月末
    store.setBudget({ category: '*', period: 'yearly', amountCents: 1200000 })
    store.recordTransaction({ kind: 'expense', amountCents: 50000, account: '微信零钱', category: '购物', idempotencyKey: 'bg-5', occurredOn: '2027-01-15' })
    store.recordTransaction({ kind: 'expense', amountCents: 30000, account: '微信零钱', category: '购物', idempotencyKey: 'bg-6', occurredOn: '2027-04-01' })
    const yearly = store.summary({ month: '2027-03' }).budgets.find((b) => b.period === 'yearly')
    // 2027-01 500 + 2027-02 400 + 2027-03 1601 = 2501 元；4 月不计入
    assert.equal(yearly.spent_cents, 50000 + 40000 + 160100)
    assert.equal(yearly.alert_level, 'ok')

    // 按账户预算：只统计招行信用卡的餐饮支出
    store.setBudget({ category: '餐饮', account: '招行信用卡', amountCents: 50000 })
    store.recordTransaction({ kind: 'expense', amountCents: 30000, account: '招行信用卡', category: '餐饮', idempotencyKey: 'bg-7', occurredOn: '2027-03-05' })
    const scoped = store.summary({ month: '2027-03' }).budgets.find((b) => b.category === '餐饮' && b.account === '招行信用卡')
    assert.equal(scoped.spent_cents, 30000)
    assert.equal(scoped.alert_level, 'ok', '300/500 = 60% 未到 80%')
    store.recordTransaction({ kind: 'expense', amountCents: 15000, account: '招行信用卡', category: '餐饮', idempotencyKey: 'bg-8', occurredOn: '2027-03-06' })
    const scopedWarn = store.summary({ month: '2027-03' }).budgets.find((b) => b.category === '餐饮' && b.account === '招行信用卡')
    assert.equal(scopedWarn.spent_cents, 45000)
    assert.equal(scopedWarn.alert_level, 'warning', '450/500 = 90%')

    // 变更历史：设置与删除都留痕
    const history = store.listBudgetHistory({ limit: 50 })
    assert.ok(history.some((h) => h.category === '餐饮' && h.action === 'set' && h.rollover === true))
    assert.ok(history.some((h) => h.period === 'yearly' && h.action === 'set'))
    store.deleteBudget({ category: '餐饮', account: '招行信用卡' })
    assert.ok(!store.listBudgets().some((b) => b.category === '餐饮' && b.account === '招行信用卡'))
    assert.ok(store.listBudgetHistory({ category: '餐饮' }).some((h) => h.action === 'delete' && h.account === '招行信用卡'))
    assert.throws(() => store.deleteBudget({ category: '不存在的分类' }), (e) => e.code === 'BUDGET_NOT_FOUND')
    assert.throws(() => store.setBudget({ category: '餐饮', amountCents: 100, period: 'weekly' }), (e) => e.code === 'INVALID_PARAM')
  } finally {
    store.close()
  }
})

test('v0.6.0 旧账本 budgets 表自动迁移：保留历史预算并补齐 account/rollover 字段', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cashbook-budget-migrate-'))
  const dbPath = path.join(dir, 'old.sqlite')
  // 用 v0.5 旧结构手工建 budgets 表并写入一条月度预算
  const raw = new DatabaseSync(dbPath)
  raw.exec(`
    CREATE TABLE budgets (
      category TEXT NOT NULL,
      period TEXT NOT NULL DEFAULT 'monthly' CHECK (period = 'monthly'),
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (category, period)
    ) STRICT;
  `)
  raw.prepare('INSERT INTO budgets (category, period, amount_cents, updated_at) VALUES (?, ?, ?, ?)')
    .run('餐饮', 'monthly', 150000, '2026-12-01T00:00:00.000Z')
  raw.close()

  const store = new CashbookStore({ dbPath })
  try {
    const budgets = store.listBudgets()
    assert.equal(budgets.length, 1)
    assert.equal(budgets[0].category, '餐饮')
    assert.equal(budgets[0].amount_cents, 150000)
    assert.equal(budgets[0].account, '')
    assert.equal(budgets[0].rollover, false)
    // 迁移后可以正常写入新周期/按账户预算
    store.setBudget({ category: '餐饮', amountCents: 160000, rollover: true })
    store.setBudget({ category: '餐饮', period: 'yearly', amountCents: 1800000 })
    assert.equal(store.listBudgets().length, 2)
  } finally {
    store.close()
  }
})

test('v0.6.0 报表：月度趋势、分类占比与环比、商户 Top、净资产曲线与年度报告', () => {
  const store = makeStore()
  try {
    store.recordTransaction({ kind: 'expense', amountCents: 10000, account: '微信零钱', category: '餐饮', merchant: '星巴克', idempotencyKey: 'rp-1', occurredOn: '2026-11-10' })
    store.recordTransaction({ kind: 'expense', amountCents: 13500, account: '微信零钱', category: '餐饮', merchant: '星巴克', idempotencyKey: 'rp-2', occurredOn: '2026-12-10' })
    store.recordTransaction({ kind: 'expense', amountCents: 5000, account: '招行储蓄卡', category: '交通', merchant: '滴滴', idempotencyKey: 'rp-3', occurredOn: '2026-12-12' })
    store.recordTransaction({ kind: 'income', amountCents: 100000, account: '招行储蓄卡', category: '工资', idempotencyKey: 'rp-4', occurredOn: '2026-12-05' })
    // 作废与余额校准不应污染收支报表
    const voided = store.recordTransaction({ kind: 'expense', amountCents: 9999, account: '微信零钱', category: '餐饮', merchant: '作废店', idempotencyKey: 'rp-5', occurredOn: '2026-12-15' })
    store.setTransactionVoid({ id: voided.transaction.id, voided: true, reason: '测试' })
    store.reconcileAccount({ account: '微信零钱', actualBalanceCents: 40000, idempotencyKey: 'rp-rec' })

    const trend = store.monthlyTrend({ months: 2, endMonth: '2026-12' })
    assert.equal(trend.length, 2)
    assert.equal(trend[0].month, '2026-11')
    assert.equal(trend[0].expense_cents, 10000)
    assert.equal(trend[1].month, '2026-12')
    assert.equal(trend[1].expense_cents, 18500)
    assert.equal(trend[1].income_cents, 100000)
    assert.equal(trend[1].net_cents, 81500)

    const cats = store.categoryBreakdown({ month: '2026-12' })
    const food = cats.categories.find((c) => c.category === '餐饮')
    assert.equal(food.expense_cents, 13500)
    assert.equal(food.prev_expense_cents, 10000)
    assert.equal(food.change_cents, 3500)
    assert.equal(food.has_previous, true)
    assert.equal(food.change_percent, 35, '餐饮环比 +35%')
    assert.equal(food.share_percent, 73, '13500/18500 = 72.97% → 73.0')
    const traffic = cats.categories.find((c) => c.category === '交通')
    assert.equal(traffic.has_previous, false)
    assert.equal(traffic.change_percent, 0)

    const merchants = store.merchantTop({ limit: 5, month: '2026-12' })
    assert.deepEqual(merchants.items.map((m) => m.merchant), ['星巴克', '滴滴'])
    assert.equal(merchants.items[0].expense_cents, 13500)
    assert.equal(merchants.items[0].count, 1)

    const nw = store.netWorthSeries({ months: 2, endMonth: '2026-12' })
    assert.equal(nw.length, 2)
    // 2026-11-30：期初 50000 + 1000000 - 10000 = 1040000
    assert.equal(nw[0].net_worth_cents, 1040000)
    // 2026-12-31：1040000 + 100000 - 13500 - 5000 = 1121500（今天的对账交易在 2027-01 不计入）
    assert.equal(nw[1].net_worth_cents, 1121500)

    store.setBudget({ category: '餐饮', amountCents: 150000 })
    const report = store.annualReport({ year: 2026 })
    assert.equal(report.year, 2026)
    assert.equal(report.months.length, 12)
    assert.equal(report.totals.income_cents, 100000)
    assert.equal(report.totals.expense_cents, 10000 + 13500 + 5000)
    assert.equal(report.categories[0].category, '餐饮')
    assert.equal(report.categories[0].expense_cents, 10000 + 13500)
    assert.equal(report.top_merchants[0].merchant, '星巴克')
    assert.equal(report.budgets.length, 1)
    assert.ok(Array.isArray(report.budget_history))
    assert.equal(report.net_worth.date, '2026-12-31')
    assert.equal(report.net_worth.net_worth_cents, 1121500)

    // XLSX 生成后用项目自己的解析器回读校验（zip + OOXML 结构正确）
    const xlsx = buildAnnualWorkbook(report)
    assert.ok(Buffer.isBuffer(xlsx) && xlsx.length > 1000)
    const rows = readXlsxRows(xlsx)
    assert.equal(rows[0][0], '项目')
    assert.equal(rows[1][0], '年份')
    assert.equal(rows[1][1], '2026')
    // HTML 报告包含关键内容且做转义
    store.recordTransaction({ kind: 'expense', amountCents: 100, account: '微信零钱', category: '餐饮', merchant: '<script>alert(1)</script>', idempotencyKey: 'rp-xss', occurredOn: '2026-12-20' })
    const html = buildAnnualHtml(store.annualReport({ year: 2026 }))
    assert.ok(html.includes('2026 年度报告'))
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
    assert.ok(!html.includes('<script>alert(1)</script>'))
  } finally {
    store.close()
  }
})

test('v0.6.0 现金流预测：定期规则、信用卡还款日、预算摊平与最低余额', () => {
  const store = makeStore()
  try {
    store.addRecurringRule({ title: '工资', kind: 'income', amountCents: 800000, dayOfMonth: 10, account: '招行储蓄卡', startMonth: '2027-01' })
    store.addRecurringRule({ title: '房租', kind: 'expense', amountCents: 200000, dayOfMonth: 1, account: '招行储蓄卡', startMonth: '2027-01' })
    // 信用卡欠款 300 元（2027-01-23 还款日）
    store.recordTransaction({ kind: 'expense', amountCents: 30000, account: '招行信用卡', category: '购物', idempotencyKey: 'fc-1', occurredOn: '2027-01-02' })
    // 本月餐饮预算 1000，已花 900（微信零钱），剩余 100 元在 1/3~1/31 摊平
    store.setBudget({ category: '餐饮', amountCents: 100000 })
    store.recordTransaction({ kind: 'expense', amountCents: 90000, account: '微信零钱', category: '餐饮', idempotencyKey: 'fc-2', occurredOn: '2027-01-02' })

    const f = store.forecast({ days: 30, fromDateIso: '2027-01-03' })
    assert.equal(f.from, '2027-01-03')
    assert.equal(f.days, 30)
    // 流动资金 = 微信零钱 50000-90000? 不对：初始 50000 分 = 500 元，支出 900 元会变负；改用招行储蓄卡 10000 元 + 微信零钱 -400 元 = 9600 元
    assert.equal(f.starting_liquid_cents, 50000 + 1000000 - 90000)
    const incomeEv = f.events.find((e) => e.type === 'recurring' && e.direction === 'in' && e.title === '工资')
    assert.ok(incomeEv && incomeEv.date === '2027-01-10' && incomeEv.amount_cents === 800000)
    const repayEv = f.events.find((e) => e.type === 'credit_repayment')
    assert.ok(repayEv && repayEv.date === '2027-01-23' && repayEv.amount_cents === 30000)
    const rentEv = f.events.find((e) => e.type === 'recurring' && e.direction === 'out' && e.title === '房租')
    assert.ok(rentEv && rentEv.date === '2027-02-01' && rentEv.amount_cents === 200000)
    assert.equal(f.next_income_date, '2027-01-10')
    assert.equal(f.budget_burn_cents, 10000, '当月剩余预算 100 元摊平')
    assert.ok(f.budget_daily_burn_cents > 0)
    assert.equal(f.daily.length, 31)
    // 到账前最低余额日期必须早于 2027-01-10
    assert.ok(f.lowest_before_next_income_date >= '2027-01-03' && f.lowest_before_next_income_date < '2027-01-10')
    // 手动核对 1/9 余额：起始 960000 - 7 天预算消耗（1/3~1/9）
    const day9 = f.daily.find((d) => d.date === '2027-01-09')
    assert.ok(day9 && day9.balance_cents < f.starting_liquid_cents)
    // 参数校验
    assert.throws(() => store.forecast({ days: 0 }), (e) => e.code === 'INVALID_DAYS')
    assert.throws(() => store.forecast({ days: 91 }), (e) => e.code === 'INVALID_DAYS')
  } finally {
    store.close()
  }
})

test('v0.7.0 多币种与标签：USD 按汇率精确换算、标签过滤与更新', () => {
  const store = makeStore()
  try {
    // 汇率换算纯整数：100.00 USD × 7.28 = 728.00 元
    assert.equal(convertToBaseCents(10000, '7.28'), 72800)
    assert.equal(convertToBaseCents(100, '0.1385'), 14, '13.85 分四舍五入到 14 分')

    const rec = store.recordTransaction({
      kind: 'expense', currency: 'usd', originalAmountCents: 10000, exchangeRate: '7.28',
      account: '招行储蓄卡', category: '旅行', merchant: 'US Hotel', tags: ['出差', '日本', '出差'],
      idempotencyKey: 'fx-1', occurredOn: '2027-01-10',
    })
    assert.equal(rec.transaction.currency, 'USD')
    assert.equal(rec.transaction.original_amount_cents, 10000)
    assert.equal(rec.transaction.original_amount_yuan, '100.00')
    assert.equal(rec.transaction.exchange_rate, '7.28')
    assert.equal(rec.transaction.amount_cents, 72800, '入账金额为换算后人民币分')
    assert.deepEqual(rec.transaction.tags, ['出差', '日本'], '标签去重且保序')
    assert.equal(balanceOf(store, '招行储蓄卡'), 1000000 - 72800)
    assert.equal(store.summary({ month: '2027-01' }).expense_cents, 72800)

    // 标签过滤
    assert.equal(store.query({ tag: '出差' }).count, 1)
    assert.equal(store.query({ tag: '不存在' }).count, 0)
    // 更新标签（整体替换）
    const upd = store.updateTransaction({ id: rec.transaction.id, patch: { tags: ['日本'] } })
    assert.deepEqual(upd.transaction.tags, ['日本'])
    assert.equal(store.query({ tag: '出差' }).count, 0)
    assert.equal(store.query({ tag: '日本' }).count, 1)

    // 校验：缺汇率、外币转账、外币拆分、非法币种
    assert.throws(
      () => store.recordTransaction({ kind: 'expense', currency: 'USD', originalAmountCents: 100, account: '招行储蓄卡', idempotencyKey: 'fx-bad1' }),
      (e) => e.code === 'INVALID_RATE',
    )
    assert.throws(
      () => store.recordTransaction({ kind: 'transfer', currency: 'USD', originalAmountCents: 100, exchangeRate: '7.28', fromAccount: '招行储蓄卡', toAccount: '招行信用卡', idempotencyKey: 'fx-bad2' }),
      (e) => e.code === 'INVALID_PARAM',
    )
    assert.throws(
      () => store.recordTransaction({ kind: 'expense', currency: 'USD', originalAmountCents: 100, exchangeRate: '7.28', account: '招行储蓄卡', idempotencyKey: 'fx-bad3', splits: [{ category: '餐饮', amountCents: 50 }, { category: '交通', amountCents: 50 }] }),
      (e) => e.code === 'INVALID_PARAM',
    )
    assert.throws(
      () => store.recordTransaction({ kind: 'expense', currency: 'RMB1', amountCents: 100, account: '招行储蓄卡', idempotencyKey: 'fx-bad4' }),
      (e) => e.code === 'INVALID_PARAM',
    )
  } finally {
    store.close()
  }
})

test('v0.7.0 交易拆分与层级分类：小票拆分类、父分类预算与报表向上汇总', () => {
  const store = makeStore()
  try {
    // 内置层级：日用 → 购物
    const daily = store.listCategories().find((c) => c.name === '日用')
    assert.ok(daily && daily.parent === '购物')

    // 超市小票 300 元拆成 餐饮 200 + 日用 100
    const rec = store.recordTransaction({
      kind: 'expense', amountCents: 30000, account: '招行储蓄卡', merchant: '超市',
      splits: [{ category: '餐饮', amountCents: 20000 }, { category: '日用', amountCents: 10000, note: '纸巾' }],
      idempotencyKey: 'split-1', occurredOn: '2027-01-10',
    })
    assert.equal(rec.transaction.amount_cents, 30000)
    assert.equal(rec.transaction.category, '餐饮')
    assert.equal(rec.transaction.splits.length, 2)
    assert.equal(rec.transaction.splits[1].category, '日用')
    assert.equal(rec.transaction.splits[1].amount_yuan, '100.00')

    const sum = store.summary({ month: '2027-01' })
    assert.equal(sum.expense_cents, 30000, '总支出仍是小票总额，不重复计算')
    const cats = Object.fromEntries(sum.categories.map((c) => [c.category, c]))
    assert.equal(cats['餐饮'].expense_cents, 20000)
    assert.equal(cats['日用'].expense_cents, 10000)
    assert.equal(cats['日用'].parent, '购物')

    // 预算：分类预算按拆分行归属；父分类“购物”预算自动包含子分类“日用”
    store.setBudget({ category: '餐饮', amountCents: 25000 })
    store.setBudget({ category: '购物', amountCents: 15000 })
    store.setBudget({ category: '日用', amountCents: 5000 })
    const budgets = store.summary({ month: '2027-01' }).budgets
    const foodB = budgets.find((b) => b.category === '餐饮')
    const shopB = budgets.find((b) => b.category === '购物')
    const dailyB = budgets.find((b) => b.category === '日用')
    assert.equal(foodB.spent_cents, 20000)
    assert.equal(shopB.spent_cents, 10000, '父分类预算包含子分类支出')
    assert.equal(dailyB.spent_cents, 10000)
    assert.equal(dailyB.alert_level, 'exceeded')

    // 报表分类占比与向上汇总（rollup）
    const bd = store.categoryBreakdown({ month: '2027-01' })
    const rollShop = bd.rollup.find((r) => r.category === '购物')
    assert.ok(rollShop && rollShop.expense_cents === 10000 && rollShop.children.includes('日用'))
    assert.equal(bd.rollup.find((r) => r.category === '餐饮').expense_cents, 20000)

    // 分类查询：父分类查询命中子分类拆分；拆分分类也可直接查
    assert.equal(store.query({ category: '日用' }).count, 1)
    assert.equal(store.query({ category: '购物' }).count, 1)
    assert.equal(store.query({ category: '餐饮' }).count, 1)

    // 层级分类自定义与校验
    const added = store.addCategory({ name: '咖啡', kind: 'expense', parent: '餐饮', aliases: ['拿铁'] })
    assert.equal(added.parent, '餐饮')
    assert.equal(store.listCategories().find((c) => c.name === '咖啡').parent, '餐饮')
    assert.throws(() => store.addCategory({ name: '餐饮', kind: 'expense', parent: '咖啡' }), (e) => e.code === 'CATEGORY_CYCLE')
    assert.throws(() => store.addCategory({ name: '孤儿', kind: 'expense', parent: '不存在父级' }), (e) => e.code === 'CATEGORY_NOT_FOUND')
    assert.throws(() => store.addCategory({ name: '错类型', kind: 'income', parent: '餐饮' }), (e) => e.code === 'CATEGORY_KIND_CONFLICT')

    // 修改已拆分交易的金额必须同时给新 splits；单元素 splits 被拒绝；传 [] 可清除拆分
    assert.throws(
      () => store.updateTransaction({ id: rec.transaction.id, patch: { amountCents: 31000 } }),
      (e) => e.code === 'INVALID_PARAM',
    )
    assert.throws(
      () => store.updateTransaction({ id: rec.transaction.id, patch: { splits: [{ category: '餐饮', amountCents: 30000 }] } }),
      (e) => e.code === 'INVALID_PARAM',
    )
    const cleared = store.updateTransaction({ id: rec.transaction.id, patch: { splits: [] } })
    assert.equal(cleared.transaction.splits.length, 0)
    // 清除拆分后，报表回到交易本身的分类（餐饮）
    const afterClear = store.summary({ month: '2027-01' })
    assert.equal(afterClear.categories.find((c) => c.category === '餐饮').expense_cents, 30000)
  } finally {
    store.close()
  }
})

test('v0.7.0 多人分摊：300 元三人分摊 → 自己支出 100 + 两笔应收各 100', () => {
  const store = makeStore()
  try {
    const rec = store.recordTransaction({
      kind: 'expense', amountCents: 30000, account: '微信零钱', category: '餐饮', merchant: '海底捞',
      splitWith: [{ name: '张三', amountCents: 10000 }, { name: '李四', amountCents: 10000 }],
      idempotencyKey: 'aa-1', occurredOn: '2027-01-10',
    })
    assert.equal(rec.transaction.amount_cents, 10000, '自己承担的 100 元记为支出')
    assert.equal(rec.splitIous.length, 2)
    assert.deepEqual(rec.splitIous.map((i) => i.counterparty).sort(), ['张三', '李四'])
    assert.ok(rec.splitIous.every((i) => i.amount_cents === 10000 && i.kind === 'receivable'))
    // 账户实际流出 300 元；支出统计只算自己 100 元
    assert.equal(balanceOf(store, '微信零钱'), 50000 - 30000)
    assert.equal(store.summary({ month: '2027-01' }).expense_cents, 10000)
    const ious = store.listIous({ status: 'open' })
    assert.equal(ious.items.length, 2)
    assert.equal(ious.summary.receivable_remaining_cents, 20000)

    // 收回张三的 100 元：余额回到 300 元，应收剩余 100 元
    store.settleIou({ id: rec.splitIous[0].id, amountCents: 10000, account: '微信零钱', occurredOn: '2027-01-10' })
    assert.equal(balanceOf(store, '微信零钱'), 30000)
    assert.equal(store.listIous({ status: 'open' }).summary.receivable_remaining_cents, 10000)

    // 校验：其他人份额合计必须小于总额；收入/外币不支持分摊；重名拒绝
    assert.throws(
      () => store.recordTransaction({
        kind: 'expense', amountCents: 20000, account: '微信零钱', idempotencyKey: 'aa-bad1',
        splitWith: [{ name: '张三', amountCents: 20000 }],
      }),
      (e) => e.code === 'INVALID_PARAM',
    )
    assert.throws(
      () => store.recordTransaction({
        kind: 'income', amountCents: 20000, account: '微信零钱', idempotencyKey: 'aa-bad2',
        splitWith: [{ name: '张三', amountCents: 5000 }],
      }),
      (e) => e.code === 'INVALID_PARAM',
    )
    assert.throws(
      () => store.recordTransaction({
        kind: 'expense', amountCents: 20000, account: '微信零钱', idempotencyKey: 'aa-bad3',
        splitWith: [{ name: '张三', amountCents: 5000 }, { name: '张三', amountCents: 5000 }],
      }),
      (e) => e.code === 'INVALID_PARAM',
    )
  } finally {
    store.close()
  }
})

test('v0.7.0 小票附件：添加/列出/读取、类型与大小校验', () => {
  const store = makeStore()
  try {
    const tx = store.recordTransaction({
      kind: 'expense', amountCents: 3258, account: '微信零钱', category: '餐饮', merchant: '星巴克',
      idempotencyKey: 'att-1', occurredOn: '2027-01-10',
    })
    const data = Buffer.from([0x89, 0x50, 0x4E, 0x47, 1, 2, 3, 4])
    const added = store.addAttachment({ txId: tx.transaction.id, fileName: 'receipt.png', data })
    assert.equal(added.mime_type, 'image/png')
    assert.equal(added.size_bytes, data.length)
    assert.equal(added.tx_id, tx.transaction.id)

    const list = store.listAttachments({ txId: tx.transaction.id })
    assert.equal(list.length, 1)
    assert.equal(list[0].file_name, 'receipt.png')
    assert.equal(list[0].data, undefined, '列表不返回二进制内容')
    const full = store.getAttachment({ id: added.id })
    assert.ok(Buffer.isBuffer(full.data) && full.data.equals(data))

    assert.throws(() => store.addAttachment({ txId: tx.transaction.id, fileName: 'evil.exe', data }), (e) => e.code === 'ATTACHMENT_TYPE')
    assert.throws(() => store.addAttachment({ txId: tx.transaction.id, fileName: 'empty.png', data: Buffer.alloc(0) }), (e) => e.code === 'ATTACHMENT_EMPTY')
    assert.throws(() => store.addAttachment({ txId: 'missing-tx', fileName: 'a.png', data }), (e) => e.code === 'TX_NOT_FOUND')
    assert.throws(() => store.getAttachment({ id: 'missing' }), (e) => e.code === 'ATTACHMENT_NOT_FOUND')
  } finally {
    store.close()
  }
})

test('v0.7.0 多账本：独立数据库、切换隔离与数据保留', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cashbook-ledgers-'))
  const manager = new LedgerManager({ dbPath: path.join(dir, 'main.sqlite') })
  try {
    const main = manager.current()
    main.createAccount({ name: '现金', type: 'cash', initialBalanceCents: 10000 })
    main.recordTransaction({ kind: 'expense', amountCents: 1000, account: '现金', category: '餐饮', idempotencyKey: 'l-1' })

    const created = manager.createLedger({ name: '家庭账本' })
    assert.ok(created.id && created.file_name.startsWith('cashbook-ledger-'))
    assert.equal(manager.listLedgers().length, 2)
    assert.equal(manager.listLedgers().find((l) => l.id === 'default').active, true)

    manager.useLedger({ name: '家庭账本' })
    const family = manager.current()
    assert.equal(family.listAccounts().length, 0, '新账本与默认账本完全隔离')
    family.createAccount({ name: '家庭卡', type: 'bank', initialBalanceCents: 500000 })
    family.recordTransaction({ kind: 'expense', amountCents: 2000, account: '家庭卡', category: '餐饮', idempotencyKey: 'l-2' })

    manager.useLedger({ name: '默认账本' })
    const accounts = manager.current().listAccounts().map((a) => a.name)
    assert.deepEqual(accounts, ['现金'])
    assert.equal(manager.current().summary({ month: localTodayIso().slice(0, 7) }).expense_cents, 1000)

    manager.useLedger({ name: '家庭账本' })
    assert.equal(manager.current().listAccounts().find((a) => a.name === '家庭卡').balance_cents, 498000)
    assert.equal(manager.activeId(), created.id)

    assert.throws(() => manager.createLedger({ name: '家庭账本' }), (e) => e.code === 'LEDGER_EXISTS')
    assert.throws(() => manager.useLedger({ name: '不存在账本' }), (e) => e.code === 'LEDGER_NOT_FOUND')
    assert.throws(() => manager.createLedger({ name: '' }), (e) => e.code === 'INVALID_PARAM')
  } finally {
    manager.close()
  }
  assert.throws(() => manager.listLedgers(), (e) => e.code === 'LEDGER_CLOSED')
})
