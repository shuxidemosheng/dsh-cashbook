/**
 * import.test.js —— 账单导入（v0.4.0）解析器与内核测试
 *
 * 覆盖范围：
 * 1. 解析层（src/import.js，纯函数）：
 *    - 编码检测（UTF-8 BOM / UTF-8 / GB18030 回退）；
 *    - RFC 4180 CSV 解析（引号内逗号、转义引号、字段内换行）；
 *    - 纯 JS XLSX 读取（zip + XML，内联字符串与共享字符串两种单元格）；
 *    - 微信 / 支付宝 / 通用银行 CSV 三种适配器；
 *    - 汇总行忽略、关闭/不计收支跳过、金额与日期规范化、限额与格式错误。
 * 2. 内核层（src/store.js 的导入方法组）：
 *    - stageImport 只写暂存表不碰正式账本；
 *    - commitImport 全量预检账户映射、单事务写入、来源与外部单号落库；
 *    - 外部单号去重、疑似重复默认跳过与显式包含；
 *    - rollbackImport 整批作废与余额还原；
 *    - 商户分类学习规则；
 *    - v0.3 旧账本无损升级。
 * 3. 工具层（cashbook_import）：preview → commit → rollback → list 全链路与参数校验。
 *
 * 遵守项目删除纪律：测试只在系统临时目录创建文件，绝不调用 rmSync / unlinkSync 删除任何文件。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { CashbookStore } from '../src/store.js'
import {
  parseCsv,
  decodeText,
  parseBillBuffer,
  readXlsxRows,
  parseImportAmount,
  normalizeDateCell,
  excelSerialToIso,
} from '../src/import.js'
import { buildCashbookTools, needsApproval, buildApprovalPrompt } from '../src/tools.js'

const execCtx = { signal: new AbortController().signal }

// ---------- 测试夹具：手工构造最小 xlsx（zip 容器 + deflate 压缩） ----------

/** 计算 zip 条目需要的 CRC-32 校验值（标准 IEEE 802.3 多项式）。 */
function crc32(buf) {
  let table = crc32.table
  if (!table) {
    table = new Int32Array(256)
    for (let n = 0; n < 256; n += 1) {
      let c = n
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
      table[n] = c
    }
    crc32.table = table
  }
  let crc = -1
  for (const b of buf) crc = (crc >>> 8) ^ table[(crc ^ b) & 0xFF]
  return (crc ^ -1) >>> 0
}

/** 把若干 [文件名, 文本内容] 打包成最小合法 zip（deflateRaw 压缩）。 */
function makeZip(entries) {
  const parts = []
  const central = []
  let offset = 0
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const data = Buffer.from(content, 'utf8')
    // 注意：zip 里存的是 raw deflate 流（无 zlib 头），必须用 deflateRawSync，不能用 deflateSync。
    const compressed = deflateRawSync(data)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8) // 压缩方式 8 = deflate
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    parts.push(local, nameBuf, compressed)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(8, 10)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(compressed.length, 20)
    cd.writeUInt32LE(data.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt32LE(offset, 42)
    central.push(cd, nameBuf)
    offset += 30 + nameBuf.length + compressed.length
  }
  const cdBuf = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, cdBuf, eocd])
}

/** 生成一个内联字符串单元格（t="inlineStr"）。 */
const isCell = (ref, text) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`

/** 生成微信账单表头行（11 列）。 */
const WECHAT_HEADERS = ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)', '支付方式', '当前状态', '交易单号', '商户单号', '备注']
const wechatHeaderCells = WECHAT_HEADERS
  .map((h, i) => isCell(`${String.fromCharCode(65 + i)}3`, h))
  .join('')

/** 生成一行微信账单的 11 个内联单元格（row 号由参数指定）。 */
function wechatRow(rowNo, values) {
  return values.map((v, i) => isCell(`${String.fromCharCode(65 + i)}${rowNo}`, v)).join('')
}

/**
 * 构造微信 XLSX 夹具：
 * 第 1~2 行是说明行，第 3 行是表头，第 4~9 行是数据，第 10 行是“共6笔记录”汇总行。
 */
function makeWechatXlsx() {
  const sheet = `<?xml version="1.0"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="1">${isCell('A1', '微信支付账单明细')}</row>
