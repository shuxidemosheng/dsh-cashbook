/**
 * api.js —— 肥鱼钱包「只读看板」的 HTTP 数据接口
 *
 * 为什么单独抽出一个文件？
 * 把生成 HTTP 响应的纯逻辑和 Cordis 插件挂载代码分开，单元测试可以直接拿一个假的 response 对象
 * 调用 handler，不需要真的启动 HTTP 服务器就能测状态码、响应头和返回 JSON。
 *
 * 【安全设计（重要）】
 * 1. 鉴权交给宿主 WebServer：DSH 的 webServer.register 默认鉴权策略就是 'required'（见 @deepseek-ai/dsh-host-webserver
 *    源码 authPolicy: auth ?? 'required'）。宿主会在调用我们的 handler 之前先执行 webserver/authorize
 *    会话准入检查，未登录/不受信任的请求会被宿主直接返回 401/403，根本进不到这个 handler。
 * 2. 只读接口：只响应 GET 方法，不提供任何修改账本、删除文件或触发模型调用的 HTTP 参数。
 * 3. 防缓存与类型嗅探：返回 Cache-Control: no-store（账单不进浏览器磁盘缓存）和 X-Content-Type-Options: nosniff。
 * 4. 错误不泄露内部细节：异常时只返回通用提示，不把本机文件路径或堆栈发给浏览器。
 * 5. 说明：本页面是给你本人在已登录的界面上看的，所以看板列表里的商户名不做星号脱敏（脱敏只针对发给 LLM 的工具输出）。
 */

import { localTodayIso, isValidMonth } from './money.js'
import { CashbookError } from './money.js'
import { parseBillBuffer, IMPORT_LIMITS } from './import.js'

export const OVERVIEW_API_PATH = '/dsh-cashbook/api/overview'
export const IMPORT_PREVIEW_API_PATH = '/dsh-cashbook/api/import/preview'
export const IMPORT_COMMIT_API_PATH = '/dsh-cashbook/api/import/commit'
export const IMPORT_ROLLBACK_API_PATH = '/dsh-cashbook/api/import/rollback'

/**
 * 防跨站请求伪造（CSRF）的自定义请求头。
 * 浏览器跨站提交的简单表单/fetch 无法携带自定义头（会触发 CORS 预检并被拒绝），
 * 因此要求所有“会改数据”的 POST 请求带上它，作为宿主会话鉴权之外的第二道防线。
 */
export const CSRF_HEADER = 'x-cashbook-request'

/** 上传文件的请求体大小上限（与 IMPORT_LIMITS.maxFileBytes 一致）。 */
const UPLOAD_BODY_LIMIT = IMPORT_LIMITS.maxFileBytes

/** JSON 请求体大小上限（commit / rollback 只传批次 id 与映射，很小）。 */
const JSON_BODY_LIMIT = 64 * 1024

/**
 * 构造看板数据（纯读库操作，抽出来方便测试与复用）。
 * @param {import('./store.js').CashbookStore} store
 */
export function buildOverviewPayload(store, options = {}) {
  const now = new Date()
  const today = localTodayIso(now)
  const currentMonth = today.slice(0, 7)
  // 支持看板按月份切换（?month=YYYY-MM）；非法或缺省时回退当前月。
  const month = typeof options.month === 'string' && isValidMonth(options.month) ? options.month : currentMonth
  const months = Number.isInteger(options.months) && options.months >= 1 && options.months <= 24 ? options.months : 6
  const breakdown = store.categoryBreakdown({ month })
  const merchants = store.merchantTop({ limit: 5, month })
  return {
    generated_at: now.toISOString(),
    today,
    month,
    current_month: currentMonth,
    accounts: store.listAccounts(),
    summary: store.summary({ month }),
    recent: store.recent({ limit: 8 }).items,
    bills: store.upcomingBills({ days: 30 }),
    // v0.3.0：看板展示启用中的定期记账规则（只读）
    recurring: store.listRecurringRules(),
    // v0.4.0：看板展示最近的导入批次（供“导入账单”面板回滚）
    import_batches: store.listImportBatches({ limit: 5 }),
    // v0.5.0：应收应付台账、信用卡账期、已结账月份与每日提醒摘要（全部只读）
    ious: store.listIous({ status: 'open', limit: 20 }),
    statements: store.listAccounts()
      .filter((a) => a.type === 'credit' && a.billing_day !== undefined && a.due_day !== undefined)
      .map((a) => store.creditStatement({ account: a.name })),
    closed_months: store.listClosedMonths({ limit: 12 }),
    digest: store.digest({ days: 7 }),
    // v0.6.0：趋势、分类占比与环比、商户 Top5、净资产曲线、现金流预测、预算变更历史（只读）
    trend: store.monthlyTrend({ months, endMonth: month }),
    categories: breakdown.categories,
    category_rollup: breakdown.rollup,
    top_merchants: merchants.items,
    net_worth: store.netWorthSeries({ months, endMonth: month }),
    forecast: store.forecast({ days: 30 }),
    budget_history: store.listBudgetHistory({ limit: 10 }),
  }
}

