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

import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { ACCOUNT_TYPES, CashbookStore } from './store.js'
import { CashbookError, parseYuanToCents, formatCents, localTodayIso } from './money.js'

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
  if (tx.kind === 'transfer') {
    return `${tx.occurred_on} 转账 ¥${tx.amount_yuan}（${tx.from_account} → ${tx.to_account}）${merchant}`
  }
  return `${tx.occurred_on} ${KIND_LABELS[tx.kind] ?? tx.kind} ¥${tx.amount_yuan}（${tx.category} · ${tx.account}）${merchant}`
}

/** 商户名脱敏：保留首尾各一个字，中间用 * 替代；用 Array.from 按 Unicode 码点切分，避免截断 emoji。 */
function maskMerchantText(merchant) {
  const chars = Array.from(merchant)
  if (chars.length === 0) return ''
  if (chars.length === 1) return '*'
  if (chars.length === 2) return `${chars[0]}*`
  return `${chars[0]}${'*'.repeat(Math.min(4, chars.length - 2))}${chars[chars.length - 1]}`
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
  category: { type: 'string', required: true },
  occurred_on: { type: 'string', required: true },
  merchant: { type: 'string', required: true },
  note: { type: 'string', required: true },
  account: { type: 'string' },
  from_account: { type: 'string' },
  to_account: { type: 'string' },
})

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
  if (toolName === 'cashbook_budget') return args?.action === 'set'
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
    zhText = `肥鱼钱包设置月度预算：${cat} 设为 ¥${args.amount ?? '?'}。是否保存？`
    enText = `Cashbook set monthly budget: ${args.category} = CNY ${args.amount ?? '?'}. Save?`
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

// ---------- 7 个工具定义 ----------

/**
 * 根据已打开的 CashbookStore 实例构造 7 个工具定义。
 * 注意：每次插件加载调用一次，返回数组；不要跨实例共享定义闭包（闭包捕获了各自的 store 连接）。
 */
