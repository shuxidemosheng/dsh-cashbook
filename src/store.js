/**
 * store.js —— 肥鱼钱包的本地账务内核（纯 Node 实现，与 DSH / Cordis 完全解耦）
 *
 * 为什么要把内核和插件入口拆开？
 * 1. 模型不能直接改数据库：模型只能调用我们注册的工具，工具再调用这里的方法。
 *    所有业务规则（金额必须为正、幂等防重、转账不计入收入支出）都收口在这里，只有一份真相。
 * 2. 方便测试：测试文件可以直接 new CashbookStore({ dbPath: ':memory:' }) 测几百次记账逻辑，
 *    不需要启动 DSH、不需要 API Key、不消耗任何模型 Token。
 *
 * 【账户净额（balance_cents）的统一正负号约定】
 * 所有账户共用同一条“净资产”公式：
 *     当前净资产 = 期初净额（initial_balance_cents） + 历史流入 − 历史流出
 *   - 资产账户（cash / bank / other）：净额就是你手里还剩的钱，正数代表有钱。
 *   - 信用账户（credit，信用卡 / 花呗等）：净额是“净资产”，负数的绝对值代表【你欠银行的钱】。
 *       例如刷卡消费 200 元（kind = expense）：钱流出了你的净资产 → 信用账户净额变成 -20000 分（欠 200 元）。
 *       用储蓄卡给信用卡还款 200 元（kind = transfer）：钱从储蓄卡流入信用账户 → 信用账户净额 +20000 分回到 0，
 *       欠款清零；储蓄卡净额 -20000 分减少 200 元。
 *
 * 【为什么“转账”（包括信用卡还款）不算支出也不算收入？】
 * 如果你刷信用卡吃饭花了 200 元，消费时已经记了一笔 expense = 200 元（餐饮）。
 * 月底你还信用卡 200 元，本质是把钱从左口袋（储蓄卡）挪到右口袋（信用卡）去结清那笔账。
 * 如果把还款再记成一笔 expense，这顿饭就会被统计成“花了 400 元”！
 * 所以：只有 kind = 'expense' 计入支出与预算，kind = 'income' 计入收入，kind = 'transfer' 只改账户余额、不进收支统计。
 */

import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  CashbookError,
  MAX_AMOUNT_CENTS,
  formatCents,
  localTodayIso,
  parseIsoDate,
  isValidMonth,
  shiftIsoDate,
  daysInMonth,
} from './money.js'

export const ACCOUNT_TYPES = ['cash', 'bank', 'credit', 'other']

/** 建表 DDL。STRICT 表强制列类型检查（防止字符串被塞进 INTEGER 列）。 */
const DDL = `
CREATE TABLE IF NOT EXISTS accounts (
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

CREATE TABLE IF NOT EXISTS transactions (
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

CREATE INDEX IF NOT EXISTS idx_tx_occurred_kind ON transactions(occurred_on, kind);
CREATE INDEX IF NOT EXISTS idx_tx_account ON transactions(account_id);

CREATE TABLE IF NOT EXISTS budgets (
  category TEXT NOT NULL,
  period TEXT NOT NULL DEFAULT 'monthly' CHECK (period = 'monthly'),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (category, period)
) STRICT;
`

/** 内部校验辅助：校验并取出非空短字符串。 */
function requireText(value, label, maxLength = 100) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CashbookError('INVALID_PARAM', `${label}不能为空`)
  }
  const text = value.trim()
  if (text.length > maxLength) {
    throw new CashbookError('INVALID_PARAM', `${label}过长（最多 ${maxLength} 个字符），当前 ${text.length} 个字符`)
  }
  return text
}

/** 校验可选整数（用于天数、额度等），允许 undefined / null 表示未设置。 */
function optionalInt(value, label, min, max) {
  if (value === undefined || value === null) return null
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new CashbookError('INVALID_PARAM', `${label}必须是 ${min}~${max} 之间的整数，收到 ${String(value)}`)
  }
  return value
}