<row r="2">${isCell('A2', '----------------------')}</row>
<row r="3">${wechatHeaderCells}</row>
<row r="4">${wechatRow(4, ['2026-12-01 12:30:00', '商户消费', '星巴克咖啡', '拿铁', '支出', '¥32.58', '零钱', '支付成功', '4200012345678901', '10001', ''])}</row>
<row r="5">${wechatRow(5, ['2026-12-02 09:15:00', '商户消费', '滴滴出行', '快车', '支出', '¥18.50', '零钱', '支付成功', '4200012345678902', '10002', ''])}</row>
<row r="6">${wechatRow(6, ['2026-12-03 18:00:00', '转账', '工资代发', '12月工资', '收入', '¥8,000.00', '招商银行(1234)', '已存入零钱', '4200012345678903', '10003', ''])}</row>
<row r="7">${wechatRow(7, ['2026-12-04 20:00:00', '商户消费', '星巴克咖啡', '外卖订单', '支出', '¥25.00', '零钱', '已全额退款', '4200012345678904', '10004', ''])}</row>
<row r="8">${wechatRow(8, ['2026-12-05 10:00:00', '商户消费', '关闭商户', '商品', '支出', '¥9.90', '零钱', '已关闭', '4200012345678905', '10005', ''])}</row>
<row r="9">${wechatRow(9, ['2026-12-05 11:00:00', '零钱提现', '某平台', '提现', '不计收支', '¥100.00', '零钱', '已存入零钱', '4200012345678906', '10006', ''])}</row>
<row r="10">${isCell('A10', '共6笔记录')}</row>
</sheetData></worksheet>`
  return makeZip([
    ['[Content_Types].xml', '<?xml version="1.0"?><Types/>'],
    ['xl/workbook.xml', '<?xml version="1.0"?><workbook/>'],
    ['xl/worksheets/sheet1.xml', sheet],
  ])
}

/** 构造使用“共享字符串表（t="s"）”的最小 xlsx，覆盖 sharedStrings 解析路径。 */
function makeSharedStringsXlsx() {
  const strings = ['交易时间', '交易对方', '收/支', '金额(元)', '交易单号', '支付方式', '当前状态', '2026-12-08 08:00:00', '早餐店', '支出', '¥12.00', '4200012345678999', '零钱', '支付成功']
  const sharedXml = `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${strings.map((t) => `<si><t>${t}</t></si>`).join('')}</sst>`
  // 第 1 行表头 7 列：索引 0..6；第 2 行数据 7 列：索引 7..13
  const cell = (ref, idx) => `<c r="${ref}" t="s"><v>${idx}</v></c>`
  const headerRow = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((col, i) => cell(`${col}1`, i)).join('')
  const dataRow = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((col, i) => cell(`${col}2`, 7 + i)).join('')
  const sheet = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">${headerRow}</row><row r="2">${dataRow}</row></sheetData></worksheet>`
  return makeZip([
    ['xl/sharedStrings.xml', sharedXml],
    ['xl/worksheets/sheet1.xml', sheet],
  ])
}

/** 微信 CSV 夹具（UTF-8 BOM，含说明行、引号内逗号、不计收支、已关闭与汇总行）。 */
const WECHAT_CSV = [
  '\uFEFF微信支付账单明细',
  '导出时间：2027-01-01',
  '',
  '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
  '2026-12-06 12:30:00,商户消费,星巴克咖啡,拿铁,支出,"¥32.58",零钱,支付成功,4200012345678911,10011,',
  '2026-12-03 18:00:00,转账,张三,"生日红包,含祝福",收入,"¥200.00",零钱,已存入零钱,4200012345678912,10012,',
  '2026-12-04 10:00:00,商户消费,某商户,商品,不计收支,"¥100.00",零钱,已存入零钱,4200012345678913,10013,',
  '2026-12-05 10:00:00,商户消费,已关闭商户,商品,支出,"¥9.90",零钱,已关闭,4200012345678914,10014,',
  '共4笔记录',
  '',
].join('\n')

/** 支付宝 CSV 夹具（16 列表头）。 */
const ALIPAY_CSV = [
  '交易号,商家订单号,交易创建时间,付款时间,最近修改时间,交易来源地,类型,交易对方,商品名称,金额(元),收/支,交易状态,服务费(元),成功退款(元),备注,资金状态',
  '202612010001,PO1,2026-12-01 20:00:00,2026-12-01 20:00:01,2026-12-01 20:00:01,支付宝App,即时到账交易,天猫超市,日用品,"88.00",支出,交易成功,0.00,0.00,,已支出',
  '202612050002,PO2,2026-12-05 08:00:00,2026-12-05 08:00:01,2026-12-05 08:00:01,支付宝App,转账,李四,还款,"500.00",不计收支,交易成功,0.00,0.00,,不计收支',
  '',
].join('\n')

/** 通用银行 CSV 夹具：无方向列，按金额正负判断（负数=支出、正数=收入）。 */
const BANK_CSV = [
  '记账日期,摘要,交易金额(元),流水号,账户',
  '2026-12-10,地铁充值,-100.00,BK0001,招行储蓄卡',
  '2026-12-11,工资,5000.00,BK0002,招行储蓄卡',
  '',
].join('\n')

const BANK_COLUMN_MAP = {
  date: '记账日期',
  amount: '交易金额(元)',
  merchant: '摘要',
  external_id: '流水号',
  account: '账户',
}

/** 造一个带两个账户的内存账本。 */
function makeStore() {
  const store = new CashbookStore({ dbPath: ':memory:' })
  store.createAccount({ name: '微信零钱', type: 'cash', initialBalanceCents: 50000 }) // 500 元
  store.createAccount({ name: '招行储蓄卡', type: 'bank', initialBalanceCents: 1000000 }) // 10000 元
  return store
}

function balanceOf(store, name) {
  return store.listAccounts().find((a) => a.name === name).balance_cents
}

// ---------- 1. 解析层纯函数 ----------

test('parseCsv 按 RFC 4180 处理引号内逗号、转义引号与字段内换行', () => {
  const rows = parseCsv('a,b,c\r\n"x,1","he said ""hi""","line1\nline2"\r\n\r\n')
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0], ['a', 'b', 'c'])
  assert.deepEqual(rows[1], ['x,1', 'he said "hi"', 'line1\nline2'])
})

test('decodeText 识别 UTF-8 BOM、普通 UTF-8 与 GB18030 回退', () => {
  const bom = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('交易时间', 'utf8')])
  assert.deepEqual(decodeText(bom), { text: '交易时间', encoding: 'utf-8-bom' })

  assert.deepEqual(decodeText(Buffer.from('收/支', 'utf8')), { text: '收/支', encoding: 'utf-8' })

  // GBK/GB18030 字节："支付宝" = D6 A7 B8 B6 B1 A6（不是合法 UTF-8，会触发回退分支）
  const gbk = Buffer.from([0xD6, 0xA7, 0xB8, 0xB6, 0xB1, 0xA6])
  assert.deepEqual(decodeText(gbk), { text: '支付宝', encoding: 'gb18030' })
})

