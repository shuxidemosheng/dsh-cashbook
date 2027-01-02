/**
 * plugin.test.js —— 工具定义层（defineTool）与插件入口（apply）集成测试
 *
 * 不启动完整 DSH 服务器、不消耗 API Key，而是用：
 * 1. 真实的 defineTool（已在本机 node_modules 安装 0.4.0-rc.2）校验工具参数与输出 JSON Schema；
 * 2. 一个轻量 mock Cordis ctx，检查 index.js 是否正确声明 inject、注册全部 20 个工具、
 *    挂载 tools/pre-execute 审批门禁、非 CNY 配置响亮报错，以及卸载时自动关闭 SQLite。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { CashbookStore } from '../src/store.js'
import {
  buildCashbookTools,
  CASHBOOK_TOOL_NAMES,
  needsApproval,
  buildApprovalPrompt,
} from '../src/tools.js'
import { apply, name, inject, Config } from '../index.js'
import { readXlsxRows } from '../src/import.js'

const execCtx = { signal: new AbortController().signal }

/** 构造一个模拟 Cordis ctx，捕获注册的回调与 effect 清理函数。 */
function createMockCtx({ withWebServer = true } = {}) {
  const registeredTools = new Map()
  const listeners = new Map()
  const disposers = []
  const routes = new Map()
  const webServerMock = withWebServer
    ? {
        register(route) {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      }
    : undefined
  return {
    tools: {
      register(tool) {
        if (registeredTools.has(tool.name)) throw new Error(`重复注册工具：${tool.name}`)
        registeredTools.set(tool.name, tool)
        return () => registeredTools.delete(tool.name)
      },
    },
    on(event, handler) {
      listeners.set(event, handler)
      return () => listeners.delete(event)
    },
    effect(fn) {
      // 与 Cordis 语义一致：挂载时立即执行 fn()，把返回的清理函数收集起来
      const cleanup = fn()
      disposers.push(cleanup)
    },
    inject(deps, cb) {
      if (deps.includes('webServer')) {
        if (webServerMock) cb({ webServer: webServerMock, effect: (fn) => { disposers.push(fn()) } })
      } else {
        cb({ effect: (fn) => { disposers.push(fn()) } })
      }
    },
    webServer: webServerMock,
    logger: { info() {} },
    // 模拟 Cordis 卸载插件：运行所有清理回调
    __unload() {
      for (const d of disposers) if (typeof d === 'function') d()
    },
    __tools: registeredTools,
    __listeners: listeners,
    __routes: routes,
  }
}

test('插件导出契约符合 Cordis 规范', () => {
  assert.equal(name, 'cashbook')
  assert.deepEqual(inject, ['tools'])
  // Schemastery v3 的 Schema.object() 返回的是“可调用 schema 函数”，传 {} 进去会校验并填默认值
  assert.equal(typeof Config, 'function', '导出可调用的 Schemastery Config schema')
  assert.deepEqual(Config({}), { dbPath: '', currency: 'CNY', requireApproval: true })
})

test('apply 注册全部 20 个工具、挂载审批钩子，卸载 effect 自动关闭数据库句柄', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cashbook-apply-'))
  const dbFile = path.join(dir, 'ledger.sqlite')
  const ctx = createMockCtx()

  apply(ctx, { dbPath: dbFile, currency: 'CNY', requireApproval: true })

  assert.deepEqual(Array.from(ctx.__tools.keys()).sort(), [...CASHBOOK_TOOL_NAMES].sort())
  assert.ok(ctx.__listeners.has('tools/pre-execute'), '挂载了 tools/pre-execute 审批钩子')

  // 卸载后 store 连接被关闭：再次执行任意工具写操作会报“database is not open”之类错误
  ctx.__unload()
  const recordTool = ctx.__tools.get('cashbook_record')
  return assert.rejects(
    recordTool.execute({ kind: 'expense', amount: '1.00', account: 'x', idempotency_key: 'after-close' }, execCtx),
    /closed|not open/i,
  )
})

test('requireApproval=false 时不挂载审批拦截钩子；currency 非 CNY 时拒绝加载', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cashbook-noapproval-'))
  const ctx = createMockCtx()
  apply(ctx, { dbPath: path.join(dir, 'a.sqlite'), currency: 'CNY', requireApproval: false })
  assert.equal(ctx.__listeners.has('tools/pre-execute'), false)
  ctx.__unload()

  const ctx2 = createMockCtx()
  assert.throws(
    () => apply(ctx2, { dbPath: ':memory:', currency: 'USD', requireApproval: true }),
    /仅支持 CNY/,
  )
})

