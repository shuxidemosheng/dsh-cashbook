/**
 * import.js —— 账单文件解析与规范化（纯本地、纯函数，不碰数据库、不调用模型）
 *
 * 【职责边界】
 * - 输入：用户从微信 / 支付宝 / 手机银行导出的原始文件字节（Buffer）。
 * - 输出：规范化的“导入行”数组（日期、收支类型、整数分金额、商户、备注、外部单号、支付方式），
 *   以及被跳过行的原因统计。是否写入账本由 store.stageImport / commitImport 决定。
 * - 这一层绝不访问网络、绝不把文件内容发给模型。
 *
 * 【为什么要自己解析 CSV / XLSX，而不是引入现成库？】
 * 1. CSV 解析看起来简单（split(',')），但账单里商户名、商品名经常带英文逗号或引号，
 *    按逗号硬切会把一行拆错列。这里按 RFC 4180 写了一个状态机解析器（约 30 行），无依赖。
 * 2. 微信现在的个人账单常导出为“带解压码的 zip 里的 xlsx”。用户自己解压后得到 xlsx，
 *    我们需要读取它。xlsx 本质是一个 zip 包 + 几个 XML 文件：
 *      - zip 解压：用 Node 内置 zlib.inflateRawSync 解开 deflate 压缩数据；
 *      - XML 解析：xlsx 里的 sheet XML 是机器生成的，结构固定，用正则提取单元格即可。
 *    这样不需要 better-sqlite3 / sharp 这类原生编译依赖，Windows 安装零编译。
 * 3. 安全：只支持 zip 的 stored(0) / deflate(8) 两种方式，拒绝加密 zip；限制解压后大小与行数，
 *    防止恶意构造的超大文件撑爆内存（zip bomb）。
 *
 * 【编码问题】
 * 支付宝账单常见 GBK/GB18030 编码，微信账单常见 UTF-8（带 BOM）。本机 Node 22 / 24 实测
 * TextDecoder('gb18030') 可用。解码顺序：BOM 检测（UTF-8 / UTF-16）→ 严格 UTF-8 → GB18030。
 */

import { inflateRawSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { CashbookError, parseYuanToCents, parseIsoDate } from './money.js'

/** 导入限制：文件最大 10 MB，最多 20000 行数据，解压后单个 XML 最大 50 MB。 */
export const IMPORT_LIMITS = {
  maxFileBytes: 10 * 1024 * 1024,
  maxRows: 20000,
  maxDecompressedBytes: 50 * 1024 * 1024,
}

/** 支持导入的来源标识。 */
export const IMPORT_SOURCES = ['wechat', 'alipay', 'generic']

const SOURCE_LABELS = {
  wechat: '微信支付账单',
  alipay: '支付宝账单',
  generic: '通用 CSV 账单',
}

/** 跳过原因的中文说明（供工具层与看板展示）。 */
export const SKIP_REASON_LABELS = {
  closed: '交易已关闭/失败/取消',
  neutral: '不计收支（转账、还款、提现等）',
  invalid_date: '日期无法识别',
  invalid_amount: '金额无法识别或为 0',
  missing_field: '缺少必要字段',
  unknown_direction: '收支方向无法识别',
  duplicate_external: '外部单号已导入过',
  possible_duplicate: '疑似与已有记录重复',
}

// ---------- 编码解码 ----------

/**
 * 把文件字节解码为文本。
 * 先看 BOM（字节顺序标记），再尝试严格 UTF-8（遇到非法字节会抛错），失败则回退 GB18030。
 * @param {Uint8Array|Buffer} input
 * @returns {{ text: string, encoding: string }}
 */
export function decodeText(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
    return { text: new TextDecoder('utf-8').decode(bytes.subarray(3)), encoding: 'utf-8-bom' }
  }
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
    return { text: new TextDecoder('utf-16le').decode(bytes.subarray(2)), encoding: 'utf-16le' }
  }
  if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
    return { text: new TextDecoder('utf-16be').decode(bytes.subarray(2)), encoding: 'utf-16be' }
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'utf-8' }
  } catch {
    try {
      return { text: new TextDecoder('gb18030').decode(bytes), encoding: 'gb18030' }
    } catch {
      throw new CashbookError('IMPORT_ENCODING', '无法识别账单文件编码（仅支持 UTF-8、UTF-16 与 GBK/GB18030）')
    }
  }
}