test('金额与日期规范化：千分位/货币符号/正负号、多种日期写法与 Excel 序列号', () => {
  assert.deepEqual(parseImportAmount('¥1,234.50'), { cents: 123450, negative: false })
  assert.deepEqual(parseImportAmount('-12.00'), { cents: 1200, negative: true })
  assert.deepEqual(parseImportAmount('+8.00'), { cents: 800, negative: false })
  assert.equal(parseImportAmount('abc'), null)
  assert.equal(parseImportAmount('12.345'), null, '超过两位小数视为非法')

  assert.equal(normalizeDateCell('2026-12-01 12:30:00'), '2026-12-01')
  assert.equal(normalizeDateCell('2026/12/01 08:00'), '2026-12-01')
  assert.equal(normalizeDateCell('2026年12月1日'), '2026-12-01')
  assert.equal(normalizeDateCell('20261201'), '2026-12-01')
  assert.equal(normalizeDateCell('不是日期'), null)
  assert.equal(excelSerialToIso(45658), '2025-01-01', 'Excel 1900 日期系统序列号换算')
  assert.equal(normalizeDateCell('45658'), '2025-01-01')
})

test('微信 XLSX 解析：内联字符串、忽略汇总行、保留退款行、跳过关闭与不计收支', () => {
  const parsed = parseBillBuffer(makeWechatXlsx(), { fileName: 'wechat.xlsx', source: 'auto' })
  assert.equal(parsed.source, 'wechat')
  assert.equal(parsed.format, 'xlsx')
  assert.equal(parsed.encoding, 'zip-xml')
  assert.equal(parsed.rows.length, 4, '4 行可导入（含已全额退款的支出行）')
  assert.equal(parsed.ignored_rows, 1, '“共6笔记录”汇总行计入忽略，不计为跳过')
  assert.equal(parsed.skipped.length, 2)
  const reasons = parsed.skipped_summary.map((s) => `${s.reason}:${s.count}`).sort()
  assert.deepEqual(reasons, ['closed:1', 'neutral:1'])

  assert.equal(parsed.rows[0].amount_cents, 3258)
  assert.equal(parsed.rows[0].payment_method, '零钱')
  assert.equal(parsed.rows[0].external_id, '4200012345678901')
  assert.equal(parsed.rows[2].kind, 'income')
  assert.equal(parsed.rows[2].amount_cents, 800000, '¥8,000.00 解析为 800000 分')
  assert.equal(parsed.rows[3].kind, 'expense')
  assert.equal(parsed.rows[3].amount_cents, 2500, '已全额退款行保留为支出')
  assert.equal(parsed.expense_cents, 3258 + 1850 + 2500)
  assert.equal(parsed.income_cents, 800000)
  assert.equal(parsed.date_min, '2026-12-01')
  assert.equal(parsed.date_max, '2026-12-04')
})

test('XLSX 共享字符串表（t="s"）解析路径可用', () => {
  const rows = readXlsxRows(makeSharedStringsXlsx())
  assert.equal(rows.length, 2)
  assert.equal(rows[0][0], '交易时间')
  assert.equal(rows[1][1], '早餐店')
  const parsed = parseBillBuffer(makeSharedStringsXlsx(), { fileName: 'shared.xlsx', source: 'wechat' })
  assert.equal(parsed.rows.length, 1)
  assert.equal(parsed.rows[0].amount_cents, 1200)
  assert.equal(parsed.rows[0].merchant, '早餐店')
})

test('微信 CSV 解析：BOM 去除、引号内逗号保留、不计收支与已关闭跳过', () => {
  const parsed = parseBillBuffer(Buffer.from(WECHAT_CSV, 'utf8'), { fileName: 'wechat.csv', source: 'auto' })
  assert.equal(parsed.source, 'wechat')
  assert.equal(parsed.format, 'csv')
  assert.equal(parsed.encoding, 'utf-8-bom')
  assert.equal(parsed.rows.length, 2)
  assert.equal(parsed.ignored_rows, 1, '“共4笔记录”汇总行被忽略')
  const zhang = parsed.rows.find((r) => r.merchant === '张三')
  assert.ok(zhang && zhang.kind === 'income' && zhang.amount_cents === 20000)
  assert.ok(zhang.note.includes('生日红包,含祝福'), '引号内逗号不能拆列')
  assert.ok(parsed.skipped_summary.some((s) => s.reason === 'neutral' && s.count === 1))
  assert.ok(parsed.skipped_summary.some((s) => s.reason === 'closed' && s.count === 1))
})

test('支付宝 CSV 解析：自动识别 16 列表头，不计收支跳过', () => {
  const parsed = parseBillBuffer(Buffer.from(ALIPAY_CSV, 'utf8'), { fileName: 'alipay.csv', source: 'auto' })
  assert.equal(parsed.source, 'alipay')
  assert.equal(parsed.rows.length, 1)
  assert.equal(parsed.rows[0].amount_cents, 8800)
  assert.equal(parsed.rows[0].merchant, '天猫超市')
  assert.equal(parsed.rows[0].external_id, '202612010001')
  assert.equal(parsed.rows[0].category_hint, '', '无交易分类列时 hint 为空')
  assert.ok(parsed.skipped_summary.some((s) => s.reason === 'neutral' && s.count === 1))
})