test('审批门禁策略矩阵：读工具放行（next），写工具返回 ask 并带人类可读文案', async () => {
  const ctx = createMockCtx()
  apply(ctx, { dbPath: ':memory:', currency: 'CNY', requireApproval: true })
  try {
    const gate = ctx.__listeners.get('tools/pre-execute')
    const nextAllow = async () => ({ kind: 'allow' })

    // 只读工具直接走 next() 放行
    const readRes = await gate({ name: 'cashbook_summary', arguments: {} }, nextAllow)
    assert.deepEqual(readRes, { kind: 'allow' })
    const budgetListRes = await gate({ name: 'cashbook_budget', arguments: { action: 'list' } }, nextAllow)
    assert.deepEqual(budgetListRes, { kind: 'allow' })
    for (const [toolName, args] of [
      ['cashbook_query', { keyword: '咖啡' }],
      ['cashbook_recurring', { action: 'list' }],
      ['cashbook_category', { action: 'list' }],
      ['cashbook_import', { action: 'preview', file_path: 'D:/bills/wechat.csv' }],
      ['cashbook_import', { action: 'list' }],
      ['cashbook_statement', { account: '招行信用卡' }],
      ['cashbook_iou', { action: 'list' }],
      ['cashbook_close', { action: 'list' }],
      ['cashbook_digest', { days: 7 }],
      ['cashbook_budget', { action: 'history' }],
      ['cashbook_forecast', { days: 30 }],
      ['cashbook_report', { action: 'overview', months: 6 }],
    ]) {
      const decision = await gate({ name: toolName, arguments: args }, nextAllow)
      assert.deepEqual(decision, { kind: 'allow' }, `${toolName} 只读调用不应弹审批`)
    }

    // 写工具返回 kind: 'ask'，宿主流水线收到 ask 后会去弹确认框
    for (const [toolName, args] of [
      ['cashbook_record', { kind: 'expense', amount: '25.50', account: '微信零钱', category: '午餐' }],
      ['cashbook_manage_account', { action: 'create', name: '新卡', type: 'credit' }],
      ['cashbook_budget', { action: 'set', category: '*', amount: '3000' }],
      ['cashbook_edit_record', { action: 'void', id: 'abc', reason: '记错了' }],
      ['cashbook_reconcile', { account: '微信零钱', actual_balance: '400.00', idempotency_key: 'r-1' }],
      ['cashbook_recurring', { action: 'add', title: '房租', amount: '2500', day_of_month: 1 }],
      ['cashbook_recurring', { action: 'sync' }],
      ['cashbook_recurring', { action: 'delete', id: 'rule-1' }],
      ['cashbook_category', { action: 'add', name: '食堂', kind: 'expense' }],
      ['cashbook_category', { action: 'alias', name: '餐饮', alias: '宵夜' }],
      ['cashbook_export', { format: 'csv', path: 'D:/exports/a.csv' }],
      ['cashbook_import', { action: 'commit', batch_id: 'b-1', default_account: '微信零钱' }],
      ['cashbook_import', { action: 'rollback', batch_id: 'b-1' }],
      ['cashbook_import', {}],
      ['cashbook_iou', { action: 'create', kind: 'receivable', title: '垫付', amount: '100.00' }],
      ['cashbook_iou', { action: 'settle', id: 'iou-1', amount: '50.00' }],
      ['cashbook_iou', { action: 'void', id: 'iou-1', reason: '登记错了' }],
      ['cashbook_iou', {}],
      ['cashbook_close', { action: 'close', month: '2026-12' }],
      ['cashbook_close', { action: 'reopen', month: '2026-12', reason: '补记一笔' }],
      ['cashbook_close', {}],
      ['cashbook_budget', { action: 'delete', category: '餐饮' }],
      ['cashbook_report', { action: 'export', year: 2026, format: 'xlsx', path: 'D:/exports/report.xlsx' }],
      ['cashbook_report', {}],
      // 模型漏传 action 时按写操作处理（宁可多问一次）
      ['cashbook_recurring', {}],
    ]) {
      const decision = await gate({ name: toolName, arguments: args }, nextAllow)
      assert.equal(decision.kind, 'ask', `${toolName} 写操作必须请求审批`)
      assert.ok(typeof decision.reason === 'string' && decision.reason.length > 0)
      assert.ok(decision.displayReason.en && decision.displayReason['zh-CN'])
    }
  } finally {
    ctx.__unload()
  }
})

