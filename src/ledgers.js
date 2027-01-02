/**
 * ledgers.js —— 多账本管理器（v0.7.0）
 *
 * 设计：每个账本是一个独立的 SQLite 数据库文件（默认账本沿用主库 cashbook.sqlite，
 * 其他账本放在同目录 cashbook-ledger-<id>.sqlite）。这样：
 * 1. 账本之间账户、交易、预算、定期规则、应收应付、导入批次、附件完全隔离，互不影响；
 * 2. 不需要改动原有任何表的查询语句（每个 CashbookStore 仍是“单账本内核”）；
 * 3. 账本注册表（ledgers）与当前激活账本（app_meta.active_ledger）保存在主库中。
 *
 * 插件层用一个 Proxy 把调用转发到 manager.current()，切换账本后所有工具与看板自动作用于新账本。
 */

import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { CashbookStore } from './store.js'
import { CashbookError } from './money.js'

export const DEFAULT_LEDGER_ID = 'default'

export class LedgerManager {
  /**
   * @param {{ dbPath?: string, store?: CashbookStore }} options
   *   - 传入 dbPath：打开主账本并管理同目录下的其他账本；
   *   - 传入已有 store：在给定 store 上管理账本（测试用内存库）。
   */
  constructor({ dbPath, store } = {}) {
    if (store) {
      this.mainStore = store
      this.dbPath = store.dbPath
    } else if (typeof dbPath === 'string' && dbPath.trim() !== '') {
      this.mainStore = new CashbookStore({ dbPath })
      this.dbPath = dbPath
    } else {
      throw new CashbookError('INVALID_DB_PATH', 'LedgerManager 需要 dbPath 或已打开的 store')
    }
    this.extraStores = new Map()
    this.closed = false
    const existing = this.mainStore.db.prepare('SELECT id FROM ledgers WHERE id = ?').get(DEFAULT_LEDGER_ID)
    if (!existing) {
      this.mainStore.db.prepare('INSERT INTO ledgers (id, name, file_name, created_at) VALUES (?, ?, ?, ?)')
        .run(DEFAULT_LEDGER_ID, '默认账本', '', new Date().toISOString())
    }
  }

  #ensureOpen() {
    if (this.closed) {
      throw new CashbookError('LEDGER_CLOSED', '账本管理器已关闭（ledger manager closed）')
    }
  }

  /** 当前激活账本 id（未设置时为 default）。 */
  activeId() {
    this.#ensureOpen()
    return this.mainStore.getMeta('active_ledger') || DEFAULT_LEDGER_ID
  }

  /** 列出全部账本（含 active 标记）。 */
  listLedgers() {
    this.#ensureOpen()
    const active = this.activeId()
    return this.mainStore.db.prepare('SELECT id, name, file_name, created_at FROM ledgers ORDER BY created_at ASC, id ASC').all()
      .map((r) => ({
        id: r.id,
        name: r.name,
        file_name: r.file_name || '',
        created_at: r.created_at,
        active: r.id === active,
      }))
  }

  #ledgerPath(row) {
    if (this.dbPath === ':memory:') return ':memory:'
    if (!row.file_name) throw new CashbookError('LEDGER_CORRUPTED', `账本"${row.name}"缺少文件名记录`)
    return path.join(path.dirname(this.dbPath), row.file_name)
  }

  /** 当前激活账本对应的 CashbookStore（懒加载并缓存）。 */
  current() {
    this.#ensureOpen()
    const id = this.activeId()
    if (id === DEFAULT_LEDGER_ID) return this.mainStore
    if (this.extraStores.has(id)) return this.extraStores.get(id)
    const row = this.mainStore.db.prepare('SELECT * FROM ledgers WHERE id = ?').get(id)
    if (!row) {
      // 激活记录指向不存在的账本：回退默认账本，避免插件整体不可用
      this.mainStore.setMeta('active_ledger', DEFAULT_LEDGER_ID)
      return this.mainStore
    }
    const store = new CashbookStore({ dbPath: this.#ledgerPath(row) })
    this.extraStores.set(id, store)
    return store
  }

  /** 新建一个独立账本（不切换当前账本）。 */
  createLedger({ name } = {}) {
    this.#ensureOpen()
    if (typeof name !== 'string' || name.trim() === '') {
      throw new CashbookError('INVALID_PARAM', '账本名称 name 不能为空')
    }
    const text = name.trim()
    if (text.length > 40) throw new CashbookError('INVALID_PARAM', `账本名称过长（最多 40 字），当前 ${text.length} 字`)
    const dup = this.mainStore.db.prepare('SELECT id FROM ledgers WHERE name = ?').get(text)
    if (dup) throw new CashbookError('LEDGER_EXISTS', `账本"${text}"已存在`)
    const id = `l${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const fileName = this.dbPath === ':memory:' ? '' : `cashbook-ledger-${id}.sqlite`
    const now = new Date().toISOString()
    this.mainStore.db.prepare('INSERT INTO ledgers (id, name, file_name, created_at) VALUES (?, ?, ?, ?)')
      .run(id, text, fileName, now)
    // 立即初始化新账本库（建表/内置分类），保证文件马上存在且可被 use
    const store = new CashbookStore({ dbPath: this.#ledgerPath({ name: text, file_name: fileName }) })
    this.extraStores.set(id, store)
    return { id, name: text, file_name: fileName, created_at: now, active: false }
  }

  /** 切换当前激活账本（按名称或 id）。 */
  useLedger({ name } = {}) {
    this.#ensureOpen()
    if (typeof name !== 'string' || name.trim() === '') {
      throw new CashbookError('INVALID_PARAM', '账本名称 name 不能为空')
    }
    const text = name.trim()
    const row = this.mainStore.db.prepare('SELECT * FROM ledgers WHERE id = ? OR name = ? LIMIT 1').get(text, text)
    if (!row) {
      const names = this.listLedgers().map((l) => l.name).join('、')
      throw new CashbookError('LEDGER_NOT_FOUND', `找不到账本"${text}"。当前已有账本：${names}`)
    }
    this.mainStore.setMeta('active_ledger', row.id)
    this.current() // 立即加载，确保账本可打开
    return this.listLedgers().find((l) => l.id === row.id)
  }

  /** 关闭所有账本连接（幂等）。 */
  close() {
    if (this.closed) return
    for (const s of this.extraStores.values()) {
      try { s.close() } catch { /* 忽略单个关闭错误，继续关闭其余连接 */ }
    }
    this.extraStores.clear()
    try { this.mainStore.close() } catch { /* 同上 */ }
    this.closed = true
  }
}
