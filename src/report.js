/**
 * report.js —— 年度报告导出（零依赖）
 *
 * 提供两种输出：
 * 1. buildAnnualWorkbook(report) → XLSX 字节（Buffer）：
 *    XLSX 本质是 zip 包 + 若干 XML，这里自己写最小 OOXML（6 个工作表），使用 zlib.deflateRawSync 压缩，
 *    不引入任何第三方依赖；生成的文件可以用 Excel / WPS / 本项目自己的 readXlsxRows 打开校验。
 * 2. buildAnnualHtml(report) → 自包含 HTML 字符串：
 *    内联样式、可直接在浏览器打开并“打印 → 另存为 PDF”，适合需要 PDF 版式的场景（不依赖中文字体嵌入）。
 *
 * 安全：所有文本都做 XML / HTML 转义，防止账单里的商户名、备注注入标记。
 */

import { deflateRawSync } from 'node:zlib'

/** XML 文本转义。 */
function escapeXml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** HTML 文本转义。 */
function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 0 基列号 → Excel 列名（0→A，25→Z，26→AA）。 */
function colName(index) {
  let n = index + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

/** 生成工作表 XML（全部使用 inlineStr，避免共享字符串表）。 */
function sheetXml(rows) {
  const body = rows.map((row, r) => {
    const cells = (row || []).map((value, c) => {
      const ref = `${colName(c)}${r + 1}`
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`
    }).join('')
    return `<row r="${r + 1}">${cells}</row>`
  }).join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${body}</sheetData></worksheet>`
}

/** 标准 IEEE 802.3 CRC-32（zip 本地头与中央目录需要）。 */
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

/** 把若干 [文件名, Buffer] 打包成最小合法 zip（全部 deflate 压缩）。 */
function buildZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const compressed = deflateRawSync(data)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0x0800, 6) // flags: UTF-8 文件名
    local.writeUInt16LE(8, 8) // method: deflate
    local.writeUInt16LE(0, 10) // mod time
    local.writeUInt16LE(0, 12) // mod date
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, nameBuf, compressed)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4) // version made by
    cd.writeUInt16LE(20, 6) // version needed
    cd.writeUInt16LE(0x0800, 8)
    cd.writeUInt16LE(8, 10)
    cd.writeUInt16LE(0, 12)
    cd.writeUInt16LE(0, 14)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(compressed.length, 20)
    cd.writeUInt32LE(data.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0, 38)
    cd.writeUInt32LE(offset, 42)
    centralParts.push(cd, nameBuf)
    offset += 30 + nameBuf.length + compressed.length
  }
  const cdBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, cdBuf, eocd])
}

/**
 * 把年度报告数据组织成多个工作表并生成 XLSX。
 * @param {object} report store.annualReport() 的返回值
 * @returns {Buffer}
 */
export function buildAnnualWorkbook(report) {
  const t = report.totals
  const sheets = [
    {
      name: '年度汇总',
      rows: [
        ['项目', '数值'],
        ['年份', report.year],
        ['生成时间', report.generated_at],
        ['收入合计（元）', t.income_yuan],
        ['支出合计（元）', t.expense_yuan],
        ['净结余（元）', t.net_yuan],
        ['支出笔数', t.expense_count],
        ['收入笔数', t.income_count],
        ['年末净资产（元）', report.net_worth.net_worth_yuan],
        ['年末总资产（元）', report.net_worth.assets_yuan],
        ['年末总负债（元）', report.net_worth.debts_yuan],
      ],
    },
    {
      name: '月度明细',
      rows: [
        ['月份', '收入（元）', '支出（元）', '净结余（元）', '支出笔数', '收入笔数'],
        ...report.months.map((m) => [m.month, m.income_yuan, m.expense_yuan, m.net_yuan, m.expense_count, m.income_count]),
      ],
    },
    {
      name: '分类统计',
      rows: [
        ['分类', '支出（元）', '占比（%）', '笔数'],
        ...report.categories.map((c) => [c.category, c.expense_yuan, c.share_percent, c.count]),
      ],
    },
    {
      name: '商户排行',
      rows: [
        ['商户', '支出（元）', '笔数'],
        ...report.top_merchants.map((m) => [m.merchant, m.expense_yuan, m.count]),
      ],
    },
    {
      name: '当前预算',
      rows: [
        ['分类', '周期', '账户', '额度（元）', '结转'],
        ...report.budgets.map((b) => [b.category === '*' ? '全部支出总预算' : b.category, b.period, b.account || '全部账户', b.amount_yuan, b.rollover ? '是' : '否']),
      ],
    },
    {
      name: '预算变更历史',
      rows: [
        ['分类', '周期', '账户', '额度（元）', '结转', '动作', '变更时间'],
        ...report.budget_history.map((h) => [h.category === '*' ? '全部支出总预算' : h.category, h.period, h.account || '全部账户', h.amount_yuan, h.rollover ? '是' : '否', h.action === 'set' ? '设置' : '删除', h.changed_at]),
      ],
    },
  ]

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('\n')}
</Types>`

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`

  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${sheets.map((s, i) => `<sheet name="${escapeXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>
</workbook>`

  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('\n')}
<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`

  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="1"><fill><patternFill patternType="none"/></fill></fills>
<borders count="1"><border/></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>
</styleSheet>`

  const entries = [
    ['[Content_Types].xml', Buffer.from(contentTypes, 'utf8')],
    ['_rels/.rels', Buffer.from(rootRels, 'utf8')],
    ['xl/workbook.xml', Buffer.from(workbook, 'utf8')],
    ['xl/_rels/workbook.xml.rels', Buffer.from(workbookRels, 'utf8')],
    ['xl/styles.xml', Buffer.from(styles, 'utf8')],
    ...sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, Buffer.from(sheetXml(s.rows), 'utf8')]),
  ]
  return buildZip(entries)
}