test('defineTool 真实参数校验与规范输出校验、错误抛 ToolArgsError、渲染器不抛错', async () => {
  const store = new CashbookStore({ dbPath: ':memory:' })
  const exportDir = mkdtempSync(path.join(tmpdir(), 'cashbook-tools-export-'))
  try {
    const tools = buildCashbookTools(store)
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))

    // 通过工具创建账户与一笔消费（另建一个信用账户供账期工具使用）
    await byName.cashbook_manage_account.execute({ action: 'create', name: '支付宝', type: 'cash', initial_balance: '200.00' }, execCtx)
    await byName.cashbook_manage_account.execute({ action: 'create', name: '测试信用卡', type: 'credit', credit_limit: '10000.00', billing_day: 5, due_day: 23 }, execCtx)
    await byName.cashbook_record.execute({ kind: 'expense', amount: '25.50', account: '支付宝', category: '午餐', merchant: '麦当劳餐厅', idempotency_key: 'p-1' }, execCtx)

    // 取一笔真实交易 id 供编辑/作废类工具使用
    const latest = await byName.cashbook_recent.execute({ limit: 1 }, execCtx)
    const txId = latest.items[0].id

    // 遍历 20 个工具的默认/合法调用，逐一校验返回值满足编译后的 JSON Schema，且 render 输出非空文本
    const sampleCalls = {
      cashbook_accounts: {},
      cashbook_manage_account: { action: 'update', name: '支付宝', new_name: '支付宝余额' },
      cashbook_record: { kind: 'expense', amount: '1.01', account: '支付宝余额', idempotency_key: 'p-2' },
      cashbook_summary: {},
      cashbook_recent: { limit: 5 },
      cashbook_budget: { action: 'list' },
      cashbook_bills: { days: 30 },
      cashbook_edit_record: { action: 'update', id: txId, note: '补充备注' },
      cashbook_reconcile: { account: '支付宝余额', actual_balance: '199.00', idempotency_key: 'p-rec-1' },
      cashbook_recurring: { action: 'add', title: '测试房租', kind: 'expense', amount: '100.00', day_of_month: 1, account: '支付宝余额', category: '居住' },
      cashbook_category: { action: 'list' },
      cashbook_query: { limit: 5 },
      cashbook_export: { format: 'csv', path: path.join(exportDir, 'export.csv') },
      cashbook_import: { action: 'list' },
      cashbook_statement: { account: '测试信用卡' },
      cashbook_iou: { action: 'list' },
      cashbook_close: { action: 'list' },
      cashbook_digest: { days: 7 },
      cashbook_forecast: { days: 30 },
      cashbook_report: { action: 'overview', months: 6 },
    }
    assert.deepEqual(Object.keys(sampleCalls).sort(), [...CASHBOOK_TOOL_NAMES].sort(), '样例必须覆盖全部注册工具')
    for (const [toolName, args] of Object.entries(sampleCalls)) {
      const tool = byName[toolName]
      const value = await tool.execute(args, execCtx)
      // 1) 规范值必须过 output.schema
      validateJsonSchemaValue(tool.output.schema, value)
      // 2) 规范值必须能无损 JSON 序列化（不含 undefined 属性等非法值）
      assert.equal(JSON.stringify(JSON.parse(JSON.stringify(value))), JSON.stringify(value), `${toolName} 输出必须是纯 JSON`)
      // 3) render 纯函数输出 ContentBlock[]
      const blocks = tool.output.render(args, value)
      assert.ok(Array.isArray(blocks) && blocks[0].type === 'text' && blocks[0].text.length > 0)
    }

    // schema 层错误：amount 传数字 25.5 而不是字符串 -> 直接由 defineTool 拒绝抛 ToolArgsError
    await assert.rejects(
      byName.cashbook_record.execute({ kind: 'expense', amount: 25.5, account: '支付宝余额', idempotency_key: 'bad-1' }, execCtx),
      (err) => err.code === 'INVALID_ARGS',
    )
    // 业务层错误：账户不存在 -> 抛带稳定 code 的 ToolArgsError，render 不会被调用
    await assert.rejects(
      byName.cashbook_record.execute({ kind: 'expense', amount: '10.00', account: '幽灵账户', idempotency_key: 'bad-2' }, execCtx),
      (err) => err.code === 'INVALID_ARGS' && /幽灵账户/.test(err.message),
    )

    // 隐私脱敏验证：默认 recent 的规范值里商户名不含完整原文；显式 mask_merchant=false 才给全名
    const masked = await byName.cashbook_recent.execute({ limit: 10 }, execCtx)
    assert.ok(JSON.stringify(masked).includes('麦***厅'))
    assert.ok(!JSON.stringify(masked).includes('麦当劳餐厅'))
    const unmasked = await byName.cashbook_recent.execute({ limit: 10, mask_merchant: false }, execCtx)
    assert.ok(JSON.stringify(unmasked).includes('麦当劳餐厅'))

    // presentCall 纯展示器：传完整合法参数时返回通用卡片；参数残缺时按官方软校验约定返回 undefined 回退
    const card = byName.cashbook_record.presentCall({ kind: 'expense', amount: '25.50', account: '支付宝余额', idempotency_key: 'p-3' })
    assert.equal(card?.card, 'generic')
    assert.equal(byName.cashbook_record.presentCall({ kind: 'expense' }), undefined)

    // 导出安全：目标已存在时拒绝覆盖；相对路径被拒绝；CSV 公式注入字符被转义
    const dupExport = await byName.cashbook_export.execute({ format: 'json', path: path.join(exportDir, 'export.csv') }, execCtx)
      .then(() => null, (err) => err)
    assert.ok(dupExport && /已存在/.test(dupExport.message), '已存在的导出文件不允许被覆盖')
    const relExport = await byName.cashbook_export.execute({ format: 'csv', path: 'relative-out.csv' }, execCtx)
      .then(() => null, (err) => err)
    assert.ok(relExport && /绝对路径/.test(relExport.message), '相对路径必须被拒绝')
    const formulaTx = await byName.cashbook_record.execute({
      kind: 'expense', amount: '3.00', account: '支付宝余额', merchant: '=cmd|calc', idempotency_key: 'p-formula',
    }, execCtx)
    assert.equal(formulaTx.transaction.merchant, '=cmd|calc')
    const formulaExport = await byName.cashbook_export.execute({ format: 'csv', path: path.join(exportDir, 'formula.csv') }, execCtx)
    const { readFileSync } = await import('node:fs')
    const csvText = readFileSync(formulaExport.path, 'utf8')
    assert.ok(csvText.includes("'=cmd|calc"), '以 = 开头的单元格必须加单引号防 Excel 公式执行')
  } finally {
    store.close()
  }
})

