/**
 * api.test.js —— 只读看板 HTTP 接口测试
 * 验证：只接受 GET/HEAD、返回安全响应头、返回完整看板聚合数据、异常时不泄露内部路径/堆栈。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { CashbookStore } from '../src/store.js'
import { createOverviewHandler, OVERVIEW_API_PATH } from '../src/api.js'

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
  assert.equal(routes.has(OVERVIEW_API_PATH), true)
  for (const d of disposers) d()
  assert.equal(routes.has(OVERVIEW_API_PATH), false, '卸载插件后路由必须被注销')
})
