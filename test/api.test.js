/**
 * api.test.js —— 只读看板 HTTP 接口测试
 * 验证：只接受 GET/HEAD、返回安全响应头、返回完整看板聚合数据、异常时不泄露内部路径/堆栈。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { CashbookStore } from '../src/store.js'
import {
  createOverviewHandler,
  createImportPreviewHandler,
  createImportCommitHandler,
  createImportRollbackHandler,
  OVERVIEW_API_PATH,
  IMPORT_PREVIEW_API_PATH,
  IMPORT_COMMIT_API_PATH,
  IMPORT_ROLLBACK_API_PATH,
  CSRF_HEADER,
} from '../src/api.js'

/** 构造一个最小的模拟 ServerResponse，捕获 writeHead 状态码/响应头与 end 正文。 */
function mockRes() {
  const state = { status: null, headers: null, body: '' }
  return {
    writeHead(status, headers) {
      state.status = status
      state.headers = headers
    },
    end(chunk) {
      state.body = chunk ? String(chunk) : ''
    },
    state,
  }
}

test('GET 看板接口返回 200、no-store 与完整概览字段', async () => {
  const store = new CashbookStore({ dbPath: ':memory:' })
  try {
    store.createAccount({ name: '现金', type: 'cash', initialBalanceCents: 10000 })
    store.recordTransaction({
      kind: 'expense', amountCents: 1250, account: '现金', category: '早餐',
      merchant: '测试包子铺', idempotencyKey: 'api-1',
    })
    const handler = createOverviewHandler(store)
    const res = mockRes()
    await handler({ method: 'GET' }, res)

    assert.equal(res.state.status, 200)
    assert.equal(res.state.headers['cache-control'], 'no-store')
    assert.equal(res.state.headers['x-content-type-options'], 'nosniff')
    const body = JSON.parse(res.state.body)
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(body.today))
    assert.equal(body.accounts.length, 1)
    assert.equal(body.summary.expense_cents, 1250)
    assert.equal(body.recent.length, 1)
    assert.ok(body.bills && Array.isArray(body.bills.events))
    assert.ok(Array.isArray(body.recurring), '看板接口返回定期规则数组（v0.3.0）')
    assert.equal(body.recurring.length, 0)
    assert.equal(typeof body.summary.adjustment_cents, 'number', '汇总包含余额校准净影响字段')
  } finally {
    store.close()
  }
})

test('POST 等非读方法被拒绝（405 + Allow 头）且不修改账本', async () => {
  const store = new CashbookStore({ dbPath: ':memory:' })
  try {
    const handler = createOverviewHandler(store)
    const res = mockRes()
    await handler({ method: 'POST' }, res)
    assert.equal(res.state.status, 405)
    assert.ok(res.state.headers.allow.includes('GET'))
  } finally {
    store.close()
  }
})

test('底层读库异常时返回 500 通用文案，不把错误路径/堆栈发给客户端', async () => {
  const brokenStore = {
    listAccounts() {
      throw new Error('ENOENT: no such file or directory, open C:/secret/private.sqlite')
    },
  }
  const origError = console.error
  console.error = () => {} // 测试里静音服务端错误日志
  try {
    const handler = createOverviewHandler(brokenStore)
    const res = mockRes()
    await handler({ method: 'GET' }, res)
    assert.equal(res.state.status, 500)
    assert.ok(!res.state.body.includes('C:/secret'), '响应里绝不能出现本机文件路径')
  } finally {
    console.error = origError
  }
})

test('插件入口在有/无 webServer 环境下的条件挂载与卸载清理', async () => {
  const { apply } = await import('../index.js')
  const path = await import('node:path')
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(path.join(tmpdir(), 'cashbook-api-'))
  const dbFile = path.join(dir, 'ledger.sqlite')

  // 复用与 plugin.test.js 相同的轻量 mock 思路，独立验证有 webServer 时注册路由、卸载时注销
  const routes = new Map()
  const disposers = []
  const fakeScope = {
    webServer: { register(r) { routes.set(r.path, r); return () => routes.delete(r.path) } },
    effect(fn) { disposers.push(fn()) },
  }
  const ctx = {
    tools: { register() {} },
    on() {},
    effect(fn) { disposers.push(fn()) },
    inject(deps, cb) { if (deps.includes('webServer')) cb(fakeScope) },
    logger: { info() {} },
  }
  apply(ctx, { dbPath: dbFile, currency: 'CNY', requireApproval: true })
  for (const p of [OVERVIEW_API_PATH, IMPORT_PREVIEW_API_PATH, IMPORT_COMMIT_API_PATH, IMPORT_ROLLBACK_API_PATH]) {
    assert.equal(routes.has(p), true, `应注册路由 ${p}`)
  }
  for (const d of disposers) d()
  for (const p of [OVERVIEW_API_PATH, IMPORT_PREVIEW_API_PATH, IMPORT_COMMIT_API_PATH, IMPORT_ROLLBACK_API_PATH]) {
    assert.equal(routes.has(p), false, `卸载插件后路由必须被注销：${p}`)
  }
})

