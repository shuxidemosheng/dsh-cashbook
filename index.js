/**
 * index.js —— 肥鱼钱包（dsh-cashbook）的 Cordis 插件入口
 *
 * 【Cordis 插件是怎么被加载的？】
 * Cordis 加载本模块时，会识别三个导出：
 *   1. export const name    —— 插件名字（用于日志与运行时诊断）
 *   2. export const inject  —— 声明“本插件必须等哪些服务就绪后才能启动”。这里声明 ['tools']，
 *                              保证 apply 执行时 ctx.tools（工具注册表）一定可用。
 *   3. export const Config  —— Schemastery 配置校验 schema。用户在 cordis.patch.yml 里写的 config
 *                              会先经过它校验并补全默认值，然后作为第二个参数传给 apply(ctx, config)。
 *   4. export function apply(ctx, config) —— 插件主入口。
 *
 * 【生命周期与卸载安全】
 * - 通过 ctx.tools.register(...) 注册的工具、通过 ctx.on(...) 注册的事件监听，都属于插件的 effect，
 *   插件卸载（或用户修改配置触发 HMR 热替换）时 Cordis 会自动注销它们。
 * - 但 SQLite 文件句柄是我们自己打开的底层系统资源，Cordis 不知道它存在——必须用 ctx.effect()
 *   注册一个返回清理函数的 effect，确保插件卸载时 store.close() 被调用、释放文件句柄。
 *   否则在 Windows 上热重载插件时旧进程句柄没释放，容易出现文件被占用无法备份/移动的问题。
 */

import path from 'node:path'
import os from 'node:os'
import Schema from '@deepseek-ai/schemastery'
import { LedgerManager } from './src/ledgers.js'
import { buildCashbookTools, needsApproval, buildApprovalPrompt } from './src/tools.js'
import {
  OVERVIEW_API_PATH,
  IMPORT_PREVIEW_API_PATH,
  IMPORT_COMMIT_API_PATH,
  IMPORT_ROLLBACK_API_PATH,
  createOverviewHandler,
  createImportPreviewHandler,
  createImportCommitHandler,
  createImportRollbackHandler,
} from './src/api.js'

export const name = 'cashbook'

/** 声明依赖的服务：工具注册表。 */
export const inject = ['tools']

/** 插件配置 schema（与 TypeScript 类型对应的 JSDoc 见下）。 */
export const Config = Schema.object({
  // 账本 SQLite 文件路径。留空字符串时自动放在 $DSH_HOME/cashbook/cashbook.sqlite（未设置 DSH_HOME 则为 ~/.dsh/...）。
  // 放在 DSH_HOME 下而不是某个临时工作区里，是因为账本属于用户长期资产，不该换个项目目录就“换了一本新账”。
  dbPath: Schema.string().default(''),
  // 本位币代码。当前 MVP 仅支持 CNY，配置成其他币种会在加载时明确报错（配置错误要响亮，不能默默记错账）。
  currency: Schema.string().default('CNY'),
  // 写操作是否要求宿主原生审批（默认 true，强烈建议保持开启）。设为 false 则模型调用写工具不再弹确认框。
  requireApproval: Schema.boolean().default(true),
})

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx Cordis 上下文（由宿主注入）
 * @param {{ dbPath?: string, currency?: string, requireApproval?: boolean }} [config] 插件配置
 */
