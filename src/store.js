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
import { randomUUID, createHash } from 'node:crypto'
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
  dayInMonthIso,
  normalizeExchangeRate,
  convertToBaseCents,
} from './money.js'

export const ACCOUNT_TYPES = ['cash', 'bank', 'credit', 'other']
export const TX_KINDS = ['expense', 'income', 'transfer']
// iou：应收/应付的垫付、借入与核销（只改变账户余额，不计入收支与预算，类似余额校准）
export const TX_SOURCES = ['manual', 'reconcile', 'recurring', 'import', 'iou']
export const IOU_KINDS = ['receivable', 'payable']
export const IOU_STATUSES = ['open', 'settled', 'voided']

/** 内置分类（第一版常用集合）。aliases 用于把口语化说法归并到标准分类，避免报表碎片化。 */
export const BUILTIN_CATEGORIES = [
  { name: '餐饮', kind: 'expense', aliases: ['吃', '吃饭', '早饭', '午饭', '晚饭', '夜宵', '外卖', '食物', '饮品', '奶茶', '咖啡'] },
  { name: '交通', kind: 'expense', aliases: ['打车', '地铁', '公交', '出租车', '网约车', '高铁', '火车票', '机票', '油费', '停车'] },
  { name: '购物', kind: 'expense', aliases: ['衣服', '鞋', '网购', '淘宝', '京东', '拼多多', '超市'] },
  { name: '日用', kind: 'expense', parent: '购物', aliases: ['日用品'] },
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
  import_batch_id TEXT,
  currency TEXT NOT NULL DEFAULT 'CNY',
  original_amount_cents INTEGER,
  exchange_rate TEXT,
  tags TEXT NOT NULL DEFAULT '[]'
) STRICT;

CREATE INDEX IF NOT EXISTS idx_tx_occurred_kind ON transactions(occurred_on, kind);
CREATE INDEX IF NOT EXISTS idx_tx_account ON transactions(account_id);
-- 注意：idx_tx_voided 索引依赖 v0.3.0 新增的 voided_at 列，不能写在这里！
-- 旧账本打开时上面的 CREATE TABLE IF NOT EXISTS 不会改动已存在的表，此时 voided_at 列还不存在，
-- 在这里建索引会直接报 “no such column: voided_at”。它由 #migrate() 在补列之后创建。

CREATE TABLE IF NOT EXISTS budgets (
  category TEXT NOT NULL,
  period TEXT NOT NULL DEFAULT 'monthly' CHECK (period IN ('monthly', 'yearly')),
  account TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  rollover INTEGER NOT NULL DEFAULT 0 CHECK (rollover IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (category, period, account)
) STRICT;

-- 预算变更历史（v0.6.0）：每次设置/删除预算都留一条记录，便于追溯预算调整过程。
CREATE TABLE IF NOT EXISTS budget_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL,
  period TEXT NOT NULL,
  account TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL,
  rollover INTEGER NOT NULL DEFAULT 0,
  action TEXT NOT NULL CHECK (action IN ('set', 'delete')),
  changed_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_budget_history_time ON budget_history(changed_at);

CREATE TABLE IF NOT EXISTS categories (
  name TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('expense', 'income')),
  aliases TEXT NOT NULL DEFAULT '[]',
  is_builtin INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  parent TEXT NOT NULL DEFAULT ''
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
  rolled_back_at TEXT,
  linked_count INTEGER NOT NULL DEFAULT 0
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

-- 应收应付（v0.5.0）：垫付/报销/借还款台账。
-- 与 transactions 的关系：若提供 account，则在创建/核销时各生成一笔 source='iou' 的交易来反映资金流动，
-- 这类交易【不计入】收支统计与预算（类似 reconcile），只影响账户余额；不提供 account 则只做台账（如报销已有支出）。
CREATE TABLE IF NOT EXISTS ious (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('receivable', 'payable')),
  title TEXT NOT NULL,
  counterparty TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  settled_cents INTEGER NOT NULL DEFAULT 0 CHECK (settled_cents >= 0 AND settled_cents <= amount_cents),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'settled', 'voided')),
  occurred_on TEXT NOT NULL,
  due_on TEXT,
  note TEXT,
  create_tx_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_ious_status ON ious(status, due_on);