// ---------- CSV 解析（RFC 4180） ----------

/**
 * 把 CSV 文本解析成二维数组。
 * 支持：双引号包裹的字段（字段内可含逗号、换行、两个连续引号表示的转义引号）、CRLF / LF 换行。
 * 最后会过滤掉完全空白的行。
 * @param {string} text
 * @returns {string[][]}
 */
export function parseCsv(text) {
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1
      row.push(field)
      field = ''
      rows.push(row)
      row = []
    } else {
      field += ch
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''))
}

// ---------- XLSX 读取（zip + XML，纯 JS） ----------

/** 解析 XML 里的五个预定义实体与数字字符引用（账单里商户名常见 &amp; 之类）。 */
function decodeXmlEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, g) => {
    if (g === 'amp') return '&'
    if (g === 'lt') return '<'
    if (g === 'gt') return '>'
    if (g === 'quot') return '"'
    if (g === 'apos') return "'"
    if (g.startsWith('#x')) return String.fromCodePoint(parseInt(g.slice(2), 16))
    if (g.startsWith('#')) return String.fromCodePoint(Number(g.slice(1)))
    return match
  })
}

/** zip 中央目录条目数上限：正常 xlsx 通常只有十几个条目，限制上限防止恶意构造海量条目消耗 CPU/内存。 */
const MAX_ZIP_ENTRIES = 1024

/**
 * 读取 zip 中央目录，但【不立即解压】：只记录每个条目的压缩方式、数据偏移与压缩长度。
 * 这样后续只按需解压真正需要的条目（sharedStrings.xml 与第一个工作表），
 * 避免“一个 10 MB 的 zip 里塞几十个各膨胀到 50 MB 的条目”一次性把内存撑爆（zip bomb）。
 * 只支持 stored(0) 与 deflate(8)，遇到加密条目直接拒绝（xlsx 正常不会加密，加密的是外层 zip）。
 * @param {Buffer} buf
 * @returns {Map<string, { method: number, dataStart: number, compSize: number }>}
 */
function readZipDirectory(buf) {
  if (buf.length < 22) {
    throw new CashbookError('IMPORT_XLSX_INVALID', '不是有效的 xlsx 文件（文件太小）')
  }
  // 从文件末尾向前找 EOCD（End Of Central Directory）签名 0x06054b50，注释最长 65535 字节。
  let eocd = -1
  const minPos = Math.max(0, buf.length - 65557)
  for (let i = buf.length - 22; i >= minPos; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) {
    throw new CashbookError('IMPORT_XLSX_INVALID', '不是有效的 xlsx/zip 文件（找不到 zip 目录）。如果是 .xls 老格式，请先另存为 .xlsx 或 CSV。')
  }
  const entryCount = buf.readUInt16LE(eocd + 10)
  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new CashbookError('IMPORT_XLSX_INVALID', `xlsx 内部条目数异常（${entryCount} 个），已拒绝解析`)
  }
  const cdOffset = buf.readUInt32LE(eocd + 16)
  const entries = new Map()
  let p = cdOffset
  for (let n = 0; n < entryCount; n += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break
    const flags = buf.readUInt16LE(p + 8)
    const method = buf.readUInt16LE(p + 10)
    const compSize = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOffset = buf.readUInt32LE(p + 42)
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    if ((flags & 0x1) !== 0) {
      throw new CashbookError('IMPORT_XLSX_ENCRYPTED', 'xlsx 文件被加密，无法解析')
    }
    if (method !== 0 && method !== 8) {
      throw new CashbookError('IMPORT_XLSX_INVALID', `不支持的 zip 压缩方式 ${method}`)
    }
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new CashbookError('IMPORT_XLSX_INVALID', 'xlsx 内部结构损坏（本地文件头无效）')
    }
    const lhNameLen = buf.readUInt16LE(localOffset + 26)
    const lhExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + lhNameLen + lhExtraLen
    if (dataStart + compSize > buf.length) {
      throw new CashbookError('IMPORT_XLSX_INVALID', 'xlsx 内部结构损坏（条目数据越界）')
    }
    entries.set(name, { method, dataStart, compSize })
    p += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

