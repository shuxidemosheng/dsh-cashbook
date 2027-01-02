/**
 * client.js —— 肥鱼钱包的浏览器端（Web 端）界面模块
 *
 * 【为什么这个文件没有用 import/export，也不用 npm 前端打包器？】
 * DSH Web 客户端有一套自己的模块加载器：页面上的全局 `window.__ModuleLoader__.load({ id, factory })`
 * 会注册一个 CommonJS 风格的模块工厂函数，浏览器端插件系统会调用这个 factory(require)，
 * 并读取返回的 module.exports（要求导出 name、inject、apply(ctx)，和宿主端插件约定一样）。
 * 我们只用 require("react")（React 由宿主内置提供），组件全部用 React.createElement 手写，
 * 因此【不需要 JSX 编译、不需要 Vite/tsdown、也不需要 pnpm 的构建授权】。
 *
 * 【界面包含两部分】
 * 1. 左侧栏入口：注册到 `sidebar.panellist` 插槽（id 为 PANEL_ID，label 固定为中文“肥鱼钱包”，图标用 currentColor 自动适配深浅主题）。
 * 2. 主区域看板页：注册到 `main` 插槽（key 同为 PANEL_ID）。点击左侧栏那一行时，宿主自动激活 main 面板并渲染这个组件。
 */