test('v0.6.0 cashbook_report 导出：XLSX 可回读、HTML 可打印、拒绝覆盖与相对路径；forecast 输出合法', async () => {
  const store = new CashbookStore({ dbPath: ':memory:' })
  const exportDir = mkdtempSync(path.join(tmpdir(), 'cashbook-report-export-'))
  try {
    store.createAccount({ name: '微信零钱', type: 'cash', initialBalanceCents: 500000 })
    store.recordTransaction({ kind: 'expense', amountCents: 12345, account: '微信零钱', category: '餐饮', merchant: '星巴克', idempotencyKey: 'rep-1', occurredOn: '2026-12-10' })
    store.recordTransaction({ kind: 'income', amountCents: 800000, account: '微信零钱', category: '工资', idempotencyKey: 'rep-2', occurredOn: '2026-12-05' })
    store.setBudget({ category: '餐饮', amountCents: 100000, rollover: true })
    const tools = buildCashbookTools(store)
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))

    // forecast 工具输出符合 schema 且 render 正常
    const fc = await byName.cashbook_forecast.execute({ days: 14 }, execCtx)
    validateJsonSchemaValue(byName.cashbook_forecast.output.schema, fc)
    assert.equal(fc.days, 14)
    assert.ok(byName.cashbook_forecast.output.render({ days: 14 }, fc)[0].text.includes('现金流预测'))

    // report overview：商户名默认脱敏
    const ov = await byName.cashbook_report.execute({ action: 'overview', months: 6 }, execCtx)
    validateJsonSchemaValue(byName.cashbook_report.output.schema, ov)
    assert.equal(ov.action, 'overview')
    assert.ok(ov.trend.length === 6)

    // export xlsx：文件生成且可被项目自己的 xlsx 解析器回读
    const xlsxPath = path.join(exportDir, 'annual-2026.xlsx')
    const ex = await byName.cashbook_report.execute({ action: 'export', year: 2026, format: 'xlsx', path: xlsxPath }, execCtx)
    validateJsonSchemaValue(byName.cashbook_report.output.schema, ex)
    assert.equal(ex.action, 'export')
    assert.ok(existsSync(xlsxPath))
    const rows = readXlsxRows(readFileSync(xlsxPath))
    assert.equal(rows[0][0], '项目')
    assert.equal(rows[1][1], '2026')
    // 已存在拒绝覆盖
    await assert.rejects(
      byName.cashbook_report.execute({ action: 'export', year: 2026, format: 'xlsx', path: xlsxPath }, execCtx),
      /已存在/,
    )
    // html 导出
    const htmlPath = path.join(exportDir, 'annual-2026.html')
    const eh = await byName.cashbook_report.execute({ action: 'export', year: 2026, format: 'html', path: htmlPath }, execCtx)
    assert.equal(eh.format, 'html')
    const html = readFileSync(htmlPath, 'utf8')
    assert.ok(html.includes('2026 年度报告'))
    // 相对路径与缺 path 被拒绝
    await assert.rejects(byName.cashbook_report.execute({ action: 'export', year: 2026, format: 'html', path: 'relative.html' }, execCtx), /绝对路径/)
    await assert.rejects(byName.cashbook_report.execute({ action: 'export', year: 2026 }, execCtx), /必须提供 path/)
  } finally {
    store.close()
  }
})