/**
 * 按需解压单个 zip 条目，并从共享预算 budget 中扣除解压后的字节数。
 * 累计解压量超过 maxDecompressedBytes 时直接拒绝，防止多个条目叠加造成内存放大。
 * @param {Buffer} buf
 * @param {{ method: number, dataStart: number, compSize: number }} entry
 * @param {{ remaining: number }} budget
 * @returns {Buffer}
 */
function extractZipEntry(buf, entry, budget) {
  if (budget.remaining <= 0) {
    throw new CashbookError('IMPORT_XLSX_INVALID', 'xlsx 解压后内容超过大小上限，无法解析')
  }
  const raw = buf.subarray(entry.dataStart, entry.dataStart + entry.compSize)
  let data
  if (entry.method === 0) {
    data = raw
  } else {
    try {
      data = inflateRawSync(raw, { maxOutputLength: budget.remaining })
    } catch {
      throw new CashbookError('IMPORT_XLSX_INVALID', 'xlsx 内部压缩数据损坏或过大，无法解压')
    }
  }
  budget.remaining -= data.length
  return data
}

/** 读取 xl/sharedStrings.xml：共享字符串表，单元格 t="s" 时存的是这里的下标。 */
function parseSharedStrings(xml) {
  const out = []
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g
  let m
  while ((m = siRe.exec(xml)) !== null) {
    // 去掉注音（rPh）部分，避免把日文假名注音拼进中文商户名。
    const inner = m[1].replace(/<rPh\b[\s\S]*?<\/rPh>/g, '')
    let text = ''
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g
    let tm
    while ((tm = tRe.exec(inner)) !== null) text += decodeXmlEntities(tm[1])
    out.push(text)
  }
  return out
}

/** 把单元格引用 "C5" 转成 0 基列号（A=0，B=1，…，AA=26）。 */
function colIndexFromRef(ref) {
  let col = 0
  for (let i = 0; i < ref.length; i += 1) {
    const code = ref.charCodeAt(i)
    if (code >= 65 && code <= 90) col = col * 26 + (code - 64)
    else break
  }
  return col - 1
}

/** 解析工作表 XML 为二维字符串数组（兼容共享字符串、内联字符串与数值单元格）。 */
function parseSheetRows(xml, sharedStrings) {
  const rows = []
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g
  let rm
  while ((rm = rowRe.exec(xml)) !== null) {
    const rowXml = rm[1]
    const cells = []
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
    let cm
    let fallbackCol = 0
    while ((cm = cellRe.exec(rowXml)) !== null) {
      const attrs = cm[1]
      const inner = cm[2] ?? ''
      const refMatch = attrs.match(/\br="([A-Z]+\d+)"/)
      const idx = refMatch ? colIndexFromRef(refMatch[1]) : fallbackCol
      fallbackCol = idx + 1
      const typeMatch = attrs.match(/\bt="([^"]+)"/)
      const type = typeMatch ? typeMatch[1] : 'n'
      let value = ''
      if (type === 's') {
        const vm = inner.match(/<v>([\s\S]*?)<\/v>/)
        const si = vm ? Number(vm[1]) : NaN
        value = Number.isInteger(si) && sharedStrings[si] !== undefined ? sharedStrings[si] : ''
      } else if (type === 'inlineStr') {
        const tm = inner.match(/<t\b[^>]*>([\s\S]*?)<\/t>/)
        value = tm ? decodeXmlEntities(tm[1]) : ''
      } else {
        const vm = inner.match(/<v>([\s\S]*?)<\/v>/)
        value = vm ? decodeXmlEntities(vm[1]) : ''
      }
      while (cells.length < idx) cells.push('')
      cells[idx] = value
    }
    rows.push(cells)
  }
  return rows
}

/**
 * 读取 xlsx 第一个工作表，返回二维字符串数组（已过滤全空行）。
 * @param {Buffer} buffer
 * @returns {string[][]}
 */
