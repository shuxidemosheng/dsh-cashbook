/**
 * money.js —— 金额与日期的纯函数工具模块
 *
 * 本模块不依赖 DSH、不读数据库、不读写网络，因此可以用最普通的 Node 脚本直接测试。
 *
 * 【核心原则 1：金额绝不使用浮点数做存储和运算】
 * 计算机的浮点数（IEEE 754）使用二进制表示小数，而十进制的 0.1 在二进制里是无限循环小数：
 *   在 Node 里执行 0.1 + 0.2 会得到 0.30000000000000004；
 *   执行 19.99 * 100 会得到 1998.9999999999998（而不是精确的 1999，已实测验证）。
 * 如果直接 Math.round 或四舍五入处理大量流水，误差会累积，最终与银行卡余额对不上。
 * 因此我们的规则是：
 *   - 用户/模型输入的“元”（如 "32.58"）在入口处用【字符串拆解】一次性换算成整数“分”（3258）；
 *   - 之后所有加减、求和、比较都在整数分上进行（SQLite 的 INTEGER 是 64 位整数，精确无误差）；
 *   - 只在展示给人看时，把整数分格式化回 "32.58" 字符串（同样不用浮点除法）。
 *
 * 【核心原则 2：日期用本地日历日，不用 toISOString()】
 * new Date().toISOString() 输出的是 UTC（零时区）时间，而北京时间是 UTC+8（比 UTC 快 8 小时）。
 * 因此在北京时间早上 08:00 之前，UTC 还停留在“昨天”：
 *   例如北京时间 2026-12-31 07:00，对应的 UTC 时间是 2026-12-30 23:00。
 * 如果用 new Date().toISOString().slice(0, 10) 取“今天”，凌晨记的一笔账会被错误记到昨天。
 * 所以本地日期必须用本地年月日拼接；纯日历偏移则用 Date.UTC 构造再读 UTC 字段（纯数学，不受时区干扰）。
 */

/** 自定义业务错误类：code 用于程序判断错误类型，message 给人和模型阅读。 */
export class CashbookError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'CashbookError'
    this.code = code
  }
}

/** 单个账户金额上限保护：1 万亿元（以分为单位 = 1e14），远小于 JS 最大安全整数 9.007e15。 */
export const MAX_AMOUNT_CENTS = 100_000_000_000_000

/**
 * 把“元”的字符串精确解析为整数“分”。
 *
 * 只接受非负十进制字符串，例如 "32.5"、"32.50"、"100"、"0.05"。
 * 刻意不支持 "-32"、"1e3"、"32.589" 等写法，避免模型用科学计数法或过多小数位造成歧义。
 *
 * @param {string} yuanStr 元的字符串表示
 * @param {{ allowNegative?: boolean }} [options] allowNegative 仅用于“信用账户期初欠款”等净资产场景
 * @returns {number} 整数分（安全整数）
 */
export function parseYuanToCents(yuanStr, options = {}) {
  const allowNegative = options.allowNegative === true
  if (typeof yuanStr !== 'string') {
    throw new CashbookError('INVALID_AMOUNT', `金额必须是字符串（例如 "32.50"），收到的是 ${typeof yuanStr}`)
  }
  const text = yuanStr.trim()
  const pattern = allowNegative ? /^-?\d+(?:\.\d{1,2})?$/ : /^\d+(?:\.\d{1,2})?$/
  if (!pattern.test(text)) {
    const hint = allowNegative ? '（可带负号表示欠款）' : '（必须为正数或零，不带负号）'
    throw new CashbookError('INVALID_AMOUNT', `金额格式不正确："${text}"。请使用十进制字符串、最多两位小数${hint}，如 "32.50"`)
  }
  // split('.') 拆出整数部分和小数部分：例如 "32.5" -> ["32", "5"]
  const [intText, fracText = ''] = text.split('.')
  // 小数部分不足两位时右侧补 '0'：".5" 代表五角，应补成 "50" 分，而不是 5 分！
  // padEnd(2, '0') 会把 "5" 变成 "50"，把 "05" 保持为 "05"。
  const fracPadded = fracText.padEnd(2, '0')
  const isNeg = text.startsWith('-')
  const unsignedIntText = intText.replace(/^-/, '')
  const intPart = Number(unsignedIntText)
  const fracPart = Number(fracPadded)
  if (!Number.isSafeInteger(intPart) || intPart * 100 + fracPart > MAX_AMOUNT_CENTS) {
    throw new CashbookError('AMOUNT_TOO_LARGE', `金额绝对值超出允许范围（上限 ${MAX_AMOUNT_CENTS / 100} 元）`)
  }
  const magnitude = intPart * 100 + fracPart
  return isNeg ? -magnitude : magnitude
}

/**
 * 把整数“分”格式化为两位小数的元字符串（纯整数运算）。
 *
 * 例子：
 *   formatCents(3258)   -> "32.58"
 *   formatCents(-20000) -> "-200.00"
 *
 * @param {number} cents 整数分（可正可负）
 * @returns {string} 形如 "123.45" 或 "-123.45" 的字符串
 */
export function formatCents(cents) {
  if (!Number.isInteger(cents)) {
    throw new CashbookError('INVALID_CENTS', `内部错误：金额必须是整数分，收到 ${cents}`)
  }
  const sign = cents < 0 ? '-' : ''
  const abs = Math.abs(cents)
  // Math.floor 对非负整数相当于取整；余数一定在 0~99 之间，用 padStart 补足两位（如 5 分 -> "05"）。
  const yuanPart = Math.floor(abs / 100)
  const centPart = String(abs % 100).padStart(2, '0')
  return `${sign}${yuanPart}.${centPart}`
}