test('needsApproval 与 buildApprovalPrompt 独立单元校验', () => {
  assert.equal(needsApproval('cashbook_record', {}), true)
  assert.equal(needsApproval('cashbook_manage_account', {}), true)
  assert.equal(needsApproval('cashbook_budget', { action: 'set' }), true)
  assert.equal(needsApproval('cashbook_budget', { action: 'list' }), false)
  assert.equal(needsApproval('cashbook_budget', {}), true, '预算漏传 action 时按写操作处理（fail-closed）')
  assert.equal(needsApproval('cashbook_accounts', {}), false)
  assert.equal(needsApproval('cashbook_edit_record', { action: 'update' }), true)
  assert.equal(needsApproval('cashbook_reconcile', {}), true)
  assert.equal(needsApproval('cashbook_recurring', { action: 'list' }), false)
  assert.equal(needsApproval('cashbook_recurring', { action: 'add' }), true)
  assert.equal(needsApproval('cashbook_recurring', { action: 'sync' }), true)
  assert.equal(needsApproval('cashbook_recurring', {}), true, '漏传 action 时按写操作处理')
  assert.equal(needsApproval('cashbook_category', { action: 'list' }), false)
  assert.equal(needsApproval('cashbook_category', { action: 'alias' }), true)
  assert.equal(needsApproval('cashbook_query', {}), false)
  assert.equal(needsApproval('cashbook_export', {}), true)
  assert.equal(needsApproval('cashbook_import', { action: 'preview' }), false)
  assert.equal(needsApproval('cashbook_import', { action: 'list' }), false)
  assert.equal(needsApproval('cashbook_import', { action: 'commit' }), true)
  assert.equal(needsApproval('cashbook_import', { action: 'rollback' }), true)
  assert.equal(needsApproval('cashbook_import', {}), true, '导入漏传 action 按写操作处理')
  assert.equal(needsApproval('cashbook_statement', {}), false)
  assert.equal(needsApproval('cashbook_digest', {}), false)
  assert.equal(needsApproval('cashbook_iou', { action: 'list' }), false)
  assert.equal(needsApproval('cashbook_iou', { action: 'create' }), true)
  assert.equal(needsApproval('cashbook_iou', { action: 'settle' }), true)
  assert.equal(needsApproval('cashbook_iou', { action: 'void' }), true)
  assert.equal(needsApproval('cashbook_iou', {}), true, '应收应付漏传 action 按写操作处理')
  assert.equal(needsApproval('cashbook_close', { action: 'list' }), false)
  assert.equal(needsApproval('cashbook_close', { action: 'close' }), true)
  assert.equal(needsApproval('cashbook_close', { action: 'reopen' }), true)
  assert.equal(needsApproval('cashbook_close', {}), true, '结账漏传 action 按写操作处理')
  assert.equal(needsApproval('cashbook_budget', { action: 'history' }), false)
  assert.equal(needsApproval('cashbook_budget', { action: 'delete' }), true)
  assert.equal(needsApproval('cashbook_forecast', {}), false)
  assert.equal(needsApproval('cashbook_report', { action: 'overview' }), false)
  assert.equal(needsApproval('cashbook_report', { action: 'export' }), true)
  assert.equal(needsApproval('cashbook_report', {}), true, '报表漏传 action 按写操作处理')

  const p = buildApprovalPrompt('cashbook_record', { kind: 'transfer', amount: '500', from_account: '工资卡', to_account: '信用卡' })
  assert.ok(p.reason.includes('500') && p.reason.includes('工资卡') && p.reason.includes('信用卡'))
  const exportPrompt = buildApprovalPrompt('cashbook_export', { format: 'csv', path: 'D:/out.csv' })
  assert.ok(exportPrompt.reason.includes('D:/out.csv') && exportPrompt.displayReason.en.includes('D:/out.csv'))
})