/**
 * 生成自包含 HTML 年度报告（内联样式，浏览器打开后可直接“打印 → 另存为 PDF”）。
 * @param {object} report store.annualReport() 的返回值
 * @returns {string}
 */
export function buildAnnualHtml(report) {
  const t = report.totals
  const nw = report.net_worth
  const rowsHtml = (rows) => rows.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('')
  const th = (cols) => `<tr>${cols.map((c) => `<th>${escapeHtml(c)}</th>`).join('')}</tr>`
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>肥鱼钱包 ${report.year} 年度报告</title>
<style>
  body { font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; margin: 32px auto; max-width: 960px; padding: 0 24px; color: #1f2937; line-height: 1.5; }
  h1 { font-size: 26px; margin: 0 0 4px; }
  h2 { font-size: 17px; margin: 28px 0 10px; border-left: 4px solid #4d6bfe; padding-left: 8px; }
  .muted { color: #6b7280; font-size: 13px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; margin: 18px 0; }
  .card { border: 1px solid #e5e7eb; border-radius: 10px; padding: 12px 14px; background: #f9fafb; }
  .card .label { font-size: 12px; color: #6b7280; }
  .card .value { font-size: 20px; font-weight: 650; margin-top: 4px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 8px; }
  th, td { border: 1px solid #e5e7eb; padding: 6px 8px; text-align: left; }
  th { background: #f3f4f6; font-weight: 600; }
  td:not(:first-child), th:not(:first-child) { text-align: right; }
  @media print { body { margin: 0; max-width: none; } h2 { break-after: avoid; } table { break-inside: auto; } tr { break-inside: avoid; } }
</style>
</head>
<body>
<h1>肥鱼钱包 · ${report.year} 年度报告</h1>
<div class="muted">生成时间：${escapeHtml(report.generated_at)}</div>
<div class="cards">
  <div class="card"><div class="label">年度收入</div><div class="value">¥${escapeHtml(t.income_yuan)}</div></div>
  <div class="card"><div class="label">年度支出</div><div class="value">¥${escapeHtml(t.expense_yuan)}</div></div>
  <div class="card"><div class="label">年度净结余</div><div class="value">¥${escapeHtml(t.net_yuan)}</div></div>
  <div class="card"><div class="label">年末净资产</div><div class="value">¥${escapeHtml(nw.net_worth_yuan)}</div></div>
  <div class="card"><div class="label">年末总资产</div><div class="value">¥${escapeHtml(nw.assets_yuan)}</div></div>
  <div class="card"><div class="label">年末总负债</div><div class="value">¥${escapeHtml(nw.debts_yuan)}</div></div>
</div>
<h2>月度明细</h2>
<table>${th(['月份', '收入（元）', '支出（元）', '净结余（元）', '支出笔数', '收入笔数'])}${rowsHtml(report.months.map((m) => [m.month, m.income_yuan, m.expense_yuan, m.net_yuan, m.expense_count, m.income_count]))}</table>
<h2>分类统计</h2>
<table>${th(['分类', '支出（元）', '占比（%）', '笔数'])}${rowsHtml(report.categories.map((c) => [c.category, c.expense_yuan, c.share_percent, c.count]))}</table>
<h2>商户排行 Top ${report.top_merchants.length}</h2>
<table>${th(['商户', '支出（元）', '笔数'])}${rowsHtml(report.top_merchants.map((m) => [m.merchant, m.expense_yuan, m.count]))}</table>
<h2>当前预算</h2>
<table>${th(['分类', '周期', '账户', '额度（元）', '结转'])}${rowsHtml(report.budgets.map((b) => [b.category === '*' ? '全部支出总预算' : b.category, b.period, b.account || '全部账户', b.amount_yuan, b.rollover ? '是' : '否']))}</table>
<h2>预算变更历史</h2>
<table>${th(['分类', '周期', '账户', '额度（元）', '结转', '动作', '变更时间'])}${rowsHtml(report.budget_history.map((h) => [h.category === '*' ? '全部支出总预算' : h.category, h.period, h.account || '全部账户', h.amount_yuan, h.rollover ? '是' : '否', h.action === 'set' ? '设置' : '删除', h.changed_at]))}</table>
<div class="muted" style="margin-top:24px">提示：在浏览器中按 Ctrl+P 可“另存为 PDF”。本报告由本地账本生成，未上传任何数据。</div>
</body>
</html>`
}