test('通用银行 CSV：column_map 映射、无方向列按正负判断、有方向列按文字判断', () => {
  const parsed = parseBillBuffer(Buffer.from(BANK_CSV, 'utf8'), {
    fileName: 'bank.csv', source: 'generic', columnMap: BANK_COLUMN_MAP,
  })
  assert.equal(parsed.source, 'generic')
  assert.equal(parsed.rows.length, 2)
  assert.equal(parsed.rows[0].kind, 'expense', '负数 = 支出')
  assert.equal(parsed.rows[0].amount_cents, 10000)
  assert.equal(parsed.rows[0].merchant, '地铁充值')
  assert.equal(parsed.rows[0].external_id, 'BK0001')
  assert.equal(parsed.rows[0].payment_method, '招行储蓄卡')
  assert.equal(parsed.rows[1].kind, 'income', '正数 = 收入')
  assert.equal(parsed.rows[1].amount_cents, 500000)

  // 带“收支方向”列时以文字为准（金额列写正数也能正确判断）
  const withDir = [
    '日期,摘要,金额,方向,单号',
    '2026-12-12,买菜,35.00,支出,D1',
    '2026-12-13,退款,35.00,收入,D2',
    '2026-12-14,内部划转,100.00,不计收支,D3',
  ].join('\n')
  const parsedDir = parseBillBuffer(Buffer.from(withDir, 'utf8'), {
    fileName: 'bank2.csv',
    source: 'generic',
    columnMap: { date: '日期', amount: '金额', merchant: '摘要', direction: '方向', external_id: '单号' },
  })
  assert.equal(parsedDir.rows.length, 2)
  assert.equal(parsedDir.rows[0].kind, 'expense')
  assert.equal(parsedDir.rows[1].kind, 'income')
  assert.ok(parsedDir.skipped_summary.some((s) => s.reason === 'neutral' && s.count === 1))
})

test('解析错误处理：空文件、未知来源、缺少 column_map、.xls 格式', () => {
  assert.throws(() => parseBillBuffer(Buffer.alloc(0), { fileName: 'a.csv' }), (e) => e.code === 'IMPORT_EMPTY')
  assert.throws(
    () => parseBillBuffer(Buffer.from('foo,bar\n1,2\n', 'utf8'), { fileName: 'a.csv', source: 'auto' }),
    (e) => e.code === 'IMPORT_UNKNOWN_SOURCE',
  )
  assert.throws(
    () => parseBillBuffer(Buffer.from(BANK_CSV, 'utf8'), { fileName: 'bank.csv', source: 'generic' }),
    (e) => e.code === 'IMPORT_COLUMN_MAP_REQUIRED',
  )
  assert.throws(
    () => parseBillBuffer(Buffer.from('x', 'utf8'), { fileName: 'old.xls' }),
    (e) => e.code === 'IMPORT_FORMAT',
  )
  // 安全回归：解析失败的错误消息不能回显文件内容（错误会进入模型上下文）
  assert.throws(
    () => parseBillBuffer(Buffer.from('SECRET-COLUMN,VALUE\nsecret-row,1\n', 'utf8'), { fileName: 'a.csv', source: 'auto' }),
    (e) => e.code === 'IMPORT_UNKNOWN_SOURCE' && !e.message.includes('SECRET') && !e.message.includes('secret-row'),
  )
  assert.throws(
    () => parseBillBuffer(Buffer.from(BANK_CSV, 'utf8'), { fileName: 'bank.csv', source: 'generic' }),
    (e) => e.code === 'IMPORT_COLUMN_MAP_REQUIRED' && !e.message.includes('记账日期'),
  )
  // 安全回归：zip 条目数超过上限直接拒绝（防止海量条目消耗 CPU/内存）
  const manyEntries = Array.from({ length: 1025 }, (_, i) => [`f${i}.txt`, 'x'])
  assert.throws(
    () => readXlsxRows(makeZip(manyEntries)),
    (e) => e.code === 'IMPORT_XLSX_INVALID',
  )
})

// ---------- 2. 内核层：暂存 / 提交 / 回滚 / 去重 / 学习 ----------

test('stageImport 只写暂存表不碰正式账本；commitImport 未映射账户整批拒绝、映射后正确入账', () => {
  const store = makeStore()
  try {
    const parsed = parseBillBuffer(makeWechatXlsx(), { fileName: 'wechat.xlsx', source: 'auto' })
    const preview = store.stageImport({
      source: parsed.source, fileName: 'wechat.xlsx', fileSha256: 'sha-xlsx-1',
      format: parsed.format, encoding: parsed.encoding, parsed,
    })

    // preview 阶段：正式交易为 0，批次为 staged
    assert.equal(store.recent({ limit: 10 }).count, 0, 'preview 不能写正式交易')
    assert.equal(preview.status, 'staged')
    assert.equal(preview.new_count, 4)
    assert.equal(preview.duplicate_count, 0)
    assert.equal(preview.possible_duplicate_count, 0)
    assert.equal(preview.ignored_rows, 1)
    // 分类：星巴克×2 → 餐饮；滴滴 → 交通；工资代发 → 工资
    const cats = Object.fromEntries(preview.categories.map((c) => [c.category, c.count]))
    assert.deepEqual(cats, { 餐饮: 2, 交通: 1, 工资: 1 })
    // 支付方式分布：零钱 3 笔、招商银行(1234) 1 笔
    const pm = Object.fromEntries(preview.payment_methods.map((p) => [p.payment_method, p.count]))
    assert.deepEqual(pm, { 零钱: 3, '招商银行(1234)': 1 })
    // 样例里的商户名是脱敏的
    assert.ok(preview.sample.every((s) => s.merchant.includes('*')))

    // 未映射任何支付方式：整批拒绝，且一条也不写
    assert.throws(
      () => store.commitImport({ batchId: preview.batch_id }),
      (e) => e.code === 'IMPORT_ACCOUNT_UNMAPPED' && e.message.includes('零钱'),
    )
    assert.equal(store.recent({ limit: 10 }).count, 0)

    // 提供映射后成功入账
    const committed = store.commitImport({
      batchId: preview.batch_id,
      accountMap: { '零钱': '微信零钱', '招商银行(1234)': '招行储蓄卡' },
    })
    assert.equal(committed.imported_count, 4)
    assert.equal(balanceOf(store, '微信零钱'), 50000 - 3258 - 1850 - 2500)
    assert.equal(balanceOf(store, '招行储蓄卡'), 1000000 + 800000)

    // 落库字段：source='import'、external_id 与 import_batch_id 都已记录
    const rows = store.db.prepare("SELECT kind, amount_cents, category, source, external_id, import_batch_id FROM transactions WHERE source = 'import' ORDER BY amount_cents").all()
    assert.equal(rows.length, 4)
    assert.ok(rows.every((r) => r.source === 'import' && r.import_batch_id === preview.batch_id && r.external_id))
    assert.equal(rows.find((r) => r.amount_cents === 3258).category, '餐饮')

    // 同一批次不能提交两次
    assert.throws(
      () => store.commitImport({ batchId: preview.batch_id, defaultAccount: '微信零钱' }),
      (e) => e.code === 'IMPORT_BATCH_STATUS',
    )
  } finally {
    store.close()
  }
})

