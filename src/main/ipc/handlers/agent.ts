// Work Agent IPC：中止 / 工作目录 / shell 与联网搜索与日历策略 / 工具审批应答 / 工具清单
import path from 'node:path'
import { BrowserWindow, dialog } from 'electron'
import { IPC, WEB_SEARCH_DEPTH_SETTINGS, WEB_SEARCH_PROVIDERS } from '../../../shared/types'
import type { WebSearchDepthSetting, WebSearchProvider } from '../../../shared/types'
import { chatService } from '../../chat/chat-service'
import { agentEngine } from '../../agent/engine'
import { toolRegistry } from '../../tools/registry'
import { getWorkspaceDir, setWorkspaceDir, restoreFileWrite, restoreFileWrites } from '../../tools/fs-tools'
import { snapshotExists, listRestorableSnapshots } from '../../agent/file-snapshots'
import { getShellConfig, setShellConfig } from '../../tools/shell-config'
import { getWebSearchConfig, setWebSearchConfig } from '../../tools/websearch-config'
import {
  getCalendarConfig,
  setCalendarConfig,
  resolveIcsPathTokens
} from '../../tools/calendar-ics'
import { issuePathToken, dropPathToken } from '../dialog-path-token'
import { resolveApproval } from '../../agent/tool-approval'
import { agentTraceRepo } from '../../db/repositories/agent-trace.repo'
import { annotateTraceReplay } from '../../agent/trace-replay'
import { replayTraceDryRun } from '../../agent/dry-run-replay'
import {
  captureDryRunSafetySnapshot,
  defaultDryRunSafetyOptions,
  diffDryRunSafety
} from '../../agent/dry-run-safety'
import { redactTraceFieldsForRead } from '../../security/audit-redact'
import { assistantRepo } from '../../db/repositories/assistant.repo'
import { resolveAgentToolPermissions } from '../../agent/tool-permissions'
import { safeHandle, argsSchema, z } from '../safe-handle'
import { createLogger } from '../../logger'
import {
  shellConfigSchema,
  websearchConfigSchema,
  calendarConfigSchema,
  toolApproveResponseSchema,
  textProtocolToggleSchema,
  toolSurfaceModeSchema,
  modelWindowSetSchema,
  interjectSchema,
  fallbackSetSchema,
  jevReviewSetSchema,
  delegateProbeSchema,
  toolProbeSchema,
  delegateToggleSchema,
  snapshotIdsSchema
} from '../../../shared/schemas/agent'
import { listTextProtocolModels, setTextProtocolModel } from '../../agent/text-protocol-prefs'
import {
  listThinkingDisabledModels,
  setThinkingDisabled
} from '../../agent/thinking-prefs'
import { getToolSurfaceMode, setToolSurfaceMode } from '../../agent/tool-surface-prefs'
import {
  getCompactAgentPromptPrefs,
  setCompactAgentPromptEnabled
} from '../../agent/compact-prompt-prefs'
import {
  getToolCatalogPrefs,
  setToolCatalogEnabled
} from '../../agent/tool-catalog-prefs'
import {
  listModelContextWindows,
  setModelContextWindow
} from '../../agent/model-window-prefs'
import { listFallbackTargets, setFallbackTarget } from '../../agent/fallback-target-prefs'
import {
  getJevReviewPrefs,
  setJevModel,
  setJevReviewEnabled,
  setJevThreshold
} from '../../agent/jev-review-prefs'
import {
  getPostEditValidationPrefs,
  setPostEditValidationEnabled
} from '../../agent/post-edit-validation-prefs'
import {
  abortDelegateProbe,
  listDelegateCapabilitiesWithStaleness,
  probeDelegateCapability,
  setDelegationEnabled
} from '../../agent/delegate-capability'
import {
  abortToolProbe,
  listToolCapabilitiesWithStaleness,
  probeToolCapability,
  skipToolProbe
} from '../../agent/tool-capability'
import { idSchema } from '../../../shared/schemas/providers'
import { assistantAllowsPerRunGrant, isPerRunToolGrantEnabled, setPerRunToolGrantEnabled } from '../../agent/run-tool-scope'

const log = createLogger('agent')