export function readXlsxRows(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  const entries = readZipDirectory(buf)
  // 所有条目共享同一份累计解压预算（50 MB），且只解压真正用到的两个条目。
  const budget = { remaining: IMPORT_LIMITS.maxDecompressedBytes }
  const readEntry = (name) => {
    const entry = entries.get(name)
    return entry ? extractZipEntry(buf, entry, budget) : null
  }
  const sharedXml = readEntry('xl/sharedStrings.xml')
  const shared = sharedXml ? parseSharedStrings(sharedXml.toString('utf8')) : []
  const sheetNames = [...entries.keys()]
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort((a, b) => Number(a.match(/sheet(\d+)/)[1]) - Number(b.match(/sheet(\d+)/)[1]))
  if (sheetNames.length === 0) {
    throw new CashbookError('IMPORT_XLSX_INVALID', 'xlsx 文件里找不到工作表（可能不是 Excel 文件或已损坏）')
  }
  const sheetXml = readEntry(sheetNames[0]).toString('utf8')
  const rows = parseSheetRows(sheetXml, shared)
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''))
}

// ---------- 通用工具 ----------

function pad2(n) {
  return String(n).padStart(2, '0')
}

/** 把 Excel 序列号（1900 日期系统，如 46321.5）转成 YYYY-MM-DD。 */
export function excelSerialToIso(serial) {
  // 25569 是 1970-01-01 在 Excel 1900 日期系统中的天数（已包含 Excel 把 1900 当闰年的历史 bug 修正）。
  const ms = Math.round((serial - 25569) * 86400 * 1000)
  const d = new Date(ms)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

/**
 * 把各种常见日期写法规范成 YYYY-MM-DD；无法识别返回 null。
 * 支持：YYYY-MM-DD HH:mm:ss、YYYY/MM/DD、YYYY.MM.DD、YYYY年MM月DD日、YYYYMMDD、Excel 序列号。
 */
export function normalizeDateCell(value) {
  const text = String(value ?? '').trim()
  if (!text) return null
  if (/^\d{5}(\.\d+)?$/.test(text)) {
    const n = Number(text)
    if (n > 20000 && n < 80000) return excelSerialToIso(n)
  }
  let m = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/)
  if (!m) m = text.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日/)
  if (!m) m = text.match(/^(\d{4})(\d{2})(\d{2})$/)
  if (!m) return null
  const iso = `${m[1]}-${pad2(Number(m[2]))}-${pad2(Number(m[3]))}`
  try {
    parseIsoDate(iso)
    return iso
  } catch {
    return null
  }
}

/**
 * 解析账单里的金额文本（如 "¥32.58"、"1,234.50"、"-12.00"）。
 * 返回 { cents: 绝对值整数分, negative: 是否带负号 }，无法识别返回 null。
 */
export function parseImportAmount(value) {
  let text = String(value ?? '').trim().replace(/[¥￥,\s]/g, '').replace(/^\+/, '')
  if (!text) return null
  let negative = false
  if (text.startsWith('-')) {
    negative = true
    text = text.slice(1)
  }
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null
  try {
    const cents = parseYuanToCents(text)
    return { cents, negative }
  } catch {
    return null
  }
}

/** 表头名归一化：去掉 BOM、首尾空格与所有空白，把全角括号换成半角，便于跨版本匹配列名。 */
function normHeader(value) {
  return String(value ?? '')
    .replace(/^\uFEFF/, '')
    .trim()
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/\s+/g, '')
}

/** 在二维数组中找表头行（最多扫描前 40 行，跳过开头的说明文字）。 */
function findHeaderRow(rows, predicate, maxScan = 40) {
  const limit = Math.min(rows.length, maxScan)
  for (let i = 0; i < limit; i += 1) {
    const headers = (rows[i] || []).map(normHeader)
    if (predicate(headers)) return { index: i, headers }
  }
  return null
}

/** 表头数组 → Map<归一化列名, 列下标>（重复列名只取第一个）。 */
function headerMap(headers) {
  const map = new Map()
  headers.forEach((h, i) => {
    if (h && !map.has(h)) map.set(h, i)
  })
  return map
}

/** 按候选列名依次取值（找不到返回空字符串）。 */
function pickCell(map, row, ...names) {
  for (const name of names) {
    const idx = map.get(normHeader(name))
    if (idx !== undefined) {
      const v = row[idx]
      if (v !== undefined && v !== null) return String(v).trim()
    }
  }
  return ''
}

/** 为没有外部单号的行生成稳定 ID（同一文件同一行重复导入仍是同一个 ID）。 */
function autoExternalId(fileSha256, rowNo) {
  const seed = `${fileSha256 || 'nofile'}:${rowNo}`
  return `auto:${createHash('sha1').update(seed).digest('hex').slice(0, 16)}`
}