window.__ModuleLoader__.load({
  id: 'dsh-cashbook',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    // 简写别名：h(标签名或组件, 属性对象, ...子元素)
    const h = React.createElement

    const PANEL_ID = 'dsh-cashbook'
    const API_PATH = 'dsh-cashbook/api/overview'
    const IMPORT_PREVIEW_PATH = 'dsh-cashbook/api/import/preview'
    const IMPORT_COMMIT_PATH = 'dsh-cashbook/api/import/commit'
    const IMPORT_ROLLBACK_PATH = 'dsh-cashbook/api/import/rollback'
    const IMPORT_SOURCE_LABEL = { wechat: '微信账单', alipay: '支付宝账单', generic: '通用 CSV' }
    const IMPORT_STATUS_LABEL = { staged: '待确认', committed: '已导入', rolled_back: '已撤销' }

    /** 把整数分格式化成元字符串（纯整数运算，不在浏览器里用浮点乘除算钱）。 */
    function fmtCents(cents) {
      if (typeof cents !== 'number' || !Number.isFinite(cents)) return '0.00'
      const c = Math.trunc(cents)
      const sign = c < 0 ? '-' : ''
      const abs = Math.abs(c)
      return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`
    }

    /** 带人民币符号的正负数展示：负数输出 -¥xx.xx，正数输出 ¥xx.xx。 */
    function fmtYuan(cents) {
      if (typeof cents !== 'number') return '¥0.00'
      return cents < 0 ? `-¥${fmtCents(-cents)}` : `¥${fmtCents(cents)}`
    }

    /** 计算接口 URL：基于 document.baseURI 解析，兼容反向代理子路径部署（与 dshmarket 的写法一致）。 */
    function apiUrl(path) {
      if (typeof document === 'undefined') return `/${path}`
      const u = new URL(path, document.baseURI)
      return `${u.pathname}${u.search}`
    }

    /** 月份加减：'2027-01' + 1 → '2027-02'（纯 UTC 计算，避免本地时区跨月误差）。 */
    function shiftMonth(ym, delta) {
      const y = Number(ym.slice(0, 4))
      const m = Number(ym.slice(5, 7)) - 1 + delta
      const d = new Date(Date.UTC(y, m, 1))
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
    }

    // 通用样式片段（用中性半透明灰做背景与边框 + opacity 弱化次要文字，深浅色主题都能看清）
    const S = {
      page: {
        padding: '28px 32px 40px',
        maxWidth: '1080px',
        margin: '0 auto',
        color: 'var(--dsw-alias-label-primary, inherit)',
        fontFamily: 'inherit',
        fontSize: '14px',
        lineHeight: 1.55,
      },
      header: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '16px',
        marginBottom: '20px',
        flexWrap: 'wrap',
      },
      titleWrap: { display: 'flex', alignItems: 'center', gap: '12px' },
      h1: { fontSize: '22px', fontWeight: 650, margin: 0 },
      muted: { opacity: 0.68, fontSize: '13px' },
      button: {
        padding: '7px 14px',
        borderRadius: '8px',
        border: '1px solid rgba(128,128,128,0.28)',
        background: 'rgba(128,128,128,0.08)',
        color: 'inherit',
        cursor: 'pointer',
        fontSize: '13px',
      },
      grid3: {
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
        gap: '14px',
        marginBottom: '20px',
      },
      card: {
        background: 'rgba(128,128,128,0.07)',
        border: '1px solid rgba(128,128,128,0.16)',
        borderRadius: '12px',
        padding: '16px 18px',
      },
      cardLabel: { fontSize: '13px', opacity: 0.72, marginBottom: '6px' },
      bigNum: { fontSize: '24px', fontWeight: 680, letterSpacing: '-0.01em' },
      sectionTitle: { fontSize: '15px', fontWeight: 620, margin: '24px 0 12px' },
      accountGrid: {
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))',
        gap: '12px',
      },
      badge: {
        display: 'inline-block',
        padding: '1px 8px',
        borderRadius: '999px',
        fontSize: '12px',
        fontWeight: 500,
        background: 'rgba(77,107,254,0.14)',
        color: '#4D6BFE',
        marginLeft: '8px',
        verticalAlign: 'middle',
      },
      row: {
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        gap: '12px',
        padding: '10px 2px',
        borderBottom: '1px solid rgba(128,128,128,0.12)',
      },
      progressTrack: {
        height: '8px',
        borderRadius: '999px',
        background: 'rgba(128,128,128,0.18)',
        overflow: 'hidden',
        margin: '8px 0 6px',
      },
      empty: {
        padding: '20px 4px',
        opacity: 0.65,
        fontSize: '13px',
      },
    }

    const TYPE_LABEL = { cash: '现金/零钱', bank: '储蓄卡', credit: '信用账户', other: '其他' }
    const KIND_LABEL = { expense: '支出', income: '收入', transfer: '转账' }

    /**
     * 品牌标志组件（与包根 icon.svg 完全一致的“三卡叠层 ¥”图案，全矢量、透明底）。
     * 用 React.useId() 生成唯一渐变 id：当页面上同时渲染多个图标时，避免 SVG <linearGradient> 的 id 重名冲突。
     */
    function CashbookMark(props) {
      const size = typeof props?.size === 'number' ? props.size : 20
      const gid = React.useId()
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 128 128', 'aria-hidden': 'true', style: { display: 'block', flexShrink: 0 } },
        h(
          'defs',
          null,
          h('linearGradient', { id: gid, x1: '0', y1: '0', x2: '1', y2: '1' },
            h('stop', { offset: '0', stopColor: '#4A86FF' }),
            h('stop', { offset: '1', stopColor: '#1E4FE0' })),
        ),
        // 后方两张错位叠放的浅色卡片
        h('rect', { x: 22, y: 14, width: 86, height: 62, rx: 15, transform: 'rotate(-9 65 45)', fill: '#8FBCFF' }),
        h('rect', { x: 22, y: 28, width: 86, height: 64, rx: 15, transform: 'rotate(4 65 60)', fill: '#5A93FF' }),
        // 最前方的深蓝银行卡主体 + 磁条 + 白色 ¥
        h('rect', { x: 14, y: 50, width: 100, height: 66, rx: 18, fill: `url(#${gid})` }),
        h('rect', { x: 14, y: 64, width: 100, height: 7, fill: '#173FB5', opacity: 0.55 }),
        h('path', {
          d: 'M 51 79 L 62 91 L 73 79 M 62 91 L 62 108 M 54 95 L 70 95 M 54 101 L 70 101',
          stroke: '#FFFFFF', strokeWidth: 5.5, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none',
        }),
      )
    }

    /** 侧边栏全彩小图标：接收宿主传入的 { size, active }（20px 左右），直接展示品牌全彩图案。 */
    function SidebarIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 20
      return h(CashbookMark, { size })
    }

    /**
     * 主区域「肥鱼钱包」只读看板组件。
     * 数据全部来自本插件宿主的 /dsh-cashbook/api/overview（宿主已强制会话鉴权），
     * 前端只负责展示，不在浏览器里做任何写库请求，也不把流水发给模型。
     */
    function OverviewPanel() {
      const [state, setState] = React.useState({ loading: true, error: '', data: null })
      // 当前查看的月份（'' 表示跟随本月；切换后向接口传 ?month=YYYY-MM）
      const [viewMonth, setViewMonth] = React.useState('')

      const load = React.useCallback(() => {
        setState((prev) => ({ ...prev, loading: true, error: '' }))
        let cancelled = false
        const qs = viewMonth ? `?month=${encodeURIComponent(viewMonth)}&months=6` : '?months=6'
        fetch(apiUrl(API_PATH) + qs, { method: 'GET', credentials: 'same-origin', cache: 'no-store' })
          .then(async (res) => {
            if (!res.ok) {
              const msg = res.status === 401 || res.status === 403
                ? '需要 DSH 登录授权（HTTP ' + res.status + '）。请通过启动时打印的带凭据网址打开页面。'
                : '读取账本失败（HTTP ' + res.status + '）'
              throw new Error(msg)
            }
            return res.json()
          })
          .then((data) => {
            if (!cancelled) setState({ loading: false, error: '', data })
          })
          .catch((err) => {
            if (!cancelled) setState({ loading: false, error: String(err?.message || err), data: null })
          })
        return () => { cancelled = true }
      }, [viewMonth])

      React.useEffect(() => load(), [load])

      const data = state.data
      const summary = data?.summary
      const accounts = data?.accounts || []
      const budgets = summary?.budgets || []

      // ---------- 账单导入（v0.4.0） ----------
      // 阶段：idle 未开始 → uploading 上传解析中 → preview 展示预览与映射 → committing 提交中 → done 完成；error 出错。
      // 上传接口与提交接口都要求自定义头 x-cashbook-request: 1（防跨站伪造）+ 宿主会话鉴权。
      const [imp, setImp] = React.useState({
        phase: 'idle',
        error: '',
        fileName: '',
        preview: null,
        accountMap: {},
        defaultAccount: '',
        includePossibleDuplicates: false,
        result: null,
      })
      const fileInputRef = React.useRef(null)

      const onPickFile = async (event) => {
        const file = event.target.files && event.target.files[0]
        event.target.value = '' // 允许再次选择同一个文件
        if (!file) return
        setImp({
          phase: 'uploading', error: '', fileName: file.name,
          preview: null, accountMap: {}, defaultAccount: '', includePossibleDuplicates: false, result: null,
        })
        try {
          const buf = await file.arrayBuffer()
          const res = await fetch(apiUrl(IMPORT_PREVIEW_PATH), {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: {
              'content-type': 'application/octet-stream',
              'x-cashbook-request': '1',
              'x-cashbook-filename': encodeURIComponent(file.name),
            },
            body: buf,
          })
          const body = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(body.error || `上传失败（HTTP ${res.status}）`)
          setImp((prev) => ({ ...prev, phase: 'preview', preview: body }))
        } catch (err) {
          setImp((prev) => ({ ...prev, phase: 'error', error: String(err?.message || err) }))
        }
      }

      const commitImport = async () => {
        const p = imp.preview
        if (!p) return
        setImp((prev) => ({ ...prev, phase: 'committing', error: '' }))
        try {
          const res = await fetch(apiUrl(IMPORT_COMMIT_PATH), {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { 'content-type': 'application/json', 'x-cashbook-request': '1' },
            body: JSON.stringify({
              batchId: p.batch_id,
              accountMap: imp.accountMap,
              defaultAccount: imp.defaultAccount || undefined,
              includePossibleDuplicates: imp.includePossibleDuplicates,
            }),
          })
          const body = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(body.error || `导入失败（HTTP ${res.status}）`)
          setImp((prev) => ({ ...prev, phase: 'done', result: body, preview: null }))
          load() // 导入成功后刷新整个看板
        } catch (err) {
          setImp((prev) => ({ ...prev, phase: 'preview', error: String(err?.message || err) }))
        }
      }

      const rollbackBatch = async (batch) => {
        const msg = `确定撤销批次「${batch.file_name}」吗？该批次导入的 ${batch.imported_count} 笔交易将被整批作废（可逐笔恢复）。`
        if (!window.confirm(msg)) return
        try {
          const res = await fetch(apiUrl(IMPORT_ROLLBACK_PATH), {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { 'content-type': 'application/json', 'x-cashbook-request': '1' },
            body: JSON.stringify({ batchId: batch.id, reason: `看板撤销导入批次：${batch.file_name}` }),
          })
          const body = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(body.error || `撤销失败（HTTP ${res.status}）`)
          load()
        } catch (err) {
          setState((prev) => ({ ...prev, error: String(err?.message || err) }))
        }
      }

      // 每种支付方式是否都已映射（或设置了默认账户）；未满足前不允许提交。
      const unmappedMethods = imp.preview
        ? imp.preview.payment_methods.filter((pm) => pm.new_count > 0 && !imp.accountMap[pm.payment_method])
        : []
      // 没有任何可导入的新交易时也不允许提交（否则会生成一个 0 笔的已导入批次）。
      const canCommit = Boolean(imp.preview) && imp.preview.new_count > 0 && (unmappedMethods.length === 0 || imp.defaultAccount !== '')
      const selectStyle = {
        padding: '6px 8px',
        borderRadius: '8px',
        border: '1px solid rgba(128,128,128,0.28)',
        background: 'rgba(128,128,128,0.08)',
        color: 'inherit',
        fontSize: '13px',
      }

      return h(
        'div',
        { style: S.page, 'data-cashbook-panel': 'true' },
        // 顶部标题与刷新按钮
        h(
          'div',
          { style: S.header },
          h(
            'div',
            { style: S.titleWrap },
            h('div', {
              style: { width: 44, height: 44, borderRadius: 12, flexShrink: 0, background: 'rgba(128,128,128,0.14)', display: 'flex', alignItems: 'center', justifyContent: 'center' },
            },
              h(CashbookMark, { size: 34 }),
            ),
            h(
              'div',
              null,
              h('h1', { style: S.h1 }, '肥鱼钱包'),
              h('div', { style: S.muted }, data ? `账本概览 · ${data.month}${(data.closed_months || []).some((m) => m.month === data.month) ? '（本月已结账）' : ''} · 只读视图（更新交易请直接对话记账并确认）` : '本地账本只读看板'),
            ),
          ),
          h('input', {
            ref: fileInputRef,
            type: 'file',
            accept: '.csv,.xlsx',
            style: { display: 'none' },
            onChange: onPickFile,
          }),
          h(
            'div',
            { style: { display: 'flex', gap: '10px', flexWrap: 'wrap' } },
            h('button', {
              type: 'button',
              style: S.button,
              onClick: () => fileInputRef.current && fileInputRef.current.click(),
              disabled: imp.phase === 'uploading' || imp.phase === 'committing',
            }, imp.phase === 'uploading' ? '解析中…' : '导入账单'),
            h('button', { type: 'button', style: S.button, onClick: () => load(), disabled: state.loading }, state.loading ? '刷新中…' : '刷新数据'),
          ),
        ),

        // 错误与空状态提示
        state.error ? h('div', { style: { ...S.card, marginBottom: 18, borderColor: 'rgba(239,68,68,0.4)' } }, state.error) : null,
        !state.loading && !state.error && accounts.length === 0
          ? h('div', { style: { ...S.card, marginBottom: 18 } },
              h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '账本还是空的'),
              h('div', { style: S.muted }, '回到会话对助手说：“帮我建一个微信零钱账户（初始 500 元）和一张招行信用卡（额度 2 万，账单日 5 号、还款日 23 号）”，创建后点击右上角“刷新数据”即可在这里看到。'))
          : null,

        // ---------- 账单导入面板（上传 / 预览 / 提交 / 结果） ----------
        imp.phase !== 'idle'
          ? h(
              'div',
              { style: { ...S.card, marginBottom: 18 } },
              // 上传中
              imp.phase === 'uploading'
                ? h('div', { style: S.muted }, `正在解析「${imp.fileName}」…`)
                : null,
              // 解析出错
              imp.phase === 'error'
                ? h('div', null,
                    h('div', { style: { color: '#ef4444', fontWeight: 600, marginBottom: 6 } }, '解析账单失败'),
                    h('div', { style: S.muted }, imp.error),
                    h('div', { style: { marginTop: 10 } },
                      h('button', { type: 'button', style: S.button, onClick: () => fileInputRef.current && fileInputRef.current.click() }, '重新选择文件'),
                      h('button', { type: 'button', style: { ...S.button, marginLeft: 8 }, onClick: () => setImp({ phase: 'idle', error: '', fileName: '', preview: null, accountMap: {}, defaultAccount: '', includePossibleDuplicates: false, result: null }) }, '关闭')))
                : null,
              // 预览与映射确认
              imp.phase === 'preview' && imp.preview
                ? h('div', null,
                    h('div', { style: { fontWeight: 600, marginBottom: 8 } },
                      `已解析「${imp.preview.file_name}」`,
                      h('span', { style: S.badge }, IMPORT_SOURCE_LABEL[imp.preview.source] || imp.preview.source),
                      h('span', { style: S.muted }, ` · ${imp.preview.format.toUpperCase()} · ${imp.preview.date_min} ~ ${imp.preview.date_max}`)),
                    h('div', { style: S.muted, marginBottom: 10 },
                      `可导入 ${imp.preview.new_count} 笔；单号重复 ${imp.preview.duplicate_count} 笔、疑似重复 ${imp.preview.possible_duplicate_count} 笔（默认跳过）；解析跳过 ${imp.preview.skipped_count} 笔。收入 ¥${fmtCents(imp.preview.income_cents)}、支出 ¥${fmtCents(imp.preview.expense_cents)}（可导入部分合计）。`),
                    // 支付方式 → 账户映射
                    imp.preview.payment_methods.length > 0
                      ? h('div', { style: { marginBottom: 12 } },
                          h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '支付方式 → 账户映射'),
                          imp.preview.payment_methods
                            .filter((pm) => pm.new_count > 0)
                            .map((pm) =>
                              h('div', { key: pm.payment_method, style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '6px 0' } },
                                h('span', { style: { flex: 1 } }, `${pm.payment_method}（${pm.new_count} 笔）`),
                                h('select', {
                                  style: selectStyle,
                                  value: imp.accountMap[pm.payment_method] || '',
                                  onChange: (e) => setImp((prev) => ({ ...prev, accountMap: { ...prev.accountMap, [pm.payment_method]: e.target.value } })),
                                },
                                  h('option', { value: '' }, '选择账户…'),
                                  accounts.map((acc) => h('option', { key: acc.id, value: acc.name }, acc.name)))),
                            ))
                      : null,
                    // 默认账户与疑似重复开关
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 10 } },
                      h('span', { style: S.muted }, '未映射支付方式落到：'),
                      h('select', {
                        style: selectStyle,
                        value: imp.defaultAccount,
                        onChange: (e) => setImp((prev) => ({ ...prev, defaultAccount: e.target.value })),
                      },
                        h('option', { value: '' }, '不设置（有未映射时将无法提交）'),
                        accounts.map((acc) => h('option', { key: acc.id, value: acc.name }, acc.name))),
                      h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
                        h('input', {
                          type: 'checkbox',
                          checked: imp.includePossibleDuplicates,
                          onChange: (e) => setImp((prev) => ({ ...prev, includePossibleDuplicates: e.target.checked })),
                        }),
                        h('span', { style: S.muted }, `包含 ${imp.preview.possible_duplicate_count} 笔疑似重复`))),
                    // 初步分类与样例
                    imp.preview.categories.length > 0
                      ? h('div', { style: S.muted, marginBottom: 8 },
                          `初步分类：${imp.preview.categories.slice(0, 10).map((c) => `${c.category} ${c.count}`).join('、')}${imp.preview.categories.length > 10 ? ' 等' : ''}`)
                      : null,
                    imp.preview.sample.length > 0
                      ? h('div', { style: S.muted, marginBottom: 10 },
                          `样例：${imp.preview.sample.map((s) => `${s.occurred_on} ${KIND_LABEL[s.kind] || s.kind} ¥${s.amount_yuan} ${s.merchant || ''}`).join('；')}`)
                      : null,
                    imp.preview.skipped_summary.length > 0
                      ? h('div', { style: S.muted, marginBottom: 10 },
                          `跳过：${imp.preview.skipped_summary.map((s) => `${s.label} ${s.count}`).join('；')}`)
                      : null,
                    Array.isArray(imp.preview.candidate_matches) && imp.preview.candidate_matches.length > 0
                      ? h('div', { style: { ...S.card, marginBottom: 10, padding: '10px 12px' } },
                          h('div', { style: { fontWeight: 600, marginBottom: 4 } }, `待确认匹配（${imp.preview.candidate_matches.length} 笔疑似重复，默认跳过）`),
                          imp.preview.candidate_matches.map((m) =>
                            h('div', { key: m.row_no, style: S.muted },
                              `第 ${m.row_no} 行 ${m.occurred_on} ${KIND_LABEL[m.kind] || m.kind} ¥${m.amount_yuan} ${m.merchant} ↔ 已有交易 ${m.candidates[0] ? `${m.candidates[0].transaction_id.slice(0, 8)}…（${m.candidates[0].occurred_on} ¥${m.candidates[0].amount_yuan} ${m.candidates[0].merchant}，${m.candidates[0].reason}）` : '无'}`)),
                          h('div', { style: { ...S.muted, marginTop: 4 } }, '如需关联到已有交易，请在对话中让助手用 link_matches 提交；勾选“包含疑似重复”则作为新交易导入。'))
                      : null,
                    imp.error ? h('div', { style: { color: '#ef4444', marginBottom: 10 } }, imp.error) : null,
                    h('div', { style: { display: 'flex', gap: 10 } },
                      h('button', {
                        type: 'button',
                        style: { ...S.button, fontWeight: 650 },
                        onClick: commitImport,
                        disabled: imp.phase === 'committing' || !canCommit,
                      }, imp.phase === 'committing' ? '导入中…' : '确认导入'),
                      !canCommit && imp.preview.new_count > 0
                        ? h('span', { style: { ...S.muted, alignSelf: 'center' } }, '请先为每种支付方式选择账户，或设置默认账户')
                        : (!canCommit && imp.preview.new_count === 0
                          ? h('span', { style: { ...S.muted, alignSelf: 'center' } }, '没有可导入的新交易，可取消本次导入')
                          : null),
                      h('button', {
                        type: 'button',
                        style: S.button,
                        onClick: () => setImp({ phase: 'idle', error: '', fileName: '', preview: null, accountMap: {}, defaultAccount: '', includePossibleDuplicates: false, result: null }),
                        disabled: imp.phase === 'committing',
                      }, '取消')))
                : null,
              // 导入完成
              imp.phase === 'done' && imp.result
                ? h('div', null,
                    h('div', { style: { fontWeight: 600, marginBottom: 6 } }, `已导入 ${imp.result.imported_count} 笔交易`),
                    h('div', { style: S.muted, marginBottom: 10 }, `批次 ${imp.result.batch_id.slice(0, 8)}… · 来源 ${IMPORT_SOURCE_LABEL[imp.result.source] || imp.result.source} · 如需撤销，可在下方“导入记录”里操作。`),
                    h('button', { type: 'button', style: S.button, onClick: () => setImp({ phase: 'idle', error: '', fileName: '', preview: null, accountMap: {}, defaultAccount: '', includePossibleDuplicates: false, result: null }) }, '关闭'))
                : null,
            )
          : null,

        // 今日提醒摘要（来自 /overview 的 digest）
        data && data.digest && Array.isArray(data.digest.reminders) && data.digest.reminders.length > 0
          ? h('div', { style: { ...S.card, marginBottom: 18 } },
              h('div', { style: { fontWeight: 600, marginBottom: 6 } }, `今日提醒（${data.digest.date}）`),
              data.digest.reminders.map((r, i) => h('div', { key: i, style: S.muted }, `· ${r}`)))
          : null,

        // 三张汇总卡片
        summary
          ? h(
              'div',
              { style: S.grid3 },
              h('div', { style: S.card },
                h('div', { style: S.cardLabel }, `${data.month} 支出（不含转账还款）`),
                h('div', { style: { ...S.bigNum, color: '#ef4444' } }, `¥${fmtCents(summary.expense_cents)}`),
                h('div', { style: S.muted }, `共 ${summary.expense_count} 笔支出`)),
              h('div', { style: S.card },
                h('div', { style: S.cardLabel }, `${data.month} 收入`),
                h('div', { style: { ...S.bigNum, color: '#22c55e' } }, `¥${fmtCents(summary.income_cents)}`),
                h('div', { style: S.muted }, `共 ${summary.income_count} 笔收入`)),
              h('div', { style: S.card },
                h('div', { style: S.cardLabel }, '本月净结余'),
                h('div', { style: S.bigNum }, fmtYuan(summary.net_cents)),
                h('div', { style: S.muted },
                  summary.adjustment_cents
                    ? `收入减去支出（另有余额校准净影响 ${fmtYuan(summary.adjustment_cents)}，不计入收支）`
                    : '收入减去支出')),
            )
          : null,

        // 预算执行进度条
        budgets.length > 0
          ? h(
              'div',
              null,
              h('h2', { style: S.sectionTitle }, '预算执行'),
              h(
                'div',
                { style: S.card },
                budgets.map((b) => {
                  const pct = Math.max(0, Math.min(100, b.used_percent || 0))
                  const barColor = b.over_budget ? '#ef4444' : (b.alert_level === 'warning' ? '#f59e0b' : '#5B7CFF')
                  const periodZh = b.period === 'yearly' ? '年度' : '月度'
                  const name = b.category === '*' ? '全部支出总预算' : `${b.category}预算`
                  const scope = b.account ? ` · 仅 ${b.account}` : ''
                  return h(
                    'div',
                    { key: `${b.category}-${b.period}-${b.account || ''}`, style: { marginBottom: 12 } },
                    h(
                      'div',
                      { style: { display: 'flex', justifyContent: 'space-between', fontSize: '13px', gap: 8, flexWrap: 'wrap' } },
                      h('span', null,
                        `${periodZh}${name}${scope}${b.rollover ? '（结转）' : ''}`,
                        b.alert_level === 'exceeded'
                          ? h('span', { style: { ...S.badge, background: 'rgba(239,68,68,0.14)', color: '#ef4444' } }, '超支')
                          : (b.alert_level === 'warning'
                            ? h('span', { style: { ...S.badge, background: 'rgba(245,158,11,0.16)', color: '#d97706' } }, '≥80%')
                            : null)),
                      h('span', { style: b.over_budget ? { color: '#ef4444' } : {} },
                        `已用 ¥${fmtCents(b.spent_cents)} / ¥${fmtCents(b.effective_budget_cents ?? b.budget_cents)}（${b.used_percent}%）`),
                    ),
                    h('div', { style: S.progressTrack },
                      h('div', { style: { width: `${pct}%`, height: '100%', background: barColor, borderRadius: 999 } })),
                  )
                }),
              ),
            )
          : null,

        // 信用卡账期（当前账单周期）
        data && Array.isArray(data.statements) && data.statements.length > 0
          ? h(
              'div',
              null,
              h('h2', { style: S.sectionTitle }, '信用卡账期'),
              h(
                'div',
                { style: S.card },
                data.statements.map((st) =>
                  h('div', { key: st.account, style: S.row },
                    h('div', null,
                      h('div', { style: { fontWeight: 550 } }, `${st.account} · ${st.statement_month} 账单`),
                      h('div', { style: S.muted },
                        `账期 ${st.period_start} ~ ${st.period_end} · 还款日 ${st.due_date} · 本期消费 ¥${fmtCents(st.purchases_cents)} · 已还 ¥${fmtCents(st.payments_cents)}`)),
                    h('div', { style: { fontWeight: 650, textAlign: 'right' } },
                      h('div', { style: st.statement_due_cents > 0 ? { color: '#ef4444' } : {} }, `本期应还 ¥${fmtCents(st.statement_due_cents)}`),
                      h('div', { style: S.muted }, `当前欠款 ¥${fmtCents(st.current_debt_cents)}`)))),
              ),
            )
          : null,

        // 应收应付（未结清）
        data && data.ious && Array.isArray(data.ious.items) && data.ious.items.length > 0
          ? h(
              'div',
              null,
              h('h2', { style: S.sectionTitle }, '应收应付（未结清）'),
              h(
                'div',
                { style: S.card },
                h('div', { style: { ...S.muted, marginBottom: 8 } },
                  `应收合计 ¥${fmtCents(data.ious.summary.receivable_remaining_cents)} · 应付合计 ¥${fmtCents(data.ious.summary.payable_remaining_cents)}`),
                data.ious.items.map((it) =>
                  h('div', { key: it.id, style: S.row },
                    h('div', null,
                      h('div', { style: { fontWeight: 550 } },
                        `${it.kind === 'receivable' ? '应收' : '应付'} · ${it.title}${it.counterparty ? `（${it.counterparty}）` : ''}`),
                      h('div', { style: S.muted },
                        `${it.occurred_on}${it.due_on ? ` · 到期 ${it.due_on}` : ''} · 已结 ¥${fmtCents(it.settled_cents)} / ¥${fmtCents(it.amount_cents)}`)),
                    h('div', { style: { fontWeight: 650, color: it.kind === 'receivable' ? '#22c55e' : '#ef4444' } }, `剩余 ¥${fmtCents(it.remaining_cents)}`)),
                ),
              ),
            )
          : null,

        // 月份切换条
        data
          ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 16 } },
              h('button', { type: 'button', style: S.button, onClick: () => setViewMonth(shiftMonth(data.month, -1)) }, '← 上月'),
              h('span', { style: { fontWeight: 600, minWidth: 80, textAlign: 'center' } }, data.month),
              h('button', { type: 'button', style: S.button, onClick: () => setViewMonth(shiftMonth(data.month, 1)) }, '下月 →'),
              viewMonth && viewMonth !== data.current_month
                ? h('button', { type: 'button', style: S.button, onClick: () => setViewMonth('') }, '回到本月')
                : null,
              h('span', { style: S.muted }, `当前月 ${data.current_month} · 趋势/净资产展示截至 ${data.month} 的近 6 个月`))
          : null,

        // 现金流预测（未来 30 天）
        data && data.forecast
          ? h('div', { style: { ...S.card, marginBottom: 18 } },
              h('div', { style: { fontWeight: 600, marginBottom: 6 } }, `现金流预测（未来 ${data.forecast.days} 天，仅非信用账户）`),
              h('div', { style: S.muted },
                `起始 ¥${fmtCents(data.forecast.starting_liquid_cents)} → 期末 ¥${fmtCents(data.forecast.ending_balance_cents)} · 期间最低 ¥${fmtCents(data.forecast.lowest_balance_cents)}（${data.forecast.lowest_date}）`),
              data.forecast.lowest_balance_cents < 0
                ? h('div', { style: { color: '#ef4444', fontWeight: 600, marginTop: 4 } }, '预测期内余额会变成负数，可能出现资金缺口')
                : null,
              data.forecast.next_income_date
                ? h('div', { style: S.muted }, `下次收入到账 ${data.forecast.next_income_date}，到账前最低 ¥${fmtCents(data.forecast.lowest_before_next_income_cents)}${data.forecast.lowest_before_next_income_date ? `（${data.forecast.lowest_before_next_income_date}）` : ''}`)
                : null,
              data.forecast.events.length > 0
                ? h('div', { style: { ...S.muted, marginTop: 6 } },
                    data.forecast.events.slice(0, 6).map((e, i) =>
                      h('div', { key: i }, `${e.date} ${e.direction === 'in' ? '流入' : '流出'} ¥${fmtCents(e.amount_cents)} · ${e.title}${e.account ? `（${e.account}）` : ''}`)))
                : null)
          : null,

        // 收支趋势（最近 6 个月柱状图）
        data && Array.isArray(data.trend) && data.trend.length > 0
          ? h('div', null,
              h('h2', { style: S.sectionTitle }, '收支趋势（近 6 个月）'),
              h('div', { style: S.card },
                (() => {
                  const maxVal = Math.max(1, ...data.trend.map((m) => Math.max(m.income_cents, m.expense_cents)))
                  return h('div', { style: { display: 'flex', alignItems: 'flex-end', gap: 14, height: 150, paddingTop: 8 } },
                    data.trend.map((m) =>
                      h('div', { key: m.month, style: { flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 } },
                        h('div', { style: { display: 'flex', alignItems: 'flex-end', gap: 4, height: 100 } },
                          h('div', { title: `收入 ¥${fmtCents(m.income_cents)}`, style: { width: 14, height: Math.max(2, Math.round((m.income_cents / maxVal) * 100)), background: '#22c55e', borderRadius: '3px 3px 0 0' } }),
                          h('div', { title: `支出 ¥${fmtCents(m.expense_cents)}`, style: { width: 14, height: Math.max(2, Math.round((m.expense_cents / maxVal) * 100)), background: '#ef4444', borderRadius: '3px 3px 0 0' } })),
                        h('div', { style: S.muted }, m.month.slice(5)),
                        h('div', { style: { fontSize: 11, opacity: 0.65 } }, `收${Math.round(m.income_cents / 100)} 支${Math.round(m.expense_cents / 100)}`))))
                })()))
          : null,

        // 分类占比与环比
        data && Array.isArray(data.categories) && data.categories.length > 0
          ? h('div', null,
              h('h2', { style: S.sectionTitle }, `${data.month} 分类占比与环比`),
              h('div', { style: S.card },
                data.categories.slice(0, 8).map((c) =>
                  h('div', { key: c.category, style: S.row },
                    h('div', null,
                      h('div', { style: { fontWeight: 550 } }, c.category),
                      h('div', { style: S.muted }, `${c.count} 笔 · 占比 ${c.share_percent}%`)),
                    h('div', { style: { textAlign: 'right' } },
                      h('div', { style: { fontWeight: 650 } }, `¥${fmtCents(c.expense_cents)}`),
                      c.has_previous
                        ? h('div', { style: { ...S.muted, color: c.change_cents > 0 ? '#ef4444' : c.change_cents < 0 ? '#22c55e' : undefined } },
                            `环比 ${c.change_percent > 0 ? '+' : ''}${c.change_percent}%`)
                        : h('div', { style: S.muted }, '上月无基数'))))))
          : null,

        // 净资产曲线
        data && Array.isArray(data.net_worth) && data.net_worth.length > 1
          ? h('div', null,
              h('h2', { style: S.sectionTitle }, '净资产曲线（近 6 个月末）'),
              h('div', { style: S.card },
                (() => {
                  const vals = data.net_worth.map((n) => n.net_worth_cents)
                  const min = Math.min(...vals)
                  const max = Math.max(...vals)
                  const span = Math.max(1, max - min)
                  const W = 600
                  const H = 110
                  const pad = 10
                  const pts = data.net_worth.map((n, i) => {
                    const x = pad + (i * (W - pad * 2)) / Math.max(1, data.net_worth.length - 1)
                    const y = H - pad - ((n.net_worth_cents - min) / span) * (H - pad * 2)
                    return `${Math.round(x)},${Math.round(y)}`
                  }).join(' ')
                  return h('div', null,
                    h('svg', { viewBox: `0 0 ${W} ${H}`, style: { width: '100%', height: 120, display: 'block' } },
                      h('polyline', { points: pts, fill: 'none', stroke: '#4D6BFE', strokeWidth: 3, strokeLinecap: 'round', strokeLinejoin: 'round' })),
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', marginTop: 4 } },
                      data.net_worth.map((n) => h('div', { key: n.month, style: { ...S.muted, fontSize: 11, textAlign: 'center' } },
                        h('div', null, n.month.slice(5)),
                        h('div', null, `¥${Math.round(n.net_worth_cents / 100)}`)))))
                })()))
          : null,

        // 商户 Top 5
        data && Array.isArray(data.top_merchants) && data.top_merchants.length > 0
          ? h('div', null,
              h('h2', { style: S.sectionTitle }, `${data.month} 商户消费 Top ${data.top_merchants.length}`),
              h('div', { style: S.card },
                data.top_merchants.map((m) =>
                  h('div', { key: m.merchant, style: S.row },
                    h('span', null, `${m.merchant}（${m.count} 笔）`),
                    h('span', { style: { fontWeight: 650 } }, `¥${fmtCents(m.expense_cents)}`)))))
          : null,

        // 定期记账规则（启用中）
        data && Array.isArray(data.recurring) && data.recurring.length > 0
          ? h(
              'div',
              null,
              h('h2', { style: S.sectionTitle }, '定期记账规则'),
              h(
                'div',
                { style: S.card },
                data.recurring.map((r) =>
                  h('div', { key: r.id, style: S.row },
                    h('div', null,
                      h('div', { style: { fontWeight: 550 } }, r.title),
                      h('div', { style: S.muted },
                        `每月 ${r.day_of_month} 号 · ${r.kind === 'transfer' ? `${r.from_account} → ${r.to_account}` : r.account}${r.category ? ` · ${r.category}` : ''}`)),
                    h('div', { style: { fontWeight: 650 } }, `¥${fmtCents(r.amount_cents)}`)),
                ),
              ),
            )
          : null,

        // 导入记录（最近 5 个批次，可撤销已导入批次）
        data && Array.isArray(data.import_batches) && data.import_batches.length > 0
          ? h(
              'div',
              null,
              h('h2', { style: S.sectionTitle }, '导入记录'),
              h(
                'div',
                { style: S.card },
                data.import_batches.map((b) =>
                  h('div', { key: b.id, style: S.row },
                    h('div', null,
                      h('div', { style: { fontWeight: 550 } },
                        `${b.file_name}`,
                        h('span', { style: S.badge }, IMPORT_STATUS_LABEL[b.status] || b.status),
                        h('span', { style: S.muted }, ` · ${IMPORT_SOURCE_LABEL[b.source] || b.source}`)),
                      h('div', { style: S.muted },
                        `导入 ${b.imported_count}/${b.total_rows} 笔 · ${b.date_min} ~ ${b.date_max} · 收 ¥${fmtCents(b.income_cents)} 支 ¥${fmtCents(b.expense_cents)}`)),
                    b.status === 'committed'
                      ? h('button', { type: 'button', style: { ...S.button, flexShrink: 0 }, onClick: () => rollbackBatch(b) }, '撤销')
                      : null,
                  ),
                ),
              ),
            )
          : null,

        // 账户列表
        h('h2', { style: S.sectionTitle }, `账户（${accounts.length}）`),
        accounts.length > 0
          ? h(
              'div',
              { style: S.accountGrid },
              accounts.map((acc) =>
                h(
                  'div',
                  { key: acc.id, style: S.card },
                  h('div', { style: { marginBottom: 6 } },
                    h('span', { style: { fontWeight: 600 } }, acc.name),
                    h('span', { style: S.badge }, TYPE_LABEL[acc.type] || acc.type)),
                  acc.type === 'credit'
                    ? h('div', { style: { ...S.bigNum, color: acc.balance_cents < 0 ? '#ef4444' : undefined } },
                        acc.balance_cents < 0 ? `欠款 ¥${fmtCents(-acc.balance_cents)}` : '当前无欠款')
                    : h('div', { style: S.bigNum }, `¥${fmtCents(acc.balance_cents)}`),
                  acc.credit_limit_yuan !== undefined
                    ? h('div', { style: S.muted }, `可用额度 ¥${fmtCents(acc.available_credit_cents)} / 总额度 ¥${fmtCents(acc.credit_limit_cents)}`)
                    : null,
                  acc.due_day !== undefined
                    ? h('div', { style: S.muted }, `${acc.billing_day ? `账单日 ${acc.billing_day} 号 · ` : ''}还款日 ${acc.due_day} 号`)
                    : null,
                ),
              ),
            )
          : null,

        // 未来 30 天账单提醒
        data
          ? h(
              'div',
              null,
              h('h2', { style: S.sectionTitle }, '未来 30 天账单与还款提醒'),
              h(
                'div',
                { style: S.card },
                data.bills.events.length === 0
                  ? h('div', { style: S.empty }, '未来 30 天内没有信用账户账单日或还款日（或未设置账单日/还款日）。')
                  : data.bills.events.map((e, idx) =>
                      h('div', { key: `${e.account}-${e.date}-${idx}`, style: S.row },
                        h('div', null,
                          h('span', { style: { fontWeight: 550 } }, `${e.date} `),
                          h('span', { style: S.badge }, e.label),
                          h('span', { style: S.muted }, e.days_left === 0 ? ' · 今天' : ` · ${e.days_left} 天后`)),
                        h('span', { style: e.debt_cents > 0 ? { color: '#ef4444', fontWeight: 600 } : {} },
                          `${e.account} 欠款 ¥${fmtCents(e.debt_cents)}`)),
                    ),
              ),
            )
          : null,

        // 最近 8 笔流水
        data
          ? h(
              'div',
              null,
              h('h2', { style: S.sectionTitle }, '最近交易（最多 8 笔）'),
              h(
                'div',
                { style: S.card },
                data.recent.length === 0
                  ? h('div', { style: S.empty }, '还没有交易记录。')
                  : data.recent.map((tx) =>
                      h('div', { key: tx.id, style: S.row },
                        h('div', null,
                          h('div', { style: { fontWeight: 550 } },
                            `${tx.category}${tx.merchant ? ' · ' + tx.merchant : ''}${Array.isArray(tx.tags) && tx.tags.length > 0 ? ' #' + tx.tags.join(' #') : ''}`),
                          h('div', { style: S.muted },
                            tx.kind === 'transfer'
                              ? `${tx.occurred_on} · ${tx.from_account} → ${tx.to_account}`
                              : `${tx.occurred_on} · ${tx.account}${Array.isArray(tx.splits) && tx.splits.length > 0 ? ` · 拆分：${tx.splits.map((s) => `${s.category} ${fmtCents(s.amount_cents)}`).join(' + ')}` : ''}`)),
                        h('div', {
                          style: {
                            fontWeight: 650,
                            color: tx.kind === 'expense' ? '#ef4444' : tx.kind === 'income' ? '#22c55e' : undefined,
                          },
                        }, `${tx.kind === 'expense' ? '-' : tx.kind === 'income' ? '+' : ''}¥${fmtCents(tx.amount_cents)}${tx.currency && tx.currency !== 'CNY' ? `（${tx.currency} ${tx.original_amount_yuan}）` : ''}`)),
                    ),
              ),
            )
          : null,
      )
    }

    const name = 'cashbook-ui'
    const inject = ['slots']

    function apply(ctx) {
      // 主面板：key 与侧边栏行的 id 一致，点击侧边栏时宿主按 entryKey 渲染对应 main 插槽
      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: PANEL_ID }, OverviewPanel),
      )
      // 侧边栏入口：label 为纯中文名“肥鱼钱包”，图标组件使用 currentColor 自适应主题
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          { name: 'sidebar.panellist', id: PANEL_ID, order: 30, label: () => '肥鱼钱包' },
          SidebarIcon,
        ),
      )
    }

    exports.name = name
    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})