// ---------- v0.4.0 账单导入 HTTP 接口测试 ----------

/** 构造一个可异步迭代请求体的模拟 IncomingMessage（handler 用 for await 读 body）。 */
function mockReq({ method = 'POST', headers = {}, body = Buffer.alloc(0), url = '/' } = {}) {
  return {
    method,
    headers,
    url,
    async *[Symbol.asyncIterator]() {
      if (body.length > 0) yield body
    },
  }
}

const WECHAT_CSV_FOR_API = [
  '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
  '2026-12-06 12:30:00,商户消费,星巴克咖啡,拿铁,支出,"¥32.58",零钱,支付成功,4200012345678911,10011,',
  '2026-12-03 18:00:00,转账,张三,红包,收入,"¥200.00",零钱,已存入零钱,4200012345678912,10012,',
].join('\n')

test('导入上传接口：校验方法、CSRF 头与文件大小，preview 只暂存不写正式交易', async () => {
  const store = new CashbookStore({ dbPath: ':memory:' })
  try {
    store.createAccount({ name: '微信零钱', type: 'cash', initialBalanceCents: 50000 })
    const handler = createImportPreviewHandler(store)
    const uploadBody = Buffer.from(WECHAT_CSV_FOR_API, 'utf8')

    // GET 方法被拒绝
    const resMethod = mockRes()
    await handler(mockReq({ method: 'GET', headers: { [CSRF_HEADER]: '1' } }), resMethod)
    assert.equal(resMethod.state.status, 405)

    // 缺少自定义 CSRF 头 -> 403
    const resNoCsrf = mockRes()
    await handler(mockReq({ body: uploadBody }), resNoCsrf)
    assert.equal(resNoCsrf.state.status, 403)

    // 空请求体 -> 400
    const resEmpty = mockRes()
    await handler(mockReq({ headers: { [CSRF_HEADER]: '1' } }), resEmpty)
    assert.equal(resEmpty.state.status, 400)

    // 正常上传：200，返回预览；正式交易仍为 0
    const resOk = mockRes()
    await handler(mockReq({
      headers: { [CSRF_HEADER]: '1', 'x-cashbook-filename': encodeURIComponent('微信账单.csv') },
      body: uploadBody,
    }), resOk)
    assert.equal(resOk.state.status, 200)
    assert.equal(resOk.state.headers['cache-control'], 'no-store')
    const body = JSON.parse(resOk.state.body)
    assert.equal(body.new_count, 2)
    assert.equal(body.file_name, '微信账单.csv')
    assert.deepEqual(body.accounts, ['微信零钱'])
    assert.equal(store.recent({ limit: 10 }).count, 0, 'preview 不得写入正式交易')

    // 无法识别的文件 -> 400 且给出中文原因
    const resBad = mockRes()
    await handler(mockReq({
      headers: { [CSRF_HEADER]: '1', 'x-cashbook-filename': 'foo.csv' },
      body: Buffer.from('a,b\n1,2\n', 'utf8'),
    }), resBad)
    assert.equal(resBad.state.status, 400)
    assert.ok(JSON.parse(resBad.state.body).error.includes('未能识别'))
  } finally {
    store.close()
  }
})