function cleanNote(parts) {
  const text = parts.map((p) => String(p ?? '').trim()).filter(Boolean).join(' / ')
  return text.slice(0, 200)
}

function cleanMerchant(text) {
  return String(text ?? '').trim().slice(0, 80)
}

/**
 * 判断一行是不是账单末尾的汇总/说明行（如“共4笔记录”“导出时间：…”“------”），
 * 这类行没有交易时间，应当静默忽略（计入 ignored_rows），而不是报成“日期无法识别”的跳过项。
 * 判断依据：非空单元格不超过 2 个，或首列以汇总关键词开头。
 */
function isSummaryRow(row, dateRaw) {
  const nonEmpty = (row || []).filter((c) => String(c ?? '').trim() !== '')
  if (nonEmpty.length <= 2) return true
  return /^(共|合计|总计|小计|导出|说明|备注|提示|[-—=*_]+)/.test(String(dateRaw ?? '').trim())
}

// ---------- 各来源适配器 ----------

/**
 * 微信支付账单（CSV 或解压后的 XLSX）。
 * 典型表头：交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注
 */
function parseWechatTable(rows, headerInfo, fileSha256) {
  const map = headerMap(headerInfo.headers)
  for (const col of ['交易时间', '收/支', '金额(元)']) {
    if (!map.has(normHeader(col))) {
      throw new CashbookError('IMPORT_FORMAT', `微信账单缺少必需列「${col}」，请确认导出的是微信“用于个人对账”的账单明细`)
    }
  }
  const out = { rows: [], skipped: [], ignored: 0 }
  for (let i = headerInfo.index + 1; i < rows.length; i += 1) {
    const row = rows[i] || []
    if (row.every((c) => String(c ?? '').trim() === '')) continue
    const rowNo = i + 1
    const dateRaw = pickCell(map, row, '交易时间')
    if (!dateRaw) {
      // 微信账单末尾有“共xx笔记录”“导出时间”等汇总行，没有交易时间，直接忽略不计入跳过统计。
      out.ignored += 1
      continue
    }
    const occurredOn = normalizeDateCell(dateRaw)
    if (!occurredOn) {
      if (isSummaryRow(row, dateRaw)) {
        out.ignored += 1
      } else {
        out.skipped.push({ row_no: rowNo, reason: 'invalid_date' })
      }
      continue
    }
    const direction = pickCell(map, row, '收/支')
    if (direction.includes('不计收支') || direction === '/' || direction === '') {
      out.skipped.push({ row_no: rowNo, reason: 'neutral' })
      continue
    }
    let kind
    if (direction === '支出') kind = 'expense'
    else if (direction === '收入') kind = 'income'
    else {
      out.skipped.push({ row_no: rowNo, reason: 'missing_field' })
      continue
    }
    const status = pickCell(map, row, '当前状态')
    if (/关闭|失败|取消/.test(status)) {
      out.skipped.push({ row_no: rowNo, reason: 'closed' })
      continue
    }
    const amount = parseImportAmount(pickCell(map, row, '金额(元)'))
    if (!amount || amount.cents <= 0) {
      out.skipped.push({ row_no: rowNo, reason: 'invalid_amount' })
      continue
    }
    const merchant = cleanMerchant(pickCell(map, row, '交易对方'))
    const note = cleanNote([pickCell(map, row, '商品'), pickCell(map, row, '备注')])
    const externalId = pickCell(map, row, '交易单号') || autoExternalId(fileSha256, rowNo)
    let paymentMethod = pickCell(map, row, '支付方式')
    if (paymentMethod === '/' || paymentMethod === '') paymentMethod = ''
    out.rows.push({
      row_no: rowNo,
      occurred_on: occurredOn,
      kind,
      amount_cents: amount.cents,
      merchant,
      note,
      external_id: externalId,
      payment_method: paymentMethod,
      category_hint: '',
    })
  }
  return out
}

/**
 * 支付宝账单（CSV）。
 * 典型表头：交易号,商家订单号,交易创建时间,付款时间,最近修改时间,交易来源地,类型,交易对方,商品名称,金额(元),收/支,交易状态,服务费(元),成功退款(元),备注,资金状态
 * 部分新版本会多出“收/付款方式”或“交易分类”列，这里按可选列兼容。
 */