test('重复导入去重：外部单号重复跳过；同日同额同商户标记疑似重复，默认跳过、可显式包含', () => {
  const store = makeStore()
  try {
    const xlsx = makeWechatXlsx()
    const p1 = parseBillBuffer(xlsx, { fileName: 'wechat.xlsx', source: 'auto' })
    const s1 = store.stageImport({ source: 'wechat', fileName: 'wechat.xlsx', fileSha256: 'h1', format: p1.format, encoding: p1.encoding, parsed: p1 })
    store.commitImport({ batchId: s1.batch_id, accountMap: { '零钱': '微信零钱', '招商银行(1234)': '招行储蓄卡' } })

    // 同一文件再导一次：4 笔全部按外部单号识别为重复
    const p2 = parseBillBuffer(xlsx, { fileName: 'wechat.xlsx', source: 'auto' })
    const s2 = store.stageImport({ source: 'wechat', fileName: 'wechat.xlsx', fileSha256: 'h1', format: p2.format, encoding: p2.encoding, parsed: p2 })
    assert.equal(s2.new_count, 0)
    assert.equal(s2.duplicate_count, 4)
    assert.equal(s2.possible_duplicate_count, 0)

    // 另造一份“手工记过”的场景：先手动记一笔 星巴克咖啡 32.58 元（2026-12-01），
    // 再导入一笔同日同额同商户但外部单号不同的记录 → 应标记为疑似重复。
    const manualStore = makeStore()
    try {
      manualStore.recordTransaction({
        kind: 'expense', amountCents: 3258, account: '微信零钱', category: '餐饮',
        merchant: '星巴克咖啡', idempotencyKey: 'manual-star-1', occurredOn: '2026-12-01',
      })
      const csv = [
        '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
        '2026-12-01 12:30:00,商户消费,星巴克咖啡,拿铁,支出,"¥32.58",零钱,支付成功,new-ext-1,1,',
        '2026-12-02 09:15:00,商户消费,滴滴出行,快车,支出,"¥18.50",零钱,支付成功,new-ext-2,2,',
      ].join('\n')
      const parsed = parseBillBuffer(Buffer.from(csv, 'utf8'), { fileName: 'w2.csv', source: 'wechat' })
      const staged = manualStore.stageImport({ source: 'wechat', fileName: 'w2.csv', fileSha256: 'h2', format: 'csv', encoding: 'utf-8', parsed })
      assert.equal(staged.new_count, 1, '只有滴滴是新记录')
      assert.equal(staged.possible_duplicate_count, 1, '星巴克与手工记录疑似重复')

      // 默认提交：只导入滴滴这一笔
      const c1 = manualStore.commitImport({ batchId: staged.batch_id, accountMap: { 零钱: '微信零钱' } })
      assert.equal(c1.imported_count, 1)
      assert.equal(balanceOf(manualStore, '微信零钱'), 50000 - 3258 - 1850)

      // 再导入一次同样两行（外部单号仍不同，模拟另一份导出文件）：星巴克仍是疑似重复
      const parsed2 = parseBillBuffer(Buffer.from(csv, 'utf8'), { fileName: 'w3.csv', source: 'wechat' })
      const staged2 = manualStore.stageImport({ source: 'wechat', fileName: 'w3.csv', fileSha256: 'h3', format: 'csv', encoding: 'utf-8', parsed: parsed2 })
      assert.equal(staged2.duplicate_count, 1, '滴滴已被外部单号拦截')
      assert.equal(staged2.possible_duplicate_count, 1)
      // 显式包含疑似重复：两行里滴滴是外部重复仍被跳过，星巴克被导入
      const c2 = manualStore.commitImport({
        batchId: staged2.batch_id, accountMap: { 零钱: '微信零钱' }, includePossibleDuplicates: true,
      })
      assert.equal(c2.imported_count, 1)
      assert.equal(balanceOf(manualStore, '微信零钱'), 50000 - 3258 * 2 - 1850)
    } finally {
      manualStore.close()
    }
  } finally {
    store.close()
  }
})

