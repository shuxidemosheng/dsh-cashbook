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

      const load = React.useCallback(() => {
        setState((prev) => ({ ...prev, loading: true, error: '' }))
        let cancelled = false
        fetch(apiUrl(API_PATH), { method: 'GET', credentials: 'same-origin', cache: 'no-store' })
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
      }, [])

      React.useEffect(() => load(), [load])

      const data = state.data
      const summary = data?.summary
      const accounts = data?.accounts || []
      const budgets = summary?.budgets || []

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
              h('div', { style: S.muted }, data ? `账本概览 · ${data.month} · 只读视图（更新交易请直接对话记账并确认）` : '本地账本只读看板'),
            ),
          ),
          h('button', { type: 'button', style: S.button, onClick: () => load(), disabled: state.loading }, state.loading ? '刷新中…' : '刷新数据'),
        ),

        // 错误与空状态提示
        state.error ? h('div', { style: { ...S.card, marginBottom: 18, borderColor: 'rgba(239,68,68,0.4)' } }, state.error) : null,
        !state.loading && !state.error && accounts.length === 0
          ? h('div', { style: { ...S.card, marginBottom: 18 } },
              h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '账本还是空的'),
              h('div', { style: S.muted }, '回到会话对助手说：“帮我建一个微信零钱账户（初始 500 元）和一张招行信用卡（额度 2 万，账单日 5 号、还款日 23 号）”，创建后点击右上角“刷新数据”即可在这里看到。'))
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
                  const barColor = b.over_budget ? '#ef4444' : '#5B7CFF'
                  return h(
                    'div',
                    { key: b.category, style: { marginBottom: 12 } },
                    h(
                      'div',
                      { style: { display: 'flex', justifyContent: 'space-between', fontSize: '13px' } },
                      h('span', null, b.category === '*' ? '全部支出总预算' : `${b.category}预算`),
                      h('span', { style: b.over_budget ? { color: '#ef4444' } : {} },
                        `已用 ¥${fmtCents(b.spent_cents)} / ¥${fmtCents(b.budget_cents)}（${b.used_percent}%）`),
                    ),
                    h('div', { style: S.progressTrack },
                      h('div', { style: { width: `${pct}%`, height: '100%', background: barColor, borderRadius: 999 } })),
                  )
                }),
              ),
            )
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
                            `${tx.category}${tx.merchant ? ' · ' + tx.merchant : ''}`),
                          h('div', { style: S.muted },
                            tx.kind === 'transfer'
                              ? `${tx.occurred_on} · ${tx.from_account} → ${tx.to_account}`
                              : `${tx.occurred_on} · ${tx.account}`)),
                        h('div', {
                          style: {
                            fontWeight: 650,
                            color: tx.kind === 'expense' ? '#ef4444' : tx.kind === 'income' ? '#22c55e' : undefined,
                          },
                        }, `${tx.kind === 'expense' ? '-' : tx.kind === 'income' ? '+' : ''}¥${fmtCents(tx.amount_cents)}`)),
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