function parseAlipayTable(rows, headerInfo, fileSha256) {
  const map = headerMap(headerInfo.headers)
  for (const col of ['交易创建时间', '收/支', '金额(元)']) {
    if (!map.has(normHeader(col))) {
      throw new CashbookError('IMPORT_FORMAT', `支付宝账单缺少必需列「${col}」，请确认导出的是支付宝“交易流水证明/账单明细”文件`)
    }
  }
  const out = { rows: [], skipped: [], ignored: 0 }
  for (let i = headerInfo.index + 1; i < rows.length; i += 1) {
    const row = rows[i] || []
    if (row.every((c) => String(c ?? '').trim() === '')) continue
    const rowNo = i + 1
    const dateRaw = pickCell(map, row, '交易创建时间')
    if (!dateRaw) {
      out.ignored += 1
      continue
    }
    const occurredOn = normalizeDateCell(dateRaw)
    if (!occurredOn) {
      if (isSummaryRow(row, dateRaw)) {
        out.ignored += 1
      } else {
        out.skipped.push({ row_no: rowNo, reason: 'invalid_date' })
      }
      continue
    }
    const direction = pickCell(map, row, '收/支')
    if (direction.includes('不计收支') || direction === '/' || direction === '') {
      out.skipped.push({ row_no: rowNo, reason: 'neutral' })
      continue
    }
    let kind
    if (direction === '支出') kind = 'expense'
    else if (direction === '收入') kind = 'income'
    else {
      out.skipped.push({ row_no: rowNo, reason: 'missing_field' })
      continue
    }
    const status = pickCell(map, row, '交易状态')
    if (/关闭|失败|取消/.test(status)) {
      out.skipped.push({ row_no: rowNo, reason: 'closed' })
      continue
    }
    const amount = parseImportAmount(pickCell(map, row, '金额(元)'))
    if (!amount || amount.cents <= 0) {
      out.skipped.push({ row_no: rowNo, reason: 'invalid_amount' })
      continue
    }
    const merchant = cleanMerchant(pickCell(map, row, '交易对方'))
    const note = cleanNote([pickCell(map, row, '商品名称'), pickCell(map, row, '备注')])
    const externalId = pickCell(map, row, '交易号') || autoExternalId(fileSha256, rowNo)
    let paymentMethod = pickCell(map, row, '收/付款方式', '支付方式', '付款方式')
    if (paymentMethod === '/' || paymentMethod === '') paymentMethod = ''
    out.rows.push({
      row_no: rowNo,
      occurred_on: occurredOn,
      kind,
      amount_cents: amount.cents,
      merchant,
      note,
      external_id: externalId,
      payment_method: paymentMethod,
      category_hint: pickCell(map, row, '交易分类'),
    })
  }
  return out
}

/**
 * 通用银行 CSV：列名各银行不同，由用户（模型）提供 columnMap 指定角色→列名：
 *   { date, amount, direction?, merchant?, note?, external_id?, account?, category? }
 * 金额列可带负号；没有 direction 列时按“负数=支出、正数=收入”判断。
 */