/** 往 Node http.ServerResponse 写一个 JSON 响应（统一设置安全响应头）。 */
function sendJson(res, status, body, extraHeaders = {}) {
  const json = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(json),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  })
  res.end(json)
}

/** 读取请求体字节，超过 limit 直接抛错（防止恶意超大请求撑爆内存）。 */
async function readBody(req, limit) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) {
      throw new CashbookError('BODY_TOO_LARGE', `请求体超过大小上限（${Math.round(limit / 1024 / 1024 * 10) / 10} MB）`)
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** 校验方法与 CSRF 头；不满足时写响应并返回 false。 */
function guardRequest(req, res, { method = 'POST' } = {}) {
  if (req.method !== method) {
    sendJson(res, 405, { error: 'Method Not Allowed' }, { allow: method })
    return false
  }
  if (req.headers?.[CSRF_HEADER] !== '1') {
    sendJson(res, 403, { error: `缺少必需请求头 ${CSRF_HEADER}: 1` })
    return false
  }
  return true
}

/** 统一的错误响应：业务错误（CashbookError）返回 400 与原信息；未知错误返回 500 通用文案。 */
function sendError(res, err) {
  if (err instanceof CashbookError) {
    sendJson(res, 400, { error: err.message, code: err.code })
    return
  }
  console.error('[dsh-cashbook] 导入接口处理失败：', err)
  sendJson(res, 500, { error: '处理失败，请查看 DSH 服务端日志' })
}

/**
 * 创建 POST /dsh-cashbook/api/import/preview 请求处理函数。
 * 请求体是账单文件的原始字节（application/octet-stream）；
 * 文件名放在 x-cashbook-filename 头里（encodeURIComponent 编码）。
 * 只解析并暂存（写 import_batches / import_staging），不写正式账本。
 * @param {import('./store.js').CashbookStore} store
 */
export function createImportPreviewHandler(store) {
  return async function handleImportPreview(req, res) {
    try {
      if (!guardRequest(req, res)) return
      const body = await readBody(req, UPLOAD_BODY_LIMIT)
      if (body.length === 0) {
        sendJson(res, 400, { error: '请求体为空，请上传账单文件内容' })
        return
      }
      const rawName = req.headers?.['x-cashbook-filename']
      let fileName = '未命名账单'
      if (typeof rawName === 'string' && rawName.length > 0) {
        try { fileName = decodeURIComponent(rawName) } catch { fileName = rawName }
      }
      // URL 查询参数可带 source=generic（看板暂不支持通用 CSV 列映射 UI，需要时用对话里的 cashbook_import 工具）。
      const url = new URL(req.url ?? '/', 'http://localhost')
      const source = url.searchParams.get('source') || 'auto'
      const lower = fileName.toLowerCase()
      if (lower.endsWith('.xls')) {
        sendJson(res, 400, { error: '暂不支持老式 .xls 格式，请在 Excel/WPS 里另存为 .xlsx 或 CSV 后再上传' })
        return
      }
      if (!lower.endsWith('.csv') && !lower.endsWith('.xlsx')) {
        sendJson(res, 400, { error: '仅支持上传 .csv 或 .xlsx 账单文件' })
        return
      }
      const parsed = parseBillBuffer(body, { fileName, source })
      if (parsed.rows.length === 0) {
        const reasons = parsed.skipped_summary.map((s) => `${s.label} ${s.count} 笔`).join('；') || '无'
        sendJson(res, 400, { error: `账单中没有可导入的交易记录（共 ${parsed.total_rows} 行，全部跳过：${reasons}）` })
        return
      }
      const { createHash } = await import('node:crypto')
      const fileSha256 = createHash('sha256').update(body).digest('hex')
      const preview = store.stageImport({
        source: parsed.source,
        fileName,
        fileSha256,
        format: parsed.format,
        encoding: parsed.encoding,
        parsed,
      })
      sendJson(res, 200, { ...preview, accounts: store.listAccounts().map((a) => a.name) })
    } catch (err) {
      sendError(res, err)
    }
  }
}

/**
 * 创建 POST /dsh-cashbook/api/import/commit 请求处理函数。
 * JSON 请求体：{ batchId, accountMap?, defaultAccount?, includePossibleDuplicates? }
 * @param {import('./store.js').CashbookStore} store
 */
export function createImportCommitHandler(store) {
  return async function handleImportCommit(req, res) {
    try {
      if (!guardRequest(req, res)) return
      const body = await readBody(req, JSON_BODY_LIMIT)
      let payload
      try { payload = JSON.parse(body.toString('utf8') || '{}') } catch { payload = null }
      if (!payload || typeof payload.batchId !== 'string' || payload.batchId.trim() === '') {
        sendJson(res, 400, { error: '请求体必须是 JSON 且包含 batchId（先上传文件生成预览批次）' })
        return
      }
      const result = store.commitImport({
        batchId: payload.batchId,
        accountMap: typeof payload.accountMap === 'object' && payload.accountMap !== null ? payload.accountMap : {},
        defaultAccount: typeof payload.defaultAccount === 'string' ? payload.defaultAccount : undefined,
        includePossibleDuplicates: payload.includePossibleDuplicates === true,
        links: Array.isArray(payload.links)
          ? payload.links
            .filter((l) => l && Number.isInteger(l.rowNo) && typeof l.txId === 'string')
            .map((l) => ({ rowNo: l.rowNo, txId: l.txId }))
          : [],
      })
      sendJson(res, 200, result)
    } catch (err) {
      sendError(res, err)
    }
  }
}

/**
 * 创建 POST /dsh-cashbook/api/import/rollback 请求处理函数。
 * JSON 请求体：{ batchId, reason? }
 * @param {import('./store.js').CashbookStore} store
 */
export function createImportRollbackHandler(store) {
  return async function handleImportRollback(req, res) {
    try {
      if (!guardRequest(req, res)) return
      const body = await readBody(req, JSON_BODY_LIMIT)
      let payload
      try { payload = JSON.parse(body.toString('utf8') || '{}') } catch { payload = null }
      if (!payload || typeof payload.batchId !== 'string' || payload.batchId.trim() === '') {
        sendJson(res, 400, { error: '请求体必须是 JSON 且包含 batchId' })
        return
      }
      const result = store.rollbackImport({
        batchId: payload.batchId,
        reason: typeof payload.reason === 'string' ? payload.reason : undefined,
      })
      sendJson(res, 200, result)
    } catch (err) {
      sendError(res, err)
    }
  }
}

/**
 * 创建 GET /dsh-cashbook/api/overview 请求处理函数。
 * @param {import('./store.js').CashbookStore} store
 */
export function createOverviewHandler(store) {
  return async function handleOverview(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'Method Not Allowed' }, { allow: 'GET, HEAD' })
      return
    }
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const month = url.searchParams.get('month') || undefined
      const monthsRaw = url.searchParams.get('months')
      const months = monthsRaw !== null && /^\d+$/.test(monthsRaw) ? Number(monthsRaw) : undefined
      const payload = buildOverviewPayload(store, { month, months })
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'cache-control': 'no-store' })
        res.end()
        return
      }
      sendJson(res, 200, payload)
    } catch (err) {
      // 只记服务端日志，给浏览器返回不带路径/堆栈的通用错误
      console.error('[dsh-cashbook] 读取看板数据失败：', err)
      sendJson(res, 500, { error: '读取账本数据失败，请查看 DSH 服务端日志' })
    }
  }
}