export function buildCashbookTools(store) {
  if (!(store instanceof CashbookStore)) {
    throw new Error('buildCashbookTools 需要一个 CashbookStore 实例')
  }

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
    ].join('\n'),
    parameters: {
      kind: { type: 'string', enum: ['expense', 'income', 'transfer'], required: true, description: 'expense 支出 / income 收入 / transfer 转账（含还信用卡）' },
      amount: reqStr('金额（元，正数十进制字符串，最多两位小数），例如 "32.50"。只传正数，不要带正负号'),
      idempotency_key: reqStr('幂等防重键：为本笔业务生成的唯一稳定标识（建议 UUID 或日期+业务描述组合）。同一笔重试必须复用同一键，不同交易绝不可共用'),
      account: optStr('支出/收入时的所属账户名称（kind 为 expense 或 income 时必填），如 "微信零钱"'),
      from_account: optStr('转出账户名称（kind 为 transfer 时必填），如信用卡还款时的储蓄卡账户名'),
      to_account: optStr('转入账户名称（kind 为 transfer 时必填），如信用卡还款时的信用卡账户名'),
      category: optStr('分类（如 餐饮、交通、房租、购物、工资 等）。不传时支出默认“未分类”、收入默认“其他收入”、转账默认“转账”'),
      merchant: optStr('商户或交易对方名称（可选，最多 80 字）'),
      note: optStr('简短备注（可选，最多 200 字）'),
      occurred_on: optStr('交易实际发生日期（YYYY-MM-DD，可选）。补记历史账单时必传，默认今天'),
    },
    output: {
      schema: obj({
        transaction: txOutSpec,
        duplicated: { type: 'boolean', required: true },
        idempotency_mismatch: { type: 'boolean', required: true },
        balances_after: { type: 'array', items: accountOutSpec, required: true },
      }),
      render: (_args, value) => {
        const tx = value.transaction
        const balText = value.balances_after.map((acc) => {
          if (acc.type === 'credit') {
            return acc.balance_cents < 0
              ? `「${acc.name}」当前欠款 ¥${formatCents(-acc.balance_cents)}`
              : `「${acc.name}」已无欠款`
          }
          return `「${acc.name}」余额 ¥${acc.balance_yuan}`
        }).join('，')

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
        return [{ type: 'text', text: `已记账成功：\n${renderTxLine(tx)}\n最新账户状态：${balText}` }]
      },
    },
    presentCall(args) {
      const kindZh = KIND_LABELS[args.kind] ?? '记账'
      return { card: 'generic', title: `肥鱼钱包：${kindZh} ¥${String(args.amount ?? '')}` }
    },
    async execute(args) {
      const amountCents = await callCore(() => parseYuanToCents(args.amount))
      const result = await callCore(() => store.recordTransaction({
        kind: args.kind,
        amountCents,
        idempotencyKey: args.idempotency_key,
        ...(args.account !== undefined ? { account: args.account } : {}),
        ...(args.from_account !== undefined ? { fromAccount: args.from_account } : {}),
        ...(args.to_account !== undefined ? { toAccount: args.to_account } : {}),
        ...(args.category !== undefined ? { category: args.category } : {}),
        ...(args.merchant !== undefined ? { merchant: args.merchant } : {}),
        ...(args.note !== undefined ? { note: args.note } : {}),
        ...(args.occurred_on !== undefined ? { occurredOn: args.occurred_on } : {}),
      }))
      // 注意：规范 JSON 中不能带值为 undefined 的键，balances_after 全部来自内核格式化函数（只含有效字段）。
      return {
        transaction: result.transaction,
        duplicated: result.duplicated,
        idempotency_mismatch: result.idempotencyMismatch,
        balances_after: result.balancesAfter,
      }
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
        expense_count: { type: 'integer', required: true },
        income_count: { type: 'integer', required: true },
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
        budgets: {
          type: 'array',
          required: true,
          items: obj({
            category: { type: 'string', required: true },
            budget_cents: { type: 'integer', required: true },
            budget_yuan: { type: 'string', required: true },
            spent_cents: { type: 'integer', required: true },
            spent_yuan: { type: 'string', required: true },
            remaining_cents: { type: 'integer', required: true },
            remaining_yuan: { type: 'string', required: true },
            used_percent: { type: 'number', required: true },
            over_budget: { type: 'boolean', required: true },
          }),
        },
      }),
      render: (_args, value) => {
        const netText = value.net_cents < 0 ? `-¥${formatCents(-value.net_cents)}` : `¥${value.net_yuan}`
        const lines = [
          `${value.month} 收支汇总（不含账户间转账）：`,
          `收入 ¥${value.income_yuan}（${value.income_count} 笔）｜支出 ¥${value.expense_yuan}（${value.expense_count} 笔）｜净结余 ${netText}`,
        ]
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
      '肥鱼钱包：查询或设置月度支出预算。',
      'action="list"（只读，免审批）：列出当前所有预算；action="set"（写操作，需用户审批）：设置某分类的每月预算金额。',
      '分类名传 "*" 表示“当月全部支出总预算”；转账分类不可设预算。',
    ].join(''),
    parameters: {
      action: { type: 'string', enum: ['list', 'set'], required: true, description: 'list 查看预算列表；set 设置预算' },
      category: optStr('预算分类名（如 餐饮、交通）；设总预算传 "*"。action 为 set 时必填'),
      amount: optStr('月度预算金额（元字符串，如 "1500.00"），action 为 set 时必填'),
    },
    output: {
      schema: obj({
        action: { type: 'string', required: true },
        budgets: {
          type: 'array',
          required: true,
          items: obj({
            category: { type: 'string', required: true },
            amount_cents: { type: 'integer', required: true },
            amount_yuan: { type: 'string', required: true },
          }),
        },
      }),
      render: (_args, value) => {
        if (value.budgets.length === 0) {
          return [{ type: 'text', text: '当前还没有设置任何月度预算。可以用 action="set"（category 填具体分类或 "*" 总预算）来设置。' }]
        }
        const lines = value.budgets.map((b) => `- ${b.category === '*' ? '全部支出总预算' : b.category}：每月 ¥${b.amount_yuan}`)
        return [{ type: 'text', text: `当前月度预算列表：\n${lines.join('\n')}` }]
      },
    },
    async execute(args) {
      if (args.action === 'list') {
        return { action: 'list', budgets: await callCore(() => store.listBudgets()) }
      }
      if (args.category === undefined || args.amount === undefined) {
        throw new ToolArgsError(['action 为 "set" 时，必须同时提供 category（分类名或 "*"）和 amount（元字符串）'])
      }
      const amountCents = await callCore(() => parseYuanToCents(args.amount))
      await callCore(() => store.setBudget({ category: args.category, amountCents }))
      return { action: 'set', budgets: await callCore(() => store.listBudgets()) }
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

  return [
    accountsTool,
    manageAccountTool,
    recordTool,
    summaryTool,
    recentTool,
    budgetTool,
    billsTool,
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
]
