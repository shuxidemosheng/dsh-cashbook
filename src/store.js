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
 *
 * 【v0.3.0 新增的三条口径】
 * 1. 作废不删除：记错的交易可以“作废”（voided_at 记录时间、void_reason 记录原因），而不是物理删除。
 *    所有余额、统计、查询都自动排除已作废记录；需要时可以“恢复”。这样账本永远保留完整的审计痕迹。
 * 2. 余额校准不是收入/支出：对账时为了让账本对上现实余额而生成的“调整交易”标记 source = 'reconcile'，
 *    它会影响账户余额，但【不计入】收入、支出和预算统计——否则会被误认为是真实消费或收入。
 * 3. 定期规则生成的交易标记 source = 'recurring'，它们是用户预先批准过的“长期指令”（如每月房租），
 *    属于真实收支，正常计入统计；生成时使用固定幂等键（recurring:<规则id>:<年月>），重复执行不会重复入账。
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
export const TX_KINDS = ['expense', 'income', 'transfer']
export const TX_SOURCES = ['manual', 'reconcile', 'recurring', 'import']

/** 内置分类（第一版常用集合）。aliases 用于把口语化说法归并到标准分类，避免报表碎片化。 */
export const BUILTIN_CATEGORIES = [
  { name: '餐饮', kind: 'expense', aliases: ['吃', '吃饭', '早饭', '午饭', '晚饭', '夜宵', '外卖', '食物', '饮品', '奶茶', '咖啡'] },
  { name: '交通', kind: 'expense', aliases: ['打车', '地铁', '公交', '出租车', '网约车', '高铁', '火车票', '机票', '油费', '停车'] },
  { name: '购物', kind: 'expense', aliases: ['日用品', '衣服', '鞋', '网购', '淘宝', '京东', '拼多多', '超市'] },
  { name: '居住', kind: 'expense', aliases: ['房租', '水电', '水电费', '物业', '燃气', '电费', '水费', '房贷'] },
  { name: '通讯', kind: 'expense', aliases: ['话费', '手机费', '流量', '宽带', '网费'] },
  { name: '娱乐', kind: 'expense', aliases: ['游戏', '电影', '会员', '视频会员', '旅游', '演出', 'KTV'] },
  { name: '医疗', kind: 'expense', aliases: ['药', '药费', '看病', '医院', '挂号', '体检'] },
  { name: '教育', kind: 'expense', aliases: ['学费', '书', '书本', '课程', '培训', '考试', '考研', '资料'] },
  { name: '人情', kind: 'expense', aliases: ['红包', '礼物', '请客', '份子钱', '送礼'] },
  { name: '宠物', kind: 'expense', aliases: ['猫粮', '狗粮', '猫砂', '宠物用品'] },
  { name: '旅行', kind: 'expense', aliases: ['旅游', '住宿', '酒店', '门票', '出行'] },
  { name: '其他', kind: 'expense', aliases: [] },
  { name: '工资', kind: 'income', aliases: ['薪水', '月薪', '薪资', '兼职收入'] },
  { name: '奖金', kind: 'income', aliases: ['年终奖', '绩效', '补贴', '津贴'] },
  { name: '报销', kind: 'income', aliases: ['差旅报销', '退款报销'] },
  { name: '理财收益', kind: 'income', aliases: ['利息', '基金收益', '股票分红', '分红'] },
  { name: '红包', kind: 'income', aliases: ['压岁钱', '红包收入'] },
  { name: '其他收入', kind: 'income', aliases: [] },
]

/**
 * 内置“商户关键词 → 分类”规则（账单导入时兜底归类用，优先级低于用户学习出的 merchant_rules）。
 * 关键词匹配是“包含即命中”，规则按 kind 分组；列表保持精简，避免误伤（如“美团优选”会被归到餐饮，
 * 用户改一次分类后 learned 规则会覆盖它）。
 */
export const BUILTIN_MERCHANT_KEYWORDS = [
  { kind: 'expense', keyword: '美团', category: '餐饮' },
  { kind: 'expense', keyword: '饿了么', category: '餐饮' },
  { kind: 'expense', keyword: '星巴克', category: '餐饮' },
  { kind: 'expense', keyword: '瑞幸', category: '餐饮' },
  { kind: 'expense', keyword: '肯德基', category: '餐饮' },
  { kind: 'expense', keyword: '麦当劳', category: '餐饮' },
  { kind: 'expense', keyword: '海底捞', category: '餐饮' },
  { kind: 'expense', keyword: '奶茶', category: '餐饮' },
  { kind: 'expense', keyword: '咖啡', category: '餐饮' },
  { kind: 'expense', keyword: '餐厅', category: '餐饮' },
  { kind: 'expense', keyword: '饭店', category: '餐饮' },
  { kind: 'expense', keyword: '面馆', category: '餐饮' },
  { kind: 'expense', keyword: '滴滴', category: '交通' },
  { kind: 'expense', keyword: '高德', category: '交通' },
  { kind: 'expense', keyword: '曹操出行', category: '交通' },
  { kind: 'expense', keyword: '地铁', category: '交通' },
  { kind: 'expense', keyword: '公交', category: '交通' },
  { kind: 'expense', keyword: '12306', category: '交通' },
  { kind: 'expense', keyword: '航空', category: '交通' },
  { kind: 'expense', keyword: '加油', category: '交通' },
  { kind: 'expense', keyword: '中石化', category: '交通' },
  { kind: 'expense', keyword: '中石油', category: '交通' },
  { kind: 'expense', keyword: '停车', category: '交通' },
  { kind: 'expense', keyword: '高速', category: '交通' },
  { kind: 'expense', keyword: '淘宝', category: '购物' },
  { kind: 'expense', keyword: '天猫', category: '购物' },
  { kind: 'expense', keyword: '京东', category: '购物' },
  { kind: 'expense', keyword: '拼多多', category: '购物' },
  { kind: 'expense', keyword: '唯品会', category: '购物' },
  { kind: 'expense', keyword: '盒马', category: '购物' },
  { kind: 'expense', keyword: '永辉', category: '购物' },
  { kind: 'expense', keyword: '沃尔玛', category: '购物' },
  { kind: 'expense', keyword: '山姆', category: '购物' },
  { kind: 'expense', keyword: '超市', category: '购物' },
  { kind: 'expense', keyword: '房租', category: '居住' },
  { kind: 'expense', keyword: '物业', category: '居住' },
  { kind: 'expense', keyword: '国家电网', category: '居住' },
  { kind: 'expense', keyword: '燃气', category: '居住' },
  { kind: 'expense', keyword: '自来水', category: '居住' },
  { kind: 'expense', keyword: '中国移动', category: '通讯' },
  { kind: 'expense', keyword: '中国联通', category: '通讯' },
  { kind: 'expense', keyword: '中国电信', category: '通讯' },
  { kind: 'expense', keyword: '话费', category: '通讯' },
  { kind: 'expense', keyword: '腾讯视频', category: '娱乐' },
  { kind: 'expense', keyword: '爱奇艺', category: '娱乐' },
  { kind: 'expense', keyword: '优酷', category: '娱乐' },
  { kind: 'expense', keyword: '哔哩哔哩', category: '娱乐' },
  { kind: 'expense', keyword: '网易云音乐', category: '娱乐' },
  { kind: 'expense', keyword: 'QQ音乐', category: '娱乐' },
  { kind: 'expense', keyword: 'Steam', category: '娱乐' },
  { kind: 'expense', keyword: '电影', category: '娱乐' },
  { kind: 'expense', keyword: '猫眼', category: '娱乐' },
  { kind: 'expense', keyword: '淘票票', category: '娱乐' },
  { kind: 'expense', keyword: '医院', category: '医疗' },
  { kind: 'expense', keyword: '药房', category: '医疗' },
  { kind: 'expense', keyword: '药店', category: '医疗' },
  { kind: 'expense', keyword: '诊所', category: '医疗' },
  { kind: 'expense', keyword: '体检', category: '医疗' },
  { kind: 'expense', keyword: '书店', category: '教育' },
  { kind: 'expense', keyword: '当当', category: '教育' },
  { kind: 'expense', keyword: '学而思', category: '教育' },
  { kind: 'expense', keyword: '得到', category: '教育' },
  { kind: 'expense', keyword: '携程', category: '旅行' },
  { kind: 'expense', keyword: '去哪儿', category: '旅行' },
  { kind: 'expense', keyword: '飞猪', category: '旅行' },
  { kind: 'expense', keyword: '同程', category: '旅行' },
  { kind: 'expense', keyword: '华住', category: '旅行' },
  { kind: 'expense', keyword: '如家', category: '旅行' },
  { kind: 'expense', keyword: '汉庭', category: '旅行' },
  { kind: 'expense', keyword: '亚朵', category: '旅行' },
  { kind: 'expense', keyword: '宠物', category: '宠物' },
  { kind: 'expense', keyword: '猫粮', category: '宠物' },
  { kind: 'expense', keyword: '狗粮', category: '宠物' },
  { kind: 'income', keyword: '工资', category: '工资' },
  { kind: 'income', keyword: '薪资', category: '工资' },
  { kind: 'income', keyword: '奖金', category: '奖金' },
  { kind: 'income', keyword: '利息', category: '理财收益' },
  { kind: 'income', keyword: '退款', category: '其他收入' },
]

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
  created_at TEXT NOT NULL,
  voided_at TEXT,
  void_reason TEXT,
  updated_at TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  external_id TEXT,
  import_batch_id TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_tx_occurred_kind ON transactions(occurred_on, kind);