/**
 * 合并流水发生额与账户余额的统一 SQL 片段。
 *
 * 技巧说明：SQLite 没有直接“每个账户自定义正负号”的内置聚合，我们用 UNION ALL 把三种业务动作
 * 展开成统一的 (账户 id, 带符号变动额 delta) 流水，再 GROUP BY 求 SUM：
 *   income   -> account_id      加 amount_cents（钱流入该账户）
 *   expense  -> account_id      减 amount_cents（钱从该账户流出）
 *   transfer -> to_account_id   加 amount_cents（转入方收钱）
 *   transfer -> from_account_id 减 amount_cents（转出方付钱）
 * 全程是整数加法，不存在浮点误差。
 */
const BALANCE_QUERY = `
WITH deltas AS (
  SELECT account_id AS id, amount_cents AS d FROM transactions WHERE kind = 'income'
  UNION ALL
  SELECT account_id AS id, -amount_cents AS d FROM transactions WHERE kind = 'expense'
  UNION ALL
  SELECT to_account_id AS id, amount_cents AS d FROM transactions WHERE kind = 'transfer' AND to_account_id IS NOT NULL
  UNION ALL
  SELECT from_account_id AS id, -amount_cents AS d FROM transactions WHERE kind = 'transfer' AND from_account_id IS NOT NULL
)
SELECT
  a.*,
  a.initial_balance_cents + COALESCE(SUM(d.d), 0) AS balance_cents
FROM accounts a
LEFT JOIN deltas d ON d.id = a.id
`

export class CashbookStore {
  #closed = false