CREATE TABLE IF NOT EXISTS iou_settlements (
  id TEXT PRIMARY KEY,
  iou_id TEXT NOT NULL REFERENCES ious(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  account_id TEXT REFERENCES accounts(id),
  tx_id TEXT,
  occurred_on TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_iou_settlements_iou ON iou_settlements(iou_id);

-- 月度结账锁定（v0.5.0）：已结账月份不允许再记账、改账、作废、导入或核销，保证历史账目稳定可审计。
CREATE TABLE IF NOT EXISTS period_closes (
  month TEXT PRIMARY KEY,
  closed_at TEXT NOT NULL,
  note TEXT,
  summary_json TEXT NOT NULL DEFAULT '{}'
) STRICT;

-- 交易拆分（v0.7.0）：一笔交易按分类拆成多份（如超市小票 300 元 = 餐饮 200 + 日用 100）。
-- 有拆分行时，报表/预算/分类查询按拆分行归属分类；transactions.amount_cents 仍是总额。
CREATE TABLE IF NOT EXISTS transaction_splits (
  id TEXT PRIMARY KEY,
  tx_id TEXT NOT NULL REFERENCES transactions(id),
  category TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  note TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS idx_tx_splits_tx ON transaction_splits(tx_id);

-- 小票附件（v0.7.0）：直接存进 SQLite BLOB（随账本一起备份，不依赖外部路径）。
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  tx_id TEXT NOT NULL REFERENCES transactions(id),
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  data BLOB NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_attachments_tx ON attachments(tx_id);

-- 多账本（v0.7.0）：账本注册表与全局设置存放在主账本库中；其他账本各自使用独立的 SQLite 文件。
CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS ledgers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  file_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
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

/** 商户名归一化：转小写并去掉空白与常见标点，用于对账时的“商户相似”比较。 */
function normalizeMerchantText(text) {
  return String(text ?? '').toLowerCase().replace(/[\s\-_·.,，。:：;；()（）【】\[\]「」'"!?！？]/g, '')
}

/**
 * 比较两个商户名的相似度，返回 { score, reason }，不相似返回 null。
 * 规则：归一化后完全一致=1；互相包含=0.85；否则用字符二元组 Dice 系数（对中文店名较稳健）。
 */
function merchantSimilarity(a, b) {
  const x = normalizeMerchantText(a)
  const y = normalizeMerchantText(b)
  if (!x || !y) return null
  if (x === y) return { score: 1, reason: '商户名一致' }
  if (x.length >= 2 && y.length >= 2 && (x.includes(y) || y.includes(x))) {
    return { score: 0.85, reason: '商户名互相包含' }
  }
  if (x.length < 2 || y.length < 2) return null
  const bigrams = (s) => {
    const map = new Map()
    for (let i = 0; i < s.length - 1; i += 1) {
      const g = s.slice(i, i + 2)
      map.set(g, (map.get(g) ?? 0) + 1)
    }
    return map
  }
  const bx = bigrams(x)
  const by = bigrams(y)
  let overlap = 0
  let totalX = 0
  let totalY = 0
  for (const n of bx.values()) totalX += n
  for (const n of by.values()) totalY += n
  for (const [g, n] of bx) overlap += Math.min(n, by.get(g) ?? 0)
  const dice = (2 * overlap) / (totalX + totalY)
  if (dice >= 0.5) return { score: Math.round(dice * 100) / 100, reason: '商户名相似' }
  return null
}

/** 两个 YYYY-MM-DD 日期之间相差的天数绝对值（纯 UTC 日历计算，不受时区影响）。 */
function daysBetweenIso(a, b) {
  const pa = parseIsoDate(a)
  const pb = parseIsoDate(b)
  const ta = Date.UTC(pa.y, pa.m - 1, pa.d)
  const tb = Date.UTC(pb.y, pb.m - 1, pb.d)
  return Math.abs(Math.round((ta - tb) / 86400000))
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
    this.dbPath = dbPath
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
    // v0.7.0：多币种（原币种/原币金额/汇率）、标签。
    addCol('currency', "TEXT NOT NULL DEFAULT 'CNY'")
    addCol('original_amount_cents', 'INTEGER')
    addCol('exchange_rate', 'TEXT')
    addCol('tags', "TEXT NOT NULL DEFAULT '[]'")
    // 依赖 voided_at 列的索引必须在补列之后创建（新库旧库此时都已有该列）。
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_tx_voided ON transactions(voided_at)')
    // 外部单号唯一索引（部分索引：只约束已填 external_id 的行）——同一笔账单无论重复导入多少次都只入账一次。
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_external ON transactions(source, external_id) WHERE external_id IS NOT NULL')
    // v0.5.0：导入批次新增“已关联到已有交易”的数量（对账匹配链接），旧库补列。
    const batchCols = new Set(this.db.prepare('PRAGMA table_info(import_batches)').all().map((c) => c.name))
    if (!batchCols.has('linked_count')) this.db.exec('ALTER TABLE import_batches ADD COLUMN linked_count INTEGER NOT NULL DEFAULT 0')
    // v0.6.0：budgets 表新增 period=yearly、按账户预算 account 与结转 rollover。
    // SQLite 无法修改已有表的 CHECK 约束与主键，旧库（缺少 account 列）需要重建表并把历史预算原样迁移过去。
    const budgetCols = new Set(this.db.prepare('PRAGMA table_info(budgets)').all().map((c) => c.name))
    if (!budgetCols.has('account')) {
      this.db.exec('ALTER TABLE budgets RENAME TO budgets_legacy_v05')
      this.db.exec(`
        CREATE TABLE budgets (
          category TEXT NOT NULL,
          period TEXT NOT NULL DEFAULT 'monthly' CHECK (period IN ('monthly', 'yearly')),
          account TEXT NOT NULL DEFAULT '',
          amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
          rollover INTEGER NOT NULL DEFAULT 0 CHECK (rollover IN (0, 1)),
          updated_at TEXT NOT NULL,
          PRIMARY KEY (category, period, account)
        ) STRICT;
      `)
      this.db.exec(`
        INSERT INTO budgets (category, period, account, amount_cents, rollover, updated_at)
        SELECT category, period, '', amount_cents, 0, updated_at FROM budgets_legacy_v05;
      `)
      this.db.exec('DROP TABLE budgets_legacy_v05')
    }
    // v0.7.0：categories 新增父子层级列 parent（旧库补列）。
    const categoryCols = new Set(this.db.prepare('PRAGMA table_info(categories)').all().map((c) => c.name))
    if (!categoryCols.has('parent')) this.db.exec("ALTER TABLE categories ADD COLUMN parent TEXT NOT NULL DEFAULT ''")
    // 内置分类只补缺失项（INSERT OR IGNORE），用户自定义的分类与别名不会被覆盖。
    const ins = this.db.prepare(
      'INSERT OR IGNORE INTO categories (name, kind, aliases, is_builtin, sort_order, parent) VALUES (?, ?, ?, 1, ?, ?)',
    )
    BUILTIN_CATEGORIES.forEach((c, i) => ins.run(c.name, c.kind, JSON.stringify(c.aliases || []), i, c.parent || ''))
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

  // ---------- 月度结账锁定（v0.5.0） ----------

  /** 某个月份（YYYY-MM）是否已结账锁定。 */
  isMonthClosed(month) {
    if (!isValidMonth(month)) {
      throw new CashbookError('INVALID_MONTH', `月份格式必须是 YYYY-MM，收到 "${String(month)}"`)
    }
    return Boolean(this.db.prepare('SELECT 1 AS hit FROM period_closes WHERE month = ?').get(month))
  }

  /** 写操作前置校验：交易日期所在月份若已结账，拒绝修改并提示先 reopen。 */
  #assertMonthOpen(iso, label = '交易') {
    const month = iso.slice(0, 7)
    if (this.isMonthClosed(month)) {
      throw new CashbookError('PERIOD_CLOSED', `${label}所在月份 ${month} 已结账锁定，不能再写入或修改；如确需修改，请先用 cashbook_close 的 reopen 解锁该月`)
    }
  }

  /** 读取某账户在指定日期结束时的净资产余额（只统计 occurred_on <= iso 的有效交易）。 */
  #balanceAsOf(accountId, iso) {
    const row = this.db.prepare(`
      WITH deltas AS (
        SELECT amount_cents AS d FROM transactions WHERE kind = 'income' AND ${ACTIVE} AND occurred_on <= ? AND account_id = ?
        UNION ALL
        SELECT -amount_cents AS d FROM transactions WHERE kind = 'expense' AND ${ACTIVE} AND occurred_on <= ? AND account_id = ?
        UNION ALL
        SELECT amount_cents AS d FROM transactions WHERE kind = 'transfer' AND ${ACTIVE} AND occurred_on <= ? AND to_account_id = ?
        UNION ALL
        SELECT -amount_cents AS d FROM transactions WHERE kind = 'transfer' AND ${ACTIVE} AND occurred_on <= ? AND from_account_id = ?
      )
      SELECT COALESCE(SUM(d), 0) AS delta FROM deltas
    `).get(iso, accountId, iso, accountId, iso, accountId, iso, accountId)
    const acc = this.db.prepare('SELECT initial_balance_cents FROM accounts WHERE id = ?').get(accountId)
    return (acc?.initial_balance_cents ?? 0) + (row?.delta ?? 0)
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
      // 与 createAccount 保持同一套约束：只有信用账户才能设置额度、账单日与还款日。
      // 若不加这道校验，对现金/储蓄账户 update 一次就会写进信用字段，返回对象语义自相矛盾。
      if (row.type !== 'credit'
        && (input.creditLimitCents !== undefined || input.billingDay !== undefined || input.dueDay !== undefined)) {
        throw new CashbookError('INVALID_PARAM', `账户"${row.name}"不是信用账户（credit），不能设置信用额度、账单日或还款日`)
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
    // 第一步：精确匹配分类名时【必须】同时匹配 kind。
    // 原因：内置分类里存在跨收支重名/撞名（例如收入分类“红包”与支出分类“人情”的别名“红包”）。
    // 如果只比名称不看 kind，记一笔支出 category="红包" 会被归到收入分类“红包”名下，
    // 导致支出排行错位、对“人情”设置的预算统计不到这笔钱。
    for (const r of rows) {
      if (r.name === text && r.kind === kind) return r.name
    }
    // 第二步：按别名归并（只匹配同 kind 的分类；跨 kind 同名时继续走别名，如支出“红包”→人情）。
    for (const r of rows) {
      if (r.kind !== kind) continue
      const aliases = JSON.parse(r.aliases || '[]')
      if (aliases.some((a) => String(a).toLowerCase() === lower)) return r.name
    }
    return text
  }

  /** 列出全部分类（含别名与父分类 parent）。 */
  listCategories() {
    return this.db.prepare('SELECT name, kind, aliases, is_builtin, parent FROM categories ORDER BY kind, sort_order, name').all()
      .map((r) => ({
        name: r.name,
        kind: r.kind,
        aliases: JSON.parse(r.aliases || '[]'),
        builtin: r.is_builtin === 1,
        parent: r.parent ?? '',
      }))
  }

  /**
   * 返回某分类自身及其全部后代分类名（用于报表向上汇总与父分类预算统计）。
   * 例：购物 -> 日用，则 categoryWithDescendants('购物') = ['购物','日用']。
   */
  #categoryDescendants(name) {
    const rows = this.db.prepare('SELECT name, parent FROM categories').all()
    const childrenOf = new Map()
    for (const r of rows) {
      const p = r.parent ?? ''
      if (!childrenOf.has(p)) childrenOf.set(p, [])
      childrenOf.get(p).push(r.name)
    }
    const out = []
    const stack = [name]
    const seen = new Set()
    while (stack.length > 0) {
      const cur = stack.pop()
      if (seen.has(cur)) continue
      seen.add(cur)
      out.push(cur)
      for (const child of childrenOf.get(cur) ?? []) stack.push(child)
    }
    return out
  }

  /** 校验父分类：必须存在、同 kind、不是自己，且不能形成环。返回规范化后的父分类名（'' 表示无父级）。 */
  #validateCategoryParent(cat, kind, parent) {
    if (parent === undefined || parent === null || String(parent).trim() === '') return ''
    const pname = requireText(parent, '父分类', 30)
    if (pname === cat) throw new CashbookError('INVALID_PARAM', `分类"${cat}"不能把自己设为父分类`)
    const prow = this.db.prepare('SELECT * FROM categories WHERE name = ?').get(pname)
    if (!prow) throw new CashbookError('CATEGORY_NOT_FOUND', `父分类"${pname}"不存在，请先创建父分类`)
    if (prow.kind !== kind) throw new CashbookError('CATEGORY_KIND_CONFLICT', `父分类"${pname}"的类型是 ${prow.kind}，与子分类类型 ${kind} 不一致`)
    // 环检测：从父分类一路向上，若遇到自己说明成环
    let cursor = prow.parent ?? ''
    const visited = new Set([pname])
    while (cursor) {
      if (cursor === cat) throw new CashbookError('CATEGORY_CYCLE', `把"${pname}"设为"${cat}"的父分类会形成循环层级`)
      if (visited.has(cursor)) break
      visited.add(cursor)
      const up = this.db.prepare('SELECT parent FROM categories WHERE name = ?').get(cursor)
      cursor = up?.parent ?? ''
    }
    return pname
  }

  /**
   * 新增自定义分类（或给已有分类追加别名 / 调整父分类）。
   * 注意：同名分类已存在时【不会覆盖原有别名】——若 kind 一致则把新别名合并追加进去（保留内置/已有别名），
   * 若 kind 不一致则直接报错（同名分类不能同时属于支出与收入，否则分类归并会产生歧义）。
   * parent 可选：设置父分类形成层级（如 日用 → 购物），报表可按父分类向上汇总。
   */
  addCategory({ name, kind, aliases = [], parent }) {
    const cat = requireText(name, '分类名', 30)
    if (!['expense', 'income'].includes(kind)) {
      throw new CashbookError('INVALID_PARAM', '分类类型 kind 必须是 expense（支出）或 income（收入）')
    }
    const incoming = (Array.isArray(aliases) ? aliases : [aliases])
      .filter((a) => typeof a === 'string' && a.trim() !== '')
      .map((a) => requireText(a, '别名', 30))
    return this.#tx(() => {
      const existing = this.db.prepare('SELECT * FROM categories WHERE name = ?').get(cat)
      if (existing) {
        if (existing.kind !== kind) {
          throw new CashbookError(
            'CATEGORY_KIND_CONFLICT',
            `分类"${cat}"已存在且类型为 ${existing.kind}，不能按 ${kind} 类型新增同名分类；请换一个分类名，或用 action="alias" 给已有分类追加别名`,
          )
        }
        const nextParent = parent !== undefined ? this.#validateCategoryParent(cat, kind, parent) : (existing.parent ?? '')
        // 合并别名：保留原有别名，只追加尚未存在的新别名（大小写不敏感去重），最多保留 50 个。
        const merged = JSON.parse(existing.aliases || '[]')
        const seen = new Set(merged.map((a) => String(a).toLowerCase()))
        for (const al of incoming) {
          const key = al.toLowerCase()
          if (seen.has(key) || merged.length >= 50) continue
          seen.add(key)
          merged.push(al)
        }
        this.db.prepare('UPDATE categories SET aliases = ?, parent = ? WHERE name = ?').run(JSON.stringify(merged), nextParent, cat)
        return { name: cat, kind: existing.kind, aliases: merged, parent: nextParent }
      }
      const parentName = this.#validateCategoryParent(cat, kind, parent)
      const list = []
      const seen = new Set()
      for (const al of incoming) {
        const key = al.toLowerCase()
        if (seen.has(key) || list.length >= 20) continue
        seen.add(key)
        list.push(al)
      }
      this.db.prepare(`
        INSERT INTO categories (name, kind, aliases, is_builtin, sort_order, parent) VALUES (?, ?, ?, 0, 999, ?)
      `).run(cat, kind, JSON.stringify(list), parentName)
      return { name: cat, kind, aliases: list, parent: parentName }
    })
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
  /** 规范化标签数组：去重（大小写不敏感）、最多 10 个、每个最多 20 字。 */
  #normalizeTags(tags) {
    if (!Array.isArray(tags)) throw new CashbookError('INVALID_PARAM', 'tags 必须是字符串数组')
    const out = []
    const seen = new Set()
    for (const t of tags) {
      const text = requireText(t, '标签', 20)
      const key = text.toLowerCase()
      if (seen.has(key)) continue
      if (out.length >= 10) throw new CashbookError('INVALID_PARAM', '标签最多 10 个')
      seen.add(key)
      out.push(text)
    }
    return out
  }

  /** 规范化分类拆分明细：至少 2 项、每项金额为正整数分、合计必须等于交易总额。 */
  #normalizeSplits(splits, kind, amountCents) {
    if (kind === 'transfer') throw new CashbookError('INVALID_PARAM', '转账交易不支持分类拆分')
    if (!Array.isArray(splits) || splits.length < 2) {
      throw new CashbookError('INVALID_PARAM', '分类拆分明细 splits 至少需要 2 项')
    }
    if (splits.length > 20) throw new CashbookError('INVALID_PARAM', '分类拆分明细最多 20 项')
    const catKind = kind === 'income' ? 'income' : 'expense'
    const out = []
    let sum = 0
    for (const s of splits) {
      if (!s || typeof s.category !== 'string' || s.category.trim() === '') {
        throw new CashbookError('INVALID_PARAM', '拆分明细每项必须提供 category')
      }
      const category = this.normalizeCategory(catKind, s.category)
      const cents = s.amountCents
      if (!Number.isInteger(cents) || cents <= 0 || cents > MAX_AMOUNT_CENTS) {
        throw new CashbookError('INVALID_AMOUNT', `拆分明细金额必须为正整数分，收到 ${String(cents)}`)
      }
      const note = s.note !== undefined && s.note !== null && String(s.note).trim() !== ''
        ? requireText(s.note, '拆分备注', 100) : null
      out.push({ category, amountCents: cents, note })
      sum += cents
    }
    if (sum !== amountCents) {
      throw new CashbookError('INVALID_PARAM', `拆分明细合计 ¥${formatCents(sum)} 必须等于交易金额 ¥${formatCents(amountCents)}`)
    }
    return out
  }

  recordTransaction(input) {
    const { kind } = input
    if (!TX_KINDS.includes(kind)) {
      throw new CashbookError('INVALID_KIND', `交易类型 kind 必须是 expense / income / transfer，收到 "${String(kind)}"`)
    }
    // 多币种（v0.7.0）：currency 默认 CNY；外币交易需提供原币金额与汇率，amount_cents 存换算后的人民币分。
    const currency = input.currency !== undefined ? String(input.currency).trim().toUpperCase() : 'CNY'
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new CashbookError('INVALID_PARAM', `币种 currency 必须是 3 位字母代码（如 CNY / USD），收到 "${String(input.currency)}"`)
    }
    let amountCents = input.amountCents
    let originalAmountCents = null
    let exchangeRate = null
    if (currency !== 'CNY') {
      if (kind === 'transfer') throw new CashbookError('INVALID_PARAM', '多币种目前仅支持支出/收入交易，转账请使用 CNY')
      if (!Number.isInteger(input.originalAmountCents) || input.originalAmountCents <= 0 || input.originalAmountCents > MAX_AMOUNT_CENTS) {
        throw new CashbookError('INVALID_AMOUNT', `外币交易必须提供原币金额（正整数分），收到 ${String(input.originalAmountCents)}`)
      }
      exchangeRate = normalizeExchangeRate(input.exchangeRate)
      const converted = convertToBaseCents(input.originalAmountCents, exchangeRate)
      if (converted <= 0) throw new CashbookError('INVALID_AMOUNT', '换算后的人民币金额必须大于 0')
      if (amountCents !== undefined && amountCents !== converted) {
        throw new CashbookError('INVALID_AMOUNT', `amountCents 与外币换算结果不一致（换算结果 ${converted} 分）`)
      }
      amountCents = converted
      originalAmountCents = input.originalAmountCents
    }
    if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > MAX_AMOUNT_CENTS) {
      throw new CashbookError('INVALID_AMOUNT', `金额必须为正整数分（且不超过 ${MAX_AMOUNT_CENTS / 100} 元），收到 ${String(amountCents)}`)
    }
    const idempotencyKey = requireText(input.idempotencyKey, '幂等键 idempotencyKey', 128)
    const occurredOn = input.occurredOn !== undefined ? (parseIsoDate(input.occurredOn), input.occurredOn) : localTodayIso()
    // 已结账月份锁定：新交易不能记到已结账的月份里（幂等重试除外：先查幂等键，命中直接返回原结果）。
    this.#assertMonthOpen(occurredOn, '新交易')
    const merchant = input.merchant !== undefined ? requireText(input.merchant, '商户名', 80) : null
    const note = input.note !== undefined ? requireText(input.note, '备注', 200) : null
    const source = input.source ?? 'manual'
    if (!TX_SOURCES.includes(source)) {
      throw new CashbookError('INVALID_PARAM', `交易来源 source 必须是 ${TX_SOURCES.join(' / ')}，收到 "${String(source)}"`)
    }
    const tags = input.tags !== undefined ? this.#normalizeTags(input.tags) : []

    // 多人分摊（v0.7.0）：total = 自己的份额 + 其他人份额；其他人份额转为应收（source=iou 交易只影响余额，不计支出）。
    let splitWith = []
    let ownAmountCents = amountCents
    if (input.splitWith !== undefined) {
      if (kind !== 'expense') throw new CashbookError('INVALID_PARAM', '多人分摊目前仅支持支出交易（split_with）')
      if (currency !== 'CNY') throw new CashbookError('INVALID_PARAM', '多人分摊目前仅支持 CNY 交易')
      if (!Array.isArray(input.splitWith) || input.splitWith.length < 1 || input.splitWith.length > 20) {
        throw new CashbookError('INVALID_PARAM', 'splitWith 必须是 1~20 个 { name, amountCents } 的数组')
      }
      let othersSum = 0
      const seenNames = new Set()
      for (const s of input.splitWith) {
        if (!s || typeof s.name !== 'string' || s.name.trim() === '') {
          throw new CashbookError('INVALID_PARAM', '分摊对象必须提供 name（姓名）')
        }
        const name = requireText(s.name, '分摊对象姓名', 40)
        if (seenNames.has(name)) throw new CashbookError('INVALID_PARAM', `分摊对象"${name}"重复`)
        seenNames.add(name)
        if (!Number.isInteger(s.amountCents) || s.amountCents <= 0 || s.amountCents > MAX_AMOUNT_CENTS) {
          throw new CashbookError('INVALID_AMOUNT', `分摊对象"${name}"的金额必须为正整数分，收到 ${String(s.amountCents)}`)
        }
        othersSum += s.amountCents
        splitWith.push({ name, amountCents: s.amountCents })
      }
      if (othersSum >= amountCents) {
        throw new CashbookError('INVALID_PARAM', `其他人分摊合计 ¥${formatCents(othersSum)} 必须小于交易总额 ¥${formatCents(amountCents)}（自己至少要承担 1 分）`)
      }
      ownAmountCents = amountCents - othersSum
    }

    let category
    let splits = null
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
      if (input.splits !== undefined) {
        if (currency !== 'CNY') throw new CashbookError('INVALID_PARAM', '分类拆分目前仅支持 CNY 交易')
        splits = this.#normalizeSplits(input.splits, kind, amountCents)
        category = splits[0].category
      } else {
        const defaultCategory = kind === 'expense' ? '未分类' : '其他收入'
        // 用户给了分类就做别名归并；没给就使用默认值（“未分类”不参与归并）。
        category = input.category !== undefined ? this.normalizeCategory(kind, input.category) : defaultCategory
      }
    }

    return this.#tx(() => {
      // 第一步：在同一事务内先查幂等键。已存在说明这是同一次业务的重试，直接返回原结果，绝不重复入账。
      const existing = this.db.prepare('SELECT * FROM transactions WHERE idempotency_key = ?').get(idempotencyKey)
      if (existing) {
        return {
          transaction: this.#mapTx(existing),
          duplicated: true,
          // 如果同一个幂等键却传了不同的金额/类型，说明模型可能把两笔不同消费错用了同一个键，单独标记提醒！
          idempotencyMismatch: existing.amount_cents !== ownAmountCents || existing.kind !== kind,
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

      // 第三步：写入交易记录（多人分摊时这里写的是“自己承担的部分”，其他人份额随后写成应收）
      const id = randomUUID()
      const now = new Date().toISOString()
      this.db.prepare(`
        INSERT INTO transactions
          (id, idempotency_key, kind, amount_cents, account_id, from_account_id, to_account_id, category, merchant, note, occurred_on, created_at, source, currency, original_amount_cents, exchange_rate, tags)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, idempotencyKey, kind, ownAmountCents, accountId, fromAccountId, toAccountId,
        category, merchant, note, occurredOn, now, source,
        currency, originalAmountCents, exchangeRate, JSON.stringify(tags),
      )
      if (splits) {
        const insSplit = this.db.prepare('INSERT INTO transaction_splits (id, tx_id, category, amount_cents, note) VALUES (?, ?, ?, ?, ?)')
        for (const s of splits) insSplit.run(randomUUID(), id, s.category, s.amountCents, s.note)
      }
      // 多人分摊：为每位其他人的份额生成一条应收（iou）与对应的 source='iou' 资金流出交易（不计支出统计）。
      const splitIous = []
      if (splitWith.length > 0) {
        const insIou = this.db.prepare(`
          INSERT INTO ious (id, kind, title, counterparty, amount_cents, settled_cents, status, occurred_on, due_on, note, create_tx_id, created_at, updated_at)
          VALUES (?, 'receivable', ?, ?, ?, 0, 'open', ?, NULL, ?, ?, ?, ?)
        `)
        const insIouTx = this.db.prepare(`
          INSERT INTO transactions
            (id, idempotency_key, kind, amount_cents, account_id, category, merchant, note, occurred_on, created_at, source, currency, tags)
          VALUES (?, ?, 'expense', ?, ?, '应收垫付', ?, ?, ?, ?, 'iou', 'CNY', '[]')
        `)
        const label = merchant || category || '消费'
        splitWith.forEach((s, index) => {
          const iouId = randomUUID()
          const txId = randomUUID()
          insIouTx.run(txId, `${idempotencyKey}:split:${index}`, s.amountCents, accountId, s.name, `分摊：${label}（总额 ¥${formatCents(amountCents)}）`, occurredOn, now)
          insIou.run(iouId, `${label} 分摊-${s.name}`, s.name, s.amountCents, occurredOn, `分摊自：${label}`, txId, now, now)
          splitIous.push(this.#mapIou(this.db.prepare('SELECT * FROM ious WHERE id = ?').get(iouId)))
        })
      }
      const inserted = this.db.prepare('SELECT * FROM transactions WHERE id = ?').get(id)
      const out = {
        transaction: this.#mapTx(inserted),
        duplicated: false,
        idempotencyMismatch: false,
        balancesAfter: this.#involvedBalances(inserted),
      }
      if (splitIous.length > 0) out.splitIous = splitIous
      return out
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
      this.#assertMonthOpen(row.occurred_on, '该交易')
      if (patch.occurredOn !== undefined) {
        parseIsoDate(patch.occurredOn)
        this.#assertMonthOpen(patch.occurredOn, '修改后的交易')
      }

      const amountCents = patch.amountCents !== undefined ? patch.amountCents : row.amount_cents
      if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > MAX_AMOUNT_CENTS) {
        throw new CashbookError('INVALID_AMOUNT', `金额必须为正整数分，收到 ${String(amountCents)}`)
      }
      const occurredOn = patch.occurredOn !== undefined ? (parseIsoDate(patch.occurredOn), patch.occurredOn) : row.occurred_on
      const merchant = patch.merchant !== undefined ? requireText(patch.merchant, '商户名', 80) : row.merchant
      const note = patch.note !== undefined ? requireText(patch.note, '备注', 200) : row.note
      const tags = patch.tags !== undefined ? this.#normalizeTags(patch.tags) : JSON.parse(row.tags || '[]')
      let splits = null
      let clearSplits = false
      if (patch.splits !== undefined) {
        if (Array.isArray(patch.splits) && patch.splits.length === 0) clearSplits = true
        else splits = this.#normalizeSplits(patch.splits, row.kind, amountCents)
      } else if (row.amount_cents !== amountCents) {
        const hasSplits = this.db.prepare('SELECT 1 AS hit FROM transaction_splits WHERE tx_id = ? LIMIT 1').get(row.id)
        if (hasSplits) {
          throw new CashbookError('INVALID_PARAM', '该交易已拆分分类，修改金额时必须同时提供新的 splits（合计等于新金额），或传 splits: [] 清除拆分')
        }
      }
      let category
      if (splits) category = splits[0].category
      else if (patch.category !== undefined) category = this.normalizeCategory(row.kind === 'income' ? 'income' : 'expense', patch.category)
      else category = row.category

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
          account_id = ?, from_account_id = ?, to_account_id = ?, updated_at = ?, tags = ?
        WHERE id = ?
      `).run(amountCents, category, merchant, note, occurredOn, accountId, fromAccountId, toAccountId, new Date().toISOString(), JSON.stringify(tags), row.id)
      // 分类拆分：传了 splits 就整体替换（空数组表示清除拆分）。
      if (patch.splits !== undefined) {
        this.db.prepare('DELETE FROM transaction_splits WHERE tx_id = ?').run(row.id)
        if (splits) {
          const insSplit = this.db.prepare('INSERT INTO transaction_splits (id, tx_id, category, amount_cents, note) VALUES (?, ?, ?, ?, ?)')
          for (const s of splits) insSplit.run(randomUUID(), row.id, s.category, s.amountCents, s.note)
        }
      }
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
      this.#assertMonthOpen(row.occurred_on, '该交易')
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
      // 幂等保护：先按幂等键查重，再计算差额。
      // 如果只在 delta === 0 时提前返回，那么首次对账后又发生新交易时，用同一个键重试会重新算出非零差额
      // 并撞上 idempotency_key 唯一索引，抛出原始 SQLite 错误而不是幂等返回原结果。
      const existing = this.db.prepare('SELECT * FROM transactions WHERE idempotency_key = ?').get(key)
      if (existing) {
        if (existing.source !== 'reconcile') {
          throw new CashbookError('IDEMPOTENCY_CONFLICT', `幂等键 "${key}" 已被另一笔非对账交易占用，请为本次对账生成新的唯一幂等键`)
        }
        // 同一次对账的重试：直接返回原调整交易与当前余额，不再写入新记录。
        const delta = existing.kind === 'income' ? existing.amount_cents : -existing.amount_cents
        return {
          changed: true,
          duplicated: true,
          delta_cents: delta,
          transaction: this.#mapTx(existing),
          balancesAfter: this.#involvedBalances(existing),
        }
      }
      const acc = this.#resolveActiveAccount(account, '对账')
      const current = this.#balanceOf(acc.id).balance_cents
      const delta = actualBalanceCents - current
      if (delta === 0) {
        return { changed: false, account: this.#formatAccount({ ...acc, balance_cents: current }), delta_cents: 0 }
      }
      const today = localTodayIso()
      this.#assertMonthOpen(today, '余额调整')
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
    let tags = []
    try { tags = JSON.parse(row.tags || '[]') } catch { tags = [] }
    const splitRows = this.db.prepare('SELECT category, amount_cents, note FROM transaction_splits WHERE tx_id = ? ORDER BY rowid').all(row.id)
    const currency = row.currency ?? 'CNY'
    const originalCents = row.original_amount_cents ?? row.amount_cents
    const out = {
      id: row.id,
      kind: row.kind,
      amount_cents: row.amount_cents,
      amount_yuan: formatCents(row.amount_cents),
      currency,
      original_amount_cents: originalCents,
      original_amount_yuan: formatCents(originalCents),
      exchange_rate: row.exchange_rate ?? '1',
      category: row.category,
      occurred_on: row.occurred_on,
      merchant: row.merchant ?? '',
      note: row.note ?? '',
      tags,
      splits: splitRows.map((s) => ({
        category: s.category,
        amount_cents: s.amount_cents,
        amount_yuan: formatCents(s.amount_cents),
        note: s.note ?? '',
      })),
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
    const statFilter = `occurred_on >= ? AND occurred_on < ? AND ${ACTIVE} AND source NOT IN ('reconcile', 'iou')`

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

    // 支出分类排行（拆分感知）：有拆分的交易按拆分行归属分类，未拆分的按交易本身分类。
    // 最多保留前 20 类，超出的合并为一行，防止模型乱建 100 个分类撑爆上下文。
    const rawCats = this.db.prepare(`
      SELECT category, SUM(amt) AS total_cents, COUNT(*) AS cnt FROM (
        SELECT s.category AS category, s.amount_cents AS amt
        FROM transaction_splits s JOIN transactions t ON t.id = s.tx_id
        WHERE t.occurred_on >= ? AND t.occurred_on < ? AND t.voided_at IS NULL AND t.source NOT IN ('reconcile', 'iou') AND t.kind = 'expense'
        UNION ALL
        SELECT t.category AS category, t.amount_cents AS amt
        FROM transactions t
        WHERE t.occurred_on >= ? AND t.occurred_on < ? AND t.voided_at IS NULL AND t.source NOT IN ('reconcile', 'iou') AND t.kind = 'expense'
          AND NOT EXISTS (SELECT 1 FROM transaction_splits s WHERE s.tx_id = t.id)
      )
      GROUP BY category
      ORDER BY total_cents DESC, category ASC
    `).all(start, nextStart, start, nextStart)
    const parentMap = new Map(this.db.prepare('SELECT name, parent FROM categories').all().map((c) => [c.name, c.parent ?? '']))
    const categories = rawCats.slice(0, 20).map((r) => ({
      category: r.category,
      parent: parentMap.get(r.category) ?? '',
      expense_cents: r.total_cents,
      expense_yuan: formatCents(r.total_cents),
      count: r.cnt,
    }))
    if (rawCats.length > 20) {
      const rest = rawCats.slice(20)
      const restCents = rest.reduce((acc, r) => acc + r.total_cents, 0)
      categories.push({
        category: `其余 ${rest.length} 个分类合计`,
        parent: '',
        expense_cents: restCents,
        expense_yuan: formatCents(restCents),
        count: rest.reduce((acc, r) => acc + r.cnt, 0),
      })
    }

    // 预算核对（v0.6.0）：支持月度/年度、按账户、结转（rollover）与 80%/100% 阈值分级。
    const budgets = this.#evaluateBudgets({ month, monthStart: start, nextStart })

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
      // 层级 + 拆分：父分类查询包含子分类；已拆分交易按拆分行匹配分类。
      const cats = this.#categoryDescendants(this.normalizeCategory(kindForNorm, input.category))
      const ph = cats.map(() => '?').join(', ')
      where.push(`(category IN (${ph}) OR EXISTS (SELECT 1 FROM transaction_splits s WHERE s.tx_id = transactions.id AND s.category IN (${ph})))`)
      params.push(...cats, ...cats)
    }
    if (input.tag !== undefined) {
      const tag = requireText(input.tag, '标签', 20)
      where.push('EXISTS (SELECT 1 FROM json_each(transactions.tags) WHERE json_each.value = ?)')
      params.push(tag)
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
        COALESCE(SUM(CASE WHEN kind = 'expense' AND source NOT IN ('reconcile', 'iou') THEN amount_cents ELSE 0 END), 0) AS expense_cents,
        COALESCE(SUM(CASE WHEN kind = 'income' AND source NOT IN ('reconcile', 'iou') THEN amount_cents ELSE 0 END), 0) AS income_cents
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
      // - possible_duplicate：与已有记录金额相同、日期相差 ≤2 天、商户名一致/包含/相似 -> 待确认匹配，默认跳过；
      // - new：全新记录。
      // 注意：外部单号去重按“任意来源”查（链接到已有手工交易后，该交易可能仍是 source='manual'）。
      const externalStmt = this.db.prepare('SELECT 1 FROM transactions WHERE external_id = ? LIMIT 1')
      const seenExternal = new Set()
      const dateCandidates = new Map()
      const candidateFor = (iso) => {
        if (!dateCandidates.has(iso)) {
          const list = this.db.prepare(
            `SELECT id, occurred_on, kind, amount_cents, merchant, note FROM transactions WHERE ${ACTIVE} AND source NOT IN ('reconcile', 'iou') AND occurred_on = ?`,
          ).all(iso)
          dateCandidates.set(iso, list)
        }
        return dateCandidates.get(iso)
      }
      // 候选匹配：金额与方向相同 + 日期相差 ≤2 天 + 商户相似（归一化一致/包含/二元组 Dice ≥ 0.5）。
      const findCandidates = (row) => {
        const merchant = String(row.merchant ?? '').trim()
        if (!merchant) return [] // 没有商户名不做候选匹配，避免同日同额的合法多笔被误杀
        const hits = []
        for (let delta = -2; delta <= 2; delta += 1) {
          const iso = shiftIsoDate(row.occurred_on, delta)
          for (const c of candidateFor(iso)) {
            if (c.kind !== row.kind || c.amount_cents !== row.amount_cents) continue
            const sim = merchantSimilarity(merchant, c.merchant)
            if (!sim) continue
            hits.push({
              tx: c,
              score: sim.score,
              dayDiff: daysBetweenIso(row.occurred_on, c.occurred_on),
              reason: `金额相同、日期相差 ${daysBetweenIso(row.occurred_on, c.occurred_on)} 天、${sim.reason}`,
            })
          }
        }
        hits.sort((a, b) => (b.score - a.score) || (a.dayDiff - b.dayDiff))
        return hits.slice(0, 3)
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
        } else if (findCandidates(row).length > 0) {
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

  /** 为一条暂存行查找已有交易候选（金额/方向相同、日期相差 ≤2 天、商户相似），供预览展示待确认匹配。 */
  #findImportCandidates(row) {
    const merchant = String(row.merchant ?? '').trim()
    if (!merchant) return []
    const hits = []
    for (let delta = -2; delta <= 2; delta += 1) {
      const iso = shiftIsoDate(row.occurred_on, delta)
      const list = this.db.prepare(
        `SELECT id, occurred_on, kind, amount_cents, merchant FROM transactions WHERE ${ACTIVE} AND source NOT IN ('reconcile', 'iou') AND occurred_on = ?`,
      ).all(iso)
      for (const c of list) {
        if (c.kind !== row.kind || c.amount_cents !== row.amount_cents) continue
        const sim = merchantSimilarity(merchant, c.merchant)
        if (!sim) continue
        const dayDiff = daysBetweenIso(row.occurred_on, c.occurred_on)
        hits.push({
          transaction_id: c.id,
          occurred_on: c.occurred_on,
          kind: c.kind,
          amount_cents: c.amount_cents,
          amount_yuan: formatCents(c.amount_cents),
          merchant: this.#maskMerchant(c.merchant),
          score: sim.score,
          day_diff: dayDiff,
          reason: `金额相同、日期相差 ${dayDiff} 天、${sim.reason}`,
        })
      }
    }
    hits.sort((a, b) => (b.score - a.score) || (a.day_diff - b.day_diff))
    return hits.slice(0, 3)
  }

  /** 读取一次导入的预览信息（批次统计 + 支付方式分布 + 分类分布 + 脱敏样例 + 待确认候选匹配）。 */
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
      // 待确认匹配（对账工作流）：列出疑似重复行及其候选已有交易，供用户决定跳过、导入还是链接到已有交易。
      // 为控制上下文体积最多展示 10 条疑似重复行；商户名沿用脱敏口径。
      candidate_matches: staging
        .filter((s) => s.dedupe_status === 'possible_duplicate')
        .slice(0, 10)
        .map((s) => ({
          row_no: s.row_no,
          occurred_on: s.occurred_on,
          kind: s.kind,
          amount_yuan: formatCents(s.amount_cents),
          merchant: this.#maskMerchant(s.merchant),
          candidates: this.#findImportCandidates(s),
        })),
    }
  }

  /**
   * 提交导入（commit 阶段）：把暂存行在【单个事务】里写成正式交易。
   * 账户解析顺序：支付方式精确映射(account_map) → 大小写不敏感映射 → 恰好等于某个账户名 → default_account。
   * 任何待导入行无法解析账户时整批拒绝（先校验后写入，不会写一半）。
   * @param {{
   *   batchId: string, accountMap?: Record<string,string>, defaultAccount?: string,
   *   includePossibleDuplicates?: boolean,
   *   links?: Array<{ rowNo: number, txId: string }>,
   * }} input links：把指定暂存行“链接”到已有交易（不新建交易，只给已有交易补上外部单号），用于对账匹配。
   */
  commitImport({ batchId, accountMap = {}, defaultAccount, includePossibleDuplicates = false, links = [] }) {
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

      // 第一步之一：预检“链接到已有交易”的决策（对账匹配）：行必须存在、交易有效且金额/方向一致、日期相差 ≤2 天。
      const linkMap = new Map()
      for (const item of Array.isArray(links) ? links : []) {
        if (!item || !Number.isInteger(item.rowNo) || typeof item.txId !== 'string' || item.txId.trim() === '') {
          throw new CashbookError('IMPORT_LINK_INVALID', 'links 每项必须包含整数 rowNo 与非空 txId')
        }
        if (linkMap.has(item.rowNo)) {
          throw new CashbookError('IMPORT_LINK_INVALID', `暂存行 ${item.rowNo} 被重复指定链接`)
        }
        linkMap.set(item.rowNo, item.txId.trim())
      }
      const linkedPlan = []
      const linkedTxIds = new Set()
      for (const [rowNo, txId] of linkMap) {
        const row = staging.find((s) => s.row_no === rowNo)
        if (!row) throw new CashbookError('IMPORT_LINK_INVALID', `找不到第 ${rowNo} 行暂存记录，无法链接`)
        if (row.dedupe_status === 'duplicate_external') {
          throw new CashbookError('IMPORT_LINK_INVALID', `第 ${rowNo} 行外部单号已导入过（duplicate_external），不能再次链接`)
        }
        const tx = this.db.prepare('SELECT * FROM transactions WHERE id = ?').get(txId)
        if (!tx) throw new CashbookError('IMPORT_LINK_INVALID', `要链接的交易 "${txId}" 不存在`)
        if (tx.voided_at) throw new CashbookError('IMPORT_LINK_INVALID', `要链接的交易 "${txId}" 已作废，不能链接`)
        if (tx.kind !== row.kind || tx.amount_cents !== row.amount_cents) {
          throw new CashbookError('IMPORT_LINK_INVALID', `第 ${rowNo} 行（${row.kind} ¥${formatCents(row.amount_cents)}）与交易 "${txId}"（${tx.kind} ¥${formatCents(tx.amount_cents)}）金额或方向不一致，不能链接`)
        }
        if (daysBetweenIso(tx.occurred_on, row.occurred_on) > 2) {
          throw new CashbookError('IMPORT_LINK_INVALID', `第 ${rowNo} 行与交易 "${txId}" 日期相差超过 2 天，不能链接`)
        }
        if (tx.external_id && tx.external_id !== row.external_id) {
          throw new CashbookError('IMPORT_LINK_INVALID', `交易 "${txId}" 已关联其他外部单号（${tx.external_id}），不能重复链接`)
        }
        if (row.external_id) {
          const other = this.db.prepare('SELECT id FROM transactions WHERE external_id = ? AND id != ? LIMIT 1').get(row.external_id, tx.id)
          if (other) throw new CashbookError('IMPORT_LINK_INVALID', `外部单号 ${row.external_id} 已被另一笔交易（${other.id}）占用`)
        }
        if (linkedTxIds.has(tx.id)) throw new CashbookError('IMPORT_LINK_INVALID', `交易 "${txId}" 被多行暂存记录重复链接`)
        this.#assertMonthOpen(tx.occurred_on, '被链接交易')
        linkedTxIds.add(tx.id)
        linkedPlan.push({ row, tx })
      }

      // 第一步之二：全量预检（账户映射），任何一笔无法解析都整批拒绝，避免“导了一半”。
      const pending = []
      const unmapped = new Map()
      for (const row of staging) {
        if (linkMap.has(row.row_no)) continue // 已指定链接到已有交易，不新建交易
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
      // 已结账月份锁定：任何待入账行落在已结账月份，整批拒绝（不写一半）。
      for (const { row } of pending) this.#assertMonthOpen(row.occurred_on, '导入交易')

      // 第二步：正式写入（单事务内）。
      const now = new Date().toISOString()
      const insertTx = this.db.prepare(`
        INSERT INTO transactions
          (id, idempotency_key, kind, amount_cents, account_id, category, merchant, note, occurred_on, created_at, source, external_id, import_batch_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'import', ?, ?)
      `)
      let imported = 0
      // 按【实际入账】的行重新累计收入/支出：提交时可能因为 includePossibleDuplicates=true 多入账，
      // 或因并发外部单号冲突被跳过，批次统计必须以最终写入结果为准，否则与导入记录展示不一致。
      let importedIncomeCents = 0
      let importedExpenseCents = 0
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
        if (row.kind === 'income') importedIncomeCents += row.amount_cents
        else importedExpenseCents += row.amount_cents
      }
      // 链接到已有交易：不新建交易，只给已有交易补上外部单号（不改 source，因此回滚本批次不会作废它）。
      let linked = 0
      const updateLinkedTx = this.db.prepare('UPDATE transactions SET external_id = ?, updated_at = ? WHERE id = ?')
      const markStaging = this.db.prepare('UPDATE import_staging SET import_status = ?, tx_id = ? WHERE id = ?')
      for (const { row, tx } of linkedPlan) {
        if (!tx.external_id) updateLinkedTx.run(row.external_id || null, now, tx.id)
        markStaging.run('imported', tx.id, row.id)
        linked += 1
      }
      this.db.prepare("UPDATE import_staging SET import_status = 'skipped' WHERE batch_id = ? AND import_status = 'pending'").run(batch.id)
      this.db.prepare("UPDATE import_batches SET status = 'committed', committed_at = ?, imported_count = ?, income_cents = ?, expense_cents = ?, linked_count = ? WHERE id = ?")
        .run(now, imported, importedIncomeCents, importedExpenseCents, linked, batch.id)
      return {
        batch_id: batch.id,
        imported_count: imported,
        linked_count: linked,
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
        linked_count: b.linked_count ?? 0,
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

  /**
   * 统计某分类/某账户在一段半开区间 [start, endExclusive) 内的支出合计（排除余额校准与应收应付）。
   * category='*' 表示全部分类；account='' 表示全部账户。
   * v0.7.0：拆分感知（按拆分行归属分类）+ 层级汇总（父分类预算自动包含子分类支出）。
   */
  #expenseForRange({ category, account, start, endExclusive }) {
    if (category === '*') {
      const where = [`voided_at IS NULL`, `kind = 'expense'`, `source NOT IN ('reconcile', 'iou')`, 'occurred_on >= ?', 'occurred_on < ?']
      const params = [start, endExclusive]
      if (account) {
        where.push('account_id = (SELECT id FROM accounts WHERE name = ?)')
        params.push(account)
      }
      const row = this.db.prepare(`SELECT COALESCE(SUM(amount_cents), 0) AS total FROM transactions WHERE ${where.join(' AND ')}`).get(...params)
      return row?.total ?? 0
    }
    const cats = this.#categoryDescendants(category)
    const placeholders = cats.map(() => '?').join(', ')
    const accountSql = account ? ' AND account_id = (SELECT id FROM accounts WHERE name = ?)' : ''
    const params = [start, endExclusive, ...cats]
    if (account) params.push(account)
    params.push(start, endExclusive, ...cats)
    if (account) params.push(account)
    const row = this.db.prepare(`
      SELECT COALESCE(SUM(amt), 0) AS total FROM (
        SELECT s.amount_cents AS amt
        FROM transaction_splits s JOIN transactions t ON t.id = s.tx_id
        WHERE t.voided_at IS NULL AND t.kind = 'expense' AND t.source NOT IN ('reconcile', 'iou')
          AND t.occurred_on >= ? AND t.occurred_on < ? AND s.category IN (${placeholders})${accountSql.replace('account_id', 't.account_id')}
        UNION ALL
        SELECT t.amount_cents AS amt
        FROM transactions t
        WHERE t.voided_at IS NULL AND t.kind = 'expense' AND t.source NOT IN ('reconcile', 'iou')
          AND t.occurred_on >= ? AND t.occurred_on < ? AND t.category IN (${placeholders})${accountSql.replace('account_id', 't.account_id')}
          AND NOT EXISTS (SELECT 1 FROM transaction_splits s WHERE s.tx_id = t.id)
      )
    `).get(...params)
    return row?.total ?? 0
  }

  /**
   * 评估全部预算在指定月份的执行情况。
   * - monthly：统计该自然月支出；rollover=true 时把上一个月的剩余（可为负）结转到本月，effective = 基础额度 + 上月剩余。
   * - yearly：统计该年 1 月 1 日至查询月末的支出；rollover=true 时把上一整年的剩余结转到本年。
   * - account 非空：只统计该账户名下的支出。
   * - alert_level：spent 超过 effective → exceeded；使用率 ≥80% → warning；否则 ok。
   */
  #evaluateBudgets({ month, monthStart, nextStart }) {
    const rows = this.db.prepare('SELECT category, period, account, amount_cents, rollover FROM budgets ORDER BY category, period, account').all()
    const y = Number(month.slice(0, 4))
    const m = Number(month.slice(5, 7))
    return rows.map((b) => {
      const baseCents = b.amount_cents
      let spentCents
      let effectiveCents = baseCents
      if (b.period === 'yearly') {
        const yearStart = `${y}-01-01`
        spentCents = this.#expenseForRange({ category: b.category, account: b.account, start: yearStart, endExclusive: nextStart })
        if (b.rollover === 1) {
          const prevYearSpent = this.#expenseForRange({ category: b.category, account: b.account, start: `${y - 1}-01-01`, endExclusive: yearStart })
          effectiveCents = baseCents + (baseCents - prevYearSpent)
        }
      } else {
        spentCents = this.#expenseForRange({ category: b.category, account: b.account, start: monthStart, endExclusive: nextStart })
        if (b.rollover === 1) {
          const prev = addMonths(month, -1)
          const prevStart = `${prev}-01`
          const prevSpent = this.#expenseForRange({ category: b.category, account: b.account, start: prevStart, endExclusive: monthStart })
          effectiveCents = baseCents + (baseCents - prevSpent)
        }
      }
      // 结转后有效额度可能 ≤0（连续超支），此时保底按 0 计算剩余与使用率，避免除零/负数比例。
      const budgetForPercent = Math.max(effectiveCents, 1)
      const remainingCents = effectiveCents - spentCents
      const usedPercent = Math.round((spentCents / budgetForPercent) * 1000) / 10
      const overBudget = remainingCents < 0
      const alertLevel = overBudget ? 'exceeded' : (usedPercent >= 80 ? 'warning' : 'ok')
      return {
        category: b.category,
        period: b.period,
        account: b.account ?? '',
        rollover: b.rollover === 1,
        budget_cents: baseCents,
        budget_yuan: formatCents(baseCents),
        effective_budget_cents: effectiveCents,
        effective_budget_yuan: formatCents(effectiveCents),
        spent_cents: spentCents,
        spent_yuan: formatCents(spentCents),
        remaining_cents: remainingCents,
        remaining_yuan: formatCents(remainingCents),
        used_percent: usedPercent,
        over_budget: overBudget,
        alert_level: alertLevel,
      }
    })
  }

  /** 设置（新增或覆盖）预算：支持月度/年度、按账户、结转。 */
  setBudget({ category, amountCents, period = 'monthly', account = '', rollover = false }) {
    const cat = this.normalizeCategory('expense', category)
    if (cat === '转账') {
      throw new CashbookError('INVALID_BUDGET_CATEGORY', '转账（含信用卡还款）不计入支出，因此不能对"转账"设置支出预算')
    }
    if (!['monthly', 'yearly'].includes(period)) {
      throw new CashbookError('INVALID_PARAM', `预算周期 period 必须是 monthly 或 yearly，收到 "${String(period)}"`)
    }
    if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > MAX_AMOUNT_CENTS) {
      throw new CashbookError('INVALID_AMOUNT', `预算金额必须为正整数分，收到 ${String(amountCents)}`)
    }
    let accName = ''
    if (account !== undefined && account !== null && String(account).trim() !== '') {
      accName = this.#resolveActiveAccount(account, '预算账户').name
    }
    const roll = rollover ? 1 : 0
    return this.#tx(() => {
      const now = new Date().toISOString()
      this.db.prepare(`
        INSERT INTO budgets (category, period, account, amount_cents, rollover, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(category, period, account) DO UPDATE SET
          amount_cents = excluded.amount_cents, rollover = excluded.rollover, updated_at = excluded.updated_at
      `).run(cat, period, accName, amountCents, roll, now)
      this.db.prepare(`
        INSERT INTO budget_history (category, period, account, amount_cents, rollover, action, changed_at)
        VALUES (?, ?, ?, ?, ?, 'set', ?)
      `).run(cat, period, accName, amountCents, roll, now)
      return {
        category: cat, period, account: accName, rollover: roll === 1,
        amount_cents: amountCents, amount_yuan: formatCents(amountCents),
      }
    })
  }

  /** 删除一条预算（同样写入变更历史）。 */
  deleteBudget({ category, period = 'monthly', account = '' }) {
    const cat = category === '*' ? '*' : this.normalizeCategory('expense', category)
    if (!['monthly', 'yearly'].includes(period)) {
      throw new CashbookError('INVALID_PARAM', `预算周期 period 必须是 monthly 或 yearly，收到 "${String(period)}"`)
    }
    const accName = account === undefined || account === null ? '' : String(account).trim()
    return this.#tx(() => {
      const row = this.db.prepare('SELECT * FROM budgets WHERE category = ? AND period = ? AND account = ?').get(cat, period, accName)
      if (!row) throw new CashbookError('BUDGET_NOT_FOUND', `找不到预算：${cat} / ${period} / ${accName || '全部账户'}`)
      this.db.prepare('DELETE FROM budgets WHERE category = ? AND period = ? AND account = ?').run(cat, period, accName)
      this.db.prepare(`
        INSERT INTO budget_history (category, period, account, amount_cents, rollover, action, changed_at)
        VALUES (?, ?, ?, ?, ?, 'delete', ?)
      `).run(row.category, row.period, row.account, row.amount_cents, row.rollover, new Date().toISOString())
      return { deleted: true, category: row.category, period: row.period, account: row.account }
    })
  }

  /** 列出全部预算（月度/年度、按账户、结转标记）。 */
  listBudgets() {
    return this.db.prepare('SELECT category, period, account, amount_cents, rollover FROM budgets ORDER BY period, category, account').all()
      .map((b) => ({
        category: b.category,
        period: b.period,
        account: b.account ?? '',
        rollover: b.rollover === 1,
        amount_cents: b.amount_cents,
        amount_yuan: formatCents(b.amount_cents),
      }))
  }

  /** 列出预算变更历史（最近 limit 条，可按分类过滤）。 */
  listBudgetHistory({ category, limit = 50 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new CashbookError('INVALID_LIMIT', `limit 必须是 1~200 之间的整数，收到 ${String(limit)}`)
    }
    const params = []
    let where = ''
    if (category !== undefined) {
      const cat = category === '*' ? '*' : this.normalizeCategory('expense', category)
      where = 'WHERE category = ?'
      params.push(cat)
    }
    return this.db.prepare(`SELECT * FROM budget_history ${where} ORDER BY changed_at DESC, id DESC LIMIT ?`).all(...params, limit)
      .map((h) => ({
        id: h.id,
        category: h.category,
        period: h.period,
        account: h.account ?? '',
        amount_cents: h.amount_cents,
        amount_yuan: formatCents(h.amount_cents),
        rollover: h.rollover === 1,
        action: h.action,
        changed_at: h.changed_at,
      }))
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
        // 已结账月份不能再写入：跳过该月并推进游标，避免游标卡在锁定月份导致后续月份永远补不上。
        if (this.isMonthClosed(cursor)) {
          skipped.push({ rule: rule.title, reason: `月份 ${cursor} 已结账锁定，已跳过该月` })
          this.db.prepare('UPDATE recurring_rules SET last_generated_month = ?, updated_at = ? WHERE id = ?')
            .run(cursor, new Date().toISOString(), rule.id)
          cursor = addMonths(cursor, 1)
          continue
        }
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

  // ---------- 信用卡账期（v0.5.0） ----------

  /**
   * 按信用卡账单周期汇总某期账单。
   * 账期定义（以账单日 D 为例）：账单月 M 的账期 = 上月 D 日的次日 ~ 本月 D 日（含两端）。
   * 例：账单日 5 号，2027-02 账单覆盖 2027-01-06 ~ 2027-02-05；还款日 23 号则为 2027-02-23。
   * 若还款日 ≤ 账单日（如账单 25 号、还款 10 号），还款日落在下一个自然月。
   */
  creditStatement({ account, statementMonth } = {}) {
    const target = requireText(account, '账户名', 40)
    const acc = this.db.prepare('SELECT * FROM accounts WHERE name = ? OR id = ? ORDER BY (name = ?) DESC LIMIT 1')
      .get(target, target, target)
    if (!acc) throw new CashbookError('ACCOUNT_NOT_FOUND', `账户"${target}"不存在`)
    if (acc.type !== 'credit') {
      throw new CashbookError('INVALID_ACCOUNT_TYPE', `只有信用账户（credit）支持账期查询，"${acc.name}" 是 ${acc.type} 账户`)
    }
    if (acc.billing_day === null || acc.billing_day === undefined || acc.due_day === null || acc.due_day === undefined) {
      throw new CashbookError('CREDIT_DAYS_MISSING', `信用账户"${acc.name}"尚未设置账单日/还款日，请先用 cashbook_manage_account 设置 billing_day 与 due_day`)
    }
    const today = localTodayIso()
    const thisMonth = today.slice(0, 7)
    const todayDay = Number(today.slice(8, 10))
    // 默认账单月：今天还没到账单日 → 本期账单月就是本月；已过账单日 → 下一个账单月（当前未出账周期）。
    const month = statementMonth !== undefined
      ? statementMonth
      : (todayDay <= acc.billing_day ? thisMonth : addMonths(thisMonth, 1))
    if (!isValidMonth(month)) {
      throw new CashbookError('INVALID_MONTH', `账单月 statement_month 格式必须是 YYYY-MM，收到 "${String(statementMonth)}"`)
    }
    const prev = addMonths(month, -1)
    const prevBilling = dayInMonthIso(Number(prev.slice(0, 4)), Number(prev.slice(5, 7)), acc.billing_day)
    const periodStart = shiftIsoDate(prevBilling, 1)
    const periodEnd = dayInMonthIso(Number(month.slice(0, 4)), Number(month.slice(5, 7)), acc.billing_day)
    let dueDate
    if (acc.due_day > acc.billing_day) {
      dueDate = dayInMonthIso(Number(month.slice(0, 4)), Number(month.slice(5, 7)), acc.due_day)
    } else {
      const next = addMonths(month, 1)
      dueDate = dayInMonthIso(Number(next.slice(0, 4)), Number(next.slice(5, 7)), acc.due_day)
    }

    const openingCents = this.#balanceAsOf(acc.id, shiftIsoDate(periodStart, -1))
    const closingCents = this.#balanceAsOf(acc.id, periodEnd)
    const currentCents = this.#balanceOf(acc.id).balance_cents
    const agg = this.db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN kind = 'expense' AND source NOT IN ('reconcile', 'iou') AND account_id = ? THEN amount_cents ELSE 0 END), 0) AS purchases_cents,
        COALESCE(SUM(CASE WHEN kind = 'income' AND source NOT IN ('reconcile', 'iou') AND account_id = ? THEN amount_cents ELSE 0 END), 0) AS refunds_cents,
        COALESCE(SUM(CASE WHEN kind = 'transfer' AND to_account_id = ? THEN amount_cents ELSE 0 END), 0) AS payments_cents,
        COALESCE(SUM(CASE WHEN kind = 'transfer' AND from_account_id = ? THEN amount_cents ELSE 0 END), 0) AS transfers_out_cents,
        COALESCE(SUM(CASE WHEN source = 'reconcile' AND (account_id = ? OR from_account_id = ? OR to_account_id = ?)
          THEN CASE WHEN kind = 'income' THEN amount_cents ELSE -amount_cents END ELSE 0 END), 0) AS adjustments_cents,
        COALESCE(SUM(CASE WHEN source = 'iou' AND (account_id = ? OR from_account_id = ? OR to_account_id = ?)
          THEN CASE WHEN kind = 'income' THEN amount_cents ELSE -amount_cents END ELSE 0 END), 0) AS iou_net_cents,
        SUM(CASE WHEN (account_id = ? OR from_account_id = ? OR to_account_id = ?) THEN 1 ELSE 0 END) AS tx_count
      FROM transactions
      WHERE ${ACTIVE} AND occurred_on >= ? AND occurred_on <= ?
    `).get(
      acc.id, acc.id, acc.id, acc.id,
      acc.id, acc.id, acc.id,
      acc.id, acc.id, acc.id,
      acc.id, acc.id, acc.id,
      periodStart, periodEnd,
    )
    const cats = this.db.prepare(`
      SELECT category, SUM(amount_cents) AS total_cents, COUNT(*) AS cnt
      FROM transactions
      WHERE ${ACTIVE} AND kind = 'expense' AND account_id = ? AND source NOT IN ('reconcile', 'iou')
        AND occurred_on >= ? AND occurred_on <= ?
      GROUP BY category ORDER BY total_cents DESC, category ASC LIMIT 10
    `).all(acc.id, periodStart, periodEnd)
    const statementDueCents = closingCents < 0 ? -closingCents : 0
    const currentDebtCents = currentCents < 0 ? -currentCents : 0
    return {
      account: acc.name,
      statement_month: month,
      period_start: periodStart,
      period_end: periodEnd,
      due_date: dueDate,
      opening_balance_cents: openingCents,
      opening_balance_yuan: formatCents(openingCents),
      closing_balance_cents: closingCents,
      closing_balance_yuan: formatCents(closingCents),
      statement_due_cents: statementDueCents,
      statement_due_yuan: formatCents(statementDueCents),
      current_balance_cents: currentCents,
      current_balance_yuan: formatCents(currentCents),
      current_debt_cents: currentDebtCents,
      current_debt_yuan: formatCents(currentDebtCents),
      purchases_cents: agg.purchases_cents ?? 0,
      purchases_yuan: formatCents(agg.purchases_cents ?? 0),
      refunds_cents: agg.refunds_cents ?? 0,
      refunds_yuan: formatCents(agg.refunds_cents ?? 0),
      payments_cents: agg.payments_cents ?? 0,
      payments_yuan: formatCents(agg.payments_cents ?? 0),
      transfers_out_cents: agg.transfers_out_cents ?? 0,
      transfers_out_yuan: formatCents(agg.transfers_out_cents ?? 0),
      adjustments_cents: agg.adjustments_cents ?? 0,
      adjustments_yuan: formatCents(agg.adjustments_cents ?? 0),
      iou_net_cents: agg.iou_net_cents ?? 0,
      iou_net_yuan: formatCents(agg.iou_net_cents ?? 0),
      transaction_count: agg.tx_count ?? 0,
      categories: cats.map((c) => ({
        category: c.category,
        expense_cents: c.total_cents,
        expense_yuan: formatCents(c.total_cents),
        count: c.cnt,
      })),
    }
  }

  // ---------- 应收应付（v0.5.0） ----------

  #mapIou(row) {
    const remaining = row.amount_cents - row.settled_cents
    return {
      id: row.id,
      kind: row.kind,
      title: row.title,
      counterparty: row.counterparty ?? '',
      amount_cents: row.amount_cents,
      amount_yuan: formatCents(row.amount_cents),
      settled_cents: row.settled_cents,
      settled_yuan: formatCents(row.settled_cents),
      remaining_cents: remaining,
      remaining_yuan: formatCents(remaining),
      status: row.status,
      occurred_on: row.occurred_on,
      due_on: row.due_on ?? '',
      note: row.note ?? '',
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }

  /** 列出应收应付台账（默认只看未结清 open），并给出全部未结清的应收/应付合计。 */
  listIous({ kind, status = 'open', limit = 50 } = {}) {
    if (kind !== undefined && !IOU_KINDS.includes(kind)) {
      throw new CashbookError('INVALID_PARAM', `kind 必须是 ${IOU_KINDS.join(' / ')}`)
    }
    if (status !== 'all' && !IOU_STATUSES.includes(status)) {
      throw new CashbookError('INVALID_PARAM', `status 必须是 all / ${IOU_STATUSES.join(' / ')}`)
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new CashbookError('INVALID_LIMIT', `limit 必须是 1~100 之间的整数，收到 ${String(limit)}`)
    }
    const where = []
    const params = []
    if (kind !== undefined) { where.push('kind = ?'); params.push(kind) }
    if (status !== 'all') { where.push('status = ?'); params.push(status) }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const rows = this.db.prepare(`SELECT * FROM ious ${whereSql} ORDER BY (status = 'open') DESC, COALESCE(due_on, '9999-12-31') ASC, occurred_on DESC, rowid DESC LIMIT ?`)
      .all(...params, limit)
    const totals = this.db.prepare(`
      SELECT kind, COALESCE(SUM(amount_cents - settled_cents), 0) AS remaining_cents
      FROM ious WHERE status = 'open' GROUP BY kind
    `).all()
    const receivable = totals.find((t) => t.kind === 'receivable')?.remaining_cents ?? 0
    const payable = totals.find((t) => t.kind === 'payable')?.remaining_cents ?? 0
    return {
      count: rows.length,
      items: rows.map((r) => this.#mapIou(r)),
      summary: {
        receivable_remaining_cents: receivable,
        receivable_remaining_yuan: formatCents(receivable),
        payable_remaining_cents: payable,
        payable_remaining_yuan: formatCents(payable),
      },
    }
  }

  /**
   * 新建一笔应收（别人欠我：垫付/待报销）或应付（我欠别人：借入）。
   * 提供 account 时同时生成一笔 source='iou' 的资金交易（不计入收支统计，只改账户余额）：
   *   receivable：从账户流出（kind=expense）；payable：流入账户（kind=income）。
   * 不提供 account 则只做台账（例如报销：支出已单独记过，这里只登记“待收回多少”）。
   */
  createIou({ kind, title, counterparty, amountCents, occurredOn, dueOn, note, account }) {
    if (!IOU_KINDS.includes(kind)) throw new CashbookError('INVALID_PARAM', 'kind 必须是 receivable（应收）或 payable（应付）')
    const name = requireText(title, '应收应付名称', 60)
    const party = counterparty !== undefined && counterparty !== null && String(counterparty).trim() !== ''
      ? requireText(counterparty, '对方名称', 60) : ''
    if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > MAX_AMOUNT_CENTS) {
      throw new CashbookError('INVALID_AMOUNT', `金额必须为正整数分，收到 ${String(amountCents)}`)
    }
    const occurred = occurredOn !== undefined ? (parseIsoDate(occurredOn), occurredOn) : localTodayIso()
    let due = null
    if (dueOn !== undefined && dueOn !== null && String(dueOn).trim() !== '') {
      parseIsoDate(dueOn)
      if (dueOn < occurred) throw new CashbookError('INVALID_DATE', `到期日 ${dueOn} 不能早于发生日 ${occurred}`)
      due = dueOn
    }
    const memo = note !== undefined && note !== null && String(note).trim() !== '' ? requireText(note, '备注', 200) : null
    return this.#tx(() => {
      this.#assertMonthOpen(occurred, '应收应付')
      const acc = account !== undefined && account !== null && String(account).trim() !== ''
        ? this.#resolveActiveAccount(account, '应收应付账户') : null
      const id = randomUUID()
      const now = new Date().toISOString()
      let txRow = null
      if (acc) {
        const txId = randomUUID()
        const txKind = kind === 'receivable' ? 'expense' : 'income'
        const category = kind === 'receivable' ? '应收垫付' : '应付借入'
        this.db.prepare(`
          INSERT INTO transactions
            (id, idempotency_key, kind, amount_cents, account_id, category, merchant, note, occurred_on, created_at, source)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'iou')
        `).run(
          txId, `iou-create:${id}`, txKind, amountCents, acc.id, category,
          party || null, `${kind === 'receivable' ? '应收' : '应付'}：${name}`, occurred, now,
        )
        txRow = this.db.prepare('SELECT * FROM transactions WHERE id = ?').get(txId)
      }
      this.db.prepare(`
        INSERT INTO ious (id, kind, title, counterparty, amount_cents, settled_cents, status, occurred_on, due_on, note, create_tx_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 0, 'open', ?, ?, ?, ?, ?, ?)
      `).run(id, kind, name, party, amountCents, occurred, due, memo, txRow?.id ?? null, now, now)
      const iou = this.#mapIou(this.db.prepare('SELECT * FROM ious WHERE id = ?').get(id))
      const out = { iou }
      if (txRow) {
        out.transaction = this.#mapTx(txRow)
        out.balancesAfter = this.#involvedBalances(txRow)
      }
      return out
    })
  }

  /**
   * 核销（收回/归还）一笔应收应付的部分或全部金额。
   * 提供 account 时生成一笔 source='iou' 的交易反映资金回流/流出（不计入收支统计）。
   */
  settleIou({ id, amountCents, account, occurredOn, note }) {
    const key = requireText(id, '应收应付 id', 64)
    if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > MAX_AMOUNT_CENTS) {
      throw new CashbookError('INVALID_AMOUNT', `核销金额必须为正整数分，收到 ${String(amountCents)}`)
    }
    const occurred = occurredOn !== undefined ? (parseIsoDate(occurredOn), occurredOn) : localTodayIso()
    const memo = note !== undefined && note !== null && String(note).trim() !== '' ? requireText(note, '备注', 200) : null
    return this.#tx(() => {
      const row = this.db.prepare('SELECT * FROM ious WHERE id = ?').get(key)
      if (!row) throw new CashbookError('IOU_NOT_FOUND', `找不到应收应付记录 "${key}"`)
      if (row.status === 'voided') throw new CashbookError('IOU_VOIDED', '该应收应付已作废，不能核销')
      if (row.status === 'settled') throw new CashbookError('IOU_SETTLED', '该应收应付已全部结清')
      const remaining = row.amount_cents - row.settled_cents
      if (amountCents > remaining) {
        throw new CashbookError('IOU_OVER_SETTLE', `核销金额 ¥${formatCents(amountCents)} 超过剩余未结金额 ¥${formatCents(remaining)}`)
      }
      this.#assertMonthOpen(occurred, '核销')
      const acc = account !== undefined && account !== null && String(account).trim() !== ''
        ? this.#resolveActiveAccount(account, '核销账户') : null
      const now = new Date().toISOString()
      const settlementId = randomUUID()
      let txRow = null
      if (acc) {
        const txId = randomUUID()
        // receivable 收回 → 资金流入账户（income）；payable 还款 → 资金流出账户（expense）
        const txKind = row.kind === 'receivable' ? 'income' : 'expense'
        const category = row.kind === 'receivable' ? '应收收回' : '应付还款'
        this.db.prepare(`
          INSERT INTO transactions
            (id, idempotency_key, kind, amount_cents, account_id, category, merchant, note, occurred_on, created_at, source)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'iou')
        `).run(
          txId, `iou-settle:${settlementId}`, txKind, amountCents, acc.id, category,
          row.counterparty || null, `${row.kind === 'receivable' ? '收回' : '还款'}：${row.title}`, occurred, now,
        )
        txRow = this.db.prepare('SELECT * FROM transactions WHERE id = ?').get(txId)
      }
      this.db.prepare(`
        INSERT INTO iou_settlements (id, iou_id, amount_cents, account_id, tx_id, occurred_on, note, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(settlementId, row.id, amountCents, acc?.id ?? null, txRow?.id ?? null, occurred, memo, now)
      const settled = row.settled_cents + amountCents
      const status = settled === row.amount_cents ? 'settled' : 'open'
      this.db.prepare('UPDATE ious SET settled_cents = ?, status = ?, updated_at = ? WHERE id = ?').run(settled, status, now, row.id)
      const iou = this.#mapIou(this.db.prepare('SELECT * FROM ious WHERE id = ?').get(row.id))
      const out = {
        iou,
        settlement: {
          id: settlementId,
          amount_cents: amountCents,
          amount_yuan: formatCents(amountCents),
          occurred_on: occurred,
          note: memo ?? '',
        },
      }
      if (txRow) {
        out.transaction = this.#mapTx(txRow)
        out.balancesAfter = this.#involvedBalances(txRow)
      }
      return out
    })
  }

  /** 作废一笔尚未发生核销的应收应付（同时作废创建时生成的资金交易，恢复账户余额）。 */
  voidIou({ id, reason }) {
    const key = requireText(id, '应收应付 id', 64)
    const why = requireText(reason, '作废原因', 200)
    return this.#tx(() => {
      const row = this.db.prepare('SELECT * FROM ious WHERE id = ?').get(key)
      if (!row) throw new CashbookError('IOU_NOT_FOUND', `找不到应收应付记录 "${key}"`)
      if (row.status === 'voided') throw new CashbookError('IOU_VOIDED', '该应收应付已经作废')
      if (row.settled_cents > 0) {
        throw new CashbookError('IOU_HAS_SETTLEMENTS', '该应收应付已有核销记录，不能直接作废；请核对核销记录后处理')
      }
      this.#assertMonthOpen(row.occurred_on, '应收应付')
      const now = new Date().toISOString()
      let txRow = null
      if (row.create_tx_id) {
        const tx = this.db.prepare('SELECT * FROM transactions WHERE id = ?').get(row.create_tx_id)
        if (tx && !tx.voided_at) {
          this.db.prepare('UPDATE transactions SET voided_at = ?, void_reason = ?, updated_at = ? WHERE id = ?')
            .run(now, `作废应收应付：${why}`, now, tx.id)
          txRow = this.db.prepare('SELECT * FROM transactions WHERE id = ?').get(tx.id)
        }
      }
      this.db.prepare("UPDATE ious SET status = 'voided', updated_at = ? WHERE id = ?").run(now, row.id)
      const iou = this.#mapIou(this.db.prepare('SELECT * FROM ious WHERE id = ?').get(row.id))
      const out = { iou }
      if (txRow) {
        out.voidedTransaction = this.#mapTx(txRow)
        out.balancesAfter = this.#involvedBalances(txRow)
      }
      return out
    })
  }

  // ---------- 月度结账（v0.5.0） ----------

  /** 结账锁定某个月份，并把当月汇总快照存入 period_closes。 */
  closeMonth({ month, note } = {}) {
    if (!isValidMonth(month)) {
      throw new CashbookError('INVALID_MONTH', `月份 month 格式必须是 YYYY-MM，收到 "${String(month)}"`)
    }
    const currentMonth = localTodayIso().slice(0, 7)
    if (month > currentMonth) {
      throw new CashbookError('INVALID_MONTH', `不能对尚未到来的月份 ${month} 结账`)
    }
    const memo = note !== undefined && note !== null && String(note).trim() !== '' ? requireText(note, '结账备注', 200) : ''
    return this.#tx(() => {
      const existing = this.db.prepare('SELECT month FROM period_closes WHERE month = ?').get(month)
      if (existing) throw new CashbookError('PERIOD_ALREADY_CLOSED', `月份 ${month} 已经结账，如需重结请先 reopen`)
      const snapshot = this.summary({ month })
      const now = new Date().toISOString()
      this.db.prepare('INSERT INTO period_closes (month, closed_at, note, summary_json) VALUES (?, ?, ?, ?)')
        .run(month, now, memo, JSON.stringify(snapshot))
      return { month, closed_at: now, note: memo, summary: snapshot }
    })
  }

  /** 重新打开已结账月份（必须填写原因，便于审计）。 */
  reopenMonth({ month, reason } = {}) {
    if (!isValidMonth(month)) {
      throw new CashbookError('INVALID_MONTH', `月份 month 格式必须是 YYYY-MM，收到 "${String(month)}"`)
    }
    const why = requireText(reason, '重新打开原因', 200)
    return this.#tx(() => {
      const row = this.db.prepare('SELECT * FROM period_closes WHERE month = ?').get(month)
      if (!row) throw new CashbookError('PERIOD_NOT_CLOSED', `月份 ${month} 尚未结账`)
      this.db.prepare('DELETE FROM period_closes WHERE month = ?').run(month)
      return { month, reopened: true, previous_closed_at: row.closed_at, reason: why }
    })
  }

  /** 列出已结账月份（含结账时的收支快照摘要）。 */
  listClosedMonths({ limit = 24 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 120) {
      throw new CashbookError('INVALID_LIMIT', `limit 必须是 1~120 之间的整数，收到 ${String(limit)}`)
    }
    return this.db.prepare('SELECT * FROM period_closes ORDER BY month DESC LIMIT ?').all(limit)
      .map((r) => {
        let snap = {}
        try { snap = JSON.parse(r.summary_json ?? '{}') } catch { snap = {} }
        return {
          month: r.month,
          closed_at: r.closed_at,
          note: r.note ?? '',
          income_cents: snap.income_cents ?? 0,
          income_yuan: formatCents(snap.income_cents ?? 0),
          expense_cents: snap.expense_cents ?? 0,
          expense_yuan: formatCents(snap.expense_cents ?? 0),
          net_cents: snap.net_cents ?? 0,
          net_yuan: formatCents(snap.net_cents ?? 0),
        }
      })
  }

  // ---------- 每日摘要（v0.5.0，供定时任务/自动化调用） ----------

  /**
   * 汇总“今天需要关注的事”：未来 N 天账单日/还款日、即将到期的定期规则、预算预警、逾期/临期应收应付、
   * 月末/月初结账提醒、待确认导入批次。纯只读，不写库，供 DSH 定时任务每日/每周调用一次即可。
   */
  digest({ days = 7, todayIso } = {}) {
    if (!Number.isInteger(days) || days < 1 || days > 30) {
      throw new CashbookError('INVALID_DAYS', `days 必须是 1~30 之间的整数，收到 ${String(days)}`)
    }
    const today = todayIso !== undefined ? (parseIsoDate(todayIso), todayIso) : localTodayIso()
    const month = today.slice(0, 7)
    const endDate = shiftIsoDate(today, days)
    const todayDay = Number(today.slice(8, 10))
    const bills = this.upcomingBills({ days, fromDateIso: today }).events
    const recurringDue = []
    for (const rule of this.listRecurringRules()) {
      let ym = month
      let date = dayInMonthIso(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), rule.day_of_month)
      if (date < today) {
        ym = addMonths(month, 1)
        date = dayInMonthIso(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), rule.day_of_month)
      }
      if (date > endDate) continue
      const generated = Boolean(rule.last_generated_month) && rule.last_generated_month >= ym
      recurringDue.push({
        rule_id: rule.id,
        title: rule.title,
        kind: rule.kind,
        amount_cents: rule.amount_cents,
        amount_yuan: rule.amount_yuan,
        date,
        day_of_month: rule.day_of_month,
        generated,
      })
    }
    const summary = this.summary({ month })
    const budgetAlerts = summary.budgets
      .filter((b) => b.over_budget || b.used_percent >= 80)
      .map((b) => ({
        category: b.category,
        budget_cents: b.budget_cents,
        budget_yuan: b.budget_yuan,
        spent_cents: b.spent_cents,
        spent_yuan: b.spent_yuan,
        used_percent: b.used_percent,
        over_budget: b.over_budget,
      }))
    const openIous = this.listIous({ status: 'open', limit: 100 }).items
    const iouDue = openIous
      .filter((i) => i.due_on && i.due_on <= endDate)
      .sort((a, b) => (a.due_on < b.due_on ? -1 : a.due_on > b.due_on ? 1 : 0))
      .map((i) => ({
        id: i.id,
        kind: i.kind,
        title: i.title,
        counterparty: i.counterparty,
        remaining_cents: i.remaining_cents,
        remaining_yuan: i.remaining_yuan,
        due_on: i.due_on,
        overdue: i.due_on < today,
      }))
    const monthClosed = this.isMonthClosed(month)
    const reminders = []
    if (bills.length > 0) reminders.push(`未来 ${days} 天有 ${bills.length} 个信用卡账单日/还款日`)
    const pendingRecurring = recurringDue.filter((r) => !r.generated && r.date <= today)
    if (pendingRecurring.length > 0) reminders.push(`有 ${pendingRecurring.length} 条定期规则已到记账日但尚未生成（可执行 cashbook_recurring action="sync"）`)
    if (budgetAlerts.length > 0) reminders.push(`有 ${budgetAlerts.length} 个预算已用超 80% 或已超支`)
    const overdueIous = iouDue.filter((i) => i.overdue)
    if (overdueIous.length > 0) reminders.push(`有 ${overdueIous.length} 笔应收应付已逾期未结清`)
    if (!monthClosed) {
      const lastDay = daysInMonth(Number(month.slice(0, 4)), Number(month.slice(5, 7)))
      if (todayDay >= lastDay - 2) reminders.push(`本月即将结束（${today}），尚未结账，可用 cashbook_close 执行月末结账`)
      if (todayDay <= 3) {
        const prev = addMonths(month, -1)
        if (!this.isMonthClosed(prev)) reminders.push(`上月（${prev}）尚未结账，可用 cashbook_close 补结账`)
      }
    }
    const stagedBatches = this.db.prepare("SELECT COUNT(*) AS n FROM import_batches WHERE status = 'staged'").get().n ?? 0
    if (stagedBatches > 0) reminders.push(`有 ${stagedBatches} 个导入批次仍处于待确认（staged）状态`)
    return {
      date: today,
      days,
      month,
      month_closed: monthClosed,
      bills,
      recurring_due: recurringDue,
      budget_alerts: budgetAlerts,
      iou_due: iouDue,
      staged_batches: stagedBatches,
      reminders,
    }
  }

  // ---------- 报表、净资产与现金流预测（v0.6.0） ----------

  /** 最近 N 个月的收支趋势（含无交易的月份补 0），按时间升序返回。 */
  monthlyTrend({ months = 6, endMonth } = {}) {
    if (!Number.isInteger(months) || months < 1 || months > 24) {
      throw new CashbookError('INVALID_PARAM', `months 必须是 1~24 之间的整数，收到 ${String(months)}`)
    }
    const end = endMonth !== undefined ? (isValidMonth(endMonth), endMonth) : localTodayIso().slice(0, 7)
    if (!isValidMonth(end)) {
      throw new CashbookError('INVALID_MONTH', `end_month 格式必须是 YYYY-MM，收到 "${String(endMonth)}"`)
    }
    const list = []
    for (let i = months - 1; i >= 0; i -= 1) list.push(addMonths(end, -i))
    const first = list[0]
    const rows = this.db.prepare(`
      SELECT substr(occurred_on, 1, 7) AS month,
        COALESCE(SUM(CASE WHEN kind = 'income' THEN amount_cents ELSE 0 END), 0) AS income_cents,
        COALESCE(SUM(CASE WHEN kind = 'expense' THEN amount_cents ELSE 0 END), 0) AS expense_cents,
        SUM(CASE WHEN kind = 'expense' THEN 1 ELSE 0 END) AS expense_count,
        SUM(CASE WHEN kind = 'income' THEN 1 ELSE 0 END) AS income_count
      FROM transactions
      WHERE ${ACTIVE} AND source NOT IN ('reconcile', 'iou')
        AND substr(occurred_on, 1, 7) >= ? AND substr(occurred_on, 1, 7) <= ?
      GROUP BY month
    `).all(first, end)
    const byMonth = new Map(rows.map((r) => [r.month, r]))
    return list.map((month) => {
      const r = byMonth.get(month)
      const income = r?.income_cents ?? 0
      const expense = r?.expense_cents ?? 0
      return {
        month,
        income_cents: income,
        income_yuan: formatCents(income),
        expense_cents: expense,
        expense_yuan: formatCents(expense),
        net_cents: income - expense,
        net_yuan: formatCents(income - expense),
        expense_count: r?.expense_count ?? 0,
        income_count: r?.income_count ?? 0,
      }
    })
  }

  /** 某月支出分类占比与环比（对比上一个月；上月无该分类支出时 has_previous=false）。 */
  categoryBreakdown({ month } = {}) {
    const target = month ?? localTodayIso().slice(0, 7)
    if (!isValidMonth(target)) {
      throw new CashbookError('INVALID_MONTH', `月份 month 格式必须是 YYYY-MM，收到 "${String(month)}"`)
    }
    const start = `${target}-01`
    const y = Number(target.slice(0, 4))
    const m = Number(target.slice(5, 7))
    const nextStart = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`
    const prevMonth = addMonths(target, -1)
    const prevStart = `${prevMonth}-01`
    // 拆分感知：有拆分的交易按拆分行归属分类，未拆分的按交易分类。
    const query = (s, e) => this.db.prepare(`
      SELECT category, SUM(amt) AS total_cents, COUNT(*) AS cnt FROM (
        SELECT sp.category AS category, sp.amount_cents AS amt
        FROM transaction_splits sp JOIN transactions t ON t.id = sp.tx_id
        WHERE t.voided_at IS NULL AND t.kind = 'expense' AND t.source NOT IN ('reconcile', 'iou')
          AND t.occurred_on >= ? AND t.occurred_on < ?
        UNION ALL
        SELECT t.category AS category, t.amount_cents AS amt
        FROM transactions t
        WHERE t.voided_at IS NULL AND t.kind = 'expense' AND t.source NOT IN ('reconcile', 'iou')
          AND t.occurred_on >= ? AND t.occurred_on < ?
          AND NOT EXISTS (SELECT 1 FROM transaction_splits sp WHERE sp.tx_id = t.id)
      )
      GROUP BY category
    `).all(s, e, s, e)
    const curRows = query(start, nextStart)
    const prevRows = query(prevStart, start)
    const prevMap = new Map(prevRows.map((r) => [r.category, r.total_cents]))
    const totalCents = curRows.reduce((acc, r) => acc + r.total_cents, 0)
    const parentMap = new Map(this.db.prepare('SELECT name, parent FROM categories').all().map((c) => [c.name, c.parent ?? '']))
    const rootOf = (name) => {
      let cur = name
      const seen = new Set()
      while (parentMap.get(cur) && !seen.has(cur)) {
        seen.add(cur)
        cur = parentMap.get(cur)
      }
      return cur
    }
    const categories = curRows
      .map((r) => {
        const prev = prevMap.get(r.category) ?? 0
        const change = r.total_cents - prev
        return {
          category: r.category,
          parent: parentMap.get(r.category) ?? '',
          expense_cents: r.total_cents,
          expense_yuan: formatCents(r.total_cents),
          count: r.cnt,
          share_percent: totalCents > 0 ? Math.round((r.total_cents / totalCents) * 1000) / 10 : 0,
          prev_expense_cents: prev,
          prev_expense_yuan: formatCents(prev),
          change_cents: change,
          change_yuan: formatCents(change),
          has_previous: prev > 0,
          change_percent: prev > 0 ? Math.round((change / prev) * 1000) / 10 : 0,
        }
      })
      .sort((a, b) => b.expense_cents - a.expense_cents || a.category.localeCompare(b.category))
    // 层级向上汇总（rollup）：把子分类金额归并到根分类，例如 日用 → 购物。
    const rollupMap = new Map()
    for (const c of categories) {
      const root = rootOf(c.category)
      const entry = rollupMap.get(root) ?? { category: root, expense_cents: 0, count: 0, children: new Set() }
      entry.expense_cents += c.expense_cents
      entry.count += c.count
      if (root !== c.category) entry.children.add(c.category)
      rollupMap.set(root, entry)
    }
    const rollup = [...rollupMap.values()]
      .map((r) => ({
        category: r.category,
        expense_cents: r.expense_cents,
        expense_yuan: formatCents(r.expense_cents),
        count: r.count,
        share_percent: totalCents > 0 ? Math.round((r.expense_cents / totalCents) * 1000) / 10 : 0,
        children: [...r.children],
      }))
      .sort((a, b) => b.expense_cents - a.expense_cents || a.category.localeCompare(b.category))
    return {
      month: target,
      expense_cents: totalCents,
      expense_yuan: formatCents(totalCents),
      categories,
      rollup,
    }
  }

  /** 商户消费排行（按支出金额倒序，默认当月；商户名不脱敏，脱敏由工具层负责）。 */
  merchantTop({ limit = 10, month, dateFrom, dateTo } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new CashbookError('INVALID_LIMIT', `limit 必须是 1~50 之间的整数，收到 ${String(limit)}`)
    }
    let from = dateFrom
    let to = dateTo
    if (month !== undefined) {
      if (!isValidMonth(month)) throw new CashbookError('INVALID_MONTH', `月份 month 格式必须是 YYYY-MM，收到 "${String(month)}"`)
      const y = Number(month.slice(0, 4))
      const m = Number(month.slice(5, 7))
      from = `${month}-01`
      to = shiftIsoDate(m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`, -1)
    } else if (from === undefined && to === undefined) {
      const cur = localTodayIso().slice(0, 7)
      from = `${cur}-01`
      const y = Number(cur.slice(0, 4))
      const m = Number(cur.slice(5, 7))
      to = shiftIsoDate(m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`, -1)
    }
    if (from !== undefined) parseIsoDate(from)
    if (to !== undefined) parseIsoDate(to)
    const where = [`${ACTIVE}`, "kind = 'expense'", "source NOT IN ('reconcile', 'iou')", "merchant IS NOT NULL", "trim(merchant) != ''"]
    const params = []
    if (from !== undefined) { where.push('occurred_on >= ?'); params.push(from) }
    if (to !== undefined) { where.push('occurred_on <= ?'); params.push(to) }
    const rows = this.db.prepare(`
      SELECT merchant, SUM(amount_cents) AS total_cents, COUNT(*) AS cnt
      FROM transactions WHERE ${where.join(' AND ')}
      GROUP BY merchant ORDER BY total_cents DESC, merchant ASC LIMIT ?
    `).all(...params, limit)
    return {
      date_from: from ?? '',
      date_to: to ?? '',
      items: rows.map((r) => ({
        merchant: r.merchant,
        expense_cents: r.total_cents,
        expense_yuan: formatCents(r.total_cents),
        count: r.cnt,
      })),
    }
  }

  /** 某日期时点的净资产（全部账户：正余额计入资产、负余额绝对值计入负债）。 */
  #netWorthAt(dateIso) {
    const accounts = this.db.prepare('SELECT id FROM accounts').all()
    let assets = 0
    let debts = 0
    for (const a of accounts) {
      const bal = this.#balanceAsOf(a.id, dateIso)
      if (bal >= 0) assets += bal
      else debts += -bal
    }
    return {
      date: dateIso,
      net_worth_cents: assets - debts,
      net_worth_yuan: formatCents(assets - debts),
      assets_cents: assets,
      assets_yuan: formatCents(assets),
      debts_cents: debts,
      debts_yuan: formatCents(debts),
    }
  }

  /** 最近 N 个月末的净资产曲线（当月取今天，历史月份取月末最后一天）。 */
  netWorthSeries({ months = 6, endMonth } = {}) {
    if (!Number.isInteger(months) || months < 1 || months > 24) {
      throw new CashbookError('INVALID_PARAM', `months 必须是 1~24 之间的整数，收到 ${String(months)}`)
    }
    const end = endMonth !== undefined ? endMonth : localTodayIso().slice(0, 7)
    if (!isValidMonth(end)) {
      throw new CashbookError('INVALID_MONTH', `end_month 格式必须是 YYYY-MM，收到 "${String(endMonth)}"`)
    }
    const today = localTodayIso()
    const currentMonth = today.slice(0, 7)
    const list = []
    for (let i = months - 1; i >= 0; i -= 1) list.push(addMonths(end, -i))
    return list.map((month) => {
      const y = Number(month.slice(0, 4))
      const m = Number(month.slice(5, 7))
      const date = month === currentMonth ? today : dayInMonthIso(y, m, daysInMonth(y, m))
      return { month, ...this.#netWorthAt(date) }
    })
  }

  /** 年度报告数据（供看板/导出使用）：12 个月趋势、分类、商户 Top20、年末净资产、预算与变更历史。 */
  annualReport({ year } = {}) {
    const y = Number(year)
    if (!Number.isInteger(y) || y < 2000 || y > 2100) {
      throw new CashbookError('INVALID_PARAM', `year 必须是 2000~2100 之间的整数，收到 ${String(year)}`)
    }
    const yearStart = `${y}-01-01`
    const nextYearStart = `${y + 1}-01-01`
    const series = this.monthlyTrend({ months: 12, endMonth: `${y}-12` })
    const totals = series.reduce((acc, m) => {
      acc.income_cents += m.income_cents
      acc.expense_cents += m.expense_cents
      acc.expense_count += m.expense_count
      acc.income_count += m.income_count
      return acc
    }, { income_cents: 0, expense_cents: 0, expense_count: 0, income_count: 0 })
    const catRows = this.db.prepare(`
      SELECT category, SUM(amt) AS total_cents, COUNT(*) AS cnt FROM (
        SELECT sp.category AS category, sp.amount_cents AS amt
        FROM transaction_splits sp JOIN transactions t ON t.id = sp.tx_id
        WHERE t.voided_at IS NULL AND t.kind = 'expense' AND t.source NOT IN ('reconcile', 'iou')
          AND t.occurred_on >= ? AND t.occurred_on < ?
        UNION ALL
        SELECT t.category AS category, t.amount_cents AS amt
        FROM transactions t
        WHERE t.voided_at IS NULL AND t.kind = 'expense' AND t.source NOT IN ('reconcile', 'iou')
          AND t.occurred_on >= ? AND t.occurred_on < ?
          AND NOT EXISTS (SELECT 1 FROM transaction_splits sp WHERE sp.tx_id = t.id)
      )
      GROUP BY category ORDER BY total_cents DESC, category ASC
    `).all(yearStart, nextYearStart, yearStart, nextYearStart)
    const parentMap = new Map(this.db.prepare('SELECT name, parent FROM categories').all().map((c) => [c.name, c.parent ?? '']))
    const categories = catRows.map((r) => ({
      category: r.category,
      parent: parentMap.get(r.category) ?? '',
      expense_cents: r.total_cents,
      expense_yuan: formatCents(r.total_cents),
      count: r.cnt,
      share_percent: totals.expense_cents > 0 ? Math.round((r.total_cents / totals.expense_cents) * 1000) / 10 : 0,
    }))
    // 层级向上汇总（rollup）
    const rootOf = (name) => {
      let cur = name
      const seen = new Set()
      while (parentMap.get(cur) && !seen.has(cur)) {
        seen.add(cur)
        cur = parentMap.get(cur)
      }
      return cur
    }
    const rollupMap = new Map()
    for (const c of categories) {
      const root = rootOf(c.category)
      const entry = rollupMap.get(root) ?? { category: root, expense_cents: 0, count: 0, children: new Set() }
      entry.expense_cents += c.expense_cents
      entry.count += c.count
      if (root !== c.category) entry.children.add(c.category)
      rollupMap.set(root, entry)
    }
    const rollup = [...rollupMap.values()]
      .map((r) => ({
        category: r.category,
        expense_cents: r.expense_cents,
        expense_yuan: formatCents(r.expense_cents),
        count: r.count,
        share_percent: totals.expense_cents > 0 ? Math.round((r.expense_cents / totals.expense_cents) * 1000) / 10 : 0,
        children: [...r.children],
      }))
      .sort((a, b) => b.expense_cents - a.expense_cents || a.category.localeCompare(b.category))
    const merchants = this.merchantTop({ limit: 20, dateFrom: yearStart, dateTo: `${y}-12-31` })
    const netWorth = this.#netWorthAt(`${y}-12-31`)
    const budgetHistory = this.db.prepare(
      "SELECT * FROM budget_history WHERE substr(changed_at, 1, 4) = ? ORDER BY changed_at ASC, id ASC",
    ).all(String(y)).map((h) => ({
      id: h.id,
      category: h.category,
      period: h.period,
      account: h.account ?? '',
      amount_cents: h.amount_cents,
      amount_yuan: formatCents(h.amount_cents),
      rollover: h.rollover === 1,
      action: h.action,
      changed_at: h.changed_at,
    }))
    return {
      year: y,
      generated_at: new Date().toISOString(),
      months: series,
      totals: {
        income_cents: totals.income_cents,
        income_yuan: formatCents(totals.income_cents),
        expense_cents: totals.expense_cents,
        expense_yuan: formatCents(totals.expense_cents),
        net_cents: totals.income_cents - totals.expense_cents,
        net_yuan: formatCents(totals.income_cents - totals.expense_cents),
        expense_count: totals.expense_count,
        income_count: totals.income_count,
      },
      categories,
      rollup,
      top_merchants: merchants.items,
      net_worth: netWorth,
      budgets: this.listBudgets(),
      budget_history: budgetHistory,
    }
  }

  /**
   * 现金流预测（v0.6.0）：从今天起未来 N 天“流动资金（非信用账户）”余额逐日推演。
   * 纳入：定期规则（只算对非信用账户的影响；信用卡消费不影响流动资金，信用卡还款日按当前欠款计一次流出）、
   * 信用卡还款日（按当前欠款估计）、当月剩余预算按天均匀摊平（优先总预算 '*'，否则各分类预算剩余之和）。
   */
  forecast({ days = 30, fromDateIso } = {}) {
    if (!Number.isInteger(days) || days < 1 || days > 90) {
      throw new CashbookError('INVALID_DAYS', `days 必须是 1~90 之间的整数，收到 ${String(days)}`)
    }
    const today = fromDateIso !== undefined ? (parseIsoDate(fromDateIso), fromDateIso) : localTodayIso()
    const endDate = shiftIsoDate(today, days)
    const month = today.slice(0, 7)
    const todayDay = Number(today.slice(8, 10))

    const accounts = this.db.prepare('SELECT id, name, type, due_day FROM accounts WHERE archived = 0').all()
    const liquidNames = new Set(accounts.filter((a) => a.type !== 'credit').map((a) => a.name))
    let startingCents = 0
    for (const a of accounts) {
      if (a.type !== 'credit') startingCents += this.#balanceOf(a.id).balance_cents
    }

    const events = []
    const pushEvent = (date, type, title, account, amountCents, direction) => {
      if (amountCents <= 0) return
      events.push({
        date, type, title, account,
        amount_cents: amountCents,
        amount_yuan: formatCents(amountCents),
        direction,
      })
    }

    // 1) 定期规则：把窗口内每个到期日展开成对流动资金的影响。
    const lastY = Number(endDate.slice(0, 4))
    const lastM = Number(endDate.slice(5, 7))
    for (const rule of this.listRecurringRules()) {
      let cursor = month
      while (cmpMonth(cursor, `${lastY}-${String(lastM).padStart(2, '0')}`) <= 0) {
        const cy = Number(cursor.slice(0, 4))
        const cm = Number(cursor.slice(5, 7))
        const date = dayInMonthIso(cy, cm, rule.day_of_month)
        cursor = addMonths(cursor, 1)
        if (date < today || date > endDate) continue
        if (rule.kind === 'expense') {
          if (liquidNames.has(rule.account)) pushEvent(date, 'recurring', rule.title, rule.account, rule.amount_cents, 'out')
        } else if (rule.kind === 'income') {
          if (liquidNames.has(rule.account)) pushEvent(date, 'recurring', rule.title, rule.account, rule.amount_cents, 'in')
        } else {
          if (liquidNames.has(rule.from_account)) pushEvent(date, 'recurring', rule.title, rule.from_account, rule.amount_cents, 'out')
          if (liquidNames.has(rule.to_account)) pushEvent(date, 'recurring', rule.title, rule.to_account, rule.amount_cents, 'in')
        }
      }
    }

    // 2) 信用卡还款日：按当前欠款估计一次流出（还款日 ≤ 账单日时还款日落在次月，这里用“下一次 due_day”近似）。
    for (const a of accounts) {
      if (a.type !== 'credit' || a.due_day === null || a.due_day === undefined) continue
      const bal = this.#balanceOf(a.id).balance_cents
      const debt = bal < 0 ? -bal : 0
      if (debt <= 0) continue
      let dueMonth = month
      let dueDate = dayInMonthIso(Number(month.slice(0, 4)), Number(month.slice(5, 7)), a.due_day)
      if (dueDate < today) {
        dueMonth = addMonths(month, 1)
        dueDate = dayInMonthIso(Number(dueMonth.slice(0, 4)), Number(dueMonth.slice(5, 7)), a.due_day)
      }
      if (dueDate <= endDate) pushEvent(dueDate, 'credit_repayment', `${a.name} 还款`, a.name, debt, 'out')
    }

    // 3) 当月剩余预算按天摊平（只算月度预算；优先总预算 '*'，否则汇总各分类预算剩余）。
    const monthSummary = this.summary({ month })
    const monthlyBudgets = monthSummary.budgets.filter((b) => b.period === 'monthly')
    const totalBudget = monthlyBudgets.find((b) => b.category === '*' && !b.account)
    let remainingBudget = 0
    if (totalBudget) remainingBudget = Math.max(totalBudget.remaining_cents, 0)
    else remainingBudget = monthlyBudgets.filter((b) => b.category !== '*').reduce((acc, b) => acc + Math.max(b.remaining_cents, 0), 0)
    const daysInThisMonth = daysInMonth(Number(month.slice(0, 4)), Number(month.slice(5, 7)))
    const remainingDaysInMonth = Math.max(daysInThisMonth - todayDay + 1, 0)
    const dailyBurn = remainingDaysInMonth > 0 && remainingBudget > 0 ? Math.round(remainingBudget / remainingDaysInMonth) : 0

    // 逐日推演：先聚合当日事件净额，再叠加预算消耗。
    const deltaByDate = new Map()
    for (const e of events) {
      const signed = e.direction === 'in' ? e.amount_cents : -e.amount_cents
      deltaByDate.set(e.date, (deltaByDate.get(e.date) ?? 0) + signed)
    }
    const daily = []
    let balance = startingCents
    let budgetLeft = remainingBudget
    const monthEnd = dayInMonthIso(Number(month.slice(0, 4)), Number(month.slice(5, 7)), daysInThisMonth)
    for (let offset = 0; offset <= days; offset += 1) {
      const date = shiftIsoDate(today, offset)
      let delta = deltaByDate.get(date) ?? 0
      if (date <= monthEnd && budgetLeft > 0 && dailyBurn > 0) {
        const burn = Math.min(dailyBurn, budgetLeft)
        delta -= burn
        budgetLeft -= burn
      }
      balance += delta
      daily.push({ date, balance_cents: balance, balance_yuan: formatCents(balance) })
    }
    const lowest = daily.reduce((min, d) => (d.balance_cents < min.balance_cents ? d : min), daily[0])
    const incomeEvents = events.filter((e) => e.direction === 'in').sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    const nextIncomeDate = incomeEvents[0]?.date ?? ''
    let beforeIncome = null
    if (nextIncomeDate) {
      for (const d of daily) {
        if (d.date >= nextIncomeDate) break
        if (!beforeIncome || d.balance_cents < beforeIncome.balance_cents) beforeIncome = d
      }
    }
    events.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    return {
      from: today,
      days,
      starting_liquid_cents: startingCents,
      starting_liquid_yuan: formatCents(startingCents),
      ending_balance_cents: balance,
      ending_balance_yuan: formatCents(balance),
      lowest_balance_cents: lowest.balance_cents,
      lowest_balance_yuan: lowest.balance_yuan,
      lowest_date: lowest.date,
      next_income_date: nextIncomeDate,
      lowest_before_next_income_cents: beforeIncome ? beforeIncome.balance_cents : 0,
      lowest_before_next_income_yuan: beforeIncome ? beforeIncome.balance_yuan : '0.00',
      lowest_before_next_income_date: beforeIncome ? beforeIncome.date : '',
      budget_burn_cents: remainingBudget,
      budget_burn_yuan: formatCents(remainingBudget),
      budget_daily_burn_cents: dailyBurn,
      budget_daily_burn_yuan: formatCents(dailyBurn),
      events,
      daily,
    }
  }

  // ---------- 小票附件（v0.7.0） ----------

  /** 读取全局设置（app_meta 键值表，供多账本管理器记录当前账本等）。 */
  getMeta(key) {
    const k = requireText(key, '设置键', 60)
    const row = this.db.prepare('SELECT value FROM app_meta WHERE key = ?').get(k)
    return row ? row.value : null
  }

  /** 写入全局设置（键不存在则新增，存在则覆盖）。 */
  setMeta(key, value) {
    const k = requireText(key, '设置键', 60)
    this.db.prepare(`
      INSERT INTO app_meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(k, String(value))
  }

  /**
   * 给交易添加小票附件（直接存进 SQLite BLOB，随账本一起备份）。
   * 仅允许常见图片/PDF 扩展名，单文件上限 5 MB。
   */
  addAttachment({ txId, fileName, data }) {
    const txKey = requireText(txId, '交易 id', 128)
    const tx = this.#findTx(txKey)
    if (!tx) throw new CashbookError('TX_NOT_FOUND', `找不到要添加附件的交易"${txKey}"`)
    const name = requireText(fileName, '附件文件名', 120)
    const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : ''
    const MIME_BY_EXT = {
      jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', pdf: 'application/pdf',
    }
    const mimeType = MIME_BY_EXT[ext]
    if (!mimeType) {
      throw new CashbookError('ATTACHMENT_TYPE', `不支持的附件类型 ".${ext || '无扩展名'}"；仅支持 jpg / jpeg / png / webp / gif / pdf`)
    }
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
    if (buf.length === 0) throw new CashbookError('ATTACHMENT_EMPTY', '附件内容为空')
    if (buf.length > 5 * 1024 * 1024) throw new CashbookError('ATTACHMENT_TOO_LARGE', '附件超过大小上限（5 MB）')
    const sha256 = createHash('sha256').update(buf).digest('hex')
    const id = randomUUID()
    const now = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO attachments (id, tx_id, file_name, mime_type, size_bytes, sha256, data, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, tx.id, name, mimeType, buf.length, sha256, buf, now)
    return { id, tx_id: tx.id, file_name: name, mime_type: mimeType, size_bytes: buf.length, sha256, created_at: now }
  }

  /** 列出附件元数据（不返回二进制内容）；可按交易 id 过滤。 */
  listAttachments({ txId } = {}) {
    let rows
    if (txId !== undefined) {
      const tx = this.#findTx(txId)
      if (!tx) throw new CashbookError('TX_NOT_FOUND', `找不到交易"${String(txId)}"`)
      rows = this.db.prepare('SELECT id, tx_id, file_name, mime_type, size_bytes, sha256, created_at FROM attachments WHERE tx_id = ? ORDER BY created_at ASC').all(tx.id)
    } else {
      rows = this.db.prepare('SELECT id, tx_id, file_name, mime_type, size_bytes, sha256, created_at FROM attachments ORDER BY created_at DESC LIMIT 100').all()
    }
    return rows
  }

  /** 读取附件元数据与二进制内容（供看板/工具展示）。 */
  getAttachment({ id }) {
    const key = requireText(id, '附件 id', 64)
    const row = this.db.prepare('SELECT * FROM attachments WHERE id = ?').get(key)
    if (!row) throw new CashbookError('ATTACHMENT_NOT_FOUND', `找不到附件"${key}"`)
    return {
      id: row.id,
      tx_id: row.tx_id,
      file_name: row.file_name,
      mime_type: row.mime_type,
      size_bytes: row.size_bytes,
      sha256: row.sha256,
      created_at: row.created_at,
      data: Buffer.from(row.data),
    }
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