/** 把 YYYY-MM-DD 字符串拆成 { y, m, d }，并严格校验真实存在的日历日期（排除 2 月 30 日等）。 */
export function parseIsoDate(iso) {
  if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    throw new CashbookError('INVALID_DATE', `日期格式必须是 YYYY-MM-DD，收到 "${String(iso)}"`)
  }
  const y = Number(iso.slice(0, 4))
  const m = Number(iso.slice(5, 7))
  const d = Number(iso.slice(8, 10))
  if (m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) {
    throw new CashbookError('INVALID_DATE', `日期在日历上不存在："${iso}"`)
  }
  return { y, m, d }
}

/** 校验 YYYY-MM 格式的月份字符串。 */
export function isValidMonth(month) {
  return typeof month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(month)
}

/** 返回本地时区的今天（YYYY-MM-DD），不受 UTC 跨日影响。 */
export function localTodayIso(now = new Date()) {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 计算某年某月一共有多少天（m 为 1~12 的月份）。 */
export function daysInMonth(y, m) {
  // Date.UTC 的第 3 个参数传 0，表示“下一个月的第 0 天”，也就是【本月的最后一天】。
  // 例如 daysInMonth(2026, 2) -> Date.UTC(2026, 2, 0) 是 2026-02-28（2026 非闰年）。
  return new Date(Date.UTC(y, m, 0)).getUTCDate()
}

/**
 * 纯日历日期加减天数（返回 YYYY-MM-DD）。
 *
 * 做法：先用 Date.UTC(y, m - 1, d + deltaDays) 构造一个 UTC 零点日期，
 * 超出当月的天数会自动进位到下个月（例如 1 月 31 日 + 1 天自动变成 2 月 1 日），
 * 再用 getUTC* 方法读回年月日。全程不碰本地时区，因此不存在夏令时导致某天变成 23/25 小时的误差。
 */
export function shiftIsoDate(iso, deltaDays) {
  const { y, m, d } = parseIsoDate(iso)
  const t = new Date(Date.UTC(y, m - 1, d + deltaDays))
  const ny = t.getUTCFullYear()
  const nm = String(t.getUTCMonth() + 1).padStart(2, '0')
  const nd = String(t.getUTCDate()).padStart(2, '0')
  return `${ny}-${nm}-${nd}`
}

/**
 * 校验并规范化汇率字符串（1 单位外币 = X 元人民币）。
 * 只接受正十进制字符串，最多 6 位小数，例如 "7.28"、"0.1385"。
 * @param {string} rateStr
 * @returns {string} 去掉首尾空白后的汇率字符串
 */
export function normalizeExchangeRate(rateStr) {
  if (typeof rateStr !== 'string') {
    throw new CashbookError('INVALID_RATE', `汇率必须是字符串（例如 "7.28"），收到的是 ${typeof rateStr}`)
  }
  const text = rateStr.trim()
  if (!/^\d+(?:\.\d{1,6})?$/.test(text)) {
    throw new CashbookError('INVALID_RATE', `汇率格式不正确："${text}"。请使用正十进制字符串、最多 6 位小数，如 "7.28"`)
  }
  if (/^0+(?:\.0+)?$/.test(text)) {
    throw new CashbookError('INVALID_RATE', '汇率必须大于 0')
  }
  return text
}

/**
 * 把外币金额（整数分）按汇率换算成人民币（整数分），全程整数/BigInt 运算，四舍五入到分。
 * 公式：round(originalCents × rateScaled / 10^scale)
 * 例：convertToBaseCents(10000, "7.28") -> 72800（100.00 美元 × 7.28 = 728.00 元）
 *
 * @param {number} originalCents 外币整数分
 * @param {string} rateStr 汇率字符串
 * @returns {number} 人民币整数分
 */
export function convertToBaseCents(originalCents, rateStr) {
  if (!Number.isInteger(originalCents) || originalCents < 0 || originalCents > MAX_AMOUNT_CENTS) {
    throw new CashbookError('INVALID_AMOUNT', `原币金额必须是 0~${MAX_AMOUNT_CENTS} 的整数分，收到 ${String(originalCents)}`)
  }
  const rate = normalizeExchangeRate(rateStr)
  const [intPart, fracPart = ''] = rate.split('.')
  const scale = 10n ** BigInt(fracPart.length)
  const fracScaled = fracPart.length > 0 ? BigInt(fracPart) : 0n
  const rateScaled = BigInt(intPart) * scale + fracScaled
  const product = BigInt(originalCents) * rateScaled
  // 四舍五入：加半个单位再整除
  const rounded = (product + scale / 2n) / scale
  if (rounded > BigInt(MAX_AMOUNT_CENTS)) {
    throw new CashbookError('AMOUNT_TOO_LARGE', `换算后金额超出允许范围（上限 ${MAX_AMOUNT_CENTS / 100} 元）`)
  }
  return Number(rounded)
}

/**
 * 把“每月第 billingDay 天”落到某个真实月份的具体日期上。
 * 处理月末天数差异：例如设置还款日为 31 号，在 2 月（平年 28 天）自动收敛为 2 月 28 日。
 */
export function dayInMonthIso(y, m, dayOfMonth) {
  const clampedDay = Math.min(dayOfMonth, daysInMonth(y, m))
  const mm = String(m).padStart(2, '0')
  const dd = String(clampedDay).padStart(2, '0')
  return `${y}-${mm}-${dd}`
}