export function apply(ctx, config = {}) {
  const currency = config.currency ?? 'CNY'
  if (currency !== 'CNY') {
    throw new Error(`[dsh-cashbook] 当前版本仅支持 CNY（人民币）账本，配置 currency 为 "${currency}"。请在 cordis.patch.yml 中改回 "CNY"。`)
  }

  // 解析数据库文件路径：优先用插件配置 dbPath，其次读 DSH_HOME 环境变量，最后回退到用户主目录下的 .dsh。
  const homeDir = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const configuredPath = typeof config.dbPath === 'string' ? config.dbPath.trim() : ''
  const dbPath = configuredPath || path.join(homeDir, 'cashbook', 'cashbook.sqlite')

  // v0.7.0：多账本。LedgerManager 管理多个独立 SQLite 账本，store 代理每次调用都转发到“当前激活账本”，
  // 因此所有工具、审批、HTTP 看板无需感知账本切换；切换账本由 cashbook_ledger 工具完成。
  const manager = new LedgerManager({ dbPath })
  const store = new Proxy({}, {
    get(_target, prop) {
      const current = manager.current()
      const value = current[prop]
      return typeof value === 'function' ? value.bind(current) : value
    },
  })

  // 注册 22 个 cashbook_* 工具（工具 schema 与 execute 实现见 src/tools.js）。
  const tools = buildCashbookTools(store, { ledgers: manager })
  for (const tool of tools) {
    ctx.tools.register(tool)
  }

  // 写操作审批门禁：挂在 DSH 的 'tools/pre-execute' 瀑布事件上。
  // 返回 { kind: 'ask' } 后，由 DSH 工具流水线内置的 serviceAsk 去调用宿主审批器（ctx.approval），
  // 桌面端、Web UI、以及支持审批同步的手机遥控客户端都能弹出“批准 / 拒绝”确认框。
  // 若用户取消了审批或当前环境没有审批器，流水线默认拒绝执行（fail-closed），账本不会被写入。
  const requireApproval = config.requireApproval !== false
  if (requireApproval) {
    ctx.on('tools/pre-execute', async (exec, next) => {
      const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
      if (!needsApproval(exec.name, args)) {
        // next() 表示“我不拦截这个工具，交给下一个策略监听器或默认放行逻辑”。
        return next()
      }
      return { kind: 'ask', ...buildApprovalPrompt(exec.name, args) }
    })
  }

  // 只读看板 + 账单导入的 HTTP 接口（供侧边栏「肥鱼钱包」面板使用）。
  // 用 ctx.inject(['webServer'], ...) 做“可选依赖注入”：
  // 在 Web/桌面端存在 webServer 服务时才挂载 HTTP 路由；在纯 headless 无 HTTP 服务的环境里，插件照常提供工具，不会报错。
  // 所有路由都走宿主 WebServer 默认鉴权策略 required：未通过宿主会话准入的请求在到达 handler 前就被拒绝。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scope) => {
      // scope.effect 返回的清理函数会在卸载时调用；webServer.register 本身返回“注销该路由”的函数。
      const routes = [
        { path: OVERVIEW_API_PATH, handler: createOverviewHandler(store) },
        { path: IMPORT_PREVIEW_API_PATH, handler: createImportPreviewHandler(store) },
        { path: IMPORT_COMMIT_API_PATH, handler: createImportCommitHandler(store) },
        { path: IMPORT_ROLLBACK_API_PATH, handler: createImportRollbackHandler(store) },
      ]
      for (const route of routes) {
        scope.effect(() => scope.webServer.register({ kind: 'exact', path: route.path, handler: route.handler }))
      }
    })
  }

  // 注册资源清理回调：当插件卸载时关闭 SQLite 连接。
  // 写法遵循官方文档：传给 ctx.effect 的函数在插件挂载时立即执行一次，其【返回的函数】在卸载时执行。
  ctx.effect(() => {
    return () => {
      manager.close()
    }
  })

  // v0.5.0 自动化：插件加载时补齐到期定期规则，并每 30 分钟检查一次（幂等，不会重复入账）。
  // 这样用户不必手动调用 sync；若某月已结账锁定，applyDueRecurring 会跳过该月并记录，不会报错中断启动。
  const syncDueRecurring = (trigger) => {
    try {
      const res = store.applyDueRecurring()
      if (res.generated_count > 0 || res.skipped.length > 0) {
        ctx.logger?.info?.(
          '[dsh-cashbook] 定期规则自动同步（%s）：生成 %d 笔，跳过 %d 条',
          trigger, res.generated_count, res.skipped.length,
        )
      }
    } catch (err) {
      ctx.logger?.warn?.('[dsh-cashbook] 定期规则自动同步失败：%s', err?.message ?? String(err))
    }
  }
  syncDueRecurring('启动')
  const recurringTimer = setInterval(() => syncDueRecurring('定时'), 30 * 60 * 1000)
  // unref：定时器不阻止 Node 进程退出（例如 CLI 单次命令跑完即可正常结束）。
  if (typeof recurringTimer.unref === 'function') recurringTimer.unref()
  ctx.effect(() => {
    return () => {
      clearInterval(recurringTimer)
    }
  })

  // 暴露一个只读调试信息挂在 ctx 日志里，方便用户在 DSH 启动日志确认加载成功。
  ctx.logger?.info?.('[dsh-cashbook] 肥鱼钱包已加载，账本文件：%s', dbPath)
}