test('rollbackImport：整批作废、余额还原、状态流转与重复回滚拒绝', () => {
  const store = makeStore()
  try {
    const parsed = parseBillBuffer(Buffer.from(WECHAT_CSV, 'utf8'), { fileName: 'wechat.csv', source: 'auto' })
    const staged = store.stageImport({ source: parsed.source, fileName: 'wechat.csv', fileSha256: 'h-csv', format: parsed.format, encoding: parsed.encoding, parsed })
    // staged 状态不能回滚
    assert.throws(() => store.rollbackImport({ batchId: staged.batch_id }), (e) => e.code === 'IMPORT_BATCH_STATUS')

    store.commitImport({ batchId: staged.batch_id, accountMap: { 零钱: '微信零钱' } })
    assert.equal(balanceOf(store, '微信零钱'), 50000 - 3258 + 20000)

    const rb = store.rollbackImport({ batchId: staged.batch_id, reason: '导错了文件' })
    assert.equal(rb.voided_count, 2)
    assert.equal(balanceOf(store, '微信零钱'), 50000, '整批作废后余额还原')
    assert.equal(store.recent({ limit: 10 }).count, 0, '作废交易不出现在有效明细中')
    const voided = store.db.prepare("SELECT void_reason, voided_at FROM transactions WHERE source = 'import'").all()
    assert.ok(voided.every((r) => r.voided_at && r.void_reason === '导错了文件'), '软删除保留审计痕迹')

    assert.throws(() => store.rollbackImport({ batchId: staged.batch_id }), (e) => e.code === 'IMPORT_BATCH_STATUS')
    const batches = store.listImportBatches({ limit: 5 })
    assert.equal(batches.find((b) => b.id === staged.batch_id).status, 'rolled_back')
  } finally {
    store.close()
  }
})

test('商户分类学习：修改导入交易分类后写入 merchant_rules，下次导入自动生效', () => {
  const store = makeStore()
  try {
    const parsed = parseBillBuffer(makeWechatXlsx(), { fileName: 'wechat.xlsx', source: 'auto' })
    const staged = store.stageImport({ source: 'wechat', fileName: 'wechat.xlsx', fileSha256: 'h-learn', format: parsed.format, encoding: parsed.encoding, parsed })
    store.commitImport({ batchId: staged.batch_id, accountMap: { '零钱': '微信零钱', '招商银行(1234)': '招行储蓄卡' } })

    const star = store.db.prepare("SELECT id, merchant FROM transactions WHERE merchant = '星巴克咖啡' LIMIT 1").get()
    store.updateTransaction({ id: star.id, patch: { category: '教育' } })
    assert.ok(store.listMerchantRules().some((r) => r.pattern === '星巴克咖啡' && r.category === '教育'))

    // 用学习规则给新导入行归类（学习规则优先于内置关键词“星巴克→餐饮”）
    const staged2 = store.stageImport({
      source: 'generic', fileName: 'learn.csv', fileSha256: 'h-learn-2', format: 'csv', encoding: 'utf-8',
      parsed: {
        total_rows: 1, ignored_rows: 0,
        rows: [{
          row_no: 1, occurred_on: '2026-12-20', kind: 'expense', amount_cents: 1000,
          merchant: '星巴克咖啡', note: '', external_id: 'learn-1', payment_method: '零钱', category_hint: '',
        }],
        skipped: [], skipped_summary: [],
      },
    })
    assert.ok(staged2.categories.some((c) => c.category === '教育' && c.count === 1))
  } finally {
    store.close()
  }
})

test('v0.3 旧账本无损升级：补齐导入列与新表，历史数据不变且可直接导入', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cashbook-migrate-v03-'))
  const dbPath = path.join(dir, 'legacy-v03.sqlite')

  // 手工造一个 v0.3 结构的旧账本：transactions 没有 external_id / import_batch_id，
  // 也没有 import_batches / import_staging / merchant_rules 三张新表。
  const legacy = new DatabaseSync(dbPath)
  legacy.exec(`
    CREATE TABLE accounts (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL CHECK (type IN ('cash', 'bank', 'credit', 'other')),
      initial_balance_cents INTEGER NOT NULL DEFAULT 0,
      credit_limit_cents INTEGER, billing_day INTEGER, due_day INTEGER,
      archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE transactions (
      id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL CHECK (kind IN ('expense', 'income', 'transfer')),
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      account_id TEXT REFERENCES accounts(id),
      from_account_id TEXT REFERENCES accounts(id),
      to_account_id TEXT REFERENCES accounts(id),
      category TEXT NOT NULL, merchant TEXT, note TEXT,
      occurred_on TEXT NOT NULL, created_at TEXT NOT NULL,
      voided_at TEXT, void_reason TEXT, updated_at TEXT,
      source TEXT NOT NULL DEFAULT 'manual'
    ) STRICT;
    CREATE TABLE budgets (
      category TEXT NOT NULL, period TEXT NOT NULL DEFAULT 'monthly',
      amount_cents INTEGER NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (category, period)
    ) STRICT;
    INSERT INTO accounts VALUES ('acc-v03', '旧零钱', 'cash', 50000, NULL, NULL, NULL, 0, '2026-12-01T00:00:00.000Z');
    INSERT INTO transactions VALUES ('tx-v03', 'v03-key-1', 'expense', 1000, 'acc-v03', NULL, NULL, '餐饮', '旧记录', NULL, '2026-12-10', '2026-12-10T00:00:00.000Z', NULL, NULL, NULL, 'manual');
  `)
  legacy.close()

  const store = new CashbookStore({ dbPath })
  try {
    const cols = store.db.prepare('PRAGMA table_info(transactions)').all().map((c) => c.name)
    assert.ok(cols.includes('external_id') && cols.includes('import_batch_id'), '迁移后补齐导入相关列')
    const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name)
    for (const t of ['import_batches', 'import_staging', 'merchant_rules']) {
      assert.ok(tables.includes(t), `迁移后应创建表 ${t}`)
    }
    assert.equal(balanceOf(store, '旧零钱'), 50000 - 1000, '历史余额不变')

    // 旧账本直接可用导入功能
    const parsed = parseBillBuffer(Buffer.from(WECHAT_CSV, 'utf8'), { fileName: 'wechat.csv', source: 'auto' })
    const staged = store.stageImport({ source: parsed.source, fileName: 'wechat.csv', fileSha256: 'h-old', format: parsed.format, encoding: parsed.encoding, parsed })
    assert.equal(staged.new_count, 2)
    const c = store.commitImport({ batchId: staged.batch_id, accountMap: { 零钱: '旧零钱' } })
    assert.equal(c.imported_count, 2)
    assert.equal(balanceOf(store, '旧零钱'), 50000 - 1000 - 3258 + 20000)
  } finally {
    store.close()
  }

  // 再打开一次验证迁移幂等
  const reopened = new CashbookStore({ dbPath })
  assert.equal(balanceOf(reopened, '旧零钱'), 50000 - 1000 - 3258 + 20000)
  reopened.close()
})

