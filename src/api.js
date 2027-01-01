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

import { localTodayIso } from './money.js'

export const OVERVIEW_API_PATH = '/dsh-cashbook/api/overview'

/**
 * 构造看板数据（纯读库操作，抽出来方便测试与复用）。
 * @param {import('./store.js').CashbookStore} store
 */
export function buildOverviewPayload(store) {
  const now = new Date()
  const today = localTodayIso(now)
  const month = today.slice(0, 7)
  return {
    generated_at: now.toISOString(),
    today,
    month,
    accounts: store.listAccounts(),
    summary: store.summary({ month }),
    recent: store.recent({ limit: 8 }).items,
    bills: store.upcomingBills({ days: 30 }),
    // v0.3.0：看板展示启用中的定期记账规则（只读）
    recurring: store.listRecurringRules(),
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
      const payload = buildOverviewPayload(store)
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