  /**
   * @param {{ dbPath: string }} options dbPath 传 ':memory:' 表示内存库（测试用），传文件路径表示持久化账本
   */
  constructor({ dbPath }) {
    if (typeof dbPath !== 'string' || dbPath.trim() === '') {
      throw new CashbookError('INVALID_DB_PATH', 'dbPath 不能为空')
    }
    if (dbPath !== ':memory:') {
      // recursive: true 表示父目录不存在时自动逐级创建，已存在也不报错。
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    // journal_mode = WAL：读写并发更稳；foreign_keys = ON：SQLite 默认【关闭】外键约束，必须每个连接手动打开！
    // busy_timeout = 3000：遇到短暂写锁时最多等 3 秒再报“database is locked”，而不是立刻失败。
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;')
    this.db.exec(DDL)
  }

  /** 关闭数据库连接。设计成幂等：重复调用 close() 不会抛错（方便 Cordis 插件卸载时安全清理）。 */
  close() {
    if (!this.#closed) {
      this.db.close()
      this.#closed = true
    }
  }

  /**
   * 事务包装器：使用 BEGIN IMMEDIATE（立即获取写锁）。
   *
   * 为什么不用默认的 BEGIN（延迟事务）？
   * 默认 BEGIN 直到第一条写 SQL 才拿写锁：两个并发请求可能同时先读到“幂等键不存在”，然后都执行 INSERT，
   * 在锁竞争升级时还可能死锁报 SQLITE_BUSY。BEGIN IMMEDIATE 在一开始就拿写锁，把“查重 + 写入”变成原子操作。
   */
  #tx(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // 若连接已异常导致事务自动结束，忽略二次回滚报错，把原始错误抛出去。
      }
      throw err
    }
  }

  /** 把数据库账户行转成结构化对象（只含 JSON 安全值，绝不带 undefined 属性值）。 */
  #formatAccount(row) {
    const out = {
      id: row.id,
      name: row.name,
      type: row.type,
      archived: row.archived === 1,
      balance_cents: row.balance_cents,
      balance_yuan: formatCents(row.balance_cents),
    }
    if (row.credit_limit_cents !== null && row.credit_limit_cents !== undefined) {
      // 可用额度 = 信用额度 + 净额。因为信用账户净额是负数（如 -2000 分欠款），加上净额等于减去欠款。
      const available = row.credit_limit_cents + row.balance_cents
      out.credit_limit_cents = row.credit_limit_cents
      out.credit_limit_yuan = formatCents(row.credit_limit_cents)
      out.available_credit_cents = available
      out.available_credit_yuan = formatCents(available)
    }
    if (row.billing_day !== null && row.billing_day !== undefined) out.billing_day = row.billing_day
    if (row.due_day !== null && row.due_day !== undefined) out.due_day = row.due_day
    return out
  }

  /**
   * 列出账户及实时净资产余额。
   * @param {{ includeArchived?: boolean }} [options]
   */
  listAccounts({ includeArchived = false } = {}) {
    const sql = includeArchived
      ? `${BALANCE_QUERY} GROUP BY a.id ORDER BY a.archived ASC, a.name ASC`
      : `${BALANCE_QUERY} WHERE a.archived = 0 GROUP BY a.id ORDER BY a.name ASC`
    return this.db.prepare(sql).all().map((row) => this.#formatAccount(row))
  }

  /** 按账户名或 id 精确查找未归档账户；找不到时抛出带“现有账户名清单”的错误，方便模型自我纠正。 */
  #resolveActiveAccount(nameOrId, fieldLabel = '账户') {
    const text = requireText(nameOrId, fieldLabel, 40)
    const row = this.db.prepare(
      'SELECT * FROM accounts WHERE (name = ? OR id = ?) ORDER BY (name = ?) DESC LIMIT 1',
    ).get(text, text, text)
    if (!row) {
      const names = this.db.prepare('SELECT name FROM accounts WHERE archived = 0 ORDER BY name LIMIT 20').all()
        .map((r) => r.name)
      const hint = names.length > 0
        ? `当前可用账户有：${names.join('、')}。若用户想开新账户，请先调用 cashbook_manage_account 创建。`
        : '当前账本还没有任何账户，请先调用 cashbook_manage_account 创建账户后再记账。'
      throw new CashbookError('ACCOUNT_NOT_FOUND', `${fieldLabel}"${text}"不存在。${hint}`)
    }
    if (row.archived === 1) {
      throw new CashbookError('ACCOUNT_ARCHIVED', `${fieldLabel}"${row.name}"已归档，不能用于新交易。如需使用请先取消归档。`)
    }
    return row
  }

  /** 内部读取单个账户的最新净资产余额（供记账完成后立即回传最新余额）。 */
  #balanceOf(accountId) {
    const row = this.db.prepare(`${BALANCE_QUERY} WHERE a.id = ? GROUP BY a.id`).get(accountId)
    return row ? this.#formatAccount(row) : null
  }

  /**
   * 创建一个新账户。
   * @param {{
   *   name: string, type: string, initialBalanceCents?: number,
   *   creditLimitCents?: number|null, billingDay?: number|null, dueDay?: number|null
   * }} input
   */
  createAccount(input) {
    const name = requireText(input.name, '账户名', 40)
    const type = requireText(input.type, '账户类型', 20)
    if (!ACCOUNT_TYPES.includes(type)) {
      throw new CashbookError('INVALID_ACCOUNT_TYPE', `账户类型必须是 ${ACCOUNT_TYPES.join(' / ')} 之一，收到 "${type}"`)
    }
    const initialBalanceCents = input.initialBalanceCents ?? 0
    if (!Number.isInteger(initialBalanceCents) || Math.abs(initialBalanceCents) > MAX_AMOUNT_CENTS) {
      throw new CashbookError('INVALID_AMOUNT', '期初余额必须是整数分且在允许范围内')
    }
    if (type !== 'credit' && initialBalanceCents < 0) {
      throw new CashbookError('INVALID_AMOUNT', '非信用账户的期初余额不能为负数（若需冲正请创建后记账调整）')
    }
    const creditLimitCents = optionalInt(input.creditLimitCents, '信用额度（分）', 0, MAX_AMOUNT_CENTS)
    if (type !== 'credit' && creditLimitCents !== null) {
      throw new CashbookError('INVALID_PARAM', '只有信用账户（credit）可以设置信用额度 creditLimitCents')
    }
    const billingDay = optionalInt(input.billingDay, '账单日', 1, 31)
    const dueDay = optionalInt(input.dueDay, '还款日', 1, 31)
    if (type !== 'credit' && (billingDay !== null || dueDay !== null)) {
      throw new CashbookError('INVALID_PARAM', '只有信用账户（credit）支持设置账单日和还款日')
    }

    return this.#tx(() => {
      const existed = this.db.prepare('SELECT id, archived FROM accounts WHERE name = ?').get(name)
      if (existed) {
        throw new CashbookError('ACCOUNT_EXISTS', `账户名"${name}"已存在。若需修改资料请用 action="update"，请勿重复创建同名账户。`)
      }
      const id = randomUUID()
      this.db.prepare(`
        INSERT INTO accounts (id, name, type, initial_balance_cents, credit_limit_cents, billing_day, due_day, archived, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
      `).run(id, name, type, initialBalanceCents, creditLimitCents, billingDay, dueDay, new Date().toISOString())
      return this.#balanceOf(id)
    })
  }

  /**
   * 更新账户资料（名称、信用额度、账单日、还款日或归档状态）。
   * 注意：刻意【不允许修改期初余额】——期初余额是账本起算锚点，改它会破坏历史可审计性。
   */
  updateAccount(input) {
    const target = requireText(input.name, '账户名', 40)
    return this.#tx(() => {
      const row = this.db.prepare('SELECT * FROM accounts WHERE name = ? OR id = ? ORDER BY (name = ?) DESC LIMIT 1')
        .get(target, target, target)
      if (!row) throw new CashbookError('ACCOUNT_NOT_FOUND', `要修改的账户"${target}"不存在`)

      const nextName = input.newName !== undefined ? requireText(input.newName, '新账户名', 40) : row.name
      if (nextName !== row.name) {
        const dup = this.db.prepare('SELECT id FROM accounts WHERE name = ? AND id != ?').get(nextName, row.id)
        if (dup) throw new CashbookError('ACCOUNT_EXISTS', `账户名"${nextName}"已被其他账户占用`)
      }
      const creditLimitCents = input.creditLimitCents !== undefined
        ? optionalInt(input.creditLimitCents, '信用额度（分）', 0, MAX_AMOUNT_CENTS)
        : row.credit_limit_cents
      const billingDay = input.billingDay !== undefined
        ? optionalInt(input.billingDay, '账单日', 1, 31)
        : row.billing_day
      const dueDay = input.dueDay !== undefined
        ? optionalInt(input.dueDay, '还款日', 1, 31)
        : row.due_day
      const archived = input.archived !== undefined ? (input.archived ? 1 : 0) : row.archived

      this.db.prepare(`
        UPDATE accounts SET name = ?, credit_limit_cents = ?, billing_day = ?, due_day = ?, archived = ?
        WHERE id = ?
      `).run(nextName, creditLimitCents, billingDay, dueDay, archived, row.id)
      return this.#balanceOf(row.id)
    })
  }

  /**
   * 记一笔账（支出 / 收入 / 转账），内置幂等防重复。
   *
   * @param {{
   *   kind: 'expense'|'income'|'transfer',
   *   amountCents: number,
   *   idempotencyKey: string,
   *   account?: string, fromAccount?: string, toAccount?: string,
   *   category?: string, merchant?: string, note?: string, occurredOn?: string
   * }} input
   */
  recordTransaction(input) {
    const { kind } = input
    if (!['expense', 'income', 'transfer'].includes(kind)) {
      throw new CashbookError('INVALID_KIND', `交易类型 kind 必须是 expense / income / transfer，收到 "${String(kind)}"`)
    }
    const { amountCents } = input
    if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > MAX_AMOUNT_CENTS) {
      throw new CashbookError('INVALID_AMOUNT', `金额必须为正整数分（且不超过 ${MAX_AMOUNT_CENTS / 100} 元），收到 ${String(amountCents)}`)
    }
    const idempotencyKey = requireText(input.idempotencyKey, '幂等键 idempotencyKey', 128)
    const occurredOn = input.occurredOn !== undefined ? (parseIsoDate(input.occurredOn), input.occurredOn) : localTodayIso()
    const merchant = input.merchant !== undefined ? requireText(input.merchant, '商户名', 80) : null
    const note = input.note !== undefined ? requireText(input.note, '备注', 200) : null

    let category
    if (kind === 'transfer') {
      if (input.account !== undefined) {
        throw new CashbookError('INVALID_PARAM', 'kind 为 transfer 时请使用 fromAccount 和 toAccount 指定转出/转入账户，不要再传 account')
      }
      category = input.category !== undefined ? requireText(input.category, '分类', 30) : '转账'
    } else {
      if (input.fromAccount !== undefined || input.toAccount !== undefined) {
        throw new CashbookError('INVALID_PARAM', `kind 为 ${kind} 时只需传 account（资金所属账户），不需要 fromAccount / toAccount`)
      }
      if (input.account === undefined) {
        throw new CashbookError('INVALID_PARAM', `kind 为 ${kind} 时必须提供 account（账户名）`)
      }
      const defaultCategory = kind === 'expense' ? '未分类' : '其他收入'
      category = input.category !== undefined ? requireText(input.category, '分类', 30) : defaultCategory
    }

    return this.#tx(() => {
      // 第一步：在同一事务内先查幂等键。已存在说明这是同一次业务的重试，直接返回原结果，绝不重复入账。
      const existing = this.db.prepare('SELECT * FROM transactions WHERE idempotency_key = ?').get(idempotencyKey)
      if (existing) {
        return {
          transaction: this.#mapTx(existing),
          duplicated: true,
          // 如果同一个幂等键却传了不同的金额/类型，说明模型可能把两笔不同消费错用了同一个键，单独标记提醒！
          idempotencyMismatch: existing.amount_cents !== amountCents || existing.kind !== kind,
          balancesAfter: this.#involvedBalances(existing),
        }
      }

      // 第二步：解析账户（顺便校验账户存在且未归档）
      let accountId = null
      let fromAccountId = null
      let toAccountId = null
      if (kind === 'transfer') {
        const from = this.#resolveActiveAccount(input.fromAccount, '转出')
        const to = this.#resolveActiveAccount(input.toAccount, '转入')
        if (from.id === to.id) {
          throw new CashbookError('INVALID_PARAM', `转出账户和转入账户不能是同一个（都是"${from.name}"）`)
        }
        fromAccountId = from.id
        toAccountId = to.id
      } else {
        const account = this.#resolveActiveAccount(input.account, '记账')
        accountId = account.id
      }

      // 第三步：写入交易记录
      const id = randomUUID()
      this.db.prepare(`
        INSERT INTO transactions
          (id, idempotency_key, kind, amount_cents, account_id, from_account_id, to_account_id, category, merchant, note, occurred_on, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, idempotencyKey, kind, amountCents, accountId, fromAccountId, toAccountId,
        category, merchant, note, occurredOn, new Date().toISOString(),
      )
      const inserted = this.db.prepare('SELECT * FROM transactions WHERE id = ?').get(id)
      return {
        transaction: this.#mapTx(inserted),
        duplicated: false,
        idempotencyMismatch: false,
        balancesAfter: this.#involvedBalances(inserted),
      }
    })
  }

  /** 把交易行里的账户 id 转成账户名并格式化金额，模型读起来不用再做 id 查询。 */
  #mapTx(row) {
    const nameStmt = this.db.prepare('SELECT name FROM accounts WHERE id = ?')
    const nameOf = (id) => (id ? (nameStmt.get(id)?.name ?? id) : '')
    const out = {
      id: row.id,
      kind: row.kind,
      amount_cents: row.amount_cents,
      amount_yuan: formatCents(row.amount_cents),
      category: row.category,
      occurred_on: row.occurred_on,
      merchant: row.merchant ?? '',
      note: row.note ?? '',
    }
    if (row.kind === 'transfer') {
      out.from_account = nameOf(row.from_account_id)
      out.to_account = nameOf(row.to_account_id)
    } else {
      out.account = nameOf(row.account_id)
    }
    return out
  }

  /** 计算一笔交易涉及账户的最新余额列表（供记账返回结果附带“剩余多少”）。 */
  #involvedBalances(row) {
    const ids = row.kind === 'transfer' ? [row.from_account_id, row.to_account_id] : [row.account_id]
    return ids.map((id) => this.#balanceOf(id)).filter(Boolean)
  }

  /**
   * 按月聚合查询收支与预算执行（只返回聚合数字，不返回商户明细，省 Token 且保护隐私）。
   * @param {{ month: string }} options month 格式 YYYY-MM
   */
  summary({ month }) {
    if (!isValidMonth(month)) {
      throw new CashbookError('INVALID_MONTH', `月份 month 格式必须是 YYYY-MM（如 "2026-12"），收到 "${String(month)}"`)
    }
    const y = Number(month.slice(0, 4))
    const m = Number(month.slice(5, 7))
    const start = `${month}-01`
    // 半开区间 [start, nextMonthStart)：包含本月 1 号，不包含下月 1 号。相比 BETWEEN 不会漏掉或重复跨月边界。
    const nextStart = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`

    const totals = this.db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN kind = 'income' THEN amount_cents ELSE 0 END), 0) AS income_cents,
        COALESCE(SUM(CASE WHEN kind = 'expense' THEN amount_cents ELSE 0 END), 0) AS expense_cents,
        SUM(CASE WHEN kind = 'expense' THEN 1 ELSE 0 END) AS expense_count,
        SUM(CASE WHEN kind = 'income' THEN 1 ELSE 0 END) AS income_count
      FROM transactions
      WHERE occurred_on >= ? AND occurred_on < ?
    `).get(start, nextStart)

    const incomeCents = totals.income_cents ?? 0
    const expenseCents = totals.expense_cents ?? 0

    // 支出分类排行：最多保留前 20 类，超出的合并为一行，防止模型乱建 100 个分类撑爆上下文。
    const rawCats = this.db.prepare(`
      SELECT category, SUM(amount_cents) AS total_cents, COUNT(*) AS cnt
      FROM transactions
      WHERE occurred_on >= ? AND occurred_on < ? AND kind = 'expense'
      GROUP BY category
      ORDER BY total_cents DESC, category ASC
    `).all(start, nextStart)
    const expenseByCategory = new Map(rawCats.map((r) => [r.category, r.total_cents]))
    const categories = rawCats.slice(0, 20).map((r) => ({
      category: r.category,
      expense_cents: r.total_cents,
      expense_yuan: formatCents(r.total_cents),
      count: r.cnt,
    }))
    if (rawCats.length > 20) {
      const rest = rawCats.slice(20)
      const restCents = rest.reduce((acc, r) => acc + r.total_cents, 0)
      categories.push({
        category: `其余 ${rest.length} 个分类合计`,
        expense_cents: restCents,
        expense_yuan: formatCents(restCents),
        count: rest.reduce((acc, r) => acc + r.cnt, 0),
      })
    }

    // 预算核对：'*' 代表“当月全部支出总预算”，其余 category 按分类名匹配支出。
    const budgetRows = this.db.prepare('SELECT category, amount_cents FROM budgets ORDER BY category').all()
    const budgets = budgetRows.map((b) => {
      const spentCents = b.category === '*' ? expenseCents : (expenseByCategory.get(b.category) ?? 0)
      const remainingCents = b.amount_cents - spentCents
      // 百分比仅用于展示比例，不是金额存储；分母保底 1 避免除零（amount_cents 本身有 >0 约束）。
      const usedPercent = Math.round((spentCents / b.amount_cents) * 1000) / 10
      return {
        category: b.category,
        budget_cents: b.amount_cents,
        budget_yuan: formatCents(b.amount_cents),
        spent_cents: spentCents,
        spent_yuan: formatCents(spentCents),
        remaining_cents: remainingCents,
        remaining_yuan: formatCents(remainingCents),
        used_percent: usedPercent,
        over_budget: remainingCents < 0,
      }
    })

    return {
      month,
      income_cents: incomeCents,
      income_yuan: formatCents(incomeCents),
      expense_cents: expenseCents,
      expense_yuan: formatCents(expenseCents),
      net_cents: incomeCents - expenseCents,
      net_yuan: formatCents(incomeCents - expenseCents),
      expense_count: totals.expense_count ?? 0,
      income_count: totals.income_count ?? 0,
      categories,
      budgets,
    }
  }

  /** 查询最近 N 笔流水明细（硬上限 50 条，防止一次性拉爆上下文）。 */
  recent({ limit = 10 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new CashbookError('INVALID_LIMIT', `limit 必须是 1~50 之间的整数，收到 ${String(limit)}`)
    }
    // 同一天有多笔时用自增 rowid 倒序作次序保证，先记的最新显示，结果稳定可重现。
    const rows = this.db.prepare('SELECT * FROM transactions ORDER BY occurred_on DESC, rowid DESC LIMIT ?').all(limit)
    return { count: rows.length, items: rows.map((r) => this.#mapTx(r)) }
  }

  /** 设置（新增或覆盖）某分类的月度支出预算。 */
  setBudget({ category, amountCents }) {
    const cat = requireText(category, '预算分类', 30)
    if (cat === '转账') {
      throw new CashbookError('INVALID_BUDGET_CATEGORY', '转账（含信用卡还款）不计入支出，因此不能对"转账"设置支出预算')
    }
    if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > MAX_AMOUNT_CENTS) {
      throw new CashbookError('INVALID_AMOUNT', `预算金额必须为正整数分，收到 ${String(amountCents)}`)
    }
    this.db.prepare(`
      INSERT INTO budgets (category, period, amount_cents, updated_at)
      VALUES (?, 'monthly', ?, ?)
      ON CONFLICT(category, period) DO UPDATE SET amount_cents = excluded.amount_cents, updated_at = excluded.updated_at
    `).run(cat, amountCents, new Date().toISOString())
    return { category: cat, period: 'monthly', amount_cents: amountCents, amount_yuan: formatCents(amountCents) }
  }

  /** 列出全部月度预算（不写库）。 */
  listBudgets() {
    return this.db.prepare('SELECT category, amount_cents FROM budgets ORDER BY category').all()
      .map((b) => ({ category: b.category, amount_cents: b.amount_cents, amount_yuan: formatCents(b.amount_cents) }))
  }

  /**
   * 查询未来 N 天内的信用卡账单日 / 还款日。
   * 全部使用本地纯日历计算（Date.UTC 位移），时区安全，日期按月天数收敛（如 31 号遇 2 月变月末）。
   * @param {{ days?: number, fromDateIso?: string }} options fromDateIso 主要供单元测试注入固定“今天”
   */
  upcomingBills({ days = 14, fromDateIso } = {}) {
    if (!Number.isInteger(days) || days < 1 || days > 90) {
      throw new CashbookError('INVALID_DAYS', `days 必须是 1~90 之间的整数，收到 ${String(days)}`)
    }
    const today = fromDateIso !== undefined ? (parseIsoDate(fromDateIso), fromDateIso) : localTodayIso()
    const creditAccounts = this.listAccounts().filter((a) => a.type === 'credit')
    const events = []
    for (let offset = 0; offset <= days; offset += 1) {
      const iso = shiftIsoDate(today, offset)
      const y = Number(iso.slice(0, 4))
      const m = Number(iso.slice(5, 7))
      const d = Number(iso.slice(8, 10))
      for (const acc of creditAccounts) {
        const debtCents = acc.balance_cents < 0 ? -acc.balance_cents : 0
        const base = {
          account: acc.name,
          date: iso,
          days_left: offset,
          debt_cents: debtCents,
          debt_yuan: formatCents(debtCents),
        }
        if (acc.billing_day !== undefined && Math.min(acc.billing_day, daysInMonth(y, m)) === d) {
          events.push({ ...base, event_type: 'billing', label: '账单日' })
        }
        if (acc.due_day !== undefined && Math.min(acc.due_day, daysInMonth(y, m)) === d) {
          events.push({ ...base, event_type: 'due', label: '还款日' })
        }
      }
    }
    return { from: today, days, count: events.length, events }
  }

  /**
   * 使用 SQLite 原生 VACUUM INTO 生成一份一致性备份文件。
   *
   * 为什么不能只复制 .sqlite 文件？
   * 数据库默认处于 WAL（Write-Ahead Logging）模式，最近写入的数据可能还在旁边的 .sqlite-wal 日志文件里，
   * 尚未合并进主文件。只复制主文件会丢掉最近的交易。VACUUM INTO 由 SQLite 引擎在事务快照内导出完整新库，
   * 不会丢数据。并且若目标文件已存在，直接报错拒绝覆盖，保护已有备份不被误毁。
   */
  backup({ destPath }) {
    if (typeof destPath !== 'string' || destPath.trim() === '') {
      throw new CashbookError('INVALID_BACKUP_PATH', '备份目标路径 destPath 不能为空')
    }
    const target = destPath.trim()
    if (existsSync(target)) {
      throw new CashbookError('BACKUP_EXISTS', `备份文件已存在，为避免覆盖旧备份已中止：${target}`)
    }
    mkdirSync(dirname(target), { recursive: true })
    // SQL 字符串字面量转义：把单引号 ' 替换成两个单引号 ''，这是 SQL 标准转义方式。
    const escaped = target.replace(/'/g, "''")
    this.db.exec(`VACUUM INTO '${escaped}'`)
    return { dest_path: target, ok: true }
  }
}
