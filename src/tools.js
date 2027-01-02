/**
 * tools.js —— 肥鱼钱包暴露给大模型的工具层（适配 DSH 的 defineTool 规范）
 *
 * 【这一层做什么，不做什么？】
 * - 做：定义模型能看到的参数 schema（parameters）、返回值规范（output.schema）、
 *   面向模型的自然语言渲染（output.render），以及把参数转成对内核（CashbookStore）的调用。
 * - 不做：不在这里直接写 SQL！所有算账、幂等去重、日期规则都在 src/store.js 里完成。
 *   这样即使 DSH 以后换版本改了工具 API，我们也只需要改这一层薄适配器，账本逻辑完全不用动。
 *
 * 【defineTool 的几条硬规矩（来自官方 @deepseek-ai/dsh-tools 类型定义与工具编写参考）】
 * 1. 每个显式的 { type: 'object' } 节点都必须写明 additionalProperties: true 或 false（下面用 obj() 辅助函数统一补上）。
 * 2. 字段必填不是写 required: ['a', 'b'] 数组，而是在 properties 的对应属性里写 `required: true`！
 * 3. schema DSL 只负责结构/类型校验；数值上下限（如 limit 1~50）、跨字段约束（如 transfer 必须传转出和转入账户）
 *    要在 execute 内检查，并以 ToolArgsError 拒绝——这样模型能收到结构化的参数错误并自我修正。
 * 4. output.schema 声明的规范值必须是无损 JSON：对象里【不能出现值为 undefined 的键】（可选字段要么省略整个键，要么给默认值）。
 * 5. output.render 和 presentCall 必须是纯函数：不能查数据库、不能读当前时间、不能用随机数。
 *    因为它们在会话回放（replay）时也会运行，如果它们依赖实时状态，回放出来的历史卡片就会变样。
 */

import { writeFileSync, mkdirSync, existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, resolve, isAbsolute, basename } from 'node:path'
import { createHash } from 'node:crypto'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { ACCOUNT_TYPES, TX_SOURCES, CashbookStore } from './store.js'
import { CashbookError, parseYuanToCents, formatCents, localTodayIso } from './money.js'
import { parseBillBuffer, IMPORT_LIMITS } from './import.js'
import { buildAnnualWorkbook, buildAnnualHtml } from './report.js'
import { LedgerManager } from './ledgers.js'

/** 构造符合规范的显式 object schema 节点（统一声明 additionalProperties: false，拒绝模型乱塞多余字段）。 */
function obj(properties, additionalProperties = false) {
  return { type: 'object', properties, additionalProperties }
}

/** 把字符串简写成一个非必填 string 参数节点。 */
function optStr(description, extra = {}) {
  return { type: 'string', description, ...extra }
}

/** 把字符串简写成一个必填 string 参数节点。 */
function reqStr(description, extra = {}) {
  return { type: 'string', required: true, description, ...extra }
}

/** 非必填整数参数节点。 */
function optInt(description) {
  return { type: 'integer', description }
}

/** 非必填布尔参数节点。 */
function optBool(description) {
  return { type: 'boolean', description }
}

/**
 * 统一把内核抛出的 CashbookError 转换成 DSH 认识的 ToolArgsError。
 * 为什么要区分两种错误？
 * - CashbookError 是“输入不满足业务规则”（如账户名写错、金额格式不对、日期不存在）——
 *   属于模型可以修正的调用错误，抛 ToolArgsError 让模型知道该改参数重试。
 * - 其他未预期异常（如磁盘损坏、代码 bug）原样抛出，让系统按内部故障处理，不能伪装成“用户参数错了”。
 */
async function callCore(fn) {
  try {
    return fn()
  } catch (err) {
    if (err instanceof CashbookError) {
      throw new ToolArgsError([err.message])
    }
    throw err
  }
}

/** 账户类型的中文名称映射（仅用于 render 纯展示）。 */
const TYPE_LABELS = {
  cash: '现金/零钱',
  bank: '储蓄卡/银行',
  credit: '信用账户',
  other: '其他账户',
}

/** 交易类型的中文动词（仅用于 render 纯展示）。 */
const KIND_LABELS = {
  expense: '支出',
  income: '收入',
  transfer: '转账',
}

/** 把单个账户的规范值渲染成一行人类可读的中文摘要（纯函数，不调 SQL）。 */
function renderAccountLine(acc) {
  const label = TYPE_LABELS[acc.type] ?? acc.type
  if (acc.type === 'credit') {
    // 信用账户净额为负代表欠款；对用户说“欠款 ¥xx”比“余额 -xx”更直观。
    let debtOrOverpay
    if (acc.balance_cents < 0) {
      debtOrOverpay = `当前欠款 ¥${formatCents(-acc.balance_cents)}`
    } else if (acc.balance_cents === 0) {
      debtOrOverpay = '当前无欠款'
    } else {
      debtOrOverpay = `当前无欠款（溢缴余额 ¥${acc.balance_yuan}）`
    }
    const limitPart = acc.credit_limit_yuan !== undefined
      ? `，可用额度 ¥${acc.available_credit_yuan} / 总额度 ¥${acc.credit_limit_yuan}`
      : ''
    const billPart = acc.billing_day !== undefined ? `，账单日每月 ${acc.billing_day} 号` : ''
    const duePart = acc.due_day !== undefined ? `，还款日每月 ${acc.due_day} 号` : ''
    return `- ${acc.name}（${label}）：${debtOrOverpay}${limitPart}${billPart}${duePart}`
  }
  return `- ${acc.name}（${label}）：余额 ¥${acc.balance_yuan}`
}

/** 把单笔交易规范值渲染成一行摘要（纯函数）。 */
function renderTxLine(tx, masked = false) {
  const merchant = tx.merchant ? ` · ${masked ? maskMerchantText(tx.merchant) : tx.merchant}` : ''
  const amountText = tx.currency && tx.currency !== 'CNY'
    ? `${tx.currency} ${tx.original_amount_yuan}≈¥${tx.amount_yuan}`
    : `¥${tx.amount_yuan}`
  const tagPart = Array.isArray(tx.tags) && tx.tags.length > 0 ? ` #${tx.tags.join(' #')}` : ''
  const splitPart = Array.isArray(tx.splits) && tx.splits.length > 0
    ? `〔拆分：${tx.splits.map((s) => `${s.category} ¥${s.amount_yuan}`).join(' + ')}〕`
    : ''
  if (tx.kind === 'transfer') {
    return `${tx.occurred_on} 转账 ${amountText}（${tx.from_account} → ${tx.to_account}）${merchant}${tagPart}`
  }
  return `${tx.occurred_on} ${KIND_LABELS[tx.kind] ?? tx.kind} ${amountText}（${tx.category} · ${tx.account}）${merchant}${splitPart}${tagPart}`
}

/** 商户名脱敏：保留首尾各一个字，中间用 * 替代；用 Array.from 按 Unicode 码点切分，避免截断 emoji。 */
function maskMerchantText(merchant) {
  const chars = Array.from(merchant)
  if (chars.length === 0) return ''
  if (chars.length === 1) return '*'
  if (chars.length === 2) return `${chars[0]}*`
  return `${chars[0]}${'*'.repeat(Math.min(4, chars.length - 2))}${chars[chars.length - 1]}`
}

/** 把账户余额列表渲染成一行摘要（记账、编辑、对账三个工具共用）。 */
function renderBalancesText(accounts) {
  return accounts.map((acc) => {
    if (acc.type === 'credit') {
      return acc.balance_cents < 0
        ? `「${acc.name}」当前欠款 ¥${formatCents(-acc.balance_cents)}`
        : `「${acc.name}」已无欠款`
    }
    return `「${acc.name}」余额 ¥${acc.balance_yuan}`
  }).join('，')
}

/** 把定期规则渲染成一行摘要（纯函数）。 */
function renderRuleLine(rule) {
  const kindZh = KIND_LABELS[rule.kind] ?? rule.kind
  const where = rule.kind === 'transfer'
    ? `${rule.from_account} → ${rule.to_account}`
    : `${rule.account}${rule.category ? ` · ${rule.category}` : ''}`
  const status = rule.active ? '启用中' : '已停用'
  const last = rule.last_generated_month ? `，已生成至 ${rule.last_generated_month}` : '，尚未生成'
  return `- [${rule.id}] ${rule.title}：每月 ${rule.day_of_month} 号 ${kindZh} ¥${rule.amount_yuan}（${where}）｜${status}${last}`
}

/**
 * 把导出数据行序列化为 CSV 文本（带 UTF-8 BOM，Excel 双击打开中文不乱码）。
 * 安全细节：Excel 会把以 = + - @ 开头的单元格当公式执行（CSV 公式注入），文本单元格前加单引号让它按普通文本显示。
 * @param {Array<object>} rows store.exportRows() 的返回值
 */