export function registerAgentHandlers(): void {
  // ---------- 工具 ----------
  safeHandle(IPC.TOOL_LIST_AVAILABLE, () => toolRegistry.listAll())
  // 只读策略总览：判定值来自 registry.policySnapshot 一处，渲染端不复制规则。
  // 「当前助手视角」的授权列表也由运行侧同一个 resolveAgentToolPermissions 解析：
  // [] 与 ['*'] 的两种语义在这里就分开，屏上不再猜。
  safeHandle(
    IPC.TOOL_POLICY_SNAPSHOT,
    (_e, assistantId?: string) => {
      const record = assistantId ? assistantRepo.get(assistantId) : null
      // U-04④：助手级三态收窄——显式 false 的助手，RunbookPanel 的逐轮勾选 UI 直接收起
      //（引擎侧 run 准入用同一个 assistantAllowsPerRunGrant 兜底，两处不各写一份）
      const enabled = isPerRunToolGrantEnabled() && assistantAllowsPerRunGrant(record)
      if (!record) return { ...toolRegistry.policySnapshot(), perRunGrantEnabled: enabled }
      const permissions = resolveAgentToolPermissions(record.toolPermissions, {
        hasAssistant: true,
        isBuiltin: record.isBuiltin
      })
      return {
        ...toolRegistry.policySnapshot({
          id: record.id,
          name: record.name,
          isBuiltin: record.isBuiltin,
          permissions,
          emptyPermissions: permissions.length === 0
        }),
        perRunGrantEnabled: enabled
      }
    },
    argsSchema(idSchema.optional())
  )

  // ---------- Work Agent ----------
  // AGENT_* 事件通过 chat:send 的 emit 推送到对应 sender
  // 这里仅注册一个 abort 通道
  safeHandle(IPC.AGENT_ABORT, (_e, requestId: string) => {
    chatService.abort(requestId)
    return { ok: true }
  }, argsSchema(idSchema))

  // 运行中插队（V4-Iter-238）：把一句话交给正在跑的主干 run，由它在**步与步之间**收下。
  // 这不是 abort 的轻量版：两者互不相干，插队不会中止、也不会打断当前那一步。
  // 收不下（运行已结束／不是主干 run）就抛 RUN_NOT_FOUND，由 safeHandle 转成 {ok:false,error}——
  // 与上面「还原到写入前」同一条规矩：拒绝原因只在一处产出，这里不自己包 try/catch。
  // 渲染层接住它把消息退回队列等正常发送；这里不许"看起来成功"，否则用户那句话在两处都不存在。
  safeHandle(
    IPC.AGENT_INTERJECT,
    (_e, payload: { requestId: string; clientRef: string; text: string }) => {
      if (!agentEngine.interject(payload.requestId, payload.clientRef, payload.text)) {
        throw new Error('RUN_NOT_FOUND:这轮运行已经结束，消息会回到队列等自动发送')
      }
      return { ok: true as const }
    },
    argsSchema(interjectSchema)
  )

  // Agent 工作目录（fs_list/fs_read/fs_write 的安全边界）
  safeHandle(IPC.AGENT_GET_WORKSPACE_DIR, () => getWorkspaceDir())
  safeHandle(IPC.AGENT_PICK_WORKSPACE_DIR, async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined
    const result = await dialog.showOpenDialog(win!, {
      title: '选择 Agent 工作目录 / Select Agent Workspace',
      properties: ['openDirectory', 'createDirectory']
    })
    if (result.canceled || result.filePaths.length === 0) return getWorkspaceDir()
    setWorkspaceDir(result.filePaths[0]!)
    // 运行中切换工作目录会改变 fs.* / patch.* 工具的路径守卫与提示，帧缓存必须立即重建
    toolRegistry.invalidate()
    log.info('工作目录已设置:', result.filePaths[0])
    return getWorkspaceDir()
  })

  // 终端命令（shell_exec）策略配置
  safeHandle(IPC.AGENT_GET_SHELL_CONFIG, () => getShellConfig())
  safeHandle(
    IPC.AGENT_SET_SHELL_CONFIG,
    (_e, input: { enabled?: unknown; policy?: unknown }) => {
      // 字段白名单 + 值域校验（setShellConfig 内部还会再校验一次）
      const patch: { enabled?: boolean; policy?: 'confirm' | 'auto-safe' } = {}
      if (typeof input?.enabled === 'boolean') patch.enabled = input.enabled
      if (input?.policy === 'confirm' || input?.policy === 'auto-safe') patch.policy = input.policy
      const result = setShellConfig(patch)
      // shell 策略变更会改变 shell.* 工具面，帧缓存必须立即重建
      toolRegistry.invalidate()
      return result
    },
    argsSchema(shellConfigSchema)
  )

  // 联网搜索配置（web.search 工具；Key 明文不出主进程，渲染端只拿 hasKey）
  safeHandle(IPC.AGENT_GET_WEBSEARCH_CONFIG, () => getWebSearchConfig())
  safeHandle(
    IPC.AGENT_SET_WEBSEARCH_CONFIG,
    (
      _e,
      input: {
        enabled?: unknown
        provider?: unknown
        apiKey?: unknown
        searxngBaseUrl?: unknown
        searxngAllowPrivate?: unknown
        depth?: unknown
      }
    ) => {
      const patch: {
        enabled?: boolean
        provider?: WebSearchProvider
        apiKey?: string
        searxngBaseUrl?: string
        searxngAllowPrivate?: boolean
        depth?: WebSearchDepthSetting
      } = {}
      if (typeof input?.enabled === 'boolean') patch.enabled = input.enabled
      if (
        typeof input?.provider === 'string' &&
        (WEB_SEARCH_PROVIDERS as readonly string[]).includes(input.provider)
      ) {
        patch.provider = input.provider as WebSearchProvider
      }
      if (typeof input?.apiKey === 'string') patch.apiKey = input.apiKey
      if (typeof input?.searxngBaseUrl === 'string') patch.searxngBaseUrl = input.searxngBaseUrl
      if (typeof input?.searxngAllowPrivate === 'boolean') {
        patch.searxngAllowPrivate = input.searxngAllowPrivate
      }
      if (
        typeof input?.depth === 'string' &&
        (WEB_SEARCH_DEPTH_SETTINGS as readonly string[]).includes(input.depth)
      ) {
        patch.depth = input.depth as WebSearchDepthSetting
      }
      return setWebSearchConfig(patch)
    },
    argsSchema(websearchConfigSchema)
  )

  // 本地日历配置（calendar.read 工具）：启停 + .ics 路径列表
  // SEC-16-09：写入通道收紧——paths 收的是 AGENT_PICK_ICS_FILE 签发的 path token，
  // 由 resolveIcsPathTokens 在主进程 peek 解析；渲染端伪造的句柄（含裸绝对路径）一律丢弃。
  // 兼容口径：旧库里已存的路径照常可读（getCalendarConfig 不变），只有**写入**走令牌。
  safeHandle(IPC.AGENT_GET_CALENDAR_CONFIG, () => getCalendarConfig())
  safeHandle(
    IPC.AGENT_SET_CALENDAR_CONFIG,
    (_e, input: { enabled?: unknown; paths?: unknown; removePaths?: unknown }) => {
      const { paths, unknownCount } = resolveIcsPathTokens(input?.paths)
      if (unknownCount > 0) {
        log.warn(`AGENT_SET_CALENDAR_CONFIG: ${unknownCount} 个无效/过期的路径令牌被拒`)
      }
      // 追加/移除各自成 patch：渲染端只持有 token，无法把已存路径整表传回，所以不再做全量替换
      const next = setCalendarConfig({
        enabled: typeof input?.enabled === 'boolean' ? input.enabled : undefined,
        addPaths: paths,
        removePaths: Array.isArray(input?.removePaths)
          ? input.removePaths.filter((p): p is string => typeof p === 'string')
          : undefined
      })
      // peek 允许保存失败后的重试；这里已保存成功，把提交过的 token 全部 drop（一次作废）。
      // 解析失败的那个也一并 drop——它要么伪造要么过期，留着只会撑令牌池。
      for (const t of Array.isArray(input?.paths) ? input.paths : []) {
        dropPathToken(typeof t === 'string' ? t : undefined)
      }
      return next
    },
    argsSchema(calendarConfigSchema)
  )
  // 文件选择对话框挑 .ics（SEC-16-09）：绝对路径不出主进程，只签发一次性 path token
  // + 界面展示用文件名；渲染层拿 token 走 SET_CALENDAR_CONFIG 保存。
  safeHandle(IPC.AGENT_PICK_ICS_FILE, async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    if (!win) return { canceled: true }
    const result = await dialog.showOpenDialog(win, {
      title: '选择日历文件',
      filters: [{ name: 'iCalendar', extensions: ['ics'] }],
      properties: ['openFile']
    })
    if (result.canceled || result.filePaths.length === 0) return { canceled: true }
    const chosen = result.filePaths[0]!
    return { canceled: false, token: issuePathToken(chosen, 'calendar.ics'), fileName: path.basename(chosen) }
  })

  // 会话最近一次 Agent 运行的汇总统计（步数/耗时/token，来自 agent_traces 聚合）
  safeHandle(IPC.AGENT_GET_LATEST_RUN_STATS, (_e, conversationId: string) =>
    agentTraceRepo.latestStatsByConversation(conversationId),
  argsSchema(idSchema))

  // §398：**按这一次运行**取统计。上面那一发问的是"这个会话最近跑成什么样"，这一发问的是"刚跑完的这一轮"——
  // 两问不能共用一把尺子：本轮一行 trace 都没落库时（`safeTrace` 写失败只 warn，见 engine.ts），
  // `latestStatsByConversation` 会顺着 `created_at DESC` 取到**上一轮**的 request 并把那份非零数字回给你，
  // 而渲染层把它画在「本次运行统计」那一格里就是说假话。
  // 回值口径：`statsByRequest` 对"这个 request 零行"回的是三个 0，**这不是失败也不是没有**——
  // 按运行取时它就是真值（§396 定的口径：读到的账本真是 0 行就照摆 0），所以这里不折成 null。
  safeHandle(IPC.AGENT_GET_RUN_STATS, (_e, requestId: string) =>
    agentTraceRepo.statsByRequest(requestId),
  argsSchema(idSchema))

  // 会话最近一次 Agent 运行的分步明细（按 step_index 升序）
  // v54：每一行带上回放判定（文件 + messages 行是否都在）；不给页面新增入口，只让既有明细能说真话
  // 读时兜底：历史行无法回写，三列自由文本在离开主进程前再脱一次敏（幂等，不改格式）
  safeHandle(IPC.AGENT_GET_LATEST_RUN_TRACES, (_e, conversationId: string) =>
    annotateTraceReplay(agentTraceRepo.latestTracesByConversation(conversationId)).map(
      redactTraceFieldsForRead
    ),
  argsSchema(idSchema))

  // §398：同一颗「本次运行」的身份，明细这一格也必须按**这一轮**取。它头顶的按钮写的就是
  //  「查看本次运行分步明细」（zh.ts `agent.runStatsDetail`），顺着会话取会在本轮零行时列出上一轮的步骤；
  //  而统计那格本枚已改成按运行⇒不改这里就会出现「0 步」下面挂着别人的步骤清单这种自相矛盾。
  //  零行⇒`listByRequest` 回空数组＝"这一轮确实没有步"，与统计那格的三个 0 自洽。
  safeHandle(IPC.AGENT_GET_RUN_TRACES, (_e, requestId: string) =>
    annotateTraceReplay(agentTraceRepo.listByRequest(requestId)).map(redactTraceFieldsForRead),
  argsSchema(idSchema))

  // P0-5 dry-run：只读账本重建，回放前后各取一次三组全等快照（文件树／出网／业务表行数）
  safeHandle(
    IPC.AGENT_REPLAY_DRY_RUN,
    async (_e, requestId: string) => {
      const safetyOpts = defaultDryRunSafetyOptions()
      const before = captureDryRunSafetySnapshot(safetyOpts)
      const report = await replayTraceDryRun(requestId)
      const after = captureDryRunSafetySnapshot(safetyOpts)
      return { report, safety: diffDryRunSafety(before, after) }
    },
    argsSchema(idSchema)
  )

  // 会话级累计统计（跨该会话全部运行：运行次数/总耗时/总 token）
  safeHandle(IPC.AGENT_GET_SESSION_STATS, (_e, conversationId: string) =>
    agentTraceRepo.sessionStatsByConversation(conversationId),
  argsSchema(idSchema))

  // P2（V4-Iter-459）：会话全部 run 的索引（只读）。与上面几发的区别：
  // 「最近一次」只回答一轮、`AGENT_GET_RUN_STATS` 要先有 requestId；这一发一次给出可映射轮次的清单，
  // 对话页据此把摘要挂到对应轮次。**不改表、不加列、不写库**（`messages` 没有 requestId，映射靠 trace.message_id）。
  safeHandle(IPC.AGENT_LIST_RUNS, (_e, conversationId: string) =>
    agentTraceRepo.listRuns(conversationId),
  argsSchema(idSchema))

  // ---------- 模型级「走文本协议」显式开关（§4.4-⑦） ----------
  safeHandle(IPC.AGENT_GET_TEXT_PROTOCOL, () => listTextProtocolModels())
  safeHandle(
    IPC.AGENT_SET_TEXT_PROTOCOL,
    (_e, payload: { providerId: string; model: string; on: boolean }) =>
      setTextProtocolModel(payload.providerId, payload.model, payload.on),
    argsSchema(textProtocolToggleSchema)
  )

  // ---------- 模型级「关闭思考模式」（Qwen3/QwQ 等默认思考模型） ----------
  // 入参与文本协议开关同形（providerId + model + on），复用同一份 schema。
  safeHandle(IPC.AGENT_GET_THINKING_DISABLED, () => listThinkingDisabledModels())
  safeHandle(
    IPC.AGENT_SET_THINKING_DISABLED,
    (_e, payload: { providerId: string; model: string; on: boolean }) =>
      setThinkingDisabled(payload.providerId, payload.model, payload.on),
    argsSchema(textProtocolToggleSchema)
  )

  // ---------- 工具面装载模式（工具面治理，候选 A）----------
  // 全局单键：只决定"发多少工具 schema"，与授权/审批无关，所以没有 id 维度的入参。
  safeHandle(IPC.AGENT_GET_TOOL_SURFACE, () => getToolSurfaceMode())
  safeHandle(
    IPC.AGENT_SET_TOOL_SURFACE,
    (_e, payload: { mode: 'grouped' | 'full' }) => setToolSurfaceMode(payload.mode),
    argsSchema(toolSurfaceModeSchema)
  )

  // ---------- 精简系统提示词开关（U-07 第二步，默认关）----------
  // 与工具面模式同属开销偏好，读不到按关；写失败按失败回，不让界面误以为生效。
  safeHandle(IPC.AGENT_GET_COMPACT_PROMPT, () => ({ ok: true as const, data: getCompactAgentPromptPrefs() }))
  safeHandle(IPC.AGENT_SET_COMPACT_PROMPT, (_e, enabled: boolean) => {
    if (!setCompactAgentPromptEnabled(enabled)) {
      return { ok: false as const, error: '精简提示词设置保存失败' }
    }
    return { ok: true as const, data: getCompactAgentPromptPrefs() }
  }, argsSchema(z.boolean()))

  // ---------- 工具目录模式开关（U-07 第三步，默认关）----------
  // 与精简提示词同属开销偏好；目录模式把常驻组 schema 换成「即时工具 + 目录 + tools_load」。
  safeHandle(IPC.AGENT_GET_TOOL_CATALOG, () => ({ ok: true as const, data: getToolCatalogPrefs() }))
  safeHandle(IPC.AGENT_SET_TOOL_CATALOG, (_e, enabled: boolean) => {
    if (!setToolCatalogEnabled(enabled)) {
      return { ok: false as const, error: '工具目录模式设置保存失败' }
    }
    return { ok: true as const, data: getToolCatalogPrefs() }
  }, argsSchema(z.boolean()))

  // ---------- 每台模型可选的上下文窗口（V4-Iter-234）----------
  // 只存「这台模型能装多少」这一个输入；每轮带多少历史由引擎按它算，见 planHistoryWindow。
  safeHandle(IPC.AGENT_GET_MODEL_WINDOWS, () => listModelContextWindows())
  safeHandle(
    IPC.AGENT_SET_MODEL_WINDOW,
    (_e, payload: { providerId: string; model: string; tokens: number | null }) =>
      setModelContextWindow(payload.providerId, payload.model, payload.tokens),
    argsSchema(modelWindowSetSchema)
  )

  // ---------- 每台模型可选的「备用 target」（V4-Iter-237）----------
  // 只有一个输入：这台模型重试耗尽后换哪一台。**引擎只在主干 run 换一次**（见 engine.ts 那一处注释），
  // 服务层拒绝时同样只回码，句子由界面按语言拼（口径同上面那颗窗口开关）。
  safeHandle(IPC.AGENT_GET_FALLBACKS, () => listFallbackTargets())
  safeHandle(
    IPC.AGENT_SET_FALLBACK,
    (_e, payload: { providerId: string; model: string; target: { providerId: string; model: string } | null }) =>
      setFallbackTarget(payload.providerId, payload.model, payload.target),
    argsSchema(fallbackSetSchema)
  )

  // ---------- Jev 语义审核增强（Ollama ≥0.35 /v1/systemone，默认关）----------
  safeHandle(IPC.AGENT_GET_JEV_REVIEW, () => getJevReviewPrefs())
  safeHandle(
    IPC.AGENT_SET_JEV_REVIEW,
    (_e, payload: { enabled?: boolean; model?: string; threshold?: number }) => {
      // 先全部校验再落库：避免模型名非法时 enabled 已经改了造成半写入
      if (payload.model !== undefined && !/^[\w.\-:]{1,128}$/.test(payload.model.trim()) && payload.model.trim() !== '') {
        return { ok: false as const, error: '决策模型名不合法' }
      }
      if (payload.threshold !== undefined && (!Number.isFinite(payload.threshold) || payload.threshold < 0 || payload.threshold > 1)) {
        return { ok: false as const, error: '风险阈值需在 0 到 1 之间' }
      }
      if (payload.enabled !== undefined) setJevReviewEnabled(payload.enabled)
      if (payload.model !== undefined) setJevModel(payload.model)
      if (payload.threshold !== undefined) setJevThreshold(payload.threshold)
      return { ok: true as const, data: getJevReviewPrefs() }
    },
    argsSchema(jevReviewSetSchema)
  )

  // 编辑后自动验证（默认关）：写入失败按失败回，不让界面误以为钩子已生效
  safeHandle(IPC.AGENT_GET_POST_EDIT_VALIDATION, () => ({ ok: true as const, data: getPostEditValidationPrefs() }))
  safeHandle(IPC.AGENT_SET_POST_EDIT_VALIDATION, (_e, enabled: boolean) => {
    if (!setPostEditValidationEnabled(enabled)) {
      return { ok: false as const, error: '自动验证设置保存失败' }
    }
    return { ok: true as const, data: getPostEditValidationPrefs() }
  }, argsSchema(z.boolean()))

  // per-run 工具授权通道开关（默认关）：读失败按关（isPerRunToolGrantEnabled 已兜）；写失败按失败回，
  // 不让界面误以为授权面已经放开——两边口径必须来自同一行 app-config
  safeHandle(IPC.AGENT_GET_PER_RUN_TOOL_GRANT, () => ({
    ok: true as const,
    data: { enabled: isPerRunToolGrantEnabled() }
  }))
  safeHandle(IPC.AGENT_SET_PER_RUN_TOOL_GRANT, (_e, enabled: boolean) => {
    if (!setPerRunToolGrantEnabled(enabled)) {
      return { ok: false as const, error: 'per-run 工具授权开关保存失败' }
    }
    return { ok: true as const, data: { enabled: isPerRunToolGrantEnabled() } }
  }, argsSchema(z.boolean()))

  // ---------- 委派能力探针（V4-Iter-142）----------
  // 清单只读；探测会发真请求（默认 3 发），所以只允许用户在设置页点名触发
  safeHandle(IPC.AGENT_LIST_DELEGATE_CAPS, () => listDelegateCapabilitiesWithStaleness())
  safeHandle(
    IPC.AGENT_PROBE_DELEGATE_CAP,
    (_e, payload: { providerId: string; model: string }) =>
      probeDelegateCapability(payload.providerId, payload.model),
    argsSchema(delegateProbeSchema)
  )
  // §246：停止正在跑的那一发。加这颗键的理由不是「多一个操作」，是那发**可能永远不回来**——
  // 2026-10-21 真机上云端那台的探针两发各自挂了 7 分钟以上，界面那颗按钮一直转、什么都停不掉。
  safeHandle(
    IPC.AGENT_ABORT_DELEGATE_PROBE,
    (_e, payload: { providerId: string; model: string }) => ({
      stopped: abortDelegateProbe(payload.providerId, payload.model)
    }),
    argsSchema(delegateProbeSchema)
  )
  // 决策③（2026-10-15 用户选定：一律不开、手动控制）：开/关某台模型的顺序委派。
  // 前置条件（判定必须是"可当管控者"且未过期、不得同时开着文本协议）只在主进程这一处判，
  // 渲染层拿到拒绝原因就照实说——不许界面先点亮开关再让引擎偷偷不认。
  safeHandle(
    IPC.AGENT_SET_DELEGATE_ENABLED,
    (_e, payload: { providerId: string; model: string; on: boolean }) =>
      setDelegationEnabled(payload.providerId, payload.model, payload.on),
    argsSchema(delegateToggleSchema)
  )

  // ---------- 工具调用能力探针（P0-4b）----------
  // 与委派探针分开的三条通道：清单只读；探测 3 发真请求（计入用户额度）；停止不下结论。
  // 两个结论各存各的 app_config 键，互不顶替（见 shared/tool-capability.ts 文件头）。
  safeHandle(IPC.AGENT_LIST_TOOL_CAPS, () => listToolCapabilitiesWithStaleness())
  safeHandle(
    IPC.AGENT_PROBE_TOOL_CAP,
    (_e, payload: { providerId: string; model: string }) =>
      probeToolCapability(payload.providerId, payload.model),
    argsSchema(toolProbeSchema)
  )
  safeHandle(
    IPC.AGENT_ABORT_TOOL_PROBE,
    (_e, payload: { providerId: string; model: string }) => ({
      stopped: abortToolProbe(payload.providerId, payload.model)
    }),
    argsSchema(toolProbeSchema)
  )
  // 跳过自动检测：与探测分开一条通道（语义不同：这条不发现场请求、只写一条 user_skipped）
  safeHandle(
    IPC.AGENT_SKIP_TOOL_PROBE,
    (_e, payload: { providerId: string; model: string }) => skipToolProbe(payload.providerId, payload.model),
    argsSchema(toolProbeSchema)
  )

  // §231「还原到写入前」：一条写操作一次还原机会（快照用过即废）。
  // 拒绝原因全部从 restoreFileWrite 抛出，由 safeHandle 转成 {ok:false,error}——
  // 这里不自己包 try/catch：把错误咽掉就等于让"没还原"长得像"还原成功了"。
  safeHandle(
    IPC.AGENT_RESTORE_FILE_WRITE,
    (_e, snapshotId: string) => ({ ok: true as const, ...restoreFileWrite(snapshotId) }),
    argsSchema(idSchema)
  )

  // P0-5 第三批：结果卡在**点击前**判断「本机还有没有这份快照」。
  // 一条消息一次 IPC 是明显的 N+1，所以按一批 id 查（渲染层在消息列表变化时合并成一次调用）。
  // 只回存在性，不读内容：异机恢复后文件不在本机，按钮就该先变成不可用，而不是点了才报错。
  safeHandle(
    IPC.AGENT_SNAPSHOTS_EXIST,
    (_e, ids: string[]) => {
      const unique = [...new Set(ids)]
      return { existing: unique.filter((id) => snapshotExists(id)) }
    },
    argsSchema(snapshotIdsSchema)
  )

  // §437「本轮文件变更」聚合清单：fs.write / fs.apply_patch 的快照在本机尚未还原的那几笔。
  // 只回元数据（id / 路径 / 时间 / 字节），旧内容与写入内容都不出主进程——面板只需要"哪个文件、什么时候"。
  safeHandle(IPC.AGENT_LIST_FILE_CHANGES, () => ({
    changes: listRestorableSnapshots().map((s) => ({
      id: s.id,
      path: s.relPath,
      createdAt: s.createdAt,
      prevExists: s.prevExists,
      bytes: Buffer.byteLength(s.wroteContent, 'utf-8')
    }))
  }))

  // §437 一键回滚：一批 id 交给 restoreFileWrites 倒序逐笔还原，三道守卫在单笔里照旧生效；
  // 单笔失败不中断整批，成功/失败分开回，界面据此报"退回了几个、哪几个没退"。
  safeHandle(
    IPC.AGENT_RESTORE_FILE_CHANGES,
    (_e, ids: string[]) => ({ ok: true as const, ...restoreFileWrites(ids) }),
    argsSchema(snapshotIdsSchema)
  )

  // 渲染端对工具审批弹窗的应答
  safeHandle(
    IPC.AGENT_TOOL_APPROVE_RESPONSE,
    (_e, payload: { approvalId?: unknown; approved?: unknown; alwaysAllow?: unknown }) => {
      const approvalId = String(payload?.approvalId ?? '')
      const approved = payload?.approved === true
      const alwaysAllow = payload?.alwaysAllow === true
      const matched = resolveApproval(approvalId, approved, alwaysAllow)
      return { ok: matched }
    },
    argsSchema(toolApproveResponseSchema)
  )
}