CREATE INDEX IF NOT EXISTS idx_tx_account ON transactions(account_id);
-- 注意：idx_tx_voided 索引依赖 v0.3.0 新增的 voided_at 列，不能写在这里！
-- 旧账本打开时上面的 CREATE TABLE IF NOT EXISTS 不会改动已存在的表，此时 voided_at 列还不存在，
-- 在这里建索引会直接报 “no such column: voided_at”。它由 #migrate() 在补列之后创建。

CREATE TABLE IF NOT EXISTS budgets (
  category TEXT NOT NULL,
  period TEXT NOT NULL DEFAULT 'monthly' CHECK (period = 'monthly'),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (category, period)
) STRICT;

CREATE TABLE IF NOT EXISTS categories (
  name TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('expense', 'income')),
  aliases TEXT NOT NULL DEFAULT '[]',
  is_builtin INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE IF NOT EXISTS recurring_rules (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('expense', 'income', 'transfer')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  account_id TEXT REFERENCES accounts(id),
  from_account_id TEXT REFERENCES accounts(id),
  to_account_id TEXT REFERENCES accounts(id),
  category TEXT NOT NULL DEFAULT '',
  merchant TEXT,
  note TEXT,
  day_of_month INTEGER NOT NULL CHECK (day_of_month BETWEEN 1 AND 28),
  start_month TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  last_generated_month TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- 账单导入（v0.4.0）：批次表记录每次导入的元信息与统计，暂存表存放“待确认”的解析结果。
-- 设计要点：preview 只写这两张表，绝不写 transactions；commit 才在同一事务里把暂存行转成正式交易；
-- rollback 按批次整批作废（保留审计痕迹）。原始账单文件不落盘，只存 SHA-256 指纹。
CREATE TABLE IF NOT EXISTS import_batches (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  file_name TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT '',
  encoding TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('staged', 'committed', 'rolled_back')),
  total_rows INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  ignored_rows INTEGER NOT NULL DEFAULT 0,
  imported_count INTEGER NOT NULL DEFAULT 0,
  date_min TEXT,
  date_max TEXT,
  income_cents INTEGER NOT NULL DEFAULT 0,
  expense_cents INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  committed_at TEXT,
  rolled_back_at TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS import_staging (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id TEXT NOT NULL REFERENCES import_batches(id),
  row_no INTEGER NOT NULL,
  occurred_on TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('expense', 'income')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  merchant TEXT,
  note TEXT,
  external_id TEXT,
  payment_method TEXT,
  category_hint TEXT,
  dedupe_status TEXT NOT NULL DEFAULT 'new' CHECK (dedupe_status IN ('new', 'duplicate_external', 'possible_duplicate')),
  import_status TEXT NOT NULL DEFAULT 'pending' CHECK (import_status IN ('pending', 'imported', 'skipped')),
  tx_id TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS idx_import_staging_batch ON import_staging(batch_id);

-- 商户→分类 规则：用户在修改交易分类时自动学习（source='learned'），导入时优先按规则归类。
CREATE TABLE IF NOT EXISTS merchant_rules (
  pattern TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'learned',
  updated_at TEXT NOT NULL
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

/** 把 'YYYY-MM' 月份字符串加 n 个月，返回同样格式（n 可为负）。 */
function addMonths(month, n) {
  const y = Number(month.slice(0, 4))
  const m = Number(month.slice(5, 7)) - 1 + n
  const d = new Date(Date.UTC(y, m, 1))
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

/** 比较 'YYYY-MM' 字符串：a<b 返回负数，相等 0，a>b 正数（定宽格式可直接字典序比较）。 */
function cmpMonth(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

/** 把 LIKE 关键词里的 % 和 _ 转义成字面量（配合 ESCAPE '\\'）。 */
function escapeLike(text) {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`)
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
 * 已作废（voided_at 非空）的交易不参与余额计算。全程是整数加法，不存在浮点误差。
 */
const ACTIVE = 'voided_at IS NULL'
const BALANCE_QUERY = `
WITH deltas AS (
  SELECT account_id AS id, amount_cents AS d FROM transactions WHERE kind = 'income' AND ${ACTIVE}
  UNION ALL
  SELECT account_id AS id, -amount_cents AS d FROM transactions WHERE kind = 'expense' AND ${ACTIVE}
  UNION ALL
  SELECT to_account_id AS id, amount_cents AS d FROM transactions WHERE kind = 'transfer' AND to_account_id IS NOT NULL AND ${ACTIVE}
  UNION ALL
  SELECT from_account_id AS id, -amount_cents AS d FROM transactions WHERE kind = 'transfer' AND from_account_id IS NOT NULL AND ${ACTIVE}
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
    this.#migrate()
  }

  /**
   * 幂等迁移：让 v0.1/v0.2 创建的旧账本无损升级到新结构。
   * SQLite 的 ALTER TABLE ... ADD COLUMN 不能重复执行（会报错），所以先用 PRAGMA table_info 查现有列，缺哪列补哪列。
   * 新建的数据库已经在 DDL 里带了这些列，这里会直接跳过——因此这段代码对新库旧库都安全。
   */
  #migrate() {
    const cols = new Set(this.db.prepare('PRAGMA table_info(transactions)').all().map((c) => c.name))
    const addCol = (name, decl) => {
      if (!cols.has(name)) this.db.exec(`ALTER TABLE transactions ADD COLUMN ${name} ${decl}`)
    }
    addCol('voided_at', 'TEXT')
    addCol('void_reason', 'TEXT')
    addCol('updated_at', 'TEXT')
    addCol("source", "TEXT NOT NULL DEFAULT 'manual'")
    // v0.4.0 账单导入：外部单号（微信交易单号 / 支付宝交易号 / 银行流水号）与所属批次。
    addCol('external_id', 'TEXT')
    addCol('import_batch_id', 'TEXT')
    // 依赖 voided_at 列的索引必须在补列之后创建（新库旧库此时都已有该列）。
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_tx_voided ON transactions(voided_at)')
    // 外部单号唯一索引（部分索引：只约束已填 external_id 的行）——同一笔账单无论重复导入多少次都只入账一次。
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_external ON transactions(source, external_id) WHERE external_id IS NOT NULL')
    // 内置分类只补缺失项（INSERT OR IGNORE），用户自定义的分类与别名不会被覆盖。
    const ins = this.db.prepare(
      'INSERT OR IGNORE INTO categories (name, kind, aliases, is_builtin, sort_order) VALUES (?, ?, ?, 1, ?)',
    )
    BUILTIN_CATEGORIES.forEach((c, i) => ins.run(c.name, c.kind, JSON.stringify(c.aliases || []), i))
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

  // ---------- 账户 ----------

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

  // ---------- 分类 ----------

  /**
   * 把用户/模型给出的分类名归并到标准分类：先精确匹配分类名，再匹配别名，都不中则原样保留。
   * 这样“吃饭”“午饭”“外卖”都会归到“餐饮”，月度报表不会碎成一堆近义分类。
   */
  normalizeCategory(kind, input) {
    const text = requireText(input, '分类', 30)
    const rows = this.db.prepare('SELECT name, kind, aliases FROM categories').all()
    const lower = text.toLowerCase()
    for (const r of rows) {
      if (r.name === text) return r.name
    }
    for (const r of rows) {
      if (r.kind !== kind) continue
      const aliases = JSON.parse(r.aliases || '[]')
      if (aliases.some((a) => String(a).toLowerCase() === lower)) return r.name
    }
    return text
  }

  /** 列出全部分类（含别名）。 */
  listCategories() {
    return this.db.prepare('SELECT name, kind, aliases, is_builtin FROM categories ORDER BY kind, sort_order, name').all()
      .map((r) => ({ name: r.name, kind: r.kind, aliases: JSON.parse(r.aliases || '[]'), builtin: r.is_builtin === 1 }))
  }

  /** 新增自定义分类（或给已有分类追加别名）。 */
  addCategory({ name, kind, aliases = [] }) {
    const cat = requireText(name, '分类名', 30)
    if (!['expense', 'income'].includes(kind)) {
      throw new CashbookError('INVALID_PARAM', '分类类型 kind 必须是 expense（支出）或 income（收入）')
    }
    const list = (Array.isArray(aliases) ? aliases : [aliases]).map((a) => requireText(a, '别名', 30)).slice(0, 20)
    this.db.prepare(`
      INSERT INTO categories (name, kind, aliases, is_builtin, sort_order) VALUES (?, ?, ?, 0, 999)
      ON CONFLICT(name) DO UPDATE SET aliases = excluded.aliases
    `).run(cat, kind, JSON.stringify(list))
    return { name: cat, kind, aliases: list }
  }

  /** 给已有分类追加一个别名（已存在则不重复）。 */
  addCategoryAlias({ name, alias }) {
    const cat = requireText(name, '分类名', 30)
    const al = requireText(alias, '别名', 30)
    const row = this.db.prepare('SELECT * FROM categories WHERE name = ?').get(cat)
    if (!row) throw new CashbookError('CATEGORY_NOT_FOUND', `分类"${cat}"不存在，请先创建或改用现有分类`)
    const aliases = JSON.parse(row.aliases || '[]')
    if (!aliases.some((a) => String(a).toLowerCase() === al.toLowerCase())) aliases.push(al)
    this.db.prepare('UPDATE categories SET aliases = ? WHERE name = ?').run(JSON.stringify(aliases), cat)
    return { name: cat, aliases }
  }

  // ---------- 交易 ----------

  /**
   * 记一笔账（支出 / 收入 / 转账），内置幂等防重复。
   *
   * @param {{
   *   kind: 'expense'|'income'|'transfer',
   *   amountCents: number,
   *   idempotencyKey: string,
   *   account?: string, fromAccount?: string, toAccount?: string,
   *   category?: string, merchant?: string, note?: string, occurredOn?: string,
   *   source?: 'manual'|'reconcile'|'recurring'
   * }} input
   */
  recordTransaction(input) {
    const { kind } = input
    if (!TX_KINDS.includes(kind)) {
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
    const source = input.source ?? 'manual'
    if (!TX_SOURCES.includes(source)) {
      throw new CashbookError('INVALID_PARAM', `交易来源 source 必须是 ${TX_SOURCES.join(' / ')}，收到 "${String(source)}"`)
    }

    let category
    if (kind === 'transfer') {
      if (input.account !== undefined) {
        throw new CashbookError('INVALID_PARAM', 'kind 为 transfer 时请使用 fromAccount 和 toAccount 指定转出/转入账户，不要再传 account')
      }
      category = input.category !== undefined ? this.normalizeCategory('expense', input.category) : '转账'
    } else {
      if (input.fromAccount !== undefined || input.toAccount !== undefined) {
        throw new CashbookError('INVALID_PARAM', `kind 为 ${kind} 时只需传 account（资金所属账户），不需要 fromAccount / toAccount`)
      }
      if (input.account === undefined) {
        throw new CashbookError('INVALID_PARAM', `kind 为 ${kind} 时必须提供 account（账户名）`)
      }
      const defaultCategory = kind === 'expense' ? '未分类' : '其他收入'
      // 用户给了分类就做别名归并；没给就使用默认值（“未分类”不参与归并）。
      category = input.category !== undefined ? this.normalizeCategory(kind, input.category) : defaultCategory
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
          (id, idempotency_key, kind, amount_cents, account_id, from_account_id, to_account_id, category, merchant, note, occurred_on, created_at, source)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, idempotencyKey, kind, amountCents, accountId, fromAccountId, toAccountId,
        category, merchant, note, occurredOn, new Date().toISOString(), source,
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

  /** 按 id 或幂等键查找交易（内部使用）。 */
  #findTx(idOrKey) {
    const text = requireText(idOrKey, '交易 id', 128)
    return this.db.prepare('SELECT * FROM transactions WHERE id = ? OR idempotency_key = ? ORDER BY (id = ?) DESC LIMIT 1')
      .get(text, text, text)
  }

  /**
   * 修改一笔未作废交易（不允许改类型 kind；改账户时按类型校验字段）。
   * @param {{ id: string, patch: object }} input
   */
  updateTransaction({ id, patch = {} }) {
    return this.#tx(() => {
      const row = this.#findTx(id)
      if (!row) throw new CashbookError('TX_NOT_FOUND', `找不到要修改的交易"${String(id)}"`)
      if (row.voided_at) throw new CashbookError('TX_VOIDED', '该交易已被作废，不能编辑；如需修改请先恢复（action="restore"）')

      const amountCents = patch.amountCents !== undefined ? patch.amountCents : row.amount_cents
      if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > MAX_AMOUNT_CENTS) {
        throw new CashbookError('INVALID_AMOUNT', `金额必须为正整数分，收到 ${String(amountCents)}`)
      }
      const occurredOn = patch.occurredOn !== undefined ? (parseIsoDate(patch.occurredOn), patch.occurredOn) : row.occurred_on
      const merchant = patch.merchant !== undefined ? requireText(patch.merchant, '商户名', 80) : row.merchant
      const note = patch.note !== undefined ? requireText(patch.note, '备注', 200) : row.note
      const category = patch.category !== undefined
        ? this.normalizeCategory(row.kind === 'income' ? 'income' : 'expense', patch.category)
        : row.category

      let accountId = row.account_id
      let fromAccountId = row.from_account_id
      let toAccountId = row.to_account_id
      if (row.kind === 'transfer') {
        if (patch.account !== undefined) {
          throw new CashbookError('INVALID_PARAM', '转账交易请使用 fromAccount / toAccount 修改账户，不要传 account')
        }
        fromAccountId = patch.fromAccount !== undefined ? this.#resolveActiveAccount(patch.fromAccount, '转出').id : fromAccountId
        toAccountId = patch.toAccount !== undefined ? this.#resolveActiveAccount(patch.toAccount, '转入').id : toAccountId
        if (fromAccountId === toAccountId) throw new CashbookError('INVALID_PARAM', '转出账户和转入账户不能是同一个')
      } else {
        if (patch.fromAccount !== undefined || patch.toAccount !== undefined) {
          throw new CashbookError('INVALID_PARAM', '非转账交易请使用 account 修改账户')
        }
        accountId = patch.account !== undefined ? this.#resolveActiveAccount(patch.account, '记账').id : accountId
      }

      this.db.prepare(`
        UPDATE transactions SET amount_cents = ?, category = ?, merchant = ?, note = ?, occurred_on = ?,
          account_id = ?, from_account_id = ?, to_account_id = ?, updated_at = ?
        WHERE id = ?
      `).run(amountCents, category, merchant, note, occurredOn, accountId, fromAccountId, toAccountId, new Date().toISOString(), row.id)
      // 分类学习：用户明确修改了分类、且交易带商户名（非转账）时，记住“商户 → 分类”规则。
      // 账单导入时优先套用 learned 规则，让同一商户的下一次导入自动归到用户习惯的分类。
      if (patch.category !== undefined && merchant && row.kind !== 'transfer') {
        this.db.prepare(`
          INSERT INTO merchant_rules (pattern, category, source, updated_at)
          VALUES (?, ?, 'learned', ?)
          ON CONFLICT(pattern) DO UPDATE SET category = excluded.category, updated_at = excluded.updated_at
        `).run(merchant, category, new Date().toISOString())
      }
      const updated = this.db.prepare('SELECT * FROM transactions WHERE id = ?').get(row.id)
      return { transaction: this.#mapTx(updated), balancesAfter: this.#involvedBalances(updated) }
    })
  }

  /**
   * 作废（voided = true）或恢复（voided = false）一笔交易。作废必须填写原因，便于日后审计。
   */
  setTransactionVoid({ id, voided, reason }) {
    return this.#tx(() => {
      const row = this.#findTx(id)
      if (!row) throw new CashbookError('TX_NOT_FOUND', `找不到交易"${String(id)}"`)
      if (voided) {
        if (row.voided_at) throw new CashbookError('TX_VOIDED', '该交易已经处于作废状态')
        const why = requireText(reason, '作废原因', 200)
        this.db.prepare('UPDATE transactions SET voided_at = ?, void_reason = ?, updated_at = ? WHERE id = ?')
          .run(new Date().toISOString(), why, new Date().toISOString(), row.id)
      } else {
        if (!row.voided_at) throw new CashbookError('TX_NOT_VOIDED', '该交易未被作废，无需恢复')
        this.db.prepare('UPDATE transactions SET voided_at = NULL, void_reason = NULL, updated_at = ? WHERE id = ?')
          .run(new Date().toISOString(), row.id)
      }
      const updated = this.db.prepare('SELECT * FROM transactions WHERE id = ?').get(row.id)
      return { transaction: this.#mapTx(updated), balancesAfter: this.#involvedBalances(updated) }
    })
  }

  /** 按 id 读取单笔交易（供工具层核对）。 */
  getTransaction(id) {
    const row = this.#findTx(id)
    return row ? this.#mapTx(row) : null
  }

  /**
   * 余额校准（对账）：用户给出账户的“实际净资产”，系统生成一笔差额调整交易，让账本余额与现实现实一致。
   * 调整交易 source = 'reconcile'、category = '余额调整'，不计入收支统计，只影响余额。
   * @param {{ account: string, actualBalanceCents: number, idempotencyKey: string }} input
   */
  reconcileAccount({ account, actualBalanceCents, idempotencyKey }) {
    if (!Number.isInteger(actualBalanceCents) || Math.abs(actualBalanceCents) > MAX_AMOUNT_CENTS) {
      throw new CashbookError('INVALID_AMOUNT', `实际余额必须是整数分，收到 ${String(actualBalanceCents)}`)
    }
    const key = requireText(idempotencyKey, '幂等键 idempotencyKey', 128)
    return this.#tx(() => {
      const acc = this.#resolveActiveAccount(account, '对账')
      const current = this.#balanceOf(acc.id).balance_cents
      const delta = actualBalanceCents - current
      if (delta === 0) {
        return { changed: false, account: this.#formatAccount({ ...acc, balance_cents: current }), delta_cents: 0 }
      }
      const id = randomUUID()
      this.db.prepare(`
        INSERT INTO transactions
          (id, idempotency_key, kind, amount_cents, account_id, category, note, occurred_on, created_at, source)
        VALUES (?, ?, ?, ?, ?, '余额调整', ?, ?, ?, 'reconcile')
      `).run(
        id, key, delta > 0 ? 'income' : 'expense', Math.abs(delta), acc.id,
        `对账校准：账面 ¥${formatCents(current)} → 实际 ¥${formatCents(actualBalanceCents)}（差额 ${delta > 0 ? '+' : '-'}¥${formatCents(Math.abs(delta))}）`,
        localTodayIso(), new Date().toISOString(),
      )
      const inserted = this.db.prepare('SELECT * FROM transactions WHERE id = ?').get(id)
      return {
        changed: true,
        delta_cents: delta,
        transaction: this.#mapTx(inserted),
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
      source: row.source ?? 'manual',
      voided: Boolean(row.voided_at),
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

  // ---------- 统计与查询 ----------

  /**
   * 按月聚合查询收支与预算执行（只返回聚合数字，不返回商户明细，省 Token 且保护隐私）。
   * 余额调整（source = 'reconcile'）不计入收入/支出/预算，单独以 adjustment_cents 给出净影响。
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
    const statFilter = `occurred_on >= ? AND occurred_on < ? AND ${ACTIVE} AND source != 'reconcile'`

    const totals = this.db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN kind = 'income' THEN amount_cents ELSE 0 END), 0) AS income_cents,
        COALESCE(SUM(CASE WHEN kind = 'expense' THEN amount_cents ELSE 0 END), 0) AS expense_cents,
        SUM(CASE WHEN kind = 'expense' THEN 1 ELSE 0 END) AS expense_count,
        SUM(CASE WHEN kind = 'income' THEN 1 ELSE 0 END) AS income_count
      FROM transactions
      WHERE ${statFilter}
    `).get(start, nextStart)
    const adjustment = this.db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN kind = 'income' THEN amount_cents ELSE -amount_cents END), 0) AS adj
      FROM transactions
      WHERE occurred_on >= ? AND occurred_on < ? AND ${ACTIVE} AND source = 'reconcile'
    `).get(start, nextStart)

    const incomeCents = totals.income_cents ?? 0
    const expenseCents = totals.expense_cents ?? 0
    const adjustmentCents = adjustment.adj ?? 0

    // 支出分类排行：最多保留前 20 类，超出的合并为一行，防止模型乱建 100 个分类撑爆上下文。
    const rawCats = this.db.prepare(`
      SELECT category, SUM(amount_cents) AS total_cents, COUNT(*) AS cnt
      FROM transactions
      WHERE ${statFilter} AND kind = 'expense'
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
      adjustment_cents: adjustmentCents,
      adjustment_yuan: formatCents(adjustmentCents),
      expense_count: totals.expense_count ?? 0,
      income_count: totals.income_count ?? 0,
      categories,
      budgets,
    }
  }

  /** 查询最近 N 笔有效流水明细（硬上限 50 条，防止一次性拉爆上下文）。 */
  recent({ limit = 10 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new CashbookError('INVALID_LIMIT', `limit 必须是 1~50 之间的整数，收到 ${String(limit)}`)
    }
    // 同一天有多笔时用自增 rowid 倒序作次序保证，先记的最新显示，结果稳定可重现。
    const rows = this.db.prepare(`SELECT * FROM transactions WHERE ${ACTIVE} ORDER BY occurred_on DESC, rowid DESC LIMIT ?`).all(limit)
    return { count: rows.length, items: rows.map((r) => this.#mapTx(r)) }
  }

  /**
   * 条件查询流水（只含有效交易）：日期范围、类型、分类、账户、关键词（商户/备注）。
   * @param {{ dateFrom?: string, dateTo?: string, kind?: string, category?: string, account?: string, keyword?: string, limit?: number }} input
   */
  query(input = {}) {
    const limit = input.limit ?? 20
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new CashbookError('INVALID_LIMIT', `limit 必须是 1~50 之间的整数，收到 ${String(limit)}`)
    }
    const where = [ACTIVE]
    const params = []
    if (input.dateFrom !== undefined) { parseIsoDate(input.dateFrom); where.push('occurred_on >= ?'); params.push(input.dateFrom) }
    if (input.dateTo !== undefined) { parseIsoDate(input.dateTo); where.push('occurred_on <= ?'); params.push(input.dateTo) }
    if (input.kind !== undefined) {
      if (!TX_KINDS.includes(input.kind)) throw new CashbookError('INVALID_KIND', `kind 必须是 ${TX_KINDS.join(' / ')}`)
      where.push('kind = ?'); params.push(input.kind)
    }
    if (input.category !== undefined) {
      const kindForNorm = input.kind === 'income' ? 'income' : 'expense'
      where.push('category = ?'); params.push(this.normalizeCategory(kindForNorm, input.category))
    }
    if (input.account !== undefined) {
      const name = requireText(input.account, '账户', 40)
      where.push('(account_id IN (SELECT id FROM accounts WHERE name = ?) OR from_account_id IN (SELECT id FROM accounts WHERE name = ?) OR to_account_id IN (SELECT id FROM accounts WHERE name = ?))')
      params.push(name, name, name)
    }
    if (input.keyword !== undefined) {
      const kw = requireText(input.keyword, '关键词', 60)
      where.push("(merchant LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\')")
      const pat = `%${escapeLike(kw)}%`
      params.push(pat, pat)
    }
    const whereSql = where.join(' AND ')
    const rows = this.db.prepare(`SELECT * FROM transactions WHERE ${whereSql} ORDER BY occurred_on DESC, rowid DESC LIMIT ?`)
      .all(...params, limit)
    const totals = this.db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN kind = 'expense' AND source != 'reconcile' THEN amount_cents ELSE 0 END), 0) AS expense_cents,
        COALESCE(SUM(CASE WHEN kind = 'income' AND source != 'reconcile' THEN amount_cents ELSE 0 END), 0) AS income_cents
      FROM transactions WHERE ${whereSql}
    `).get(...params)
    return {
      count: rows.length,
      items: rows.map((r) => this.#mapTx(r)),
      totals: {
        expense_cents: totals.expense_cents ?? 0,
        expense_yuan: formatCents(totals.expense_cents ?? 0),
        income_cents: totals.income_cents ?? 0,
        income_yuan: formatCents(totals.income_cents ?? 0),
      },
    }
  }

  /** 导出用：按日期升序返回全部有效交易的纯数据行（写文件由工具层完成）。 */
  exportRows({ dateFrom, dateTo } = {}) {
    const where = [ACTIVE]
    const params = []
    if (dateFrom !== undefined) { parseIsoDate(dateFrom); where.push('occurred_on >= ?'); params.push(dateFrom) }
    if (dateTo !== undefined) { parseIsoDate(dateTo); where.push('occurred_on <= ?'); params.push(dateTo) }
    const rows = this.db.prepare(`SELECT * FROM transactions WHERE ${where.join(' AND ')} ORDER BY occurred_on ASC, rowid ASC`).all(...params)
    return rows.map((r) => this.#mapTx(r))
  }

  // ---------- 账单导入 ----------

  /**
   * 给导入行归类（不写库的纯查询）：
   * 1) 用户学习出的 merchant_rules（先精确匹配、再包含匹配，长模式优先）；
   * 2) 内置商户关键词规则（BUILTIN_MERCHANT_KEYWORDS）；
   * 3) 账单自带的分类提示（如支付宝“交易分类”列）；
   * 4) 兜底：支出“未分类”、收入“其他收入”。
   */
  #classifyImportCategory(kind, merchant, hint) {
    const text = String(merchant ?? '').trim()
    if (text) {
      const rules = this.db.prepare('SELECT pattern, category FROM merchant_rules ORDER BY length(pattern) DESC').all()
      const lower = text.toLowerCase()
      for (const exact of [true, false]) {
        for (const rule of rules) {
          const hit = exact ? text === rule.pattern : lower.includes(rule.pattern.toLowerCase())
          if (hit) return this.normalizeCategory(kind, rule.category)
        }
      }
      for (const k of BUILTIN_MERCHANT_KEYWORDS) {
        if (k.kind === kind && (text.includes(k.keyword) || lower.includes(k.keyword.toLowerCase()))) {
          return k.category
        }
      }
    }
    if (hint) return this.normalizeCategory(kind, hint)
    return kind === 'expense' ? '未分类' : '其他收入'
  }

  /** 商户名打码（预览样例用）：保留首尾各一个字符，中间用 *** 代替。 */
  #maskMerchant(merchant) {
    const chars = Array.from(String(merchant ?? ''))
    if (chars.length === 0) return ''
    if (chars.length === 1) return '*'
    if (chars.length === 2) return `${chars[0]}*`
    return `${chars[0]}***${chars[chars.length - 1]}`
  }

  #getBatch(batchId) {
    const text = requireText(batchId, '批次 id batchId', 64)
    return this.db.prepare('SELECT * FROM import_batches WHERE id = ?').get(text)
  }

  /**
   * 暂存一次账单导入（preview 阶段）。
   * 只写 import_batches / import_staging 两张表，【绝不】写 transactions——
   * 正式入账必须等用户在 commit 阶段（带宿主审批）确认。
   *
   * @param {{
   *   source: 'wechat'|'alipay'|'generic',
   *   fileName: string,
   *   fileSha256: string,
   *   format: string,
   *   encoding: string,
   *   parsed: object,
   * }} input parsed 是 import.js parseBillBuffer() 的返回值
   */
  stageImport({ source, fileName, fileSha256, format, encoding, parsed }) {
    if (!['wechat', 'alipay', 'generic'].includes(source)) {
      throw new CashbookError('IMPORT_PARAM', `导入来源 source 必须是 wechat / alipay / generic，收到 "${String(source)}"`)
    }
    if (!Array.isArray(parsed?.rows) || !Array.isArray(parsed?.skipped)) {
      throw new CashbookError('IMPORT_PARAM', 'parsed 参数必须是 parseBillBuffer 的返回值（含 rows 与 skipped 数组）')
    }
    const hash = requireText(fileSha256, '文件指纹 fileSha256', 128)
    return this.#tx(() => {
      // 逐行判断去重状态：
      // - duplicate_external：外部单号（微信交易单号/支付宝交易号/流水号）在本账本已存在 -> 一定跳过；
      // - possible_duplicate：同日(±1)、同额、同商户 的已有记录 -> 疑似重复，默认跳过、可显式包含；
      // - new：全新记录。
      // 注意：所有导入交易在 transactions 表里的 source 都是 'import'（批次来源记录在 import_batches.source），
      // 所以查外部单号必须按 source = 'import' 查，不能拿批次来源（wechat/alipay）去匹配。
      const externalStmt = this.db.prepare("SELECT 1 FROM transactions WHERE source = 'import' AND external_id = ? LIMIT 1")
      const seenExternal = new Set()
      const dateCandidates = new Map()
      const candidateFor = (iso) => {
        if (!dateCandidates.has(iso)) {
          const list = this.db.prepare(
            `SELECT kind, amount_cents, merchant FROM transactions WHERE ${ACTIVE} AND source != 'reconcile' AND occurred_on = ?`,
          ).all(iso)
          dateCandidates.set(iso, list)
        }
        return dateCandidates.get(iso)
      }
      const isPossibleDuplicate = (row) => {
        const merchant = String(row.merchant ?? '').trim()
        if (!merchant) return false // 没有商户名不做疑似重复判断，避免同日同额的合法多笔被误杀
        for (const iso of [shiftIsoDate(row.occurred_on, -1), row.occurred_on, shiftIsoDate(row.occurred_on, 1)]) {
          for (const c of candidateFor(iso)) {
            if (c.kind !== row.kind || c.amount_cents !== row.amount_cents) continue
            const m = String(c.merchant ?? '').trim()
            if (!m) continue
            const same = m === merchant || (merchant.length >= 2 && (m.includes(merchant) || merchant.includes(m)))
            if (same) return true
          }
        }
        return false
      }

      const batchId = randomUUID()
      const now = new Date().toISOString()
      let incomeCents = 0
      let expenseCents = 0
      // 必须先插入批次行：import_staging.batch_id 有 REFERENCES import_batches(id) 外键，
      // 且连接开启了 PRAGMA foreign_keys = ON，先插暂存行会直接报 FOREIGN KEY constraint failed。
      this.db.prepare(`
        INSERT INTO import_batches
          (id, source, file_name, file_sha256, format, encoding, status, total_rows, skipped_count,
           ignored_rows, date_min, date_max, income_cents, expense_cents, summary_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'staged', ?, ?, ?, ?, ?, 0, 0, '{}', ?)
      `).run(
        batchId, source, requireText(fileName || '未命名账单', '文件名', 200), hash,
        format ?? '', encoding ?? '',
        parsed.rows.length + parsed.skipped.length, parsed.skipped.length, parsed.ignored_rows ?? 0,
        parsed.date_min ?? null, parsed.date_max ?? null, now,
      )
      const pmAgg = new Map()
      const catAgg = new Map()
      const insertStaging = this.db.prepare(`
        INSERT INTO import_staging
          (batch_id, row_no, occurred_on, kind, amount_cents, merchant, note, external_id, payment_method, category_hint, dedupe_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const row of parsed.rows) {
        if (!TX_KINDS.includes(row.kind) || !Number.isInteger(row.amount_cents) || row.amount_cents <= 0) {
          throw new CashbookError('IMPORT_PARAM', `导入行数据不合法（row_no=${row.row_no}）：kind/amount_cents 无效`)
        }
        let dedupe = 'new'
        if (row.external_id && (seenExternal.has(row.external_id) || externalStmt.get(row.external_id))) {
          dedupe = 'duplicate_external'
        } else if (isPossibleDuplicate(row)) {
          dedupe = 'possible_duplicate'
        }
        if (row.external_id) seenExternal.add(row.external_id)
        if (dedupe === 'new') {
          if (row.kind === 'income') incomeCents += row.amount_cents
          else expenseCents += row.amount_cents
          const category = this.#classifyImportCategory(row.kind, row.merchant, row.category_hint)
          catAgg.set(category, (catAgg.get(category) ?? 0) + 1)
        }
        const pm = row.payment_method || '（未提供支付方式）'
        const pmEntry = pmAgg.get(pm) ?? { payment_method: pm, count: 0, new_count: 0, duplicate_count: 0, possible_duplicate_count: 0 }
        pmEntry.count += 1
        if (dedupe === 'new') pmEntry.new_count += 1
        else if (dedupe === 'duplicate_external') pmEntry.duplicate_count += 1
        else pmEntry.possible_duplicate_count += 1
        pmAgg.set(pm, pmEntry)
        insertStaging.run(
          batchId, row.row_no, row.occurred_on, row.kind, row.amount_cents,
          row.merchant ?? '', row.note ?? '', row.external_id ?? null,
          row.payment_method ?? '', row.category_hint ?? '', dedupe,
        )
      }
      const summary = {
        skipped_summary: parsed.skipped_summary ?? [],
        payment_methods: [...pmAgg.values()].sort((a, b) => b.count - a.count),
        categories: [...catAgg.entries()]
          .map(([category, count]) => ({ category, count }))
          .sort((a, b) => b.count - a.count),
      }
      this.db.prepare(`
        UPDATE import_batches SET income_cents = ?, expense_cents = ?, summary_json = ? WHERE id = ?
      `).run(incomeCents, expenseCents, JSON.stringify(summary), batchId)
      return this.getImportPreview(batchId)
    })
  }

  /** 读取一次导入的预览信息（批次统计 + 支付方式分布 + 分类分布 + 3 条脱敏样例）。 */
  getImportPreview(batchId) {
    const batch = this.#getBatch(batchId)
    if (!batch) throw new CashbookError('IMPORT_BATCH_NOT_FOUND', `找不到导入批次 "${String(batchId)}"`)
    const staging = this.db.prepare('SELECT * FROM import_staging WHERE batch_id = ? ORDER BY row_no').all(batch.id)
    const pmAgg = new Map()
    const catAgg = new Map()
    let newCount = 0
    let duplicateCount = 0
    let possibleCount = 0
    for (const s of staging) {
      const pm = s.payment_method || '（未提供支付方式）'
      const entry = pmAgg.get(pm) ?? { payment_method: pm, count: 0, new_count: 0, duplicate_count: 0, possible_duplicate_count: 0 }
      entry.count += 1
      if (s.dedupe_status === 'new') {
        entry.new_count += 1
        newCount += 1
        const category = this.#classifyImportCategory(s.kind, s.merchant, s.category_hint)
        catAgg.set(category, (catAgg.get(category) ?? 0) + 1)
      } else if (s.dedupe_status === 'duplicate_external') {
        entry.duplicate_count += 1
        duplicateCount += 1
      } else {
        entry.possible_duplicate_count += 1
        possibleCount += 1
      }
      pmAgg.set(pm, entry)
    }
    let summaryExtra = {}
    try { summaryExtra = JSON.parse(batch.summary_json ?? '{}') } catch { summaryExtra = {} }
    return {
      batch_id: batch.id,
      source: batch.source,
      file_name: batch.file_name,
      format: batch.format,
      encoding: batch.encoding,
      status: batch.status,
      total_rows: batch.total_rows,
      skipped_count: batch.skipped_count,
      ignored_rows: batch.ignored_rows,
      imported_count: batch.imported_count,
      new_count: newCount,
      duplicate_count: duplicateCount,
      possible_duplicate_count: possibleCount,
      date_min: batch.date_min ?? '',
      date_max: batch.date_max ?? '',
      income_cents: batch.income_cents,
      income_yuan: formatCents(batch.income_cents),
      expense_cents: batch.expense_cents,
      expense_yuan: formatCents(batch.expense_cents),
      skipped_summary: summaryExtra.skipped_summary ?? [],
      payment_methods: [...pmAgg.values()].sort((a, b) => b.count - a.count),
      categories: [...catAgg.entries()]
        .map(([category, count]) => ({ category, count }))
        .sort((a, b) => b.count - a.count),
      sample: staging.slice(0, 3).map((s) => ({
        occurred_on: s.occurred_on,
        kind: s.kind,
        amount_yuan: formatCents(s.amount_cents),
        merchant: this.#maskMerchant(s.merchant),
        category: this.#classifyImportCategory(s.kind, s.merchant, s.category_hint),
      })),
    }
  }

  /**
   * 提交导入（commit 阶段）：把暂存行在【单个事务】里写成正式交易。
   * 账户解析顺序：支付方式精确映射(account_map) → 大小写不敏感映射 → 恰好等于某个账户名 → default_account。
   * 任何待导入行无法解析账户时整批拒绝（先校验后写入，不会写一半）。
   * @param {{ batchId: string, accountMap?: Record<string,string>, defaultAccount?: string, includePossibleDuplicates?: boolean }} input
   */
  commitImport({ batchId, accountMap = {}, defaultAccount, includePossibleDuplicates = false }) {
    return this.#tx(() => {
      const batch = this.#getBatch(batchId)
      if (!batch) throw new CashbookError('IMPORT_BATCH_NOT_FOUND', `找不到导入批次 "${String(batchId)}"`)
      if (batch.status !== 'staged') {
        throw new CashbookError('IMPORT_BATCH_STATUS', `批次状态为 "${batch.status}"，只有 staged 状态可以提交导入`)
      }
      const staging = this.db.prepare('SELECT * FROM import_staging WHERE batch_id = ? ORDER BY row_no').all(batch.id)
      const mapLower = new Map(
        Object.entries(accountMap && typeof accountMap === 'object' ? accountMap : {})
          .filter(([k, v]) => typeof k === 'string' && typeof v === 'string' && v.trim() !== '')
          .map(([k, v]) => [k.toLowerCase(), v]),
      )
      const accountNames = this.db.prepare('SELECT name FROM accounts').all().map((a) => a.name)
      const resolveAccountName = (row) => {
        const pm = String(row.payment_method ?? '').trim()
        if (pm && pm !== '（未提供支付方式）') {
          if (Object.prototype.hasOwnProperty.call(accountMap ?? {}, pm)) return accountMap[pm]
          const viaLower = mapLower.get(pm.toLowerCase())
          if (viaLower) return viaLower
          if (accountNames.includes(pm)) return pm
        }
        return defaultAccount ?? null
      }

      // 第一步：全量预检（账户映射），任何一笔无法解析都整批拒绝，避免“导了一半”。
      const pending = []
      const unmapped = new Map()
      for (const row of staging) {
        if (row.dedupe_status === 'duplicate_external') continue
        if (row.dedupe_status === 'possible_duplicate' && !includePossibleDuplicates) continue
        const name = resolveAccountName(row)
        if (!name) {
          const pm = String(row.payment_method ?? '').trim() || '（未提供支付方式）'
          unmapped.set(pm, (unmapped.get(pm) ?? 0) + 1)
          continue
        }
        pending.push({ row, accountName: name })
      }
      if (unmapped.size > 0) {
        const list = [...unmapped.entries()].map(([pm, n]) => `${pm}（${n} 笔）`).join('、')
        throw new CashbookError(
          'IMPORT_ACCOUNT_UNMAPPED',
          `有 ${[...unmapped.values()].reduce((a, b) => a + b, 0)} 笔交易的支付方式没有映射到账本账户：${list}。请在 account_map 里补充映射（键=支付方式原文，值=账户名），或提供 default_account。`,
        )
      }

      // 第二步：正式写入（单事务内）。
      const now = new Date().toISOString()
      const insertTx = this.db.prepare(`
        INSERT INTO transactions
          (id, idempotency_key, kind, amount_cents, account_id, category, merchant, note, occurred_on, created_at, source, external_id, import_batch_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'import', ?, ?)
      `)
      let imported = 0
      for (const { row, accountName } of pending) {
        const account = this.#resolveActiveAccount(accountName, '导入')
        const category = this.#classifyImportCategory(row.kind, row.merchant, row.category_hint)
        const id = randomUUID()
        try {
          insertTx.run(
            id, `import:${batch.id}:${row.row_no}`, row.kind, row.amount_cents, account.id,
            category, row.merchant || null, row.note || null, row.occurred_on, now,
            row.external_id || null, batch.id,
          )
        } catch (err) {
          // 暂存之后、提交之前，另一批导入可能已写入同一外部单号（唯一索引保护）。标记为跳过而不是让整批失败。
          if (String(err?.message ?? '').includes('UNIQUE')) {
            this.db.prepare('UPDATE import_staging SET import_status = ?, tx_id = NULL WHERE id = ?').run('skipped', row.id)
            continue
          }
          throw err
        }
        this.db.prepare('UPDATE import_staging SET import_status = ?, tx_id = ? WHERE id = ?').run('imported', id, row.id)
        imported += 1
      }
      this.db.prepare("UPDATE import_staging SET import_status = 'skipped' WHERE batch_id = ? AND import_status = 'pending'").run(batch.id)
      this.db.prepare("UPDATE import_batches SET status = 'committed', committed_at = ?, imported_count = ? WHERE id = ?")
        .run(now, imported, batch.id)
      return {
        batch_id: batch.id,
        imported_count: imported,
        total_valid_rows: staging.length,
        source: batch.source,
        file_name: batch.file_name,
      }
    })
  }

  /**
   * 按批次回滚：把该批次导入的全部有效交易整批作废（软删除，保留审计痕迹，可逐笔恢复）。
   * @param {{ batchId: string, reason?: string }} input
   */
  rollbackImport({ batchId, reason = '撤销导入批次' }) {
    return this.#tx(() => {
      const batch = this.#getBatch(batchId)
      if (!batch) throw new CashbookError('IMPORT_BATCH_NOT_FOUND', `找不到导入批次 "${String(batchId)}"`)
      if (batch.status !== 'committed') {
        throw new CashbookError('IMPORT_BATCH_STATUS', `批次状态为 "${batch.status}"，只有 committed 状态可以回滚`)
      }
      const why = requireText(reason, '回滚原因', 200)
      const rows = this.db.prepare(`SELECT id FROM transactions WHERE import_batch_id = ? AND ${ACTIVE}`).all(batch.id)
      const now = new Date().toISOString()
      const upd = this.db.prepare('UPDATE transactions SET voided_at = ?, void_reason = ?, updated_at = ? WHERE id = ?')
      for (const r of rows) upd.run(now, why, now, r.id)
      this.db.prepare("UPDATE import_batches SET status = 'rolled_back', rolled_back_at = ? WHERE id = ?").run(now, batch.id)
      return { batch_id: batch.id, voided_count: rows.length }
    })
  }

  /** 列出最近的导入批次（默认 10 条）。 */
  listImportBatches({ limit = 10 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new CashbookError('INVALID_LIMIT', `limit 必须是 1~50 之间的整数，收到 ${String(limit)}`)
    }
    return this.db.prepare('SELECT * FROM import_batches ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit)
      .map((b) => ({
        id: b.id,
        source: b.source,
        file_name: b.file_name,
        file_sha256: String(b.file_sha256 ?? '').slice(0, 12),
        format: b.format,
        encoding: b.encoding,
        status: b.status,
        total_rows: b.total_rows,
        skipped_count: b.skipped_count,
        imported_count: b.imported_count,
        date_min: b.date_min ?? '',
        date_max: b.date_max ?? '',
        income_cents: b.income_cents,
        expense_cents: b.expense_cents,
        created_at: b.created_at,
        committed_at: b.committed_at ?? '',
        rolled_back_at: b.rolled_back_at ?? '',
      }))
  }

  /** 列出已学习的商户分类规则（调试与测试用）。 */
  listMerchantRules() {
    return this.db.prepare('SELECT pattern, category, source, updated_at FROM merchant_rules ORDER BY length(pattern) DESC, updated_at DESC').all()
  }

  /** 设置（新增或覆盖）某分类的月度支出预算。 */
  setBudget({ category, amountCents }) {
    const cat = this.normalizeCategory('expense', category)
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

  // ---------- 定期规则 ----------

  #mapRule(row) {
    const nameStmt = this.db.prepare('SELECT name FROM accounts WHERE id = ?')
    const nameOf = (id) => (id ? (nameStmt.get(id)?.name ?? id) : '')
    return {
      id: row.id,
      title: row.title,
      kind: row.kind,
      amount_cents: row.amount_cents,
      amount_yuan: formatCents(row.amount_cents),
      account: row.kind === 'transfer' ? '' : nameOf(row.account_id),
      from_account: row.kind === 'transfer' ? nameOf(row.from_account_id) : '',
      to_account: row.kind === 'transfer' ? nameOf(row.to_account_id) : '',
      category: row.category,
      merchant: row.merchant ?? '',
      note: row.note ?? '',
      day_of_month: row.day_of_month,
      start_month: row.start_month,
      active: row.active === 1,
      last_generated_month: row.last_generated_month ?? '',
    }
  }

  /** 列出定期规则（默认只看启用中的）。 */
  listRecurringRules({ includeInactive = false } = {}) {
    const sql = includeInactive
      ? 'SELECT * FROM recurring_rules ORDER BY active DESC, day_of_month, title'
      : 'SELECT * FROM recurring_rules WHERE active = 1 ORDER BY day_of_month, title'
    return this.db.prepare(sql).all().map((r) => this.#mapRule(r))
  }

  /**
   * 新增定期规则（如每月 1 号房租 2500 元、每月 10 号工资到账）。
   * day_of_month 限制在 1~28：保证每个月都有这一天，不会出现“2 月没有 30 号”的歧义。
   */
  addRecurringRule(input) {
    const title = requireText(input.title, '规则名称', 40)
    const kind = input.kind
    if (!TX_KINDS.includes(kind)) throw new CashbookError('INVALID_KIND', `kind 必须是 ${TX_KINDS.join(' / ')}`)
    if (!Number.isInteger(input.amountCents) || input.amountCents <= 0 || input.amountCents > MAX_AMOUNT_CENTS) {
      throw new CashbookError('INVALID_AMOUNT', `金额必须为正整数分，收到 ${String(input.amountCents)}`)
    }
    const day = optionalInt(input.dayOfMonth, '每月记账日', 1, 28)
    if (day === null) throw new CashbookError('INVALID_PARAM', '必须提供 dayOfMonth（1~28）')
    const startMonth = input.startMonth ?? localTodayIso().slice(0, 7)
    if (!isValidMonth(startMonth)) throw new CashbookError('INVALID_MONTH', `startMonth 格式必须是 YYYY-MM，收到 "${String(startMonth)}"`)
    return this.#tx(() => {
      let accountId = null
      let fromAccountId = null
      let toAccountId = null
      if (kind === 'transfer') {
        fromAccountId = this.#resolveActiveAccount(input.fromAccount, '转出').id
        toAccountId = this.#resolveActiveAccount(input.toAccount, '转入').id
        if (fromAccountId === toAccountId) throw new CashbookError('INVALID_PARAM', '转出账户和转入账户不能是同一个')
      } else {
        accountId = this.#resolveActiveAccount(input.account, '记账').id
      }
      const category = input.category !== undefined
        ? this.normalizeCategory(kind === 'income' ? 'income' : 'expense', input.category)
        : (kind === 'transfer' ? '转账' : kind === 'expense' ? '未分类' : '其他收入')
      const id = randomUUID()
      const now = new Date().toISOString()
      this.db.prepare(`
        INSERT INTO recurring_rules
          (id, title, kind, amount_cents, account_id, from_account_id, to_account_id, category, merchant, note, day_of_month, start_month, active, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      `).run(
        id, title, kind, input.amountCents, accountId, fromAccountId, toAccountId, category,
        input.merchant !== undefined ? requireText(input.merchant, '商户名', 80) : null,
        input.note !== undefined ? requireText(input.note, '备注', 200) : null,
        day, startMonth, now, now,
      )
      return this.#mapRule(this.db.prepare('SELECT * FROM recurring_rules WHERE id = ?').get(id))
    })
  }

  /** 修改定期规则（可改金额、日期、标题、启用状态等；修改不会影响已生成的历史交易）。 */
  updateRecurringRule({ id, patch = {} }) {
    return this.#tx(() => {
      const row = this.db.prepare('SELECT * FROM recurring_rules WHERE id = ?').get(requireText(id, '规则 id', 64))
      if (!row) throw new CashbookError('RULE_NOT_FOUND', `找不到定期规则"${String(id)}"`)
      const next = {
        title: patch.title !== undefined ? requireText(patch.title, '规则名称', 40) : row.title,
        amount_cents: patch.amountCents !== undefined ? patch.amountCents : row.amount_cents,
        day_of_month: patch.dayOfMonth !== undefined ? optionalInt(patch.dayOfMonth, '每月记账日', 1, 28) : row.day_of_month,
        active: patch.active !== undefined ? (patch.active ? 1 : 0) : row.active,
        category: patch.category !== undefined
          ? this.normalizeCategory(row.kind === 'income' ? 'income' : 'expense', patch.category)
          : row.category,
        merchant: patch.merchant !== undefined ? requireText(patch.merchant, '商户名', 80) : row.merchant,
        note: patch.note !== undefined ? requireText(patch.note, '备注', 200) : row.note,
      }
      if (!Number.isInteger(next.amount_cents) || next.amount_cents <= 0 || next.amount_cents > MAX_AMOUNT_CENTS) {
        throw new CashbookError('INVALID_AMOUNT', `金额必须为正整数分，收到 ${String(next.amount_cents)}`)
      }
      this.db.prepare(`
        UPDATE recurring_rules SET title = ?, amount_cents = ?, day_of_month = ?, active = ?, category = ?, merchant = ?, note = ?, updated_at = ?
        WHERE id = ?
      `).run(next.title, next.amount_cents, next.day_of_month, next.active, next.category, next.merchant, next.note, new Date().toISOString(), row.id)
      return this.#mapRule(this.db.prepare('SELECT * FROM recurring_rules WHERE id = ?').get(row.id))
    })
  }

  /** 删除定期规则（规则只是配置，不是账目；已按规则生成的历史交易会保留）。 */
  deleteRecurringRule({ id }) {
    const res = this.db.prepare('DELETE FROM recurring_rules WHERE id = ?').run(requireText(id, '规则 id', 64))
    if (res.changes === 0) throw new CashbookError('RULE_NOT_FOUND', `找不到定期规则"${String(id)}"`)
    return { deleted: true }
  }

  /**
   * 生成所有“已到期”的定期交易（幂等：每条规则每个月最多生成一笔）。
   * 到期定义：规则启用中，且（该月早于当前月，或该月等于当前月且今天是记账日及之后）。
   * 幂等键固定为 recurring:<规则id>:<YYYY-MM>，因此启动时执行 + 手动 sync 多次调用也不会重复入账。
   * @param {{ todayIso?: string }} [options] todayIso 供测试注入固定日期
   */
  applyDueRecurring({ todayIso } = {}) {
    const today = todayIso !== undefined ? (parseIsoDate(todayIso), todayIso) : localTodayIso()
    const thisMonth = today.slice(0, 7)
    const todayDay = Number(today.slice(8, 10))
    const generated = []
    const skipped = []
    for (const rule of this.listRecurringRules()) {
      // 从“上次已生成月份的下一个月”开始补齐；若还没生成过，则从规则起始月开始。
      let cursor = rule.last_generated_month ? addMonths(rule.last_generated_month, 1) : rule.start_month
      if (cmpMonth(cursor, rule.start_month) < 0) cursor = rule.start_month
      while (cmpMonth(cursor, thisMonth) <= 0) {
        const due = cmpMonth(cursor, thisMonth) < 0 || rule.day_of_month <= todayDay
        // 本月还没到记账日（例如今天是 12 月 15 日、规则是每月 20 号）：
        // 不能提前推进 last_generated_month，否则这个月到了 20 号再同步时会以为“已生成过”而漏掉这一笔。
        // 直接跳出循环，等真正到期后再由下一次同步补齐。
        if (!due) break
        try {
          const res = this.recordTransaction({
            kind: rule.kind,
            amountCents: rule.amount_cents,
            idempotencyKey: `recurring:${rule.id}:${cursor}`,
            account: rule.account || undefined,
            fromAccount: rule.from_account || undefined,
            toAccount: rule.to_account || undefined,
            category: rule.category || undefined,
            merchant: rule.merchant || undefined,
            note: rule.note || undefined,
            occurredOn: `${cursor}-${String(rule.day_of_month).padStart(2, '0')}`,
            source: 'recurring',
          })
          if (!res.duplicated) generated.push(res.transaction)
        } catch (err) {
          // 账户被归档等情况下跳过该规则，但记录下来，交给调用方提示用户。
          skipped.push({ rule: rule.title, reason: err instanceof Error ? err.message : String(err) })
          break
        }
        this.db.prepare('UPDATE recurring_rules SET last_generated_month = ?, updated_at = ? WHERE id = ?')
          .run(cursor, new Date().toISOString(), rule.id)
        cursor = addMonths(cursor, 1)
      }
    }
    return { generated, generated_count: generated.length, skipped }
  }

  // ---------- 账单提醒与备份 ----------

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
