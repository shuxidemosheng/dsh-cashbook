/**
 * money.test.js —— 金额与日期纯函数单元测试
 * 运行方式（Git Bash，在 dsh-cashbook 目录下）：node --test test/money.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseYuanToCents,
  formatCents,
  localTodayIso,
  shiftIsoDate,
  daysInMonth,
  CashbookError,
} from '../src/money.js'

test('金额字符串转整数分：精确无浮点误差', () => {
  assert.equal(parseYuanToCents('19.99'), 1999)
  // 对照：直接用浮点乘法 19.99 * 100 会得到 1998.9999999999998（已实测），证明不能用浮点换算分
  assert.notEqual(19.99 * 100, 1999)
  assert.equal(parseYuanToCents('32.58'), 3258)
  assert.equal(parseYuanToCents('32.5'), 3250, '一位小数 ".5" 代表 50 分，不能当成 5 分')
  assert.equal(parseYuanToCents('0.05'), 5, '".05" 代表 5 分')
  assert.equal(parseYuanToCents('100'), 10000)
  assert.equal(parseYuanToCents(' 12.30 '), 1230, '首尾空格自动去除')
})

test('金额格式非法或超出范围时抛 CashbookError', () => {
  const badInputs = ['-1.00', '32.589', '1e3', '12,34', '', 'abc', 'NaN']
  for (const bad of badInputs) {
    assert.throws(() => parseYuanToCents(bad), CashbookError, `应当拒绝输入 ${JSON.stringify(bad)}`)
  }
  assert.throws(() => parseYuanToCents(32.5), CashbookError, '数字类型也拒绝，强制字符串避免浮点歧义')
})

test('仅 allowNegative=true 时允许负号（供信用账户期初欠款使用）', () => {
  assert.equal(parseYuanToCents('-1200.50', { allowNegative: true }), -120050)
  assert.throws(() => parseYuanToCents('-1200.50'), CashbookError)
})

test('整数分格式化回元字符串：纯整数运算', () => {
  assert.equal(formatCents(0), '0.00')
  assert.equal(formatCents(5), '0.05')
  assert.equal(formatCents(3258), '32.58')
  assert.equal(formatCents(-20000), '-200.00')
})

test('本地今天日期不使用 UTC，避免北京时间早晨跨日错位', () => {
  // 构造一个本地时间 2026-12-31 07:30:00（北京时间早晨 8 点前，UTC 还是 12-30）
  const morning = new Date(2026, 11, 31, 7, 30, 0)
  assert.equal(localTodayIso(morning), '2026-12-31')
})

test('纯日历加减与月份天数：正确处理闰年与小月月末', () => {
  assert.equal(daysInMonth(2024, 2), 29, '2024 是闰年，2 月有 29 天')
  assert.equal(daysInMonth(2026, 2), 28, '2026 平年 2 月 28 天')
  assert.equal(shiftIsoDate('2024-02-28', 1), '2024-02-29')
  assert.equal(shiftIsoDate('2026-02-28', 1), '2026-03-01')
  assert.equal(shiftIsoDate('2026-12-31', 1), '2027-01-01')
  assert.throws(() => shiftIsoDate('2026-02-30', 1), CashbookError, '2 月 30 日是不存在的日期，必须拒绝')
})