// ---------- 3. 工具层：cashbook_import 全链路 ----------

test('v0.5.0 对账工作流：候选匹配（日期±2/商户相似）、链接到已有交易、已结账月份整批拒绝', () => {
  const store = makeStore()
  try {
    // 手工记账：2026-12-04 星巴克 32.58（与账单里的 2026-12-06 星巴克咖啡 差 2 天、商户名互相包含）
    const manual = store.recordTransaction({
      kind: 'expense', amountCents: 3258, account: '招行储蓄卡', category: '餐饮',
      merchant: '星巴克', idempotencyKey: 'rec-match', occurredOn: '2026-12-04',
    })
    const parsed = parseBillBuffer(Buffer.from(WECHAT_CSV, 'utf8'), { fileName: 'wechat.csv', source: 'auto' })
    const preview = store.stageImport({
      source: parsed.source, fileName: 'wechat.csv', fileSha256: 'sha-match',
      format: parsed.format, encoding: parsed.encoding, parsed,
    })
    assert.equal(preview.possible_duplicate_count, 1)
    assert.equal(preview.new_count, 1, '收入 200 元为全新记录')
    const match = preview.candidate_matches.find((m) => m.amount_yuan === '32.58')
    assert.ok(match, 'preview 必须列出待确认匹配明细')
    assert.equal(match.candidates[0].transaction_id, manual.transaction.id)
    assert.equal(match.candidates[0].day_diff, 2)
    assert.ok(match.candidates[0].reason.includes('商户名互相包含'))
    assert.ok(match.merchant.includes('*'), '候选预览里的商户名保持脱敏')

    // 链接到已有交易：不新建交易，只给已有交易补上外部单号
    const res = store.commitImport({
      batchId: preview.batch_id, defaultAccount: '微信零钱',
      links: [{ rowNo: match.row_no, txId: manual.transaction.id }],
    })
    assert.equal(res.imported_count, 1)
    assert.equal(res.linked_count, 1)
    const linkedRow = store.db.prepare('SELECT source, external_id, import_batch_id FROM transactions WHERE id = ?').get(manual.transaction.id)
    assert.equal(linkedRow.source, 'manual', '链接不改变原交易来源')
    assert.equal(linkedRow.import_batch_id, null, '链接不挂到批次上，回滚批次不会误作废已有交易')
    assert.ok(linkedRow.external_id)
    const batch = store.listImportBatches().find((b) => b.id === preview.batch_id)
    assert.equal(batch.linked_count, 1)
    assert.equal(batch.income_cents, 20000)
    assert.equal(batch.expense_cents, 0, '链接不产生新支出')

    // 同文件再次导入：星巴克外部单号已在已有交易上 → duplicate_external，不再重复
    const p2 = store.stageImport({
      source: parsed.source, fileName: 'wechat.csv', fileSha256: 'sha-match',
      format: parsed.format, encoding: parsed.encoding, parsed,
    })
    assert.equal(p2.duplicate_count, 2)
    assert.equal(p2.new_count, 0)

    // 已结账月份：导入提交整批拒绝
    const csv = [
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
      '2026-12-07 10:00:00,商户消费,新商户,商品,支出,"¥12.00",零钱,支付成功,4200099999999999,20001,',
    ].join('\n')
    const parsedClosed = parseBillBuffer(Buffer.from(csv, 'utf8'), { fileName: 'new.csv', source: 'auto' })
    const p3 = store.stageImport({
      source: parsedClosed.source, fileName: 'new.csv', fileSha256: 'sha-closed',
      format: parsedClosed.format, encoding: parsedClosed.encoding, parsed: parsedClosed,
    })
    store.closeMonth({ month: '2026-12' })
    assert.throws(
      () => store.commitImport({ batchId: p3.batch_id, defaultAccount: '微信零钱' }),
      (e) => e.code === 'PERIOD_CLOSED',
    )
    assert.equal(store.listImportBatches().find((b) => b.id === p3.batch_id).status, 'staged', '拒绝后批次保持 staged，未写一半')
  } finally {
    store.close()
  }
})