export function toCsvContent(rows) {
  const header = ['日期', '类型', '分类', '金额(元)', '账户', '转出账户', '转入账户', '商户', '备注', '来源', '币种', '原币金额', '汇率', '标签', '拆分明细']
  const cell = (value) => {
    let text = value === null || value === undefined ? '' : String(value)
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
    if (/[",\r\n]/.test(text)) text = `"${text.replace(/"/g, '""')}"`
    return text
  }
  const lines = [header.join(',')]
  for (const tx of rows) {
    lines.push([
      tx.occurred_on,
      KIND_LABELS[tx.kind] ?? tx.kind,
      tx.category,
      tx.amount_yuan,
      tx.account ?? '',
      tx.from_account ?? '',
      tx.to_account ?? '',
      tx.merchant,
      tx.note,
      SOURCE_LABELS[tx.source] ?? tx.source,
      tx.currency ?? 'CNY',
      tx.currency && tx.currency !== 'CNY' ? tx.original_amount_yuan : '',
      tx.currency && tx.currency !== 'CNY' ? tx.exchange_rate : '',
      Array.isArray(tx.tags) ? tx.tags.join(';') : '',
      Array.isArray(tx.splits) && tx.splits.length > 0 ? tx.splits.map((s) => `${s.category}:${s.amount_yuan}`).join(';') : '',
    ].map(cell).join(','))
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`
}

/** 把导出数据行序列化为 JSON 文本（纯数据，便于二次处理或备份）。 */
export function toJsonContent(rows, exportedAt) {
  return `${JSON.stringify({
    exported_at: exportedAt,
    count: rows.length,
    transactions: rows,
  }, null, 2)}\n`
}

// ---------- 共享的输出 schema 片段（只读定义，注册后绝不修改） ----------

const accountOutSpec = obj({
  id: { type: 'string', required: true },
  name: { type: 'string', required: true },
  type: { type: 'string', enum: [...ACCOUNT_TYPES], required: true },
  archived: { type: 'boolean', required: true },
  balance_cents: { type: 'integer', required: true },
  balance_yuan: { type: 'string', required: true },
  credit_limit_cents: { type: 'integer' },
  credit_limit_yuan: { type: 'string' },
  available_credit_cents: { type: 'integer' },
  available_credit_yuan: { type: 'string' },
  billing_day: { type: 'integer' },
  due_day: { type: 'integer' },
})

const txOutSpec = obj({
  id: { type: 'string', required: true },
  kind: { type: 'string', enum: ['expense', 'income', 'transfer'], required: true },
  amount_cents: { type: 'integer', required: true },
  amount_yuan: { type: 'string', required: true },
  currency: { type: 'string', required: true },
  original_amount_cents: { type: 'integer', required: true },
  original_amount_yuan: { type: 'string', required: true },
  exchange_rate: { type: 'string', required: true },
  category: { type: 'string', required: true },
  occurred_on: { type: 'string', required: true },
  merchant: { type: 'string', required: true },
  note: { type: 'string', required: true },
  tags: { type: 'array', items: { type: 'string' }, required: true },
  splits: {
    type: 'array',
    required: true,
    items: obj({
      category: { type: 'string', required: true },
      amount_cents: { type: 'integer', required: true },
      amount_yuan: { type: 'string', required: true },
      note: { type: 'string', required: true },
    }),
  },
  // 交易来源：manual=手动记账，reconcile=余额校准（不计入收支统计），recurring=定期规则生成，import=账单导入，iou=应收应付
  source: { type: 'string', enum: [...TX_SOURCES], required: true },
  // 是否已作废（作废后不计入余额与统计，但记录保留可恢复）
  voided: { type: 'boolean', required: true },
  account: { type: 'string' },
  from_account: { type: 'string' },
  to_account: { type: 'string' },
})

/** 应收应付输出 schema（记账分摊、cashbook_iou 等共用）。 */
const iouOutSpec = obj({
  id: { type: 'string', required: true },
  kind: { type: 'string', enum: ['receivable', 'payable'], required: true },
  title: { type: 'string', required: true },
  counterparty: { type: 'string', required: true },
  amount_cents: { type: 'integer', required: true },
  amount_yuan: { type: 'string', required: true },
  settled_cents: { type: 'integer', required: true },
  settled_yuan: { type: 'string', required: true },
  remaining_cents: { type: 'integer', required: true },
  remaining_yuan: { type: 'string', required: true },
  status: { type: 'string', enum: ['open', 'settled', 'voided'], required: true },
  occurred_on: { type: 'string', required: true },
  due_on: { type: 'string', required: true },
  note: { type: 'string', required: true },
  created_at: { type: 'string', required: true },
  updated_at: { type: 'string', required: true },
})

/** 定期规则输出 schema（与 store.#mapRule 的字段一一对应；不适用字段统一为空字符串）。 */
const ruleOutSpec = obj({
  id: { type: 'string', required: true },
  title: { type: 'string', required: true },
  kind: { type: 'string', enum: ['expense', 'income', 'transfer'], required: true },
  amount_cents: { type: 'integer', required: true },
  amount_yuan: { type: 'string', required: true },
  account: { type: 'string', required: true },
  from_account: { type: 'string', required: true },
  to_account: { type: 'string', required: true },
  category: { type: 'string', required: true },
  merchant: { type: 'string', required: true },
  note: { type: 'string', required: true },
  day_of_month: { type: 'integer', required: true },
  start_month: { type: 'string', required: true },
  active: { type: 'boolean', required: true },
  last_generated_month: { type: 'string', required: true },
})

/** 分类输出 schema。 */
const categoryOutSpec = obj({
  name: { type: 'string', required: true },
  kind: { type: 'string', enum: ['expense', 'income'], required: true },
  aliases: { type: 'array', items: { type: 'string' }, required: true },
  builtin: { type: 'boolean', required: true },
  parent: { type: 'string', required: true },
})

const SOURCE_LABELS = {
  manual: '手动记账',
  reconcile: '余额校准',
  recurring: '定期规则',
  import: '账单导入',
  iou: '应收应付',
}

const SOURCE_LABELS_EN = {
  manual: 'manual',
  reconcile: 'balance adjustment',
  recurring: 'recurring rule',
  import: 'bill import',
  iou: 'receivable/payable',
}

// ---------- 审批门禁纯函数（由 index.js 在 tools/pre-execute 中调用） ----------

/**
 * 判断一次工具调用是否需要向用户弹“批准 / 拒绝”确认框。
 *
 * 设计原则：读操作绝不打扰用户；写操作（记账、改账户、设预算）默认全部要人点头。
 * 这样既能防止模型理解错一句话就乱扣账本数字，又能在手机遥控客户端直接复用原生审批卡片。
 *
 * @param {string} toolName 工具名称
 * @param {Record<string, unknown>} [args] 模型传入并已冻结的参数
 * @returns {boolean}
 */
export function needsApproval(toolName, args = {}) {
  if (toolName === 'cashbook_record' || toolName === 'cashbook_manage_account') return true
  // 与 cashbook_recurring / cashbook_category / cashbook_import 保持一致：只有明确传只读 action 才免审批。
  // list / history 为只读；set / delete 及漏传 action 都需审批（fail-closed）。
  if (toolName === 'cashbook_budget') return args?.action !== 'list' && args?.action !== 'history'
  if (toolName === 'cashbook_edit_record') return true
  if (toolName === 'cashbook_reconcile') return true
  // 定期规则：只有 list 是只读；add / update / delete / sync（会真实生成交易）都必须审批。
  // 注意这里用 !== 'list' 而不是枚举写操作：万一模型漏传 action，宁可多问一次也不能静默写入。
  if (toolName === 'cashbook_recurring') return args?.action !== 'list'
  if (toolName === 'cashbook_category') return args?.action !== 'list'
  // 导出会把完整账单写成磁盘文件，属于数据出口操作，同样要求用户确认路径与范围。
  if (toolName === 'cashbook_export') return true
  // 账单导入：preview / list 只读（preview 只写暂存表，不碰正式账本）；commit / rollback 必须审批。
  // 漏传 action 时按写操作处理（宁可多问一次）。
  if (toolName === 'cashbook_import') {
    const action = args?.action
    if (action === 'preview' || action === 'list') return false
    return true
  }
  // 应收应付：list 只读；create / settle / void 及漏传 action 均需审批。
  if (toolName === 'cashbook_iou') return args?.action !== 'list'
  // 月度结账：list 只读；close / reopen 及漏传 action 均需审批。
  if (toolName === 'cashbook_close') return args?.action !== 'list'
  // 报表：overview 只读；export（写文件）及漏传 action 均需审批。
  if (toolName === 'cashbook_report') return args?.action !== 'overview'
  // 多账本：list 只读；create / use 及漏传 action 均需审批（切换账本会改变后续所有工具的数据目标）。
  if (toolName === 'cashbook_ledger') return args?.action !== 'list'
  // 附件：list 只读；add（写入附件 BLOB）及漏传 action 均需审批。
  if (toolName === 'cashbook_attachment') return args?.action !== 'list'
  return false
}

/**
 * 构造展示给用户的审批文案（本地可计算的字符串摘要，无需访问数据库，速度极快）。
 * reason 会写入会话审计日志（approval/asked 事件）；displayReason 用于界面弹窗多语言显示。
 */
export function buildApprovalPrompt(toolName, args = {}) {
  let zhText = '肥鱼钱包：确认执行写操作？'
  let enText = 'Feiyu Cashbook: approve this write operation?'

  if (toolName === 'cashbook_record') {
    const kindZh = KIND_LABELS[args.kind] ?? String(args.kind)
    const amount = typeof args.amount === 'string' ? args.amount : '?'
    if (args.kind === 'transfer') {
      zhText = `肥鱼钱包记账：${args.from_account ?? '?'} → ${args.to_account ?? '?'}，转账 ¥${amount}。是否写入账本？`
      enText = `Cashbook transfer: ${args.from_account ?? '?'} -> ${args.to_account ?? '?'}, CNY ${amount}. Write to ledger?`
    } else {
      const merchantPart = args.merchant ? `，商户 ${args.merchant}` : ''
      zhText = `肥鱼钱包记账：${kindZh} ¥${amount}，账户「${args.account ?? '?'}」，分类「${args.category ?? '默认'}」${merchantPart}。是否入账？`
      enText = `Cashbook ${args.kind}: CNY ${amount} on account "${args.account ?? '?'}". Record into ledger?`
    }
  } else if (toolName === 'cashbook_manage_account') {
    zhText = args.action === 'create'
      ? `肥鱼钱包新建账户：名称「${args.name ?? '?'}」，类型「${args.type ?? '?'}」。是否创建？`
      : `肥鱼钱包修改账户资料：账户「${args.name ?? '?'}」（不会物理删除历史账单）。是否修改？`
    enText = `Cashbook ${args.action === 'create' ? 'create' : 'update'} account "${args.name ?? '?'}". Proceed?`
  } else if (toolName === 'cashbook_budget') {
    const cat = args.category === '*' ? '全部支出总预算' : `分类「${args.category ?? '?'}」`
    const periodZh = args.period === 'yearly' ? '年度' : '月度'
    const accPart = args.account ? `（账户「${args.account}」）` : ''
    const rollPart = args.rollover ? '，开启结转' : ''
    if (args.action === 'delete') {
      zhText = `肥鱼钱包删除预算：${periodZh}${cat}${accPart}。是否删除？`
      enText = `Cashbook delete ${args.period ?? 'monthly'} budget: ${args.category ?? '?'}${args.account ? ` (${args.account})` : ''}. Proceed?`
    } else {
      zhText = `肥鱼钱包设置${periodZh}预算：${cat}${accPart} 设为 ¥${args.amount ?? '?'}${rollPart}。是否保存？`
      enText = `Cashbook set ${args.period ?? 'monthly'} budget: ${args.category}${args.account ? ` (${args.account})` : ''} = CNY ${args.amount ?? '?'}${args.rollover ? ', rollover on' : ''}. Save?`
    }
  } else if (toolName === 'cashbook_report') {
    zhText = `肥鱼钱包导出年度报告：${args.year ?? '今年'} 年，格式 ${String(args.format ?? 'xlsx').toUpperCase()}，写入文件 ${args.path ?? '?'}（包含完整商户名与预算记录）。是否允许写入？`
    enText = `Cashbook export ${args.year ?? 'this year'} annual report as ${String(args.format ?? 'xlsx').toUpperCase()} to ${args.path ?? '?'}. Allow writing this file?`
  } else if (toolName === 'cashbook_ledger') {
    if (args.action === 'create') {
      zhText = `肥鱼钱包新建账本：「${args.name ?? '?'}」（独立数据库文件，数据与当前账本完全隔离）。是否创建？`
      enText = `Cashbook create ledger "${args.name ?? '?'}" (separate database). Proceed?`
    } else {
      zhText = `肥鱼钱包切换当前账本为「${args.name ?? '?'}」：切换后所有工具与看板都会作用于该账本。是否切换？`
      enText = `Cashbook switch active ledger to "${args.name ?? '?'}". All tools and dashboard will use it. Proceed?`
    }
  } else if (toolName === 'cashbook_attachment') {
    zhText = `肥鱼钱包添加小票附件：把文件 ${args.file_path ?? '?'} 存入交易 ${String(args.tx_id ?? '?').slice(0, 8)}… 的附件（随账本一起保存）。是否继续？`
    enText = `Cashbook attach receipt ${args.file_path ?? '?'} to transaction ${String(args.tx_id ?? '?').slice(0, 8)}... Proceed?`
  } else if (toolName === 'cashbook_edit_record') {
    const idShort = String(args.id ?? '?').slice(0, 8)
    if (args.action === 'void') {
      zhText = `肥鱼钱包作废交易 ${idShort}…：原因「${args.reason ?? '未填写'}」。作废后不计入余额与统计（可恢复），是否继续？`
      enText = `Cashbook void transaction ${idShort}... Reason: ${args.reason ?? 'n/a'}. Proceed?`
    } else if (args.action === 'restore') {
      zhText = `肥鱼钱包恢复已作废的交易 ${idShort}…，恢复后将重新计入余额与统计。是否继续？`
      enText = `Cashbook restore voided transaction ${idShort}... Proceed?`
    } else {
      zhText = `肥鱼钱包修改交易 ${idShort}…${args.amount !== undefined ? `，新金额 ¥${args.amount}` : ''}。是否保存修改？`
      enText = `Cashbook update transaction ${idShort}... Proceed?`
    }
  } else if (toolName === 'cashbook_reconcile') {
    zhText = `肥鱼钱包余额校准：账户「${args.account ?? '?'}」按实际余额 ¥${args.actual_balance ?? '?'} 对账，系统将按差额生成一笔“余额调整”（不计入收支统计）。是否继续？`
    enText = `Cashbook reconcile account "${args.account ?? '?'}" to CNY ${args.actual_balance ?? '?'} via a balance-adjustment entry. Proceed?`
  } else if (toolName === 'cashbook_recurring') {
    const actionZh = { add: '新增', update: '修改', delete: '删除', sync: '同步生成' }[args.action] ?? String(args.action)
    zhText = `肥鱼钱包定期记账规则：${actionZh}规则${args.title ? `「${args.title}」` : ''}${args.amount ? `，金额 ¥${args.amount}` : ''}。是否继续？`
    enText = `Cashbook recurring rule: ${args.action}${args.title ? ` "${args.title}"` : ''}. Proceed?`
  } else if (toolName === 'cashbook_category') {
    zhText = `肥鱼钱包分类管理：${args.action === 'add' ? `新增分类「${args.name ?? '?'}」` : `为分类「${args.name ?? '?'}」添加别名「${args.alias ?? '?'}」`}。是否继续？`
    enText = `Cashbook category: ${args.action} "${args.name ?? '?'}". Proceed?`
  } else if (toolName === 'cashbook_export') {
    zhText = `肥鱼钱包导出账本：格式 ${String(args.format ?? 'csv').toUpperCase()}，写入文件 ${args.path ?? '?'}（仅包含有效交易，可能含完整商户名与备注）。是否允许写入？`
    enText = `Cashbook export ledger as ${String(args.format ?? 'csv').toUpperCase()} to ${args.path ?? '?'}. Allow writing this file?`
  } else if (toolName === 'cashbook_import') {
    const idShort = String(args.batch_id ?? '?').slice(0, 8)
    if (args.action === 'commit') {
      const mapPart = args.default_account ? `，未映射的支付方式将落到「${args.default_account}」` : ''
      const dupPart = args.include_possible_duplicates ? '，并【包含】疑似重复记录' : '，疑似重复记录将跳过'
      zhText = `肥鱼钱包导入账单：确认把批次 ${idShort}… 的交易写入账本${mapPart}${dupPart}？请先核对预览摘要。`
      enText = `Cashbook bill import: commit batch ${idShort}... into the ledger${mapPart}${dupPart}?`
    } else if (args.action === 'rollback') {
      zhText = `肥鱼钱包导入回滚：把批次 ${idShort}… 导入的交易整批作废（原因：${args.reason ?? '撤销导入批次'}，可逐笔恢复）。是否继续？`
      enText = `Cashbook import rollback: void all transactions of batch ${idShort}... Reason: ${args.reason ?? 'undo import'}`
    }
  } else if (toolName === 'cashbook_iou') {
    const kindZh = args.kind === 'payable' ? '应付（我欠别人）' : '应收（别人欠我）'
    if (args.action === 'create') {
      zhText = `肥鱼钱包登记${kindZh}：${args.title ?? '?'}${args.counterparty ? `（对方 ${args.counterparty}）` : ''}，金额 ¥${args.amount ?? '?'}${args.account ? `，资金账户「${args.account}」` : '（仅登记台账，不产生资金交易）'}。是否继续？`
      enText = `Cashbook create ${args.kind ?? 'receivable'}: ${args.title ?? '?'} CNY ${args.amount ?? '?'}. Proceed?`
    } else if (args.action === 'settle') {
      zhText = `肥鱼钱包核销应收应付 ${String(args.id ?? '?').slice(0, 8)}…：本次核销 ¥${args.amount ?? '?'}${args.account ? `，资金账户「${args.account}」` : ''}。是否继续？`
      enText = `Cashbook settle receivable/payable ${String(args.id ?? '?').slice(0, 8)}... CNY ${args.amount ?? '?'}. Proceed?`
    } else {
      zhText = `肥鱼钱包作废应收应付 ${String(args.id ?? '?').slice(0, 8)}…：原因「${args.reason ?? '未填写'}」，同时作废创建时的资金交易。是否继续？`
      enText = `Cashbook void receivable/payable ${String(args.id ?? '?').slice(0, 8)}... Reason: ${args.reason ?? 'n/a'}. Proceed?`
    }
  } else if (toolName === 'cashbook_close') {
    if (args.action === 'reopen') {
      zhText = `肥鱼钱包重新打开已结账月份「${args.month ?? '?'}」：原因「${args.reason ?? '未填写'}」。解锁后该月可再次修改，是否继续？`
      enText = `Cashbook reopen closed month ${args.month ?? '?'}. Reason: ${args.reason ?? 'n/a'}. Proceed?`
    } else {
      zhText = `肥鱼钱包月度结账：锁定月份「${args.month ?? '?'}」${args.note ? `（备注：${args.note}）` : ''}。结账后该月不能再记账/改账/导入，是否继续？`
      enText = `Cashbook close month ${args.month ?? '?'}. After closing, writes to that month are blocked. Proceed?`
    }
  }

  return {
    reason: zhText,
    displayReason: {
      en: enText,
      zh: zhText,
      'zh-CN': zhText,
    },
  }
}

// ---------- 14 个工具定义 ----------

/**
 * 根据已打开的 CashbookStore 实例构造 14 个工具定义。
 * 注意：每次插件加载调用一次，返回数组；不要跨实例共享定义闭包（闭包捕获了各自的 store 连接）。
 */
export function buildCashbookTools(store, options = {}) {
  // store 可以是 CashbookStore 实例，也可以是插件层用于多账本切换的 Proxy（延迟解析到当前账本）。
  if (!store || typeof store !== 'object' || typeof store.listAccounts !== 'function') {
    throw new Error('buildCashbookTools 需要一个 CashbookStore 实例（或等价代理）')
  }
  const ledgers = options.ledgers ?? new LedgerManager({ store })

  const accountsTool = defineTool({
    name: 'cashbook_accounts',
    description: [
      '肥鱼钱包：查询所有账户的当前余额/欠款、信用额度与账单日/还款日（只读聚合，不返回流水明细）。',
      '信用账户的 balance_yuan 为净资产（负数表示欠款），建议阅读 render 出来的“当前欠款”文案向用户汇报。',
    ].join(''),
    parameters: {
      include_archived: optBool('是否包含已归档账户，默认 false（只显示在用账户）'),
    },
    output: {
      schema: obj({
        count: { type: 'integer', required: true },
        accounts: { type: 'array', items: accountOutSpec, required: true },
      }),
      render: (_args, value) => {
        if (value.accounts.length === 0) {
          return [{
            type: 'text',
            text: '当前肥鱼钱包还没有可用账户。请先问清用户要用的账户（如微信零钱、支付宝、某张储蓄卡或信用卡），调用 cashbook_manage_account（action="create"）创建后再记账。',
          }]
        }
        const text = `当前共 ${value.count} 个账户：\n${value.accounts.map(renderAccountLine).join('\n')}`
        return [{ type: 'text', text }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const accounts = await callCore(() => store.listAccounts({ includeArchived: args.include_archived === true }))
      return { count: accounts.length, accounts }
    },
  })

  const manageAccountTool = defineTool({
    name: 'cashbook_manage_account',
    description: [
      '肥鱼钱包（写操作，需用户审批）：新建或修改账户资料，也可归档账户。',
      'type 说明：cash=现金或微信零钱等流动性资金，bank=储蓄卡/银行活期，credit=信用卡/花呗/白条等信用负债账户，other=其他。',
      '期初余额只在新创建时设置，之后不可直接改锚点；账户不做物理删除（用 archived=true 归档，保护历史流水完整）。',
      '给信用卡还款请用 cashbook_record 的 kind=transfer，不要用本工具修改余额。',
    ].join(''),
    parameters: {
      action: { type: 'string', enum: ['create', 'update'], required: true, description: 'create 新建账户；update 修改已有账户' },
      name: reqStr('账户名。create 时为准备创建的新名字（唯一）；update 时为要修改的现有账户名'),
      type: optStr(`账户类型（create 时必填）：${ACCOUNT_TYPES.join(' / ')}`, { enum: [...ACCOUNT_TYPES] }),
      initial_balance: optStr('仅 create 使用：期初余额，单位元的字符串。资产账户如 "500.00"；信用账户若有未还欠款可传负数如 "-1200.00" 表示欠 1200 元；省略默认 "0"'),
      credit_limit: optStr('仅信用账户使用：信用额度（元字符串），如 "20000.00"。update 时省略表示不修改'),
      billing_day: optInt('仅信用账户使用：每月账单日（1~31 整数，遇小月自动取月末）。update 时省略表示不修改'),
      due_day: optInt('仅信用账户使用：每月还款日（1~31 整数，遇小月自动取月末）。update 时省略表示不修改'),
      new_name: optStr('仅 update 使用：把账户重命名为这个新名字'),
      archived: optBool('仅 update 使用：true 归档账户（不能记新账但保留历史流水），false 取消归档'),
    },
    output: {
      schema: obj({
        action: { type: 'string', required: true },
        account: accountOutSpec,
      }),
      render: (_args, value) => {
        const head = value.action === 'create' ? `已创建账户「${value.account.name}」` : `已更新账户「${value.account.name}」${value.account.archived ? '（当前为已归档状态）' : ''}`
        return [{ type: 'text', text: `${head}：\n${renderAccountLine(value.account)}` }]
      },
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: args.action === 'create' ? `肥鱼钱包：新建账户 ${args.name}` : `肥鱼钱包：修改账户 ${args.name}`,
      }
    },
    async execute(args) {
      if (args.action === 'create') {
        if (args.type === undefined) {
          throw new ToolArgsError(['action 为 "create" 时必须提供 type（cash / bank / credit / other）'])
        }
        const initialBalanceCents = args.initial_balance !== undefined
          ? await callCore(() => parseYuanToCents(args.initial_balance, { allowNegative: true }))
          : 0
        const creditLimitCents = args.credit_limit !== undefined
          ? await callCore(() => parseYuanToCents(args.credit_limit))
          : null
        const account = await callCore(() => store.createAccount({
          name: args.name,
          type: args.type,
          initialBalanceCents,
          creditLimitCents,
          billingDay: args.billing_day ?? null,
          dueDay: args.due_day ?? null,
        }))
        return { action: 'create', account }
      }
      // update：只把用户/模型明确传入的字段放进补丁对象，没传的不动。
      const patch = { name: args.name }
      if (args.new_name !== undefined) patch.newName = args.new_name
      if (args.credit_limit !== undefined) {
        patch.creditLimitCents = await callCore(() => parseYuanToCents(args.credit_limit))
      }
      if (args.billing_day !== undefined) patch.billingDay = args.billing_day
      if (args.due_day !== undefined) patch.dueDay = args.due_day
      if (args.archived !== undefined) patch.archived = args.archived
      const account = await callCore(() => store.updateAccount(patch))
      return { action: 'update', account }
    },
  })

  const recordTool = defineTool({
    name: 'cashbook_record',
    description: [
      '肥鱼钱包（写操作，需用户审批）：记一笔支出（expense）、收入（income）或转账（transfer）。',
      '重要规则：',
      '1) amount 传“元”的正数十进制字符串（如 "32.50"），不要换算成分，不要带负号；本地内核负责精确转整数分。',
      '2) expense/income 必须传 account（账户名，刷信用卡消费也是 expense，account 填该信用卡账户名）；transfer 必须传 from_account 和 to_account，不能传 account。',
      '3) 信用卡/花呗还款属于 transfer（储蓄卡 → 信用卡），不算支出也不算收入，系统只调整两边余额，避免重复计算消费。',
      '4) idempotency_key 必须由你为每笔独立业务生成唯一稳定字符串（如 UUID）。网络超时或重试同一笔账时必须复用同一个键；系统命中相同键会返回 duplicated=true 而不重复扣款。',
      '5) 补记历史账单务必传 occurred_on（YYYY-MM-DD），省略则默认记在今天。',
      '6) 多币种（v0.7.0）：默认 currency="CNY"、用 amount 传人民币金额；外币交易传 currency（如 "USD"）+ original_amount（原币金额）+ exchange_rate（1 外币 = X 元人民币），系统按 BigInt 精确换算为人民币入账（amount 可省略）。',
      '7) 标签（v0.7.0）：tags 传字符串数组（如 ["出差","可报销"]），最多 10 个，可用于 cashbook_query 的 tag 过滤。',
      '8) 分类拆分（v0.7.0）：splits 传 [{category, amount, note?}]（至少 2 项，合计必须等于 amount），如超市小票 300 元拆成 餐饮 200 + 日用 100；报表/预算按拆分后的分类统计。',
      '9) 多人分摊（v0.7.0，仅支出、仅 CNY）：split_with 传 [{name, amount}] 表示其他人各自承担的份额（合计须小于总额），自己承担剩余部分并记为支出；其他人份额自动生成应收（cashbook_iou）与资金流出交易。',
    ].join('\n'),
    parameters: {
      kind: { type: 'string', enum: ['expense', 'income', 'transfer'], required: true, description: 'expense 支出 / income 收入 / transfer 转账（含还信用卡）' },
      amount: optStr('金额（元，正数十进制字符串，最多两位小数），例如 "32.50"。CNY 交易必填；外币交易可省略（由 original_amount × exchange_rate 换算）'),
      idempotency_key: reqStr('幂等防重键：为本笔业务生成的唯一稳定标识（建议 UUID 或日期+业务描述组合）。同一笔重试必须复用同一键，不同交易绝不可共用'),
      account: optStr('支出/收入时的所属账户名称（kind 为 expense 或 income 时必填），如 "微信零钱"'),
      from_account: optStr('转出账户名称（kind 为 transfer 时必填），如信用卡还款时的储蓄卡账户名'),
      to_account: optStr('转入账户名称（kind 为 transfer 时必填），如信用卡还款时的信用卡账户名'),
      category: optStr('分类（如 餐饮、交通、房租、购物、工资 等）。不传时支出默认“未分类”、收入默认“其他收入”、转账默认“转账”'),
      merchant: optStr('商户或交易对方名称（可选，最多 80 字）'),
      note: optStr('简短备注（可选，最多 200 字）'),
      occurred_on: optStr('交易实际发生日期（YYYY-MM-DD，可选）。补记历史账单时必传，默认今天'),
      currency: optStr('币种代码（3 位字母，默认 "CNY"；外币如 "USD" 需同时传 original_amount 与 exchange_rate）'),
      original_amount: optStr('外币原币金额（元字符串，如 "100.00"）；currency 非 CNY 时必填'),
      exchange_rate: optStr('汇率字符串（1 单位外币 = X 元人民币，最多 6 位小数，如 "7.28"）；currency 非 CNY 时必填'),
      tags: { type: 'array', items: { type: 'string' }, description: '标签列表（可选），如 ["出差","可报销"]，最多 10 个' },
      splits: {
        type: 'array',
        description: '分类拆分明细（可选，仅 expense/income、仅 CNY）：[{category, amount, note?}]，至少 2 项且合计等于 amount',
        items: obj({
          category: { type: 'string', required: true },
          amount: { type: 'string', required: true },
          note: { type: 'string' },
        }),
      },
      split_with: {
        type: 'array',
        description: '多人分摊（可选，仅支出、仅 CNY）：[{name, amount}] 表示其他人各自承担的金额（合计须小于总额）',
        items: obj({
          name: { type: 'string', required: true },
          amount: { type: 'string', required: true },
        }),
      },
    },
    output: {
      schema: obj({
        transaction: txOutSpec,
        duplicated: { type: 'boolean', required: true },
        idempotency_mismatch: { type: 'boolean', required: true },
        balances_after: { type: 'array', items: accountOutSpec, required: true },
        split_ious: { type: 'array', items: iouOutSpec },
      }),
      render: (_args, value) => {
        const tx = value.transaction
        const balText = renderBalancesText(value.balances_after)

        if (value.duplicated && value.idempotency_mismatch) {
          return [{
            type: 'text',
            text: [
              `【警告】幂等键已存在，但本次传入的金额或类型与原记录不同！系统没有重复写入，下面返回的是原记录：`,
              renderTxLine(tx),
              `请检查是否为两笔不同交易误用了同一个 idempotency_key；若是新交易，请换一个新的唯一 idempotency_key 重新调用。`,
            ].join('\n'),
          }]
        }
        if (value.duplicated) {
          return [{
            type: 'text',
            text: `该笔交易此前已入账（幂等去重命中，未重复扣款）：\n${renderTxLine(tx)}\n最新账户状态：${balText}`,
          }]
        }
        const extra = []
        if (Array.isArray(value.split_ious) && value.split_ious.length > 0) {
          extra.push(`已为其他人分摊份额生成应收：${value.split_ious.map((i) => `${i.counterparty} ¥${i.amount_yuan}`).join('、')}`)
        }
        return [{ type: 'text', text: [`已记账成功：\n${renderTxLine(tx)}\n最新账户状态：${balText}`, ...extra].join('\n') }]
      },
    },
    presentCall(args) {
      const kindZh = KIND_LABELS[args.kind] ?? '记账'
      const amountText = args.amount !== undefined ? `¥${String(args.amount)}` : `${String(args.currency ?? '')} ${String(args.original_amount ?? '')}`
      return { card: 'generic', title: `肥鱼钱包：${kindZh} ${amountText}` }
    },
    async execute(args) {
      const currency = args.currency !== undefined ? String(args.currency).trim().toUpperCase() : 'CNY'
      let amountCents
      if (currency === 'CNY') {
        if (args.amount === undefined) throw new ToolArgsError(['CNY 交易必须提供 amount（元字符串，如 "32.50"）'])
        amountCents = await callCore(() => parseYuanToCents(args.amount))
      } else {
        if (args.original_amount === undefined || args.exchange_rate === undefined) {
          throw new ToolArgsError([`currency 为 ${currency} 时必须同时提供 original_amount（原币金额）与 exchange_rate（1 ${currency} = X 元人民币）`])
        }
        if (args.amount !== undefined) {
          amountCents = await callCore(() => parseYuanToCents(args.amount))
        }
      }
      const originalAmountCents = args.original_amount !== undefined
        ? await callCore(() => parseYuanToCents(args.original_amount))
        : undefined
      const splits = args.splits !== undefined
        ? await Promise.all(args.splits.map(async (s) => ({
          category: s.category,
          amountCents: await callCore(() => parseYuanToCents(s.amount)),
          ...(s.note !== undefined ? { note: s.note } : {}),
        })))
        : undefined
      const splitWith = args.split_with !== undefined
        ? await Promise.all(args.split_with.map(async (s) => ({
          name: s.name,
          amountCents: await callCore(() => parseYuanToCents(s.amount)),
        })))
        : undefined
      const result = await callCore(() => store.recordTransaction({
        kind: args.kind,
        ...(amountCents !== undefined ? { amountCents } : {}),
        ...(currency !== 'CNY' ? { currency, originalAmountCents, exchangeRate: args.exchange_rate } : {}),
        idempotencyKey: args.idempotency_key,
        ...(args.account !== undefined ? { account: args.account } : {}),
        ...(args.from_account !== undefined ? { fromAccount: args.from_account } : {}),
        ...(args.to_account !== undefined ? { toAccount: args.to_account } : {}),
        ...(args.category !== undefined ? { category: args.category } : {}),
        ...(args.merchant !== undefined ? { merchant: args.merchant } : {}),
        ...(args.note !== undefined ? { note: args.note } : {}),
        ...(args.occurred_on !== undefined ? { occurredOn: args.occurred_on } : {}),
        ...(args.tags !== undefined ? { tags: args.tags } : {}),
        ...(splits !== undefined ? { splits } : {}),
        ...(splitWith !== undefined ? { splitWith } : {}),
      }))
      // 注意：规范 JSON 中不能带值为 undefined 的键，balances_after 全部来自内核格式化函数（只含有效字段）。
      const out = {
        transaction: result.transaction,
        duplicated: result.duplicated,
        idempotency_mismatch: result.idempotencyMismatch,
        balances_after: result.balancesAfter,
      }
      if (result.splitIous) out.split_ious = result.splitIous
      return out
    },
  })

  const summaryTool = defineTool({
    name: 'cashbook_summary',
    description: [
      '肥鱼钱包（只读）：按月查询收入、支出、净结余、支出分类排行与预算执行进度。',
      '只返回本地 SQL 算好的聚合数字，不返回商户明细——既节省 Token，又避免账单隐私细节进入上下文。',
      '转账（transfer，含信用卡还款）不计入收入或支出总额。',
    ].join(''),
    parameters: {
      month: optStr('查询月份，格式 YYYY-MM（如 "2026-12"）。省略时查询当前本地月份'),
    },
    output: {
      schema: obj({
        month: { type: 'string', required: true },
        income_cents: { type: 'integer', required: true },
        income_yuan: { type: 'string', required: true },
        expense_cents: { type: 'integer', required: true },
        expense_yuan: { type: 'string', required: true },
        net_cents: { type: 'integer', required: true },
        net_yuan: { type: 'string', required: true },
        // 余额校准（对账产生的调整交易）的净影响：只改变账户余额，不计入收入/支出/预算
        adjustment_cents: { type: 'integer', required: true },
        adjustment_yuan: { type: 'string', required: true },
        expense_count: { type: 'integer', required: true },
        income_count: { type: 'integer', required: true },
        categories: {
          type: 'array',
          required: true,
          items: obj({
            category: { type: 'string', required: true },
            parent: { type: 'string', required: true },
            expense_cents: { type: 'integer', required: true },
            expense_yuan: { type: 'string', required: true },
            count: { type: 'integer', required: true },
          }),
        },
        budgets: {
          type: 'array',
          required: true,
          items: obj({
            category: { type: 'string', required: true },
            period: { type: 'string', enum: ['monthly', 'yearly'], required: true },
            account: { type: 'string', required: true },
            rollover: { type: 'boolean', required: true },
            budget_cents: { type: 'integer', required: true },
            budget_yuan: { type: 'string', required: true },
            effective_budget_cents: { type: 'integer', required: true },
            effective_budget_yuan: { type: 'string', required: true },
            spent_cents: { type: 'integer', required: true },
            spent_yuan: { type: 'string', required: true },
            remaining_cents: { type: 'integer', required: true },
            remaining_yuan: { type: 'string', required: true },
            used_percent: { type: 'number', required: true },
            over_budget: { type: 'boolean', required: true },
            alert_level: { type: 'string', enum: ['ok', 'warning', 'exceeded'], required: true },
          }),
        },
      }),
      render: (_args, value) => {
        const netText = value.net_cents < 0 ? `-¥${formatCents(-value.net_cents)}` : `¥${value.net_yuan}`
        const lines = [
          `${value.month} 收支汇总（不含账户间转账）：`,
          `收入 ¥${value.income_yuan}（${value.income_count} 笔）｜支出 ¥${value.expense_yuan}（${value.expense_count} 笔）｜净结余 ${netText}`,
        ]
        if (value.adjustment_cents !== 0) {
          const adjText = value.adjustment_cents < 0
            ? `-¥${formatCents(-value.adjustment_cents)}`
            : `+¥${value.adjustment_yuan}`
          lines.push(`另有余额校准净影响 ${adjText}（对账差额，只改变账户余额，不计入收支与预算）。`)
        }
        if (value.categories.length > 0) {
          lines.push('支出分类排行：')
          for (const c of value.categories) {
            lines.push(`- ${c.category}：¥${c.expense_yuan}（${c.count} 笔）`)
          }
        }
        if (value.budgets.length > 0) {
          lines.push('预算执行：')
          for (const b of value.budgets) {
            const name = b.category === '*' ? '总支出预算' : `${b.category}预算`
            const status = b.over_budget ? `【已超支 ¥${formatCents(-b.remaining_cents)}】` : `剩余 ¥${b.remaining_yuan}`
            lines.push(`- ${name}：预算 ¥${b.budget_yuan}，已用 ¥${b.spent_yuan}（${b.used_percent}%），${status}`)
          }
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const month = args.month ?? localTodayIso().slice(0, 7)
      return callCore(() => store.summary({ month }))
    },
  })

  const recentTool = defineTool({
    name: 'cashbook_recent',
    description: [
      '肥鱼钱包（只读）：查看最近 N 笔流水明细（最少 1 笔，最多 50 笔，默认 10 笔）。',
      '默认对商户名做脱敏（如“星**啡”），防止账单隐私不必要地发给云端模型；只有用户明确要求看完整商户名时才传 mask_merchant=false。',
      '查月度总额或分类占比请优先用 cashbook_summary（更省 Token），本工具用于核对具体某几笔记录。',
    ].join(''),
    parameters: {
      limit: optInt('返回最近多少笔，整数 1~50，默认 10'),
      mask_merchant: optBool('是否对商户名脱敏，默认 true。仅在用户明确要看完整商户名时传 false'),
    },
    output: {
      schema: obj({
        count: { type: 'integer', required: true },
        mask_merchant: { type: 'boolean', required: true },
        items: { type: 'array', items: txOutSpec, required: true },
      }),
      render: (_args, value) => {
        if (value.items.length === 0) {
          return [{ type: 'text', text: '账本中还没有任何交易记录。' }]
        }
        const lines = value.items.map((tx) => `- ${renderTxLine(tx, value.mask_merchant)}${tx.note ? `（备注：${tx.note}）` : ''}`)
        return [{ type: 'text', text: `最近 ${value.count} 笔流水（商户${value.mask_merchant ? '已脱敏' : '未脱敏'}）：\n${lines.join('\n')}` }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const limit = args.limit ?? 10
      const mask = args.mask_merchant !== false // 默认 true，只有显式传 false 才不脱敏
      const result = await callCore(() => store.recent({ limit }))
      return {
        count: result.count,
        mask_merchant: mask,
        // 规范值本身也做脱敏：因为规范值可能被 PTC 程序二次使用，从源头控制比只在 render 打码更稳。
        items: result.items.map((tx) => ({
          ...tx,
          merchant: mask && tx.merchant ? maskMerchantText(tx.merchant) : tx.merchant,
        })),
      }
    },
  })

  const budgetTool = defineTool({
    name: 'cashbook_budget',
    description: [
      '肥鱼钱包：查询、设置、删除月度/年度支出预算，并查看预算变更历史。',
      'action="list" / "history"（只读，免审批）：列出当前预算 / 查看预算变更历史。',
      'action="set"（写操作，需用户审批）：设置预算；支持 period="monthly"（默认）或 "yearly"，account 指定仅统计某账户（省略=全部账户），rollover=true 开启结转（上月/上年剩余结转到下期）。',
      'action="delete"（写操作，需用户审批）：删除一条预算（同样写入变更历史）。',
      '分类名传 "*" 表示总预算；转账分类不可设预算。执行进度（含 80% 预警/超支）在 cashbook_summary 的 budgets 中返回。',
    ].join('\n'),
    parameters: {
      action: { type: 'string', enum: ['list', 'set', 'delete', 'history'], required: true, description: 'list 查看预算；set 设置；delete 删除；history 查看变更历史' },
      category: optStr('预算分类名（如 餐饮、交通）；总预算传 "*"。set / delete 时必填'),
      amount: optStr('预算金额（元字符串，如 "1500.00"），action 为 set 时必填'),
      period: optStr('预算周期：monthly（月度，默认）或 yearly（年度）', { enum: ['monthly', 'yearly'] }),
      account: optStr('可选：只统计该账户的支出（省略表示全部账户）'),
      rollover: optBool('仅 set：是否开启结转（上月/上年剩余结转到下期），默认 false'),
      limit: optInt('仅 history：返回最近多少条，1~200，默认 50'),
    },
    output: {
      schema: obj({
        action: { type: 'string', required: true },
        budgets: {
          type: 'array',
          required: true,
          items: obj({
            category: { type: 'string', required: true },
            period: { type: 'string', enum: ['monthly', 'yearly'], required: true },
            account: { type: 'string', required: true },
            rollover: { type: 'boolean', required: true },
            amount_cents: { type: 'integer', required: true },
            amount_yuan: { type: 'string', required: true },
          }),
        },
        history: {
          type: 'array',
          required: true,
          items: obj({
            id: { type: 'integer', required: true },
            category: { type: 'string', required: true },
            period: { type: 'string', required: true },
            account: { type: 'string', required: true },
            amount_cents: { type: 'integer', required: true },
            amount_yuan: { type: 'string', required: true },
            rollover: { type: 'boolean', required: true },
            action: { type: 'string', enum: ['set', 'delete'], required: true },
            changed_at: { type: 'string', required: true },
          }),
        },
      }),
      render: (_args, value) => {
        const lines = []
        if (value.action === 'history') {
          if (value.history.length === 0) lines.push('还没有预算变更历史。')
          else {
            lines.push('预算变更历史（最近在前）：')
            for (const h of value.history) {
              lines.push(`- ${h.changed_at} ${h.action === 'set' ? '设置' : '删除'} ${h.period === 'yearly' ? '年度' : '月度'} ${h.category === '*' ? '全部支出总预算' : h.category}${h.account ? `（账户 ${h.account}）` : ''}：¥${h.amount_yuan}${h.rollover ? '（结转）' : ''}`)
            }
          }
        }
        if (value.budgets.length === 0) {
          lines.push('当前还没有设置任何预算。可以用 action="set"（category 填具体分类或 "*" 总预算，可指定 period/account/rollover）来设置。')
        } else {
          lines.push(`当前预算列表（${value.budgets.length} 条）：`)
          for (const b of value.budgets) {
            const periodZh = b.period === 'yearly' ? '年度' : '月度'
            const name = b.category === '*' ? '全部支出总预算' : b.category
            lines.push(`- ${periodZh} ${name}${b.account ? `（仅账户 ${b.account}）` : ''}：¥${b.amount_yuan}${b.rollover ? '（开启结转）' : ''}`)
          }
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const budgets = async () => callCore(() => store.listBudgets())
      if (args.action === 'list') {
        return { action: 'list', budgets: await budgets(), history: [] }
      }
      if (args.action === 'history') {
        const history = await callCore(() => store.listBudgetHistory({ category: args.category, limit: args.limit ?? 50 }))
        return { action: 'history', budgets: await budgets(), history }
      }
      if (args.category === undefined) {
        throw new ToolArgsError([`action 为 "${args.action}" 时必须提供 category（分类名或 "*"）`])
      }
      if (args.action === 'delete') {
        await callCore(() => store.deleteBudget({
          category: args.category,
          period: args.period ?? 'monthly',
          account: args.account ?? '',
        }))
        return { action: 'delete', budgets: await budgets(), history: [] }
      }
      if (args.amount === undefined) {
        throw new ToolArgsError(['action 为 "set" 时，必须同时提供 category（分类名或 "*"）和 amount（元字符串）'])
      }
      const amountCents = await callCore(() => parseYuanToCents(args.amount))
      await callCore(() => store.setBudget({
        category: args.category,
        amountCents,
        period: args.period ?? 'monthly',
        account: args.account ?? '',
        rollover: args.rollover === true,
      }))
      return { action: 'set', budgets: await budgets(), history: [] }
    },
  })

  const billsTool = defineTool({
    name: 'cashbook_bills',
    description: [
      '肥鱼钱包（只读）：查询未来 N 天（1~90 天，默认 14 天）内哪些信用账户迎来账单日或还款日，以及当前欠款。',
      '适合每天定时任务自动调用：若返回结果 count 大于 0，向用户发送还款提醒；若无需提醒，返回结果里明确给出空列表。',
    ].join(''),
    parameters: {
      days: optInt('向后看多少天，整数 1~90，默认 14'),
    },
    output: {
      schema: obj({
        from: { type: 'string', required: true },
        days: { type: 'integer', required: true },
        count: { type: 'integer', required: true },
        events: {
          type: 'array',
          required: true,
          items: obj({
            account: { type: 'string', required: true },
            date: { type: 'string', required: true },
            days_left: { type: 'integer', required: true },
            event_type: { type: 'string', enum: ['billing', 'due'], required: true },
            label: { type: 'string', required: true },
            debt_cents: { type: 'integer', required: true },
            debt_yuan: { type: 'string', required: true },
          }),
        },
      }),
      render: (_args, value) => {
        if (value.events.length === 0) {
          return [{
            type: 'text',
            text: `从 ${value.from} 起未来 ${value.days} 天内没有信用账户的账单日或还款日（若尚未设置账单日/还款日，可用 cashbook_manage_account 为信用账户补上 billing_day 和 due_day）。`,
          }]
        }
        const lines = value.events.map((e) => {
          const when = e.days_left === 0 ? '就是今天' : `还剩 ${e.days_left} 天`
          return `- ${e.date}（${when}）${e.account} · ${e.label}：当前欠款 ¥${e.debt_yuan}`
        })
        return [{ type: 'text', text: `未来 ${value.days} 天账单/还款提醒（起始日 ${value.from}）：\n${lines.join('\n')}` }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      return callCore(() => store.upcomingBills({ days: args.days ?? 14 }))
    },
  })

  // ---------- v0.3.0 新增的 6 个工具 ----------

  const editRecordTool = defineTool({
    name: 'cashbook_edit_record',
    description: [
      '肥鱼钱包（写操作，需用户审批）：修改、作废或恢复一笔已有交易。',
      'action="update"：修改金额 / 账户 / 分类 / 商户 / 备注 / 日期（不能改类型 kind；转账改账户用 from_account 和 to_account，其余用 account）。',
      'action="void"：作废交易（软删除，必须提供 reason）。作废后余额、统计、查询都会自动排除这笔，但记录保留，可用 restore 恢复。',
      'action="restore"：恢复已作废的交易。',
      '定位交易用 id（也支持直接传该交易的幂等键 idempotency_key）。不知道 id 时先用 cashbook_recent 或 cashbook_query 查到再改，不要猜测 id。',
    ].join('\n'),
    parameters: {
      action: { type: 'string', enum: ['update', 'void', 'restore'], required: true, description: 'update 修改；void 作废；restore 恢复' },
      id: reqStr('要操作的交易 id（或该交易的 idempotency_key 幂等键）'),
      amount: optStr('仅 update：新的金额（元正数字符串，如 "32.50"）'),
      account: optStr('仅 update（非转账交易）：新的所属账户名'),
      from_account: optStr('仅 update（转账交易）：新的转出账户名'),
      to_account: optStr('仅 update（转账交易）：新的转入账户名'),
      category: optStr('仅 update：新的分类（会按分类别名自动归并，如“吃饭”→“餐饮”）'),
      merchant: optStr('仅 update：新的商户名'),
      note: optStr('仅 update：新的备注'),
      occurred_on: optStr('仅 update：新的发生日期（YYYY-MM-DD）'),
      tags: { type: 'array', items: { type: 'string' }, description: '仅 update：新的标签列表（整体替换；传 [] 清空标签）' },
      splits: {
        type: 'array',
        description: '仅 update：新的分类拆分明细（整体替换；传 [] 清除拆分；至少 2 项且合计等于金额）',
        items: obj({
          category: { type: 'string', required: true },
          amount: { type: 'string', required: true },
          note: { type: 'string' },
        }),
      },
      reason: optStr('action="void" 时必填：作废原因（最多 200 字，会写入审计记录）'),
    },
    output: {
      schema: obj({
        action: { type: 'string', required: true },
        transaction: txOutSpec,
        balances_after: { type: 'array', items: accountOutSpec, required: true },
      }),
      render: (_args, value) => {
        const head = value.action === 'void'
          ? '已作废交易（不再计入余额与统计，可用 action="restore" 恢复）：'
          : value.action === 'restore'
            ? '已恢复交易（重新计入余额与统计）：'
            : '已修改交易：'
        return [{
          type: 'text',
          text: `${head}\n${renderTxLine(value.transaction)}\n最新账户状态：${renderBalancesText(value.balances_after)}`,
        }]
      },
    },
    presentCall(args) {
      const label = args.action === 'void' ? '作废' : args.action === 'restore' ? '恢复' : '修改'
      return { card: 'generic', title: `肥鱼钱包：${label}交易 ${String(args.id ?? '').slice(0, 8)}` }
    },
    async execute(args) {
      if (args.action === 'void') {
        if (args.reason === undefined) {
          throw new ToolArgsError(['action 为 "void" 时必须提供 reason（作废原因）'])
        }
        const res = await callCore(() => store.setTransactionVoid({ id: args.id, voided: true, reason: args.reason }))
        return { action: 'void', transaction: res.transaction, balances_after: res.balancesAfter }
      }
      if (args.action === 'restore') {
        const res = await callCore(() => store.setTransactionVoid({ id: args.id, voided: false }))
        return { action: 'restore', transaction: res.transaction, balances_after: res.balancesAfter }
      }
      const patch = {}
      if (args.amount !== undefined) patch.amountCents = await callCore(() => parseYuanToCents(args.amount))
      if (args.account !== undefined) patch.account = args.account
      if (args.from_account !== undefined) patch.fromAccount = args.from_account
      if (args.to_account !== undefined) patch.toAccount = args.to_account
      if (args.category !== undefined) patch.category = args.category
      if (args.merchant !== undefined) patch.merchant = args.merchant
      if (args.note !== undefined) patch.note = args.note
      if (args.occurred_on !== undefined) patch.occurredOn = args.occurred_on
      if (args.tags !== undefined) patch.tags = args.tags
      if (args.splits !== undefined) {
        patch.splits = Array.isArray(args.splits) && args.splits.length === 0
          ? []
          : await Promise.all(args.splits.map(async (s) => ({
            category: s.category,
            amountCents: await callCore(() => parseYuanToCents(s.amount)),
            ...(s.note !== undefined ? { note: s.note } : {}),
          })))
      }
      if (Object.keys(patch).length === 0) {
        throw new ToolArgsError(['action 为 "update" 时至少要提供一个要修改的字段（amount / account / from_account / to_account / category / merchant / note / occurred_on / tags / splits）'])
      }
      const res = await callCore(() => store.updateTransaction({ id: args.id, patch }))
      return { action: 'update', transaction: res.transaction, balances_after: res.balancesAfter }
    },
  })

  const reconcileTool = defineTool({
    name: 'cashbook_reconcile',
    description: [
      '肥鱼钱包（写操作，需用户审批）：余额校准 / 对账。',
      '用户告知某账户的“实际余额 / 实际欠款”后调用：系统按差额自动生成一笔“余额调整”交易，让账本余额对上现实。',
      'actual_balance 传元字符串：资产账户传正数（如 "520.50"）；信用账户欠款传负数（如 "-1200.00" 表示欠 1200 元），多还/溢缴传正数。',
      '余额调整交易只改变账户余额，【不计入】收入、支出与预算统计；若账面与实际一致（差额为 0）则不会写入任何记录。',
      'idempotency_key 必须为本次对账生成唯一稳定键，重试时复用同一个键。',
    ].join('\n'),
    parameters: {
      account: reqStr('要对账的账户名'),
      actual_balance: reqStr('用户给出的实际余额（元字符串，可带负号；信用账户欠款用负数，如 "-1200.00"）'),
      idempotency_key: reqStr('幂等防重键：为本次对账生成的唯一稳定标识，重试必须复用'),
    },
    output: {
      schema: obj({
        changed: { type: 'boolean', required: true },
        delta_cents: { type: 'integer', required: true },
        delta_yuan: { type: 'string', required: true },
        account: accountOutSpec,
        transaction: txOutSpec,
      }),
      render: (_args, value) => {
        if (!value.changed) {
          return [{
            type: 'text',
            text: `「${value.account.name}」账面余额与实际一致，无需调整。\n${renderAccountLine(value.account)}`,
          }]
        }
        const dirText = value.delta_cents > 0
          ? `调增 ¥${value.delta_yuan}`
          : `调减 ¥${formatCents(-value.delta_cents)}`
        return [{
          type: 'text',
          text: `已生成余额调整交易（${dirText}，不计入收支统计）：\n${renderTxLine(value.transaction)}\n最新账户状态：${renderBalancesText([value.account])}`,
        }]
      },
    },
    presentCall(args) {
      return { card: 'generic', title: `肥鱼钱包：对账 ${String(args.account ?? '')} → ¥${String(args.actual_balance ?? '')}` }
    },
    async execute(args) {
      const actualBalanceCents = await callCore(() => parseYuanToCents(args.actual_balance, { allowNegative: true }))
      const res = await callCore(() => store.reconcileAccount({
        account: args.account,
        actualBalanceCents,
        idempotencyKey: args.idempotency_key,
      }))
      const out = {
        changed: res.changed,
        delta_cents: res.delta_cents,
        delta_yuan: formatCents(res.delta_cents),
        account: res.changed ? res.balancesAfter[0] : res.account,
      }
      if (res.changed) out.transaction = res.transaction
      return out
    },
  })

  const recurringTool = defineTool({
    name: 'cashbook_recurring',
    description: [
      '肥鱼钱包：管理定期记账规则（房租、工资、订阅扣款等每月固定收支）。',
      'action="list"（只读，免审批）：列出定期规则；action="add" / "update" / "delete" / "sync" 均为写操作，需用户审批。',
      '规则按“每月第 day_of_month 号（1~28）”重复。add 需要 title、kind、amount、day_of_month，以及账户（expense/income 传 account；transfer 传 from_account 和 to_account）。',
      'action="sync"：把所有“已到期但尚未生成”的规则月份补齐为真实交易（幂等，重复调用不会重复入账）。',
      '删除规则不会删除已经生成的历史交易。',
    ].join('\n'),
    parameters: {
      action: { type: 'string', enum: ['list', 'add', 'update', 'delete', 'sync'], required: true, description: 'list 查看；add 新增；update 修改；delete 删除；sync 补齐到期交易' },
      id: optStr('规则 id（update / delete 时必填，可从 action="list" 结果中获取）'),
      title: optStr('规则名称（add 时必填，如 "房租"、"工资"）'),
      kind: optStr('交易类型（add 时必填）：expense / income / transfer', { enum: ['expense', 'income', 'transfer'] }),
      amount: optStr('每月金额（元正数字符串，如 "2500.00"；add 时必填）'),
      account: optStr('expense / income 的所属账户名'),
      from_account: optStr('transfer 的转出账户名'),
      to_account: optStr('transfer 的转入账户名'),
      category: optStr('分类（会按别名自动归并）'),
      merchant: optStr('商户或交易对方名称（可选）'),
      note: optStr('备注（可选）'),
      day_of_month: optInt('每月记账日（1~28 的整数，保证每个月都有这一天；add 时必填）'),
      start_month: optStr('规则生效起始月份 YYYY-MM（可选，默认当前月）'),
      active: optBool('仅 update：true 启用 / false 停用规则'),
      include_inactive: optBool('仅 list：是否同时列出已停用的规则，默认 false'),
    },
    output: {
      schema: obj({
        action: { type: 'string', required: true },
        rules: { type: 'array', items: ruleOutSpec, required: true },
        generated: { type: 'array', items: txOutSpec, required: true },
        generated_count: { type: 'integer', required: true },
        skipped: {
          type: 'array',
          required: true,
          items: obj({
            rule: { type: 'string', required: true },
            reason: { type: 'string', required: true },
          }),
        },
      }),
      render: (_args, value) => {
        const lines = []
        if (value.action === 'sync') {
          if (value.generated_count === 0) {
            lines.push('本次同步没有新生成的定期交易（启用中的规则都已生成到当前月份，或本月尚未到记账日）。')
          } else {
            lines.push(`本次同步生成 ${value.generated_count} 笔定期交易：`)
            for (const tx of value.generated) lines.push(`- ${renderTxLine(tx)}`)
          }
          for (const s of value.skipped) lines.push(`- 已跳过规则「${s.rule}」：${s.reason}`)
        } else if (value.action === 'add') {
          lines.push('已新增定期记账规则。')
        } else if (value.action === 'update') {
          lines.push('已更新定期记账规则（不影响已生成的历史交易）。')
        } else if (value.action === 'delete') {
          lines.push('已删除定期记账规则（此前按规则生成的历史交易保留）。')
        }
        if (value.rules.length === 0) {
          lines.push('当前没有定期记账规则。可用 action="add" 新增，例如“每月 1 号房租 2500 元”“每月 10 号工资 12000 元”。')
        } else {
          lines.push(`${value.action === 'list' ? '当前' : '现有'}定期规则共 ${value.rules.length} 条：`)
          for (const r of value.rules) lines.push(renderRuleLine(r))
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    presentCall(args) {
      const actionZh = { add: '新增', update: '修改', delete: '删除', sync: '同步生成' }[args.action] ?? '管理'
      return { card: 'generic', title: `肥鱼钱包：${actionZh}定期规则${args.title ? ` ${args.title}` : ''}` }
    },
    async execute(args) {
      const allRules = () => callCore(() => store.listRecurringRules({ includeInactive: true }))
      if (args.action === 'list') {
        const rules = await callCore(() => store.listRecurringRules({ includeInactive: args.include_inactive === true }))
        return { action: 'list', rules, generated: [], generated_count: 0, skipped: [] }
      }
      if (args.action === 'sync') {
        const res = await callCore(() => store.applyDueRecurring())
        return {
          action: 'sync',
          rules: await allRules(),
          generated: res.generated,
          generated_count: res.generated_count,
          skipped: res.skipped,
        }
      }
      if (args.action === 'add') {
        if (args.title === undefined) throw new ToolArgsError(['action 为 "add" 时必须提供 title（规则名称）'])
        if (args.kind === undefined) throw new ToolArgsError(['action 为 "add" 时必须提供 kind（expense / income / transfer）'])
        if (args.amount === undefined) throw new ToolArgsError(['action 为 "add" 时必须提供 amount（元正数字符串）'])
        if (args.day_of_month === undefined) throw new ToolArgsError(['action 为 "add" 时必须提供 day_of_month（每月几号，1~28）'])
        const amountCents = await callCore(() => parseYuanToCents(args.amount))
        await callCore(() => store.addRecurringRule({
          title: args.title,
          kind: args.kind,
          amountCents,
          dayOfMonth: args.day_of_month,
          ...(args.start_month !== undefined ? { startMonth: args.start_month } : {}),
          ...(args.account !== undefined ? { account: args.account } : {}),
          ...(args.from_account !== undefined ? { fromAccount: args.from_account } : {}),
          ...(args.to_account !== undefined ? { toAccount: args.to_account } : {}),
          ...(args.category !== undefined ? { category: args.category } : {}),
          ...(args.merchant !== undefined ? { merchant: args.merchant } : {}),
          ...(args.note !== undefined ? { note: args.note } : {}),
        }))
        return { action: 'add', rules: await allRules(), generated: [], generated_count: 0, skipped: [] }
      }
      if (args.id === undefined) {
        throw new ToolArgsError([`action 为 "${args.action}" 时必须提供 id（可先用 action="list" 查看规则 id）`])
      }
      if (args.action === 'delete') {
        await callCore(() => store.deleteRecurringRule({ id: args.id }))
        return { action: 'delete', rules: await allRules(), generated: [], generated_count: 0, skipped: [] }
      }
      const patch = {}
      if (args.title !== undefined) patch.title = args.title
      if (args.amount !== undefined) patch.amountCents = await callCore(() => parseYuanToCents(args.amount))
      if (args.day_of_month !== undefined) patch.dayOfMonth = args.day_of_month
      if (args.active !== undefined) patch.active = args.active
      if (args.category !== undefined) patch.category = args.category
      if (args.merchant !== undefined) patch.merchant = args.merchant
      if (args.note !== undefined) patch.note = args.note
      if (Object.keys(patch).length === 0) {
        throw new ToolArgsError(['action 为 "update" 时至少要提供一个要修改的字段（title / amount / day_of_month / active / category / merchant / note）'])
      }
      await callCore(() => store.updateRecurringRule({ id: args.id, patch }))
      return { action: 'update', rules: await allRules(), generated: [], generated_count: 0, skipped: [] }
    },
  })

  const categoryTool = defineTool({
    name: 'cashbook_category',
    description: [
      '肥鱼钱包：管理记账分类与分类别名。',
      'action="list"（只读，免审批）：列出全部分类及其别名。',
      'action="add"（写操作，需用户审批）：新增自定义分类（可同时带别名列表）。若同名同类型分类已存在，会保留原有别名并追加新别名（不会覆盖内置别名）。',
      'action="alias"（写操作，需用户审批）：给已有分类追加一个别名，例如给“餐饮”加别名“食堂”，之后记账写“食堂”会自动归入“餐饮”。',
    ].join('\n'),
    parameters: {
      action: { type: 'string', enum: ['list', 'add', 'alias'], required: true, description: 'list 查看；add 新增分类；alias 追加别名' },
      name: optStr('分类名（add 时为新建分类名；alias 时为已有分类名）'),
      kind: optStr('仅 add：分类类型 expense（支出）或 income（收入）', { enum: ['expense', 'income'] }),
      aliases: {
        type: 'array',
        items: { type: 'string' },
        description: '仅 add：别名列表（可选），例如 ["食堂", "夜宵"]',
      },
      alias: optStr('仅 alias：要追加到已有分类的单个别名'),
      parent: optStr('仅 add：父分类名（可选，如给"日用"设 parent="购物"形成层级；报表可按父分类向上汇总，父分类预算自动包含子分类支出）'),
    },
    output: {
      schema: obj({
        action: { type: 'string', required: true },
        categories: { type: 'array', items: categoryOutSpec, required: true },
      }),
      render: (_args, value) => {
        const expense = value.categories.filter((c) => c.kind === 'expense')
        const income = value.categories.filter((c) => c.kind === 'income')
        const fmtList = (list) => list.map((c) => (c.aliases.length > 0 ? `${c.name}（${c.aliases.join('、')}）` : c.name)).join('；')
        const head = value.action === 'add'
          ? '已新增分类。'
          : value.action === 'alias'
            ? '已追加分类别名。'
            : '当前分类列表（括号内为别名，记账时写别名会自动归并到标准分类）：'
        const lines = [head]
        if (expense.length > 0) lines.push(`支出分类：${fmtList(expense)}`)
        if (income.length > 0) lines.push(`收入分类：${fmtList(income)}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: args.action === 'add' ? `肥鱼钱包：新增分类 ${args.name ?? ''}` : `肥鱼钱包：分类 ${args.name ?? ''} 追加别名`,
      }
    },
    async execute(args) {
      if (args.action === 'list') {
        return { action: 'list', categories: await callCore(() => store.listCategories()) }
      }
      if (args.action === 'add') {
        if (args.name === undefined) throw new ToolArgsError(['action 为 "add" 时必须提供 name（分类名）'])
        if (args.kind === undefined) throw new ToolArgsError(['action 为 "add" 时必须提供 kind（expense 或 income）'])
        await callCore(() => store.addCategory({ name: args.name, kind: args.kind, aliases: args.aliases ?? [], parent: args.parent }))
        return { action: 'add', categories: await callCore(() => store.listCategories()) }
      }
      if (args.name === undefined) throw new ToolArgsError(['action 为 "alias" 时必须提供 name（已有分类名）'])
      if (args.alias === undefined) throw new ToolArgsError(['action 为 "alias" 时必须提供 alias（要追加的别名）'])
      await callCore(() => store.addCategoryAlias({ name: args.name, alias: args.alias }))
      return { action: 'alias', categories: await callCore(() => store.listCategories()) }
    },
  })

  const queryTool = defineTool({
    name: 'cashbook_query',
    description: [
      '肥鱼钱包（只读）：按条件查询流水（只包含有效交易，已作废的自动排除）。',
      '可按日期范围（date_from / date_to，均含当天）、类型（kind）、分类（category，支持别名归并）、账户（account，转账时转出或转入匹配都算）、关键词（keyword，匹配商户名和备注）组合筛选。',
      '最多返回 50 笔（默认 20 笔）；totals 是满足筛选条件的全部记录的合计（不受 limit 截断），可直接用于回答“这个月打车一共花了多少”这类问题。',
      '默认对商户名脱敏（如“星**啡”），只有用户明确要求看完整商户名时才传 mask_merchant=false。',
    ].join('\n'),
    parameters: {
      date_from: optStr('起始日期（YYYY-MM-DD，含当天）'),
      date_to: optStr('结束日期（YYYY-MM-DD，含当天）'),
      kind: optStr('按类型筛选：expense / income / transfer', { enum: ['expense', 'income', 'transfer'] }),
      category: optStr('按分类筛选（如“餐饮”；写别名如“吃饭”会自动归并）'),
      account: optStr('按账户名筛选（转账时转出或转入账户匹配都算）'),
      keyword: optStr('在商户名和备注中模糊搜索的关键词'),
      tag: optStr('按标签筛选（精确匹配某个标签，如 "出差"）'),
      limit: optInt('最多返回多少笔，1~50 的整数，默认 20'),
      mask_merchant: optBool('是否对商户名脱敏，默认 true。仅在用户明确要看完整商户名时传 false'),
    },
    output: {
      schema: obj({
        count: { type: 'integer', required: true },
        mask_merchant: { type: 'boolean', required: true },
        items: { type: 'array', items: txOutSpec, required: true },
        totals: obj({
          expense_cents: { type: 'integer', required: true },
          expense_yuan: { type: 'string', required: true },
          income_cents: { type: 'integer', required: true },
          income_yuan: { type: 'string', required: true },
        }),
      }),
      render: (_args, value) => {
        const totalText = `合计（满足筛选条件的全部记录，不受条数上限影响）：支出 ¥${value.totals.expense_yuan}，收入 ¥${value.totals.income_yuan}`
        if (value.items.length === 0) {
          return [{ type: 'text', text: `没有符合条件的交易记录。\n${totalText}` }]
        }
        const lines = value.items.map((tx) => {
          const sourcePart = tx.source !== 'manual' ? `（${SOURCE_LABELS[tx.source] ?? tx.source}）` : ''
          const notePart = tx.note ? `（备注：${tx.note}）` : ''
          return `- ${renderTxLine(tx, value.mask_merchant)}${sourcePart}${notePart}`
        })
        return [{
          type: 'text',
          text: `查询到 ${value.count} 笔交易（商户${value.mask_merchant ? '已脱敏' : '未脱敏'}）：\n${lines.join('\n')}\n${totalText}`,
        }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const limit = args.limit ?? 20
      const mask = args.mask_merchant !== false
      const input = { limit }
      if (args.date_from !== undefined) input.dateFrom = args.date_from
      if (args.date_to !== undefined) input.dateTo = args.date_to
      if (args.kind !== undefined) input.kind = args.kind
      if (args.category !== undefined) input.category = args.category
      if (args.account !== undefined) input.account = args.account
      if (args.keyword !== undefined) input.keyword = args.keyword
      if (args.tag !== undefined) input.tag = args.tag
      const result = await callCore(() => store.query(input))
      return {
        count: result.count,
        mask_merchant: mask,
        // 与 cashbook_recent 一致：规范值本身也脱敏，从源头控制隐私进入模型上下文
        items: result.items.map((tx) => ({
          ...tx,
          merchant: mask && tx.merchant ? maskMerchantText(tx.merchant) : tx.merchant,
        })),
        totals: result.totals,
      }
    },
  })

  const exportTool = defineTool({
    name: 'cashbook_export',
    description: [
      '肥鱼钱包（写操作，需用户审批）：把有效交易导出为 CSV（带 BOM，Excel 直接打开不乱码）或 JSON 文件。',
      'path 必须是绝对路径；为避免覆盖已有文件，目标文件已存在时会拒绝写入。',
      '导出内容包含完整商户名和备注（这是给用户自己的文件，不做脱敏）；已作废交易不导出。',
      '可用 date_from / date_to 限定导出范围（含当天）。',
    ].join('\n'),
    parameters: {
      format: { type: 'string', enum: ['csv', 'json'], required: true, description: 'csv（表格，可直接用 Excel 打开）或 json（纯数据）' },
      path: reqStr('导出目标文件的绝对路径（如 "D:\\\\账本导出\\\\cashbook-2026-12.csv" 或 "/home/user/cashbook.json"）'),
      date_from: optStr('可选：只导出该日期及之后的交易（YYYY-MM-DD）'),
      date_to: optStr('可选：只导出该日期及之前的交易（YYYY-MM-DD）'),
    },
    output: {
      schema: obj({
        path: { type: 'string', required: true },
        format: { type: 'string', required: true },
        row_count: { type: 'integer', required: true },
        bytes: { type: 'integer', required: true },
      }),
      render: (_args, value) => [{
        type: 'text',
        text: `已导出 ${value.row_count} 笔有效交易到 ${value.path}（${value.format.toUpperCase()}，${value.bytes} 字节）。`,
      }],
    },
    presentCall(args) {
      return { card: 'generic', title: `肥鱼钱包：导出 ${String(args.format ?? '').toUpperCase()} 到 ${String(args.path ?? '')}` }
    },
    async execute(args) {
      if (!isAbsolute(args.path)) {
        throw new ToolArgsError([`path 必须是绝对路径，收到 "${args.path}"。请向用户确认导出目录后传入完整绝对路径。`])
      }
      const rows = await callCore(() => store.exportRows({
        ...(args.date_from !== undefined ? { dateFrom: args.date_from } : {}),
        ...(args.date_to !== undefined ? { dateTo: args.date_to } : {}),
      }))
      const target = resolve(args.path)
      if (existsSync(target)) {
        throw new ToolArgsError([`目标文件已存在，为避免覆盖已有文件已中止：${target}。请换一个新的文件名。`])
      }
      const content = args.format === 'json'
        ? toJsonContent(rows, new Date().toISOString())
        : toCsvContent(rows)
      try {
        mkdirSync(dirname(target), { recursive: true })
        // flag 'wx'：文件不存在才创建，存在则报 EEXIST。即使前面的 existsSync 与这里之间被别的进程抢先创建，也不会覆盖。
        writeFileSync(target, content, { encoding: 'utf8', flag: 'wx' })
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          throw new ToolArgsError([`目标文件已存在，为避免覆盖已有文件已中止：${target}`])
        }
        if (err && ['EACCES', 'EPERM', 'ENOENT', 'EISDIR', 'ENOTDIR'].includes(err.code)) {
          throw new ToolArgsError([`无法写入导出文件 ${target}（${err.code}）。请检查路径是否合法、目录是否有写权限。`])
        }
        throw err
      }
      return { path: target, format: args.format, row_count: rows.length, bytes: Buffer.byteLength(content, 'utf8') }
    },
  })

  // ---------- v0.4.0 新增：账单导入 ----------

  /** 导入预览输出 schema（与 store.getImportPreview 返回值一一对应）。 */
  const importPreviewSpec = obj({
    batch_id: { type: 'string', required: true },
    source: { type: 'string', required: true },
    file_name: { type: 'string', required: true },
    format: { type: 'string', required: true },
    encoding: { type: 'string', required: true },
    status: { type: 'string', required: true },
    total_rows: { type: 'integer', required: true },
    skipped_count: { type: 'integer', required: true },
    ignored_rows: { type: 'integer', required: true },
    imported_count: { type: 'integer', required: true },
    new_count: { type: 'integer', required: true },
    duplicate_count: { type: 'integer', required: true },
    possible_duplicate_count: { type: 'integer', required: true },
    date_min: { type: 'string', required: true },
    date_max: { type: 'string', required: true },
    income_cents: { type: 'integer', required: true },
    income_yuan: { type: 'string', required: true },
    expense_cents: { type: 'integer', required: true },
    expense_yuan: { type: 'string', required: true },
    skipped_summary: {
      type: 'array',
      required: true,
      items: obj({
        reason: { type: 'string', required: true },
        label: { type: 'string', required: true },
        count: { type: 'integer', required: true },
      }),
    },
    payment_methods: {
      type: 'array',
      required: true,
      items: obj({
        payment_method: { type: 'string', required: true },
        count: { type: 'integer', required: true },
        new_count: { type: 'integer', required: true },
        duplicate_count: { type: 'integer', required: true },
        possible_duplicate_count: { type: 'integer', required: true },
      }),
    },
    categories: {
      type: 'array',
      required: true,
      items: obj({
        category: { type: 'string', required: true },
        count: { type: 'integer', required: true },
      }),
    },
    sample: {
      type: 'array',
      required: true,
      items: obj({
        occurred_on: { type: 'string', required: true },
        kind: { type: 'string', enum: ['expense', 'income'], required: true },
        amount_yuan: { type: 'string', required: true },
        merchant: { type: 'string', required: true },
        category: { type: 'string', required: true },
      }),
    },
    // 待确认匹配（对账工作流）：疑似重复行及其候选已有交易（脱敏）
    candidate_matches: {
      type: 'array',
      required: true,
      items: obj({
        row_no: { type: 'integer', required: true },
        occurred_on: { type: 'string', required: true },
        kind: { type: 'string', enum: ['expense', 'income'], required: true },
        amount_yuan: { type: 'string', required: true },
        merchant: { type: 'string', required: true },
        candidates: {
          type: 'array',
          required: true,
          items: obj({
            transaction_id: { type: 'string', required: true },
            occurred_on: { type: 'string', required: true },
            kind: { type: 'string', enum: ['expense', 'income'], required: true },
            amount_cents: { type: 'integer', required: true },
            amount_yuan: { type: 'string', required: true },
            merchant: { type: 'string', required: true },
            score: { type: 'number', required: true },
            day_diff: { type: 'integer', required: true },
            reason: { type: 'string', required: true },
          }),
        },
      }),
    },
  })

  const importCommitSpec = obj({
    batch_id: { type: 'string', required: true },
    imported_count: { type: 'integer', required: true },
    linked_count: { type: 'integer', required: true },
    total_valid_rows: { type: 'integer', required: true },
    source: { type: 'string', required: true },
    file_name: { type: 'string', required: true },
  })

  const importRollbackSpec = obj({
    batch_id: { type: 'string', required: true },
    voided_count: { type: 'integer', required: true },
  })

  const importBatchSpec = obj({
    id: { type: 'string', required: true },
    source: { type: 'string', required: true },
    file_name: { type: 'string', required: true },
    file_sha256: { type: 'string', required: true },
    format: { type: 'string', required: true },
    encoding: { type: 'string', required: true },
    status: { type: 'string', required: true },
    total_rows: { type: 'integer', required: true },
    skipped_count: { type: 'integer', required: true },
    imported_count: { type: 'integer', required: true },
    linked_count: { type: 'integer', required: true },
    date_min: { type: 'string', required: true },
    date_max: { type: 'string', required: true },
    income_cents: { type: 'integer', required: true },
    expense_cents: { type: 'integer', required: true },
    created_at: { type: 'string', required: true },
    committed_at: { type: 'string', required: true },
    rolled_back_at: { type: 'string', required: true },
  })

  const importTool = defineTool({
    name: 'cashbook_import',
    description: [
      '肥鱼钱包：导入用户从微信 / 支付宝 / 手机银行导出的账单文件（CSV 或解压后的 XLSX）。',
      '流程：先 action="preview"（只读，解析文件并生成预览摘要，不写正式账本）→ 与用户确认账户映射 → action="commit"（写操作，需用户审批，把可导入的交易写入账本）→ 如需撤销用 action="rollback" 整批作废。',
      'preview 会自动识别微信账单（11 列表头）与支付宝账单（16 列表头）；其他银行 CSV 需要 source="generic" 并提供 column_map（至少 date 与 amount 两列的表头名）。',
      '去重规则：微信交易单号 / 支付宝交易号 / 流水号（external_id）重复的直接跳过；与已有记录同日±1、同额、同商户的标记为“疑似重复”，默认跳过（commit 时可用 include_possible_duplicates=true 包含）。',
      '“不计收支”（余额宝转入转出、信用卡还款、提现）与“交易关闭/失败”的行不会导入。',
      'commit 前必须先和用户确认支付方式→账户的映射（account_map）或提供 default_account；模型不得替用户决定资金归属账户。',
    ].join('\n'),
    parameters: {
      action: { type: 'string', enum: ['preview', 'commit', 'list', 'rollback'], required: true, description: 'preview 解析预览；commit 确认入账（需审批）；list 查看导入历史；rollback 整批作废（需审批）' },
      file_path: optStr('仅 preview：账单文件绝对路径（.csv / .xlsx；微信的 zip 需用户先输入解压码解压）'),
      source: optStr('仅 preview：来源。默认 auto 自动识别；wechat / alipay 指定来源；generic 为其他银行 CSV（必须同时提供 column_map）', { enum: ['auto', 'wechat', 'alipay', 'generic'] }),
      column_map: {
        type: 'object',
        properties: {
          date: optStr('日期列的表头名'),
          amount: optStr('金额列的表头名'),
          direction: optStr('收支方向列的表头名（可选；没有该列时按金额正负判断：负数=支出）'),
          merchant: optStr('交易对方/商户列的表头名（可选）'),
          note: optStr('备注/摘要列的表头名（可选）'),
          external_id: optStr('流水号/单号列的表头名（可选，强烈建议提供，用于跨文件去重）'),
          account: optStr('账户/支付方式列的表头名（可选，用于账户映射）'),
          category: optStr('分类列的表头名（可选）'),
        },
        additionalProperties: false,
        description: '仅 preview 且 source="generic"：角色→列名映射，date 与 amount 必填',
      },
      account_map: { type: 'object', additionalProperties: true, description: '仅 commit：支付方式→账户名映射（键=账单支付方式原文，值=账本账户名），如 {"零钱":"微信零钱","招商银行(1234)":"招行储蓄卡"}' },
      default_account: optStr('仅 commit：未映射支付方式的兜底账户名'),
      include_possible_duplicates: optBool('仅 commit：是否导入“疑似重复”记录，默认 false（跳过）'),
      link_matches: {
        type: 'array',
        description: '仅 commit：把指定暂存行链接到已有交易（不新建交易，只给已有交易补上外部单号），用于对账匹配。每项 { row_no: 暂存行号, transaction_id: 已有交易 id }，可从 preview 返回的 candidate_matches 获取',
        items: obj({
          row_no: { type: 'integer', required: true },
          transaction_id: { type: 'string', required: true },
        }),
      },
      batch_id: optStr('commit / rollback：批次 id（preview 返回的 batch_id）'),
      reason: optStr('仅 rollback：回滚原因（默认“撤销导入批次”）'),
      limit: optInt('仅 list：返回最近多少条批次，1~20，默认 10'),
    },
    output: {
      schema: obj({
        action: { type: 'string', required: true },
        batch_id: { type: 'string' },
        preview: importPreviewSpec,
        committed: importCommitSpec,
        rolled_back: importRollbackSpec,
        batches: { type: 'array', required: true, items: importBatchSpec },
      }),
      render: (_args, value) => {
        if (value.preview) {
          const p = value.preview
          const lines = [
            `已解析「${p.file_name}」（${p.source} · ${p.format.toUpperCase()} · ${p.encoding}）：`,
            `- 数据行 ${p.total_rows}：可导入 ${p.new_count} 笔；单号重复 ${p.duplicate_count} 笔（跳过）；疑似重复 ${p.possible_duplicate_count} 笔（默认跳过）；解析跳过 ${p.skipped_count} 笔；忽略说明行 ${p.ignored_rows} 行`,
            `- 日期范围 ${p.date_min} ~ ${p.date_max}；收入 ¥${p.income_yuan}、支出 ¥${p.expense_yuan}（可导入部分合计）`,
          ]
          if (p.payment_methods.length > 0) {
            lines.push('支付方式分布（commit 前需与用户确认账户映射）：')
            for (const pm of p.payment_methods.slice(0, 12)) {
              lines.push(`- ${pm.payment_method}：${pm.count} 笔（可导入 ${pm.new_count}，重复 ${pm.duplicate_count + pm.possible_duplicate_count}）`)
            }
            if (p.payment_methods.length > 12) lines.push(`- … 共 ${p.payment_methods.length} 种支付方式`)
          }
          if (p.categories.length > 0) {
            lines.push(`初步分类：${p.categories.slice(0, 10).map((c) => `${c.category} ${c.count} 笔`).join('、')}${p.categories.length > 10 ? ' 等' : ''}`)
          }
          for (const s of p.skipped_summary) lines.push(`跳过：${s.label} ${s.count} 笔`)
          if (p.candidate_matches && p.candidate_matches.length > 0) {
            lines.push('待确认匹配（疑似与已有记录重复，默认跳过；可用 link_matches 链接到已有交易，或 include_possible_duplicates=true 作为新交易导入）：')
            for (const m of p.candidate_matches.slice(0, 10)) {
              const cand = m.candidates[0]
              lines.push(`- 第 ${m.row_no} 行 ${m.occurred_on} ${m.kind === 'income' ? '收入' : '支出'} ¥${m.amount_yuan} ${m.merchant} ↔ 已有交易 ${cand ? `${cand.transaction_id.slice(0, 8)}…（${cand.occurred_on} ¥${cand.amount_yuan} ${cand.merchant}，${cand.reason}）` : '无'}`)
            }
          }
          lines.push(`下一步：与用户确认账户映射后调用 action="commit"（batch_id="${p.batch_id}"）入账，需要用户审批。`)
          return [{ type: 'text', text: lines.join('\n') }]
        }
        if (value.committed) {
          const linkedPart = value.committed.linked_count > 0 ? `，并链接到已有交易 ${value.committed.linked_count} 笔` : ''
          return [{
            type: 'text',
            text: `已导入 ${value.committed.imported_count} 笔交易${linkedPart}（批次 ${value.committed.batch_id.slice(0, 8)}…，来源 ${value.committed.source}）。如需撤销，可调用 action="rollback"（batch_id="${value.committed.batch_id}"）整批作废。`,
          }]
        }
        if (value.rolled_back) {
          return [{
            type: 'text',
            text: `已整批作废 ${value.rolled_back.voided_count} 笔导入交易（批次 ${value.rolled_back.batch_id.slice(0, 8)}…）。作废记录保留在账本中，可用 cashbook_edit_record 的 restore 逐笔恢复。`,
          }]
        }
        if (value.batches.length === 0) {
          return [{ type: 'text', text: '还没有导入批次。让用户提供从微信/支付宝/银行导出的账单文件，用 action="preview" 开始导入。' }]
        }
        const lines = value.batches.map((b) => `- ${b.id} · ${b.status} · ${b.file_name}（${b.source}）· 导入 ${b.imported_count}/${b.total_rows} 笔 · ${b.date_min}~${b.date_max} · 收 ¥${formatCents(b.income_cents)} 支 ¥${formatCents(b.expense_cents)}`)
        return [{ type: 'text', text: `最近导入批次（rollback 需要 batch_id）：\n${lines.join('\n')}` }]
      },
    },
    presentCall(args) {
      const label = { preview: '解析账单', commit: '确认导入', list: '导入历史', rollback: '回滚导入批次' }[args.action] ?? '导入'
      const target = args.file_path ? String(args.file_path) : args.batch_id ? `${String(args.batch_id).slice(0, 8)}…` : ''
      return { card: 'generic', title: `肥鱼钱包：${label}${target ? ` ${target}` : ''}` }
    },
    async execute(args) {
      if (args.action === 'list') {
        const limit = args.limit ?? 10
        if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
          throw new ToolArgsError(['limit 必须是 1~20 之间的整数'])
        }
        return { action: 'list', batches: await callCore(() => store.listImportBatches({ limit })) }
      }
      if (args.action === 'rollback') {
        if (args.batch_id === undefined) throw new ToolArgsError(['action 为 "rollback" 时必须提供 batch_id'])
        const res = await callCore(() => store.rollbackImport({ batchId: args.batch_id, reason: args.reason }))
        return { action: 'rollback', batch_id: res.batch_id, rolled_back: res, batches: [] }
      }
      if (args.action === 'commit') {
        if (args.batch_id === undefined) throw new ToolArgsError(['action 为 "commit" 时必须提供 batch_id（先用 preview 生成）'])
        const res = await callCore(() => store.commitImport({
          batchId: args.batch_id,
          accountMap: args.account_map,
          defaultAccount: args.default_account,
          includePossibleDuplicates: args.include_possible_duplicates === true,
          links: Array.isArray(args.link_matches)
            ? args.link_matches.map((m) => ({ rowNo: m.row_no, txId: m.transaction_id }))
            : [],
        }))
        return { action: 'commit', batch_id: res.batch_id, committed: res, batches: [] }
      }
      // preview
      if (args.file_path === undefined) {
        throw new ToolArgsError(['action 为 "preview" 时必须提供 file_path（账单文件的绝对路径）'])
      }
      if (!isAbsolute(args.file_path)) {
        throw new ToolArgsError([`file_path 必须是绝对路径，收到 "${args.file_path}"。请向用户确认文件位置后传入完整绝对路径。`])
      }
      const target = resolve(args.file_path)
      // 只允许账单导出格式，避免把任意本地文件交给解析器（解析错误消息也可能把文件片段带回模型上下文）。
      const lowerTarget = target.toLowerCase()
      if (!lowerTarget.endsWith('.csv') && !lowerTarget.endsWith('.xlsx')) {
        throw new ToolArgsError([`仅支持导入 .csv 或 .xlsx 账单文件，收到 "${basename(target)}"。老式 .xls 请先另存为 .xlsx 或 CSV。`])
      }
      if (!existsSync(target)) throw new ToolArgsError([`找不到账单文件：${target}`])
      const stat = statSync(target)
      if (!stat.isFile()) throw new ToolArgsError([`该路径不是文件：${target}`])
      if (stat.size > IMPORT_LIMITS.maxFileBytes) {
        throw new ToolArgsError([`账单文件超过大小上限（${Math.round(IMPORT_LIMITS.maxFileBytes / 1024 / 1024)} MB），请按月分批导出`])
      }
      const buffer = readFileSync(target)
      const fileSha256 = createHash('sha256').update(buffer).digest('hex')
      const parsed = await callCore(() => parseBillBuffer(buffer, {
        fileName: basename(target),
        source: args.source ?? 'auto',
        columnMap: args.column_map,
        fileSha256,
      }))
      if (parsed.rows.length === 0) {
        const reasons = parsed.skipped_summary.map((s) => `${s.label} ${s.count} 笔`).join('；') || '无'
        throw new ToolArgsError([`账单中没有可导入的交易记录（共 ${parsed.total_rows} 行数据，全部被跳过：${reasons}）。请确认导出的是完整账单明细文件。`])
      }
      const preview = await callCore(() => store.stageImport({
        source: parsed.source,
        fileName: basename(target),
        fileSha256,
        format: parsed.format,
        encoding: parsed.encoding,
        parsed,
      }))
      return { action: 'preview', batch_id: preview.batch_id, preview, batches: [] }
    },
  })

  // ---------- v0.5.0 新增：信用卡账期 / 应收应付 / 月度结账 / 每日摘要 ----------

  const statementTool = defineTool({
    name: 'cashbook_statement',
    description: [
      '肥鱼钱包（只读）：按信用卡账单周期（账期）汇总某期账单。',
      '账期定义：账单月 M 的账期 = 上月账单日的次日 ~ 本月账单日（含两端）。例如账单日 5 号，2027-02 账单覆盖 2027-01-06 ~ 2027-02-05。',
      '返回本期消费、退款、还款、调整、本期应还金额、当前欠款与还款日；还款日 ≤ 账单日时自动顺延到次月。',
      '与 cashbook_summary（自然月）不同，本工具按信用卡账单周期统计，适合核对信用卡账单与还款计划。',
    ].join('\n'),
    parameters: {
      account: reqStr('信用卡账户名（必须是已设置账单日与还款日的 credit 账户）'),
      statement_month: optStr('账单月（YYYY-MM，如 "2027-02"）。省略时按今天所处周期自动判断当前账单月'),
    },
    output: {
      schema: obj({
        account: { type: 'string', required: true },
        statement_month: { type: 'string', required: true },
        period_start: { type: 'string', required: true },
        period_end: { type: 'string', required: true },
        due_date: { type: 'string', required: true },
        opening_balance_cents: { type: 'integer', required: true },
        opening_balance_yuan: { type: 'string', required: true },
        closing_balance_cents: { type: 'integer', required: true },
        closing_balance_yuan: { type: 'string', required: true },
        statement_due_cents: { type: 'integer', required: true },
        statement_due_yuan: { type: 'string', required: true },
        current_balance_cents: { type: 'integer', required: true },
        current_balance_yuan: { type: 'string', required: true },
        current_debt_cents: { type: 'integer', required: true },
        current_debt_yuan: { type: 'string', required: true },
        purchases_cents: { type: 'integer', required: true },
        purchases_yuan: { type: 'string', required: true },
        refunds_cents: { type: 'integer', required: true },
        refunds_yuan: { type: 'string', required: true },
        payments_cents: { type: 'integer', required: true },
        payments_yuan: { type: 'string', required: true },
        transfers_out_cents: { type: 'integer', required: true },
        transfers_out_yuan: { type: 'string', required: true },
        adjustments_cents: { type: 'integer', required: true },
        adjustments_yuan: { type: 'string', required: true },
        iou_net_cents: { type: 'integer', required: true },
        iou_net_yuan: { type: 'string', required: true },
        transaction_count: { type: 'integer', required: true },
        categories: {
          type: 'array',
          required: true,
          items: obj({
            category: { type: 'string', required: true },
            expense_cents: { type: 'integer', required: true },
            expense_yuan: { type: 'string', required: true },
            count: { type: 'integer', required: true },
          }),
        },
      }),
      render: (_args, value) => {
        const lines = [
          `信用卡账期：${value.account} · ${value.statement_month} 账单`,
          `账期 ${value.period_start} ~ ${value.period_end}，还款日 ${value.due_date}`,
          `本期消费 ¥${value.purchases_yuan}｜退款 ¥${value.refunds_yuan}｜还款 ¥${value.payments_yuan}${value.transfers_out_cents ? `｜转出 ¥${value.transfers_out_yuan}` : ''}${value.adjustments_cents ? `｜余额调整 ¥${value.adjustments_yuan}` : ''}${value.iou_net_cents ? `｜应收应付净额 ¥${value.iou_net_yuan}` : ''}`,
          `本期应还 ¥${value.statement_due_yuan}（截至 ${value.period_end} 的欠款）；当前欠款 ¥${value.current_debt_yuan}（截至今天）`,
        ]
        if (value.categories.length > 0) {
          lines.push(`本期消费分类：${value.categories.map((c) => `${c.category} ¥${c.expense_yuan}（${c.count} 笔）`).join('、')}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      return callCore(() => store.creditStatement({
        account: args.account,
        statementMonth: args.statement_month,
      }))
    },
  })

  const iouSummarySpec = obj({
    receivable_remaining_cents: { type: 'integer', required: true },
    receivable_remaining_yuan: { type: 'string', required: true },
    payable_remaining_cents: { type: 'integer', required: true },
    payable_remaining_yuan: { type: 'string', required: true },
  })

  const iouTool = defineTool({
    name: 'cashbook_iou',
    description: [
      '肥鱼钱包：应收应付台账（垫付、待报销、借入、还款）。',
      'action="list"（只读，免审批）：查看未结清的应收/应付及合计。',
      'action="create"（写操作，需审批）：登记一笔应收 receivable（别人欠我，如替同事垫付、待报销）或应付 payable（我欠别人，如借入）。',
      '  - 传 account 时同时生成一笔 source=iou 的资金交易（应收→账户流出；应付→账户流入），不计入收支与预算统计，只影响账户余额；',
      '  - 不传 account 则只登记台账（例如报销：支出已单独记过，这里只登记待收回金额）。',
      'action="settle"（写操作，需审批）：核销（收回/归还）部分或全部金额；传 account 时生成对应资金交易（应收收回→流入；应付还款→流出）。',
      'action="void"（写操作，需审批）：作废尚未核销的记录，并同时作废创建时的资金交易（需填 reason）。',
    ].join('\n'),
    parameters: {
      action: { type: 'string', enum: ['list', 'create', 'settle', 'void'], required: true, description: 'list 查看；create 登记；settle 核销；void 作废' },
      id: optStr('settle / void 时必填：应收应付 id（可从 action="list" 获取）'),
      kind: optStr('create 时必填：receivable 应收（别人欠我）或 payable 应付（我欠别人）', { enum: ['receivable', 'payable'] }),
      title: optStr('create 时必填：名称/事由，如 "垫付聚餐"、"待报销差旅"、"借入周转"'),
      counterparty: optStr('对方名称（可选），如 "张三"、"公司"'),
      amount: optStr('create 时必填、settle 时必填：金额（元正数字符串，如 "500.00"）'),
      account: optStr('可选：资金账户名（create 时表示资金从/向该账户流动；settle 时表示收回/还款到/从该账户）'),
      occurred_on: optStr('可选：发生日期 YYYY-MM-DD，默认今天（settle 时为核销日期）'),
      due_on: optStr('仅 create：预计到期/收回日期 YYYY-MM-DD（可选，用于逾期提醒）'),
      note: optStr('备注（可选）'),
      reason: optStr('void 时必填：作废原因'),
      status: optStr('仅 list：筛选状态，默认 open（未结清）；可选 settled / voided / all', { enum: ['open', 'settled', 'voided', 'all'] }),
      limit: optInt('仅 list：返回条数 1~100，默认 50'),
    },
    output: {
      schema: obj({
        action: { type: 'string', required: true },
        ious: { type: 'array', required: true, items: iouOutSpec },
        summary: iouSummarySpec,
        iou: iouOutSpec,
        settlement: obj({
          id: { type: 'string', required: true },
          amount_cents: { type: 'integer', required: true },
          amount_yuan: { type: 'string', required: true },
          occurred_on: { type: 'string', required: true },
          note: { type: 'string', required: true },
        }),
        transaction: txOutSpec,
        voided_transaction: txOutSpec,
        balances_after: { type: 'array', items: accountOutSpec },
      }),
      render: (_args, value) => {
        const lines = []
        const kindZh = (k) => (k === 'receivable' ? '应收' : '应付')
        if (value.action === 'create') {
          lines.push(`已登记${kindZh(value.iou.kind)}「${value.iou.title}」¥${value.iou.amount_yuan}（剩余 ¥${value.iou.remaining_yuan}）。`)
        } else if (value.action === 'settle') {
          lines.push(`已核销${kindZh(value.iou.kind)}「${value.iou.title}」¥${value.settlement.amount_yuan}，剩余 ¥${value.iou.remaining_yuan}${value.iou.status === 'settled' ? '（已结清）' : ''}。`)
        } else if (value.action === 'void') {
          lines.push(`已作废${kindZh(value.iou.kind)}「${value.iou.title}」¥${value.iou.amount_yuan}。`)
        }
        if (value.balances_after && value.balances_after.length > 0) {
          lines.push(`最新账户状态：${renderBalancesText(value.balances_after)}`)
        }
        if (value.summary) {
          lines.push(`当前未结清合计：应收 ¥${value.summary.receivable_remaining_yuan}｜应付 ¥${value.summary.payable_remaining_yuan}`)
        }
        if (value.action === 'list') {
          if (value.ious.length === 0) {
            lines.push('没有符合条件的应收应付记录。')
          } else {
            for (const it of value.ious) {
              lines.push(`- [${it.id}] ${kindZh(it.kind)} ${it.title}${it.counterparty ? `（${it.counterparty}）` : ''}：总额 ¥${it.amount_yuan}，已结 ¥${it.settled_yuan}，剩余 ¥${it.remaining_yuan}${it.due_on ? `，到期 ${it.due_on}` : ''}｜${it.status}`)
            }
          }
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    presentCall(args) {
      const label = { list: '查看应收应付', create: '登记应收应付', settle: '核销应收应付', void: '作废应收应付' }[args.action] ?? '应收应付'
      return { card: 'generic', title: `肥鱼钱包：${label}${args.title ? ` ${args.title}` : ''}` }
    },
    async execute(args) {
      const refresh = async () => callCore(() => store.listIous({ status: 'open', limit: 50 }))
      if (args.action === 'list') {
        const res = await callCore(() => store.listIous({
          kind: args.kind,
          status: args.status ?? 'open',
          limit: args.limit ?? 50,
        }))
        return { action: 'list', ious: res.items, summary: res.summary }
      }
      if (args.action === 'create') {
        if (args.kind === undefined) throw new ToolArgsError(['action 为 "create" 时必须提供 kind（receivable 或 payable）'])
        if (args.title === undefined) throw new ToolArgsError(['action 为 "create" 时必须提供 title（名称/事由）'])
        if (args.amount === undefined) throw new ToolArgsError(['action 为 "create" 时必须提供 amount（元正数字符串）'])
        const amountCents = await callCore(() => parseYuanToCents(args.amount))
        const res = await callCore(() => store.createIou({
          kind: args.kind,
          title: args.title,
          counterparty: args.counterparty,
          amountCents,
          occurredOn: args.occurred_on,
          dueOn: args.due_on,
          note: args.note,
          account: args.account,
        }))
        const list = await refresh()
        const out = { action: 'create', iou: res.iou, ious: list.items, summary: list.summary }
        if (res.transaction) {
          out.transaction = res.transaction
          out.balances_after = res.balancesAfter
        }
        return out
      }
      if (args.id === undefined) {
        throw new ToolArgsError([`action 为 "${args.action}" 时必须提供 id（可先用 action="list" 查看）`])
      }
      if (args.action === 'settle') {
        if (args.amount === undefined) throw new ToolArgsError(['action 为 "settle" 时必须提供 amount（本次核销金额）'])
        const amountCents = await callCore(() => parseYuanToCents(args.amount))
        const res = await callCore(() => store.settleIou({
          id: args.id,
          amountCents,
          account: args.account,
          occurredOn: args.occurred_on,
          note: args.note,
        }))
        const list = await refresh()
        const out = { action: 'settle', iou: res.iou, settlement: res.settlement, ious: list.items, summary: list.summary }
        if (res.transaction) {
          out.transaction = res.transaction
          out.balances_after = res.balancesAfter
        }
        return out
      }
      if (args.reason === undefined) throw new ToolArgsError(['action 为 "void" 时必须提供 reason（作废原因）'])
      const res = await callCore(() => store.voidIou({ id: args.id, reason: args.reason }))
      const list = await refresh()
      const out = { action: 'void', iou: res.iou, ious: list.items, summary: list.summary }
      if (res.voidedTransaction) {
        out.voided_transaction = res.voidedTransaction
        out.balances_after = res.balancesAfter
      }
      return out
    },
  })

  const closedMonthSpec = obj({
    month: { type: 'string', required: true },
    closed_at: { type: 'string', required: true },
    note: { type: 'string', required: true },
    income_cents: { type: 'integer', required: true },
    income_yuan: { type: 'string', required: true },
    expense_cents: { type: 'integer', required: true },
    expense_yuan: { type: 'string', required: true },
    net_cents: { type: 'integer', required: true },
    net_yuan: { type: 'string', required: true },
  })

  const closeTool = defineTool({
    name: 'cashbook_close',
    description: [
      '肥鱼钱包：月度结账与解锁（锁定已核对月份，保证历史账目稳定）。',
      'action="list"（只读，免审批）：查看已结账月份及结账时的收支快照。',
      'action="close"（写操作，需审批）：结账锁定某月（默认当前月）。锁定后该月不能再记账、改账、作废、对账、导入、核销或生成定期交易。',
      'action="reopen"（写操作，需审批）：重新打开已结账月份（必须填 reason），解锁后才能修改该月。',
    ].join('\n'),
    parameters: {
      action: { type: 'string', enum: ['list', 'close', 'reopen'], required: true, description: 'list 查看；close 结账；reopen 解锁' },
      month: optStr('close 时可选（默认当前月）、reopen 时必填：月份 YYYY-MM'),
      note: optStr('仅 close：结账备注（可选）'),
      reason: optStr('reopen 时必填：重新打开原因'),
      limit: optInt('仅 list：返回最近多少个月份，1~120，默认 24'),
    },
    output: {
      schema: obj({
        action: { type: 'string', required: true },
        months: { type: 'array', required: true, items: closedMonthSpec },
        closed: obj({
          month: { type: 'string', required: true },
          closed_at: { type: 'string', required: true },
          note: { type: 'string', required: true },
        }),
        reopened: { type: 'boolean' },
        month: { type: 'string' },
        previous_closed_at: { type: 'string' },
        reason: { type: 'string' },
      }),
      render: (_args, value) => {
        const lines = []
        if (value.action === 'close' && value.closed) {
          lines.push(`已结账锁定 ${value.closed.month}（结账时间 ${value.closed.closed_at}${value.closed.note ? `，备注：${value.closed.note}` : ''}）。该月现在不能再写入或修改。`)
        } else if (value.action === 'reopen' && value.month) {
          lines.push(`已重新打开月份 ${value.month}（原结账时间 ${value.previous_closed_at ?? ''}，原因：${value.reason ?? ''}）。该月现在可以修改。`)
        }
        if (value.months.length === 0) {
          lines.push('目前还没有已结账月份。可用 action="close"（month 省略即当前月）执行月度结账。')
        } else {
          lines.push(`已结账月份（最近 ${value.months.length} 个）：`)
          for (const m of value.months) {
            lines.push(`- ${m.month}：结账于 ${m.closed_at}｜收入 ¥${m.income_yuan}，支出 ¥${m.expense_yuan}，净结余 ¥${m.net_yuan}${m.note ? `｜备注：${m.note}` : ''}`)
          }
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    presentCall(args) {
      const label = { list: '查看已结账月份', close: '月度结账', reopen: '解锁月份' }[args.action] ?? '月度结账'
      return { card: 'generic', title: `肥鱼钱包：${label}${args.month ? ` ${args.month}` : ''}` }
    },
    async execute(args) {
      const months = async () => callCore(() => store.listClosedMonths({ limit: args.limit ?? 24 }))
      if (args.action === 'list') {
        return { action: 'list', months: await months() }
      }
      if (args.action === 'close') {
        const month = args.month ?? localTodayIso().slice(0, 7)
        const res = await callCore(() => store.closeMonth({ month, note: args.note }))
        return {
          action: 'close',
          months: await months(),
          closed: { month: res.month, closed_at: res.closed_at, note: res.note },
        }
      }
      if (args.month === undefined) throw new ToolArgsError(['action 为 "reopen" 时必须提供 month（要解锁的月份 YYYY-MM）'])
      if (args.reason === undefined) throw new ToolArgsError(['action 为 "reopen" 时必须提供 reason（重新打开原因）'])
      const res = await callCore(() => store.reopenMonth({ month: args.month, reason: args.reason }))
      return {
        action: 'reopen',
        months: await months(),
        reopened: true,
        month: res.month,
        previous_closed_at: res.previous_closed_at,
        reason: res.reason,
      }
    },
  })

  const digestTool = defineTool({
    name: 'cashbook_digest',
    description: [
      '肥鱼钱包（只读）：每日/每周提醒摘要。一次返回：未来 N 天信用卡账单日与还款日、即将到期的定期规则、预算预警（≥80% 或超支）、临期/逾期应收应付、月末结账提醒、待确认导入批次。',
      '适合接入 DSH 定时任务/自动化：每天或每周调用一次，把 reminders 与明细整理给用户；没有需要提醒的事项时 reminders 为空数组。',
    ].join('\n'),
    parameters: {
      days: optInt('向后看多少天，1~30 的整数，默认 7'),
    },
    output: {
      schema: obj({
        date: { type: 'string', required: true },
        days: { type: 'integer', required: true },
        month: { type: 'string', required: true },
        month_closed: { type: 'boolean', required: true },
        bills: {
          type: 'array',
          required: true,
          items: obj({
            account: { type: 'string', required: true },
            date: { type: 'string', required: true },
            days_left: { type: 'integer', required: true },
            event_type: { type: 'string', enum: ['billing', 'due'], required: true },
            label: { type: 'string', required: true },
            debt_cents: { type: 'integer', required: true },
            debt_yuan: { type: 'string', required: true },
          }),
        },
        recurring_due: {
          type: 'array',
          required: true,
          items: obj({
            rule_id: { type: 'string', required: true },
            title: { type: 'string', required: true },
            kind: { type: 'string', enum: ['expense', 'income', 'transfer'], required: true },
            amount_cents: { type: 'integer', required: true },
            amount_yuan: { type: 'string', required: true },
            date: { type: 'string', required: true },
            day_of_month: { type: 'integer', required: true },
            generated: { type: 'boolean', required: true },
          }),
        },
        budget_alerts: {
          type: 'array',
          required: true,
          items: obj({
            category: { type: 'string', required: true },
            budget_cents: { type: 'integer', required: true },
            budget_yuan: { type: 'string', required: true },
            spent_cents: { type: 'integer', required: true },
            spent_yuan: { type: 'string', required: true },
            used_percent: { type: 'number', required: true },
            over_budget: { type: 'boolean', required: true },
          }),
        },
        iou_due: {
          type: 'array',
          required: true,
          items: obj({
            id: { type: 'string', required: true },
            kind: { type: 'string', enum: ['receivable', 'payable'], required: true },
            title: { type: 'string', required: true },
            counterparty: { type: 'string', required: true },
            remaining_cents: { type: 'integer', required: true },
            remaining_yuan: { type: 'string', required: true },
            due_on: { type: 'string', required: true },
            overdue: { type: 'boolean', required: true },
          }),
        },
        staged_batches: { type: 'integer', required: true },
        reminders: { type: 'array', required: true, items: { type: 'string' } },
      }),
      render: (_args, value) => {
        const lines = [`肥鱼钱包提醒摘要（${value.date}，向后 ${value.days} 天，${value.month}${value.month_closed ? ' 已结账' : ' 未结账'}）：`]
        if (value.reminders.length === 0 && value.bills.length === 0 && value.recurring_due.length === 0 && value.budget_alerts.length === 0 && value.iou_due.length === 0) {
          lines.push('今天没有需要特别提醒的事项。')
          return [{ type: 'text', text: lines.join('\n') }]
        }
        if (value.reminders.length > 0) {
          lines.push('重点提醒：')
          for (const r of value.reminders) lines.push(`- ${r}`)
        }
        if (value.bills.length > 0) {
          lines.push('信用卡账单/还款日：')
          for (const e of value.bills) lines.push(`- ${e.date}（${e.days_left === 0 ? '今天' : `${e.days_left} 天后`}）${e.account} · ${e.label}：当前欠款 ¥${e.debt_yuan}`)
        }
        if (value.recurring_due.length > 0) {
          lines.push('定期规则（未来窗口内）：')
          for (const r of value.recurring_due) lines.push(`- ${r.date} ${r.title} ¥${r.amount_yuan}（${r.generated ? '本月已生成' : '尚未生成'}）`)
        }
        if (value.budget_alerts.length > 0) {
          lines.push('预算预警：')
          for (const b of value.budget_alerts) lines.push(`- ${b.category === '*' ? '全部支出总预算' : b.category}：已用 ¥${b.spent_yuan} / ¥${b.budget_yuan}（${b.used_percent}%${b.over_budget ? '，已超支' : ''}）`)
        }
        if (value.iou_due.length > 0) {
          lines.push('临期/逾期应收应付：')
          for (const i of value.iou_due) lines.push(`- ${i.kind === 'receivable' ? '应收' : '应付'} ${i.title}${i.counterparty ? `（${i.counterparty}）` : ''}：剩余 ¥${i.remaining_yuan}，到期 ${i.due_on}${i.overdue ? '【已逾期】' : ''}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      return callCore(() => store.digest({ days: args.days ?? 7 }))
    },
  })

  // ---------- v0.6.0 新增：现金流预测 / 报表与年度报告导出 ----------

  const forecastTool = defineTool({
    name: 'cashbook_forecast',
    description: [
      '肥鱼钱包（只读）：现金流预测。从今天起未来 N 天（1~90，默认 30）推演“流动资金（非信用账户）”逐日余额。',
      '纳入：定期规则（只统计对非信用账户的收支影响）、信用卡还款日（按当前欠款估计一次流出）、当月剩余预算按天摊平。',
      '返回最低余额出现日期与金额、下次收入到账日及到账前最低余额、全部事件与逐日余额曲线，适合回答“下月 10 号工资到账前会不会不够花”。',
    ].join('\n'),
    parameters: {
      days: optInt('预测天数，1~90 的整数，默认 30'),
    },
    output: {
      schema: obj({
        from: { type: 'string', required: true },
        days: { type: 'integer', required: true },
        starting_liquid_cents: { type: 'integer', required: true },
        starting_liquid_yuan: { type: 'string', required: true },
        ending_balance_cents: { type: 'integer', required: true },
        ending_balance_yuan: { type: 'string', required: true },
        lowest_balance_cents: { type: 'integer', required: true },
        lowest_balance_yuan: { type: 'string', required: true },
        lowest_date: { type: 'string', required: true },
        next_income_date: { type: 'string', required: true },
        lowest_before_next_income_cents: { type: 'integer', required: true },
        lowest_before_next_income_yuan: { type: 'string', required: true },
        lowest_before_next_income_date: { type: 'string', required: true },
        budget_burn_cents: { type: 'integer', required: true },
        budget_burn_yuan: { type: 'string', required: true },
        budget_daily_burn_cents: { type: 'integer', required: true },
        budget_daily_burn_yuan: { type: 'string', required: true },
        events: {
          type: 'array',
          required: true,
          items: obj({
            date: { type: 'string', required: true },
            type: { type: 'string', required: true },
            title: { type: 'string', required: true },
            account: { type: 'string', required: true },
            amount_cents: { type: 'integer', required: true },
            amount_yuan: { type: 'string', required: true },
            direction: { type: 'string', enum: ['in', 'out'], required: true },
          }),
        },
        daily: {
          type: 'array',
          required: true,
          items: obj({
            date: { type: 'string', required: true },
            balance_cents: { type: 'integer', required: true },
            balance_yuan: { type: 'string', required: true },
          }),
        },
      }),
      render: (_args, value) => {
        const lines = [
          `现金流预测（${value.from} 起 ${value.days} 天，仅统计非信用账户流动资金）：`,
          `起始可用余额 ¥${value.starting_liquid_yuan} → 期末预计 ¥${value.ending_balance_yuan}；期间最低 ¥${value.lowest_balance_yuan}（${value.lowest_date}）`,
        ]
        if (value.lowest_balance_cents < 0) lines.push('【警告】预测期内余额会变成负数，可能出现资金缺口。')
        if (value.next_income_date) {
          lines.push(`下次收入到账：${value.next_income_date}；到账前最低余额 ¥${value.lowest_before_next_income_yuan}${value.lowest_before_next_income_date ? `（${value.lowest_before_next_income_date}）` : ''}`)
        }
        if (value.budget_burn_cents > 0) {
          lines.push(`当月剩余预算预计支出 ¥${value.budget_burn_yuan}（约每天 ¥${value.budget_daily_burn_yuan}，已计入逐日预测）`)
        }
        if (value.events.length > 0) {
          lines.push('预测期内事件：')
          for (const e of value.events) lines.push(`- ${e.date} ${e.direction === 'in' ? '流入' : '流出'} ¥${e.amount_yuan} · ${e.title}${e.account ? `（${e.account}）` : ''}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      return callCore(() => store.forecast({ days: args.days ?? 30 }))
    },
  })

  const reportTool = defineTool({
    name: 'cashbook_report',
    description: [
      '肥鱼钱包：收支趋势/分类占比/商户排行/净资产曲线报表，以及年度报告导出（XLSX 或可打印 HTML）。',
      'action="overview"（只读，免审批）：返回最近 N 个月收支趋势、当月分类占比与环比（如餐饮环比 +35%）、商户 Top 10（默认脱敏）、净资产曲线。',
      'action="export"（写操作，需用户审批）：导出指定年份年度报告到绝对路径（拒绝覆盖已有文件）。format="xlsx" 生成含 6 个工作表的 Excel 工作簿；format="html" 生成自包含 HTML（浏览器打开后可打印另存为 PDF）。',
    ].join('\n'),
    parameters: {
      action: { type: 'string', enum: ['overview', 'export'], required: true, description: 'overview 查看报表；export 导出年度报告（需审批）' },
      months: optInt('仅 overview：趋势/净资产返回最近多少个月，1~24，默认 6'),
      year: optInt('仅 export：报告年份（如 2027），默认今年'),
      format: optStr('仅 export：导出格式 xlsx 或 html，默认 xlsx', { enum: ['xlsx', 'html'] }),
      path: optStr('仅 export：导出目标文件的绝对路径（如 "D:\\\\账本导出\\\\cashbook-2027.xlsx"）'),
    },
    output: {
      schema: obj({
        action: { type: 'string', required: true },
        trend: {
          type: 'array',
          items: obj({
            month: { type: 'string', required: true },
            income_cents: { type: 'integer', required: true },
            income_yuan: { type: 'string', required: true },
            expense_cents: { type: 'integer', required: true },
            expense_yuan: { type: 'string', required: true },
            net_cents: { type: 'integer', required: true },
            net_yuan: { type: 'string', required: true },
            expense_count: { type: 'integer', required: true },
            income_count: { type: 'integer', required: true },
          }),
        },
        categories: {
          type: 'array',
          items: obj({
            category: { type: 'string', required: true },
            parent: { type: 'string', required: true },
            expense_cents: { type: 'integer', required: true },
            expense_yuan: { type: 'string', required: true },
            count: { type: 'integer', required: true },
            share_percent: { type: 'number', required: true },
            prev_expense_cents: { type: 'integer', required: true },
            prev_expense_yuan: { type: 'string', required: true },
            change_cents: { type: 'integer', required: true },
            change_yuan: { type: 'string', required: true },
            has_previous: { type: 'boolean', required: true },
            change_percent: { type: 'number', required: true },
          }),
        },
        rollup: {
          type: 'array',
          items: obj({
            category: { type: 'string', required: true },
            expense_cents: { type: 'integer', required: true },
            expense_yuan: { type: 'string', required: true },
            count: { type: 'integer', required: true },
            share_percent: { type: 'number', required: true },
            children: { type: 'array', items: { type: 'string' }, required: true },
          }),
        },
        top_merchants: {
          type: 'array',
          items: obj({
            merchant: { type: 'string', required: true },
            expense_cents: { type: 'integer', required: true },
            expense_yuan: { type: 'string', required: true },
            count: { type: 'integer', required: true },
          }),
        },
        net_worth: {
          type: 'array',
          items: obj({
            month: { type: 'string', required: true },
            date: { type: 'string', required: true },
            net_worth_cents: { type: 'integer', required: true },
            net_worth_yuan: { type: 'string', required: true },
            assets_cents: { type: 'integer', required: true },
            assets_yuan: { type: 'string', required: true },
            debts_cents: { type: 'integer', required: true },
            debts_yuan: { type: 'string', required: true },
          }),
        },
        path: { type: 'string' },
        format: { type: 'string' },
        year: { type: 'integer' },
        bytes: { type: 'integer' },
      }),
      render: (_args, value) => {
        if (value.action === 'export') {
          return [{ type: 'text', text: `已导出 ${value.year} 年度报告到 ${value.path}（${String(value.format).toUpperCase()}，${value.bytes} 字节）。` }]
        }
        const lines = ['肥鱼钱包报表：']
        if (value.trend.length > 0) {
          lines.push('月度收支趋势：')
          for (const m of value.trend) lines.push(`- ${m.month}：收入 ¥${m.income_yuan}，支出 ¥${m.expense_yuan}，净结余 ¥${m.net_yuan}`)
        }
        if (value.categories.length > 0) {
          lines.push('本月分类占比与环比：')
          for (const c of value.categories.slice(0, 10)) {
            const mom = c.has_previous ? `，环比 ${c.change_percent > 0 ? '+' : ''}${c.change_percent}%` : '，上月无基数'
            lines.push(`- ${c.category}：¥${c.expense_yuan}（占比 ${c.share_percent}%${mom}）`)
          }
        }
        if (value.top_merchants.length > 0) {
          lines.push('本月商户 Top：')
          for (const m of value.top_merchants) lines.push(`- ${m.merchant}：¥${m.expense_yuan}（${m.count} 笔）`)
        }
        if (value.net_worth.length > 0) {
          lines.push('净资产曲线：')
          for (const n of value.net_worth) lines.push(`- ${n.month}（${n.date}）：净资产 ¥${n.net_worth_yuan}（资产 ¥${n.assets_yuan}，负债 ¥${n.debts_yuan}）`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: args.action === 'export' ? `肥鱼钱包：导出年度报告 ${args.year ?? ''}` : '肥鱼钱包：查看报表',
      }
    },
    async execute(args) {
      if (args.action === 'overview') {
        const months = args.months ?? 6
        if (!Number.isInteger(months) || months < 1 || months > 24) {
          throw new ToolArgsError(['months 必须是 1~24 之间的整数'])
        }
        const month = localTodayIso().slice(0, 7)
        const trend = await callCore(() => store.monthlyTrend({ months }))
        const breakdown = await callCore(() => store.categoryBreakdown({ month }))
        const merchants = await callCore(() => store.merchantTop({ limit: 10, month }))
        const netWorth = await callCore(() => store.netWorthSeries({ months }))
        return {
          action: 'overview',
          trend,
          categories: breakdown.categories,
          rollup: breakdown.rollup,
          // 与 recent/query 一致：工具输出里的商户名默认脱敏
          top_merchants: merchants.items.map((m) => ({ ...m, merchant: maskMerchantText(m.merchant) })),
          net_worth: netWorth,
        }
      }
      if (args.path === undefined) {
        throw new ToolArgsError(['action 为 "export" 时必须提供 path（导出目标文件的绝对路径）'])
      }
      if (!isAbsolute(args.path)) {
        throw new ToolArgsError([`path 必须是绝对路径，收到 "${args.path}"。请向用户确认导出目录后传入完整绝对路径。`])
      }
      const format = args.format ?? 'xlsx'
      if (!['xlsx', 'html'].includes(format)) {
        throw new ToolArgsError(['format 必须是 xlsx 或 html'])
      }
      const year = args.year ?? Number(localTodayIso().slice(0, 4))
      const report = await callCore(() => store.annualReport({ year }))
      const target = resolve(args.path)
      if (existsSync(target)) {
        throw new ToolArgsError([`目标文件已存在，为避免覆盖已有文件已中止：${target}。请换一个新的文件名。`])
      }
      const content = format === 'html' ? buildAnnualHtml(report) : buildAnnualWorkbook(report)
      try {
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, content, { encoding: format === 'html' ? 'utf8' : undefined, flag: 'wx' })
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          throw new ToolArgsError([`目标文件已存在，为避免覆盖已有文件已中止：${target}`])
        }
        if (err && ['EACCES', 'EPERM', 'ENOENT', 'EISDIR', 'ENOTDIR'].includes(err.code)) {
          throw new ToolArgsError([`无法写入报告文件 ${target}（${err.code}）。请检查路径是否合法、目录是否有写权限。`])
        }
        throw err
      }
      return {
        action: 'export',
        path: target,
        format,
        year: report.year,
        bytes: Buffer.isBuffer(content) ? content.length : Buffer.byteLength(content, 'utf8'),
      }
    },
  })

  // ---------- v0.7.0 新增：多账本 / 小票附件 ----------

  const ledgerOutSpec = obj({
    id: { type: 'string', required: true },
    name: { type: 'string', required: true },
    file_name: { type: 'string', required: true },
    created_at: { type: 'string', required: true },
    active: { type: 'boolean', required: true },
  })

  const ledgerTool = defineTool({
    name: 'cashbook_ledger',
    description: [
      '肥鱼钱包：多账本管理（个人与家庭分账本，或旅行账本等）。',
      '每个账本使用独立的 SQLite 数据库文件，账户、交易、预算、定期规则、应收应付、导入批次与附件完全隔离。',
      'action="list"（只读，免审批）：列出全部账本及当前激活账本。',
      'action="create"（写操作，需审批）：新建一个独立账本（不自动切换）。',
      'action="use"（写操作，需审批）：切换当前激活账本；切换后所有工具与看板都会作用于该账本。',
    ].join('\n'),
    parameters: {
      action: { type: 'string', enum: ['list', 'create', 'use'], required: true, description: 'list 查看；create 新建；use 切换' },
      name: optStr('create 时为新账本名称（唯一，如 "家庭账本"、"日本旅行"）；use 时为账本名称或 id'),
    },
    output: {
      schema: obj({
        action: { type: 'string', required: true },
        ledgers: { type: 'array', required: true, items: ledgerOutSpec },
        active_ledger: { type: 'string' },
      }),
      render: (_args, value) => {
        const active = value.ledgers.find((l) => l.active)
        const lines = []
        if (value.action === 'create') lines.push(`已新建账本（当前仍停留在「${active ? active.name : '默认账本'}」，需要切换请用 action="use"）。`)
        if (value.action === 'use') lines.push(`已切换当前账本为「${active ? active.name : '?'}」。`)
        lines.push(`当前共 ${value.ledgers.length} 个账本：`)
        for (const l of value.ledgers) {
          lines.push(`- ${l.name}${l.active ? '【当前】' : ''}（id: ${l.id}${l.file_name ? `，文件 ${l.file_name}` : '，主库'}）`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    presentCall(args) {
      const label = { list: '查看账本', create: '新建账本', use: '切换账本' }[args.action] ?? '账本管理'
      return { card: 'generic', title: `肥鱼钱包：${label}${args.name ? ` ${args.name}` : ''}` }
    },
    async execute(args) {
      if (args.action === 'list') {
        return { action: 'list', ledgers: await callCore(() => ledgers.listLedgers()) }
      }
      if (args.name === undefined) {
        throw new ToolArgsError([`action 为 "${args.action}" 时必须提供 name（账本名称）`])
      }
      if (args.action === 'create') {
        await callCore(() => ledgers.createLedger({ name: args.name }))
        const list = await callCore(() => ledgers.listLedgers())
        return { action: 'create', ledgers: list, active_ledger: list.find((l) => l.active)?.name ?? '' }
      }
      await callCore(() => ledgers.useLedger({ name: args.name }))
      const list = await callCore(() => ledgers.listLedgers())
      return { action: 'use', ledgers: list, active_ledger: list.find((l) => l.active)?.name ?? '' }
    },
  })

  const attachmentOutSpec = obj({
    id: { type: 'string', required: true },
    tx_id: { type: 'string', required: true },
    file_name: { type: 'string', required: true },
    mime_type: { type: 'string', required: true },
    size_bytes: { type: 'integer', required: true },
    sha256: { type: 'string', required: true },
    created_at: { type: 'string', required: true },
  })

  const attachmentTool = defineTool({
    name: 'cashbook_attachment',
    description: [
      '肥鱼钱包：交易小票附件（图片 jpg/jpeg/png/webp/gif 或 pdf，单文件 ≤5 MB）。',
      '附件内容直接存入账本 SQLite（BLOB），随账本备份/迁移，不依赖外部文件路径。',
      'action="list"（只读，免审批）：列出附件元数据（可按 tx_id 过滤）。',
      'action="add"（写操作，需审批）：把本机某个绝对路径的票据文件附加到指定交易。',
    ].join('\n'),
    parameters: {
      action: { type: 'string', enum: ['list', 'add'], required: true, description: 'list 查看附件；add 添加附件' },
      tx_id: optStr('交易 id（或幂等键）；add 时必填，list 时可选过滤'),
      file_path: optStr('仅 add：本机票据文件的绝对路径（.jpg/.jpeg/.png/.webp/.gif/.pdf）'),
    },
    output: {
      schema: obj({
        action: { type: 'string', required: true },
        attachments: { type: 'array', required: true, items: attachmentOutSpec },
        added: attachmentOutSpec,
      }),
      render: (_args, value) => {
        if (value.action === 'add' && value.added) {
          return [{ type: 'text', text: `已添加附件「${value.added.file_name}」（${value.added.mime_type}，${value.added.size_bytes} 字节）到交易 ${value.added.tx_id.slice(0, 8)}…。该交易现有 ${value.attachments.length} 个附件。` }]
        }
        if (value.attachments.length === 0) {
          return [{ type: 'text', text: '没有找到附件记录。可用 action="add" 并传 tx_id 与 file_path 添加小票。' }]
        }
        const lines = value.attachments.map((a) => `- [${a.id}] ${a.file_name}（${a.mime_type}，${a.size_bytes} 字节，交易 ${a.tx_id.slice(0, 8)}…，${a.created_at}）`)
        return [{ type: 'text', text: `共 ${value.attachments.length} 个附件：\n${lines.join('\n')}` }]
      },
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: args.action === 'add' ? `肥鱼钱包：添加小票附件 ${String(args.file_path ?? '')}` : '肥鱼钱包：查看附件',
      }
    },
    async execute(args) {
      if (args.action === 'list') {
        const attachments = await callCore(() => store.listAttachments({ txId: args.tx_id }))
        return { action: 'list', attachments }
      }
      if (args.tx_id === undefined) throw new ToolArgsError(['action 为 "add" 时必须提供 tx_id（交易 id）'])
      if (args.file_path === undefined) throw new ToolArgsError(['action 为 "add" 时必须提供 file_path（票据文件绝对路径）'])
      if (!isAbsolute(args.file_path)) {
        throw new ToolArgsError([`file_path 必须是绝对路径，收到 "${args.file_path}"。请向用户确认文件位置后传入完整绝对路径。`])
      }
      const target = resolve(args.file_path)
      if (!existsSync(target)) throw new ToolArgsError([`找不到附件文件：${target}`])
      const stat = statSync(target)
      if (!stat.isFile()) throw new ToolArgsError([`该路径不是文件：${target}`])
      if (stat.size > 5 * 1024 * 1024) throw new ToolArgsError(['附件超过大小上限（5 MB），请压缩后再添加'])
      const data = readFileSync(target)
      const added = await callCore(() => store.addAttachment({ txId: args.tx_id, fileName: basename(target), data }))
      const attachments = await callCore(() => store.listAttachments({ txId: args.tx_id }))
      return { action: 'add', added, attachments }
    },
  })

  return [
    accountsTool,
    manageAccountTool,
    recordTool,
    summaryTool,
    recentTool,
    budgetTool,
    billsTool,
    editRecordTool,
    reconcileTool,
    recurringTool,
    categoryTool,
    queryTool,
    exportTool,
    importTool,
    statementTool,
    iouTool,
    closeTool,
    digestTool,
    forecastTool,
    reportTool,
    ledgerTool,
    attachmentTool,
  ]
}

/** 本插件注册的全部工具名称列表（供测试与自检使用）。 */
export const CASHBOOK_TOOL_NAMES = [
  'cashbook_accounts',
  'cashbook_manage_account',
  'cashbook_record',
  'cashbook_summary',
  'cashbook_recent',
  'cashbook_budget',
  'cashbook_bills',
  'cashbook_edit_record',
  'cashbook_reconcile',
  'cashbook_recurring',
  'cashbook_category',
  'cashbook_query',
  'cashbook_export',
  'cashbook_import',
  'cashbook_statement',
  'cashbook_iou',
  'cashbook_close',
  'cashbook_digest',
  'cashbook_forecast',
  'cashbook_report',
  'cashbook_ledger',
  'cashbook_attachment',
]