function parseGenericTable(rows, columnMap, fileSha256) {
  if (!columnMap || typeof columnMap !== 'object' || !columnMap.date || !columnMap.amount) {
    // 安全注意：这里不回显文件首行内容。错误消息会进入模型上下文，回显文件内容可能把非账单文件的敏感信息带出去。
    throw new CashbookError(
      'IMPORT_COLUMN_MAP_REQUIRED',
      '未识别出这是微信或支付宝账单。若要导入银行等其他 CSV，请提供 column_map（至少包含 date 和 amount 两个角色对应的列名），并确认该文件确实是 CSV 账单。',
    )
  }
  const wanted = new Map()
  for (const [role, header] of Object.entries(columnMap)) {
    if (typeof header === 'string' && header.trim() !== '') wanted.set(role, normHeader(header))
  }
  const headerInfo = findHeaderRow(rows, (headers) => {
    const set = new Set(headers)
    return wanted.has('date') && wanted.has('amount') && set.has(wanted.get('date')) && set.has(wanted.get('amount'))
  })
  if (!headerInfo) {
    throw new CashbookError('IMPORT_FORMAT', `在文件前 40 行里找不到包含 date="${columnMap.date}" 与 amount="${columnMap.amount}" 的表头行，请核对 column_map 里的列名是否与文件一致`)
  }
  const map = headerMap(headerInfo.headers)
  const idx = (role) => (wanted.has(role) ? map.get(wanted.get(role)) : undefined)
  const cell = (row, role) => {
    const i = idx(role)
    return i === undefined ? '' : String(row[i] ?? '').trim()
  }
  const out = { rows: [], skipped: [], ignored: 0 }
  for (let i = headerInfo.index + 1; i < rows.length; i += 1) {
    const row = rows[i] || []
    if (row.every((c) => String(c ?? '').trim() === '')) continue
    const rowNo = i + 1
    const dateRaw = cell(row, 'date')
    if (!dateRaw) {
      out.ignored += 1
      continue
    }
    const occurredOn = normalizeDateCell(dateRaw)
    if (!occurredOn) {
      if (isSummaryRow(row, dateRaw)) {
        out.ignored += 1
      } else {
        out.skipped.push({ row_no: rowNo, reason: 'invalid_date' })
      }
      continue
    }
    const amount = parseImportAmount(cell(row, 'amount'))
    if (!amount || amount.cents <= 0) {
      out.skipped.push({ row_no: rowNo, reason: 'invalid_amount' })
      continue
    }
    let kind
    const dirRaw = cell(row, 'direction').toLowerCase()
    if (dirRaw) {
      if (/不计收支|中性|内部|转出转入/.test(dirRaw)) {
        out.skipped.push({ row_no: rowNo, reason: 'neutral' })
        continue
      }
      if (/支出|付款|消费|借|出账|转出|expense|debit|^out$/.test(dirRaw)) kind = 'expense'
      else if (/收入|收款|退款|贷|入账|转入|income|credit|^in$/.test(dirRaw)) kind = 'income'
      else {
        out.skipped.push({ row_no: rowNo, reason: 'unknown_direction' })
        continue
      }
    } else {
      // 没有方向列：负数视为支出，正数视为收入。
      kind = amount.negative ? 'expense' : 'income'
    }
    const merchant = cleanMerchant(cell(row, 'merchant'))
    const note = cleanNote([cell(row, 'note')])
    const externalId = cell(row, 'external_id') || autoExternalId(fileSha256, rowNo)
    out.rows.push({
      row_no: rowNo,
      occurred_on: occurredOn,
      kind,
      amount_cents: amount.cents,
      merchant,
      note,
      external_id: externalId,
      payment_method: cell(row, 'account'),
      category_hint: cell(row, 'category'),
    })
  }
  return out
}

// ---------- 对外主入口 ----------

/**
 * 解析账单文件字节为规范化导入行。
 *
 * @param {Buffer|Uint8Array} buffer 原始文件字节
 * @param {{
 *   fileName?: string,
 *   source?: 'auto'|'wechat'|'alipay'|'generic',
 *   columnMap?: Record<string,string>,
 *   fileSha256?: string,
 * }} [options]
 * @returns {{
 *   source: string, source_label: string, file_name: string, format: 'csv'|'xlsx', encoding: string,
 *   total_rows: number, ignored_rows: number,
 *   rows: Array<object>, skipped: Array<{row_no:number, reason:string}>,
 *   skipped_summary: Array<{reason:string, label:string, count:number}>,
 *   date_min: string, date_max: string, income_cents: number, expense_cents: number,
 * }}
 */