test('回归：commitImport 按实际入账行更新批次收入/支出（包含疑似重复时口径一致）', () => {
  const store = makeStore()
  try {
    // 先手工记一笔，使导入的“星巴克 32.58”成为疑似重复
    store.recordTransaction({
      kind: 'expense', amountCents: 3258, account: '招行储蓄卡', category: '餐饮',
      merchant: '星巴克咖啡', idempotencyKey: 'dup-base', occurredOn: '2026-12-06',
    })
    const parsed = parseBillBuffer(Buffer.from(WECHAT_CSV, 'utf8'), { fileName: 'wechat.csv', source: 'auto' })
    const preview = store.stageImport({
      source: parsed.source, fileName: 'wechat.csv', fileSha256: 'sha-batch-stat',
      format: parsed.format, encoding: parsed.encoding, parsed,
    })
    assert.equal(preview.new_count, 1)
    assert.equal(preview.possible_duplicate_count, 1)
    assert.equal(preview.expense_cents, 0, '预览阶段疑似重复默认不计入可导入支出')

    // 显式包含疑似重复：实际入账 2 笔（支出 32.58 + 收入 200），批次统计必须反映实际入账
    const committed = store.commitImport({
      batchId: preview.batch_id, defaultAccount: '微信零钱', includePossibleDuplicates: true,
    })
    assert.equal(committed.imported_count, 2)
    const batch = store.listImportBatches().find((b) => b.id === preview.batch_id)
    assert.equal(batch.imported_count, 2)
    assert.equal(batch.expense_cents, 3258)
    assert.equal(batch.income_cents, 20000)
  } finally {
    store.close()
  }
})

test('cashbook_import 工具：preview → commit → rollback → list 全链路、输出 schema 与参数校验', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cashbook-import-tool-'))
  const csvPath = path.join(dir, 'wechat.csv')
  writeFileSync(csvPath, WECHAT_CSV, 'utf8')
  const store = makeStore()
  try {
    const tools = buildCashbookTools(store)
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))
    const tool = byName.cashbook_import
    assert.ok(tool, '注册了 cashbook_import')

    // preview（只读）：不写正式交易
    const pv = await tool.execute({ action: 'preview', file_path: csvPath }, execCtx)
    validateJsonSchemaValue(tool.output.schema, pv)
    assert.equal(pv.action, 'preview')
    assert.equal(pv.preview.new_count, 2)
    assert.equal(store.recent({ limit: 10 }).count, 0)
    const renderPreview = tool.output.render({ action: 'preview' }, pv)
    assert.ok(renderPreview[0].text.includes('可导入 2 笔'))

    // commit：需要账户映射（零钱→微信零钱）
    const cm = await tool.execute({
      action: 'commit', batch_id: pv.batch_id, account_map: { '零钱': '微信零钱' },
    }, execCtx)
    validateJsonSchemaValue(tool.output.schema, cm)
    assert.equal(cm.committed.imported_count, 2)
    assert.equal(balanceOf(store, '微信零钱'), 50000 - 3258 + 20000)

    // rollback：整批作废
    const rb = await tool.execute({ action: 'rollback', batch_id: pv.batch_id, reason: '测试回滚' }, execCtx)
    validateJsonSchemaValue(tool.output.schema, rb)
    assert.equal(rb.rolled_back.voided_count, 2)
    assert.equal(balanceOf(store, '微信零钱'), 50000)

    // list：能看到批次
    const lst = await tool.execute({ action: 'list', limit: 5 }, execCtx)
    validateJsonSchemaValue(tool.output.schema, lst)
    assert.ok(lst.batches.some((b) => b.id === pv.batch_id && b.status === 'rolled_back'))

    // 参数校验：相对路径、文件不存在、没有可导入行
    await assert.rejects(tool.execute({ action: 'preview', file_path: 'relative.csv' }, execCtx), /绝对路径/)
    await assert.rejects(tool.execute({ action: 'preview', file_path: path.join(dir, 'missing.csv') }, execCtx), /找不到账单文件/)
    // 只允许 .csv / .xlsx，防止把任意本地文件交给解析器
    const txtPath = path.join(dir, 'secret.txt')
    writeFileSync(txtPath, 'top-secret-content\n', 'utf8')
    await assert.rejects(tool.execute({ action: 'preview', file_path: txtPath }, execCtx), /仅支持导入 \.csv 或 \.xlsx/)
    const emptyPath = path.join(dir, 'closed-only.csv')
    writeFileSync(emptyPath, [
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
      '2026-12-05 10:00:00,商户消费,关闭商户,商品,支出,"¥9.90",零钱,已关闭,4200012345678914,10014,',
    ].join('\n'), 'utf8')
    await assert.rejects(tool.execute({ action: 'preview', file_path: emptyPath }, execCtx), /没有可导入的交易记录/)
    await assert.rejects(tool.execute({ action: 'commit' }, execCtx), /必须提供 batch_id/)
    await assert.rejects(tool.execute({ action: 'rollback' }, execCtx), /必须提供 batch_id/)

    // 审批与提示文案
    assert.equal(needsApproval('cashbook_import', { action: 'preview' }), false)
    assert.equal(needsApproval('cashbook_import', { action: 'list' }), false)
    assert.equal(needsApproval('cashbook_import', { action: 'commit' }), true)
    assert.equal(needsApproval('cashbook_import', { action: 'rollback' }), true)
    assert.equal(needsApproval('cashbook_import', {}), true)
    const prompt = buildApprovalPrompt('cashbook_import', { action: 'commit', batch_id: '12345678-abcd', default_account: '微信零钱' })
    assert.ok(prompt.reason.includes('12345678') && prompt.reason.includes('微信零钱'))
    assert.ok(prompt.displayReason.en.length > 0)
  } finally {
    store.close()
  }
})