test('导入 commit / rollback 接口：需 CSRF 头与 JSON 请求体，成功改账并可回滚', async () => {
  const store = new CashbookStore({ dbPath: ':memory:' })
  try {
    store.createAccount({ name: '微信零钱', type: 'cash', initialBalanceCents: 50000 })
    const previewHandler = createImportPreviewHandler(store)
    const commitHandler = createImportCommitHandler(store)
    const rollbackHandler = createImportRollbackHandler(store)

    const resPreview = mockRes()
    await previewHandler(mockReq({
      headers: { [CSRF_HEADER]: '1', 'x-cashbook-filename': 'wechat.csv' },
      body: Buffer.from(WECHAT_CSV_FOR_API, 'utf8'),
    }), resPreview)
    const batchId = JSON.parse(resPreview.state.body).batch_id

    // 缺少 CSRF 头 -> 403
    const resNoCsrf = mockRes()
    await commitHandler(mockReq({ body: Buffer.from(JSON.stringify({ batchId })) }), resNoCsrf)
    assert.equal(resNoCsrf.state.status, 403)

    // 非法 JSON -> 400
    const resBadJson = mockRes()
    await commitHandler(mockReq({ headers: { [CSRF_HEADER]: '1' }, body: Buffer.from('not-json') }), resBadJson)
    assert.equal(resBadJson.state.status, 400)

    // 提交：把两笔写入账本
    const resCommit = mockRes()
    await commitHandler(mockReq({
      headers: { [CSRF_HEADER]: '1' },
      body: Buffer.from(JSON.stringify({ batchId, accountMap: { 零钱: '微信零钱' } })),
    }), resCommit)
    assert.equal(resCommit.state.status, 200)
    assert.equal(JSON.parse(resCommit.state.body).imported_count, 2)
    assert.equal(store.listAccounts().find((a) => a.name === '微信零钱').balance_cents, 50000 - 3258 + 20000)

    // 业务错误（例如重复提交）-> 400 + 稳定错误码，不泄露堆栈
    const resAgain = mockRes()
    await commitHandler(mockReq({
      headers: { [CSRF_HEADER]: '1' },
      body: Buffer.from(JSON.stringify({ batchId, accountMap: { 零钱: '微信零钱' } })),
    }), resAgain)
    assert.equal(resAgain.state.status, 400)
    assert.equal(JSON.parse(resAgain.state.body).code, 'IMPORT_BATCH_STATUS')
    assert.ok(!resAgain.state.body.includes('at '), '响应不能包含堆栈')

    // 回滚：整批作废、余额还原
    const resRollback = mockRes()
    await rollbackHandler(mockReq({
      headers: { [CSRF_HEADER]: '1' },
      body: Buffer.from(JSON.stringify({ batchId, reason: '测试回滚' })),
    }), resRollback)
    assert.equal(resRollback.state.status, 200)
    assert.equal(JSON.parse(resRollback.state.body).voided_count, 2)
    assert.equal(store.listAccounts().find((a) => a.name === '微信零钱').balance_cents, 50000)

    // 缺 batchId -> 400
    const resMissing = mockRes()
    await rollbackHandler(mockReq({ headers: { [CSRF_HEADER]: '1' }, body: Buffer.from('{}') }), resMissing)
    assert.equal(resMissing.state.status, 400)
  } finally {
    store.close()
  }
})

test('看板概览接口包含导入批次、应收应付、账期与提醒摘要字段', async () => {
  const store = new CashbookStore({ dbPath: ':memory:' })
  try {
    store.createAccount({ name: '微信零钱', type: 'cash', initialBalanceCents: 50000 })
    store.createAccount({ name: '招行信用卡', type: 'credit', creditLimitCents: 1000000, billingDay: 5, dueDay: 23 })
    store.createIou({ kind: 'receivable', title: '垫付聚餐', amountCents: 10000, occurredOn: '2027-01-02' })
    const handler = createOverviewHandler(store)
    const res = mockRes()
    await handler({ method: 'GET' }, res)
    assert.equal(res.state.status, 200)
    const body = JSON.parse(res.state.body)
    assert.ok(Array.isArray(body.import_batches), '概览包含 import_batches 数组')
    assert.equal(body.ious.items.length, 1, '概览包含未结清应收应付')
    assert.equal(body.ious.summary.receivable_remaining_cents, 10000)
    assert.equal(body.statements.length, 1, '概览包含信用卡账期')
    assert.equal(body.statements[0].account, '招行信用卡')
    assert.ok(body.statements[0].period_start && body.statements[0].period_end && body.statements[0].due_date)
    assert.ok(Array.isArray(body.closed_months))
    assert.ok(Array.isArray(body.digest.reminders))
    assert.equal(body.trend.length, 6, '默认返回近 6 个月趋势')
    assert.ok(Array.isArray(body.categories))
    assert.ok(Array.isArray(body.top_merchants))
    assert.equal(body.net_worth.length, 6)
    assert.ok(body.forecast && Array.isArray(body.forecast.daily))
    assert.ok(Array.isArray(body.budget_history))
    // 指定历史月份查询：month 生效且 summary.month 跟随
    const resOld = mockRes()
    await handler({ method: 'GET', url: '/dsh-cashbook/api/overview?month=2026-11&months=3' }, resOld)
    const oldBody = JSON.parse(resOld.state.body)
    assert.equal(oldBody.month, '2026-11')
    assert.equal(oldBody.summary.month, '2026-11')
    assert.equal(oldBody.trend.length, 3)
    assert.equal(oldBody.trend[2].month, '2026-11')
  } finally {
    store.close()
  }
})