export function parseBillBuffer(buffer, options = {}) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (bytes.length === 0) throw new CashbookError('IMPORT_EMPTY', '账单文件为空')
  if (bytes.length > IMPORT_LIMITS.maxFileBytes) {
    throw new CashbookError('IMPORT_TOO_LARGE', `账单文件超过大小上限（${Math.round(IMPORT_LIMITS.maxFileBytes / 1024 / 1024)} MB）`)
  }
  const fileName = String(options.fileName ?? '')
  const lower = fileName.toLowerCase()
  const requested = options.source && options.source !== 'auto' ? options.source : null
  if (requested && !IMPORT_SOURCES.includes(requested)) {
    throw new CashbookError('IMPORT_PARAM', `source 必须是 auto / ${IMPORT_SOURCES.join(' / ')}`)
  }
  const fileSha256 = options.fileSha256 || createHash('sha256').update(bytes).digest('hex')

  // 1) 读成二维表格：xlsx 走 zip+XML，其余按文本 CSV 解析。
  let format
  let encoding
  let table
  const looksLikeZip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4B && bytes[2] === 0x03 && bytes[3] === 0x04
  if (lower.endsWith('.xlsx') || (looksLikeZip && !lower.endsWith('.csv'))) {
    format = 'xlsx'
    encoding = 'zip-xml'
    table = readXlsxRows(bytes)
  } else if (lower.endsWith('.xls')) {
    throw new CashbookError('IMPORT_FORMAT', '暂不支持老式 .xls 格式，请在 Excel/WPS 里另存为 .xlsx 或 CSV 后再导入')
  } else {
    format = 'csv'
    const decoded = decodeText(bytes)
    encoding = decoded.encoding
    table = parseCsv(decoded.text)
  }
  if (table.length === 0) throw new CashbookError('IMPORT_EMPTY', '账单文件里没有可读取的内容')
  if (table.length > IMPORT_LIMITS.maxRows + 60) {
    throw new CashbookError('IMPORT_TOO_MANY_ROWS', `账单行数超过上限（最多 ${IMPORT_LIMITS.maxRows} 行），请按月分批导出`)
  }

  // 2) 识别来源：优先按表头内容识别，不信任文件名。
  let source = requested
  let headerInfo = null
  if (source === 'wechat' || source === null) {
    headerInfo = findHeaderRow(table, (h) => {
      const s = new Set(h)
      return s.has('交易时间') && (s.has('交易单号') || (s.has('交易对方') && s.has('支付方式')))
    })
    if (headerInfo) source = 'wechat'
  }
  if (!headerInfo && (source === 'alipay' || source === null)) {
    headerInfo = findHeaderRow(table, (h) => {
      const s = new Set(h)
      return s.has('交易号') && s.has('交易创建时间')
    })
    if (headerInfo) source = 'alipay'
  }
  if (!source) {
    // 自动识别失败：若提供了 column_map 就按通用 CSV 处理，否则报错并提示。
    if (options.columnMap) {
      source = 'generic'
    } else {
      // 同样不回显文件首行，避免把任意文件内容带入模型上下文。
      throw new CashbookError(
        'IMPORT_UNKNOWN_SOURCE',
        '未能识别账单来源（既不像微信也不像支付宝账单）。若是银行等其他 CSV，请传 source="generic" 并提供 column_map（date、amount 等列名）。',
      )
    }
  }

  // 3) 按来源调用对应适配器。
  let parsed
  if (source === 'wechat') parsed = parseWechatTable(table, headerInfo, fileSha256)
  else if (source === 'alipay') parsed = parseAlipayTable(table, headerInfo, fileSha256)
  else parsed = parseGenericTable(table, options.columnMap, fileSha256)

  if (parsed.rows.length > IMPORT_LIMITS.maxRows) {
    throw new CashbookError('IMPORT_TOO_MANY_ROWS', `账单有效行数超过上限（最多 ${IMPORT_LIMITS.maxRows} 行），请按月分批导出`)
  }

  // 4) 汇总跳过原因、日期范围与收支合计（只用于预览，不写库）。
  const skipCount = new Map()
  for (const s of parsed.skipped) skipCount.set(s.reason, (skipCount.get(s.reason) ?? 0) + 1)
  const skippedSummary = [...skipCount.entries()].map(([reason, count]) => ({
    reason,
    label: SKIP_REASON_LABELS[reason] ?? reason,
    count,
  }))
  let dateMin = ''
  let dateMax = ''
  let incomeCents = 0
  let expenseCents = 0
  for (const r of parsed.rows) {
    if (!dateMin || r.occurred_on < dateMin) dateMin = r.occurred_on
    if (!dateMax || r.occurred_on > dateMax) dateMax = r.occurred_on
    if (r.kind === 'income') incomeCents += r.amount_cents
    else expenseCents += r.amount_cents
  }

  return {
    source,
    source_label: SOURCE_LABELS[source] ?? source,
    file_name: fileName,
    format,
    encoding,
    total_rows: parsed.rows.length + parsed.skipped.length,
    ignored_rows: parsed.ignored,
    rows: parsed.rows,
    skipped: parsed.skipped,
    skipped_summary: skippedSummary,
    date_min: dateMin,
    date_max: dateMax,
    income_cents: incomeCents,
    expense_cents: expenseCents,
  }
}
