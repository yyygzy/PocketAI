// Work Agent 引擎（M4.3）：带工具权限 + 多步 ReAct 循环
// 流程：
//   1. 组装上下文 + 工具 schema → 渲染 SystemPrompt（{{tools}}/{{knowledge}}）
//   2. 持久化 user 消息
//   3. 循环（最多 maxSteps 轮，默认 10）：
//      a. 调 LLM（messages + tools），流式输出 thought → 写入 DB assistant 消息
//      b. 若返回 tool_calls：逐个执行 → 写入 DB tool 消息 → 进入下一轮
//      c. 若无 tool_calls：视为最终回答，结束
//   4. 整体超时 5 分钟，单工具调用 30s

import { IPC } from '../../shared/types'
import type {
  SendMessagePayload,
  AgentDoneEvent,
  AgentRunStats,
  AgentErrorEvent,
  AgentReplanNotice,
  AgentPlanNotice,
  AgentPlanSummary,
  ChatTarget,
  ChatRunStage,
  ToolCall,
  ToolResult,
  ToolSchema,
  MessageRecord,
  MessageSource,
  MessageRetrieval,
  RetrievedChunk,
  ApprovalPreviewField,
  WorkspaceChangeSet,
  UsagePricing,
  UsageSideCallKind,
  UsageStats,
  RunToolScope,
  ContextSnapshot
} from '../../shared/types'
import { providerManager } from '../providers/manager'
import { slotDecision } from '../providers/local-slot'
import type { AdapterChatMessage, ChatParams, MessageContentPart } from '../providers/types'
import { recordChatStreamPerf } from '../steward/perf-probe'
import { checkAndBroadcastBudgetWarnings, broadcastBudgetStop } from '../usage/budget-warn'
import { usageService } from '../usage/usage-service'
import { getUsagePricing } from '../usage/pricing-config'
import { readRouteBudgetSnapshot } from '../usage/route-budget'
import { usageEventRepo } from '../db/repositories/usage-event.repo'
import { ProviderError } from '../providers/types'
import { conversationRepo } from '../db/repositories/conversation.repo'
import { runFirstMessageTitle } from '../conversation/title-gen'
import { messageRepo } from '../db/repositories/message.repo'
import { assistantRepo } from '../db/repositories/assistant.repo'
import { kbRepo } from '../db/repositories/kb.repo'
import { agentTraceRepo } from '../db/repositories/agent-trace.repo'
import { renderPrompt } from '../assistant/prompt-template'
import { buildSkillsContext } from '../assistant/skills'
import { configuredSkillRouting } from '../assistant/skill-routing-config'
import { buildMemoryContextWithDiagnostics } from '../assistant/memory'
import { buildAssistantCapabilityBlock, getCapabilityManifest } from './capability-contract'
import { ragService } from '../knowledge/rag'
import { chunksToSources } from '../../shared/kb-sources'
import { noteRetrievalDegradation } from '../knowledge/retrieval-degrade'
import { toolRegistry, badArgsError } from '../tools/registry'
import { normalizeToolError, toolError, toolErrorCode } from '../tools/tool-error'
import type { ToolAgentContext, ToolClassification } from '../tools/builtin'
import { getWorkspaceDir, resolveWorkspacePath, buildFsWritePreview } from '../tools/fs-tools'
import { buildApplyPatchPreview } from '../tools/patch-tools'
import { buildProjectApprovalPreview } from '../tools/project-tools'
import { buildCalendarApprovalPreview } from '../tools/calendar-ics'
import {
  findDangerRanges,
  buildShellDeleteVerificationReminder,
  parseShellDeleteVerification
} from '../tools/shell-tools'
import type { ShellDeleteVerification } from '../tools/shell-tools'
import { hasMcpSymbolCandidates } from '../tools/mcp-symbol-tools'
import { isVitestInstalled } from '../tools/run-tests'
import { buildTodoClosureReminder, parseTodoClosureSnapshot } from '../tools/todo-write'
import type { TodoClosureSnapshot } from '../tools/todo-write'
import { buildToolPreviewFields } from '../../shared/tool-preview'
import { injectAttachments, appendTextAttachments, buildImageParts, type ImageCapStats } from '../chat/context-attachments'
import { errMsg, isAbortError } from '../error'
import { createLogger } from '../logger'
import { mainT } from '../i18n'
import { createApproval, toolArgsFingerprint } from './tool-approval'
import {
  buildPlanClosureReminder,
  buildPlanSummary,
  buildPlanSystemPrompt,
  parsePlanResult,
  renderPlanInjection,
  renderPlanMarkdown,
  type AgentPlan
} from './planning'
import {
  buildLocalReplanNotice,
  buildLocalReplanSystemPrompt,
  buildLocalReplanUserPrompt,
  completedStepIdsFromTodo,
  detectPlanTodoDrift,
  isUserCorrection,
  LOCAL_REPLAN_FAILURE_THRESHOLD,
  mergeLocalReplan,
  parseLocalReplanResult,
  renderLocalReplanInjection,
  shouldTriggerLocalReplan,
  type LocalReplanTrigger,
  type RecentToolResult
} from './replanning'
import { assistantAllowsPerRunGrant, isPerRunToolGrantEnabled, resolveRunToolScope } from './run-tool-scope'
import { withRunContext } from './run-context'
import { markRunStarted, markRunFinished, markRunCheckpoint, markRunAnchor } from '../chat/runtime-registry'
import { recordApprovalDecision } from './approval-audit'
import { pickSafeParams } from './safe-params'
import { redactSecretsInText, redactArgsInText } from '../security/audit-redact'
import {
  beginWorkspaceChangeAudit,
  buildStepChangeSet,
  finishWorkspaceChangeAudit
} from './workspace-changes'
import { createWorkspaceFingerprint } from './resume-workspace-fingerprint'
import { offloadToolOutput, buildOffloadPreview, defaultOffloadRoot, writeOffloadFile, OFFLOAD_PREVIEW_MIN_CHARS } from './tool-output-offload'
import {
  isToolsUnsupportedError,
  isKnownToolsCapableModel,
  extractTextToolCalls,
  buildTextProtocolPrompt
} from '../../shared/text-tool-protocol'
import { buildAvailableToolsHint } from './tool-prompt-hint'
import { validateToolArguments } from './tool-args-validate'
import { isTextProtocolForced } from './text-protocol-prefs'
import {
  buildContextSnapshot,
  emptyContextTrimCounters,
  estimateHistoryAttachmentTokens,
  withCacheObservation,
  type ContextSnapshotMeta,
  type ContextTrimCounters
} from './context-snapshot'
import { readToolSurfaceModePref } from './tool-surface-prefs'
import {
  markKbSearchUnavailable,
  markSkillLoadUnavailable,
  markToolUnavailable,
  resolveToolSurfacePlan,
  selectToolSurface,
  TOOL_GROUP_OF,
  type ToolGroupId
} from '../../shared/tool-groups'
import { buildToolsLoadSchema, parseToolsLoadArgs, pickMissedGroups, refreshCatalogInPrompt, TOOLS_LOAD_TOOL_NAME } from './tool-catalog'
import { agentGroupLoadStatsRepo } from '../db/repositories/agent-group-load-stats.repo'
import { isToolCatalogEnabled } from './tool-catalog-prefs'
import { shouldFallbackOnClaim, shouldFallbackOnEmptySurface } from '../../shared/tool-surface-fallback'
import { resolveContextWindow } from './model-window-prefs'
import { thinkingParamFor } from './thinking-prefs'
import { getFallbackTarget } from './fallback-target-prefs'
import { reviewToolCall } from './jev-review'
import { isPostEditValidationEnabled } from './post-edit-validation-prefs'
import { collectEditedPaths, runPostEditValidation } from './post-edit-validation'
import { providerRepo } from '../db/repositories/provider.repo'
import { appConfigRepo } from '../db/repositories/app-config.repo'
import { decideRoute, readStrategyConfig, isDefiniteFail, isLocalProvider, isPrivacyCloudSwapBlocked, pickOfflineFallback, type OfflineFallback, type RouteDecision, type RouteContext } from './model-router'
import { isNetworkUnreachableError } from '../../shared/net-unreachable'
import { buildPrivacyScanText } from '../../shared/privacy-signal'
import type { ModelStrategy } from '../../shared/types'
import { DEFAULT_AGENT_OUTPUT_TOKENS, DEFAULT_MESSAGES_WHEN_WINDOW_UNSET, resolveAgentOutputTokens } from '../../shared/model-window'
import {
  isContextOverflowError,
  governLiveContext,
  recoverFromContextOverflow,
  estimateContextMessagesTokens
} from './context-overflow'
import { getTokenCalibrationFactor, recordTokenCalibrationFromUsage } from './token-calibration'
import {
  getCachedHistorySummary,
  matchHistorySummary,
  putCachedHistorySummary,
  shareHistorySummaryCall
} from './summary-cache'
import { historySummaryRepo } from '../db/repositories/history-summary.repo'
import { buildDateTimeContext } from '../assistant/prompt-datetime'
import { applyConversationCompaction, readConversationCompaction } from './context-compaction'
import { isDelegationEnabledFor } from './delegate-prefs'
import { recordNativeToolCallObservation, recordToolsRejected } from './tool-capability'
import {
  budgetExhausted,
  canOpenChild,
  childToolSurface,
  DELEGATE_TOOL_NAME,
  formatDelegationResult,
  newRunBudget,
  parseDelegateArgs,
  surfaceUsesRetrieval,
  withDelegateModelParam,
  type DelegateRole,
  type RunBudget
} from '../../shared/delegation-rules'
import { listRoleModelOptions, planChildRun, providerEndpointLocal, resolveChildTarget, type ChildRunPlan } from './delegation'
import { retrievalHitsLocalEndpoint } from './role-facts'
import { delegationLimitsOf, mayAssignDistinctModelRole, planRoleConcurrency } from './local-capacity'

const logger = createLogger('agent')

/**
 * 每个 requestId 的"父运行是谁"（144 委派树归因）。
 * 为什么是一张表而不是让 12 个 safeTrace 调用点各自传：漏一处就等于那类步骤静默失去归因，
 * 而这类"漏接线"在 CI 里几乎看不出来（V4-Iter-141 同族教训）。run() 开头登记、finally 清理。
 */
const traceParents = new Map<string, string | null>()

/**
 * 每个 requestId 实际跑在哪台模型上（v50，V4-Iter-232）。
 * 理由与上面那张表同源：**一处登记胜过 12 个调用点各自传**——漏一处就等于那类步骤静默没有归因。
 * 跨模型角色（§145／§150）之后这一步不能由"会话上的那个 model"推出来：子运行可以换模型。
 */
const traceModels = new Map<string, string>()

/**
 * trace 里入参／返回值的存写上限（v50）。
 * 为什么不是"全存"：这张表是全库增长最快的一张（编排每落一步一行，§168 实测 50k 行 3.7→6.1 MB），
 * 而一次工具返回值能到几百 KB（shell 输出上限 32 KB、fs 读 256 KB、MCP 256 KB）。
 * 为什么不是"只存前 N 字符不吭声"：那等于把"这是一份副本"撒了谎——所以尾部固定带一句"完整 N 字符"，
 * 全文在卸载文件里（同批的 `ToolOutputOffload`），这一列只是**可诊断的线索**。
 */
export const TRACE_TEXT_MAX_CHARS = 4000

/** 换行符写成一个常量：这几段是 python 批处理进文件的，字符串字面量里放转义序列容易被工具吃掉 */
const NL = String.fromCharCode(10)

/** 只用来判断"这段返回值是不是 JSON 结构"，命中才多走一次结构化脱敏（不是凭据规则） */
const JSON_HEAD_RE = /^[[{]/

/** 截断并如实带上原始长度（空串与 undefined 都不写，避免把"没有"存成"空字符串"） */
export function capTraceText(value: string | null | undefined, maxChars = TRACE_TEXT_MAX_CHARS): string | undefined {
  if (!value) return undefined
  if (value.length <= maxChars) return value
  return `${value.slice(0, maxChars)}\n…（此处截断，完整 ${value.length} 字符）`
}

/**
 * trace 的 `tool_args`（工具步骤）写库口径：**逐个参数先过参数级脱敏，再拼装、最后整体截断**。
 *
 * 为什么不是把拼好的 `name args` 整串丢给文本规则：JSON 里是 `"api_key":"xxx"`，
 * 键名与冒号之间隔着一个引号，文本规则的 `api_key\s*[:=]` 命中不到；参数级函数先
 * `JSON.parse` 再按键名脱敏，才不会漏掉这一种最常见的形态。
 *
 * 顺序不能反：每个参数都是**脱敏完再参与拼装**，拼装完才允许 capTraceText 按 4000 切断。
 * 反过来（先截断再脱敏）会让恰好跨边界的密钥被切成两半——半截密钥仍然是密钥。
 */
export function capRedactedToolCallArgs(toolCalls: ToolCall[]): string | undefined {
  const joined = toolCalls
    .map((tc) => `${tc.function.name} ${redactArgsInText(tc.function.arguments)}`)
    .join(NL)
  return capTraceText(joined)
}

/**
 * 重复拦截那一行的 `tool_args`：形态与 `computeToolSignature` 相同（`name:args` 排序后 `|` 连接），
 * 只是每个参数先过脱敏。**只用于落库**——重复判定仍然用原文签名，
 * 因为脱敏会把不同的密钥值折叠成同一个 `[redacted]`，拿它判重会误拦。
 */
function redactedToolSignatureText(toolCalls: ToolCall[]): string {
  return toolCalls
    .map((tc) => `${tc.function.name}:${redactArgsInText(tc.function.arguments)}`)
    .sort()
    .join('|')
}

export function capRedactedToolSignature(toolCalls: ToolCall[]): string | undefined {
  return capTraceText(redactedToolSignatureText(toolCalls))
}

/**
 * trace 的 `tool_args` / `tool_result` 写库口径：**先脱敏、再截断**。
 *
 * 顺序不能反：`capTraceText` 会在 4000 字符处切断。若先截断再脱敏，
 * 恰好跨边界的密钥会被切成两半——半截密钥仍然是密钥（`api_key=sk-li` 这类前缀
 * 有的服务照样能猜），而脱敏规则再也拼不回原形态。所以这里必须先让规则跑完，
 * 再让 capTraceText 封顶；截断提示里的"完整 N 字符"因此是**脱敏后**的长度。
 *
 * 只处理诊断账本这一列；`messages.content` 是权威原文，卸载文件是它的缓存，
 * 两者都不在这里改（否则回放会看到被改写过的"原文"）。
 */
export function capRedactedTraceText(value: string | null | undefined): string | undefined {
  const raw = value ?? ''
  if (!raw) return undefined
  // 工具返回值常常就是 JSON（`fs_read` 这类直接 stringify 结果体）。若只走文本规则，
  // `"api_key":"xxx"` 的键名与冒号之间隔着一个引号，`api_key\s*[:=]` 命中不到；
  // 所以像 JSON 的先尝试一次参数级脱敏，解析失败（纯文本 / 被定界标记包住）再退回文本规则。
  const text = JSON_HEAD_RE.test(raw.trimStart()) ? redactArgsInText(raw) : redactSecretsInText(raw)
  return capTraceText(text || undefined)
}

/**
 * trace 的 `error` 写库口径（v56 收尾）：与 `tool_args` / `tool_result` **同一套规则**——自由文本先脱敏、再截断。
 * 这一列实际装两类东西，不能一刀切：
 * 1) 结构化状态码（`empty_response` / `bad_tool_call_block` / `tools_unsupported_fallback`）——
 *    前端和判据按字面认（`error === 'empty_response'`），改写等于改协议，原样保留；
 * 2) 自由文本（工具报错原文、LLM 报错、`重复工具调用已拦截：<签名>`）——
 *    provider 常在报错里回显密钥，走 `capRedactedTraceText`。
 *    其中重复签名所在的那串在调用点已按 `name:args` 逐参脱敏（保留结构，只折掉参数值），
 *    这里再过一遍文本规则是幂等的；封顶（4000）只在 safeTrace 这一处做一次。
 * 顺序不能反：先截断会让跨边界的半截密钥逃过规则（见 `capRedactedTraceText` 的说明）。
 */
const STRUCTURED_TRACE_ERRORS = new Set(['empty_response', 'bad_tool_call_block', 'tools_unsupported_fallback'])

export function redactTraceError(error: string | null | undefined): string | undefined {
  if (!error) return undefined
  if (STRUCTURED_TRACE_ERRORS.has(error)) return error
  return capRedactedTraceText(error)
}

/** 安全写入 trace，防止 DB 问题阻塞主流程 */
function safeTrace(rec: Parameters<typeof agentTraceRepo.insert>[0]): void {
  try {
    agentTraceRepo.insert({
      ...rec,
      // error 列只在这一道口收口：结构化状态码原样、自由文本先脱敏再截断（见 redactTraceError）
      error: redactTraceError(rec.error),
      parentRequestId: traceParents.get(rec.requestId) ?? null,
      model: rec.model ?? traceModels.get(rec.requestId)
    })
  } catch (e) {
    logger.warn(`[agent] trace 写入失败: ${errMsg(e)}`)
  }
}

/**
 * 安全获取 trace 统计（口径见 `AgentRunStats`：token 含子 run，步数/耗时算主干）。
 * §396：读不出来时回 **null**，不再回 `{0,0,0}` 那份默认值——那一发失败摆出来的三个 0
 * 与"这轮确实一步都没跑成"在屏上同一个形状，而 DONE 事件旁边就带着我们知道的真步数，
 * 谎是可以在源头避免的。表不存在那一档注释原先写过，但迁移链里 `agent_traces` 一直在建，
 * 真实的抛出来源是库被关／SQL IO 错（U 盘场景），所以"读不出来"是要上屏的一档，不是默认值。
 */
function safeTraceStats(requestId: string): AgentRunStats | null {
  try {
    return agentTraceRepo.statsByRequest(requestId)
  } catch (e) {
    logger.warn(`[agent] trace 统计失败: ${errMsg(e)}`)
    return null
  }
}

/**
 * 金额预算触顶后的固定收尾文案（用户可见，随 assistant 消息落库）。
 * 语义对齐子 run 的 RunBudget 触顶：带着已完成的部分收敛，而不是抛错让整轮作废。
 * 主进程没有 i18n，这里与引擎其它用户可见文案一样写中文；四条提示语在渲染端（toast）。
 */
function budgetStopText(over: {
  scope: 'daily' | 'monthly'
  limit: number
  symbol: string
}): string {
  const scopeLabel = over.scope === 'daily' ? '今日' : '本月'
  return `（已达到${scopeLabel}预算上限 ${over.symbol}${over.limit.toFixed(2)}，本轮已停止继续调用模型；已完成的部分保留。）`
}

const LOOP_TIMEOUT_MS = 5 * 60 * 1000 // 5 分钟整体超时
const TOOL_TIMEOUT_MS = 30_000 // 单个工具调用超时
const MAX_CONTEXT_MESSAGES = DEFAULT_MESSAGES_WHEN_WINDOW_UNSET // 未声明上下文窗口时的既有口径：最近 30 条（不含 system）
/**
 * 声明了窗口时的条数硬上限（V4-Iter-234）。为什么放开还要留一条上限：
 * token 预算放开的是"比 30 条更多"，不是"无限"——一条 200 轮的老会话按预算可能全塞得下，
 * 但那已经不是"最近的上下文"而是把整本日志重发一遍。
 */
const MAX_CONTEXT_MESSAGES_CEILING = 120
/**
 * 主推理步请求的输出预算（engine 里那一发 streamChat 的 maxTokens 用它）。
 * 窗口算术要把这一段先扣掉才算得准，所以**请求侧与预算侧共用这一个数**——
 * 两处各写一个 4096，将来改一处就会让"发出去多少"与"预留多少"漂移。
 */
const AGENT_OUTPUT_RESERVE_TOKENS = DEFAULT_AGENT_OUTPUT_TOKENS
/**
 * 早期对话摘要为窗口预留的量：规则摘要的上限是 HISTORY_TOTAL_TOKENS=1200，
 * LLM 摘要那一条走 maxTokens=800、且提示词写"不超过 300 字"。取 1500 覆盖两者，
 * 因为预留算少了就等于答应带历史却装不下——宁可先扣。
 */
const CONTEXT_SUMMARY_RESERVE_TOKENS = 1500
/**
 * 图片的估算额度：**不按 base64 长度估**。视觉 token 与字节数不成比例（一张 1MB 的图
 * base64 后是百万级字符，按 estimateTokens 会把整段历史挤光），本仓没有实测过真实视觉
 * token 数，未实测前给一个固定额度，并把它单独放出来好让日后一次实测能一处改掉。
 */
/** 工具结果在上下文中的预算：P1-1 校准后的 token 数（替代原 2000 字符硬截，中文/ASCII 同预算不同字符数） */
const MAX_TOOL_RESULT_TOKENS = 1000
const MAX_MESSAGE_SOURCES = 12 // 单条最终回答最多挂多少个引用来源
const MAX_LLM_RETRIES = 2 // LLM 调用失败重试次数（网络抖动/5xx），不含首次
/**
 * 429 单独给更宽的预算：限流是"等一会儿就好"，重试次数与网络抖动不是一回事。
 * 为什么不连它一起提到 5：5xx/超时多试几次往往只是把同一份上下文再付一遍钱。
 */
const MAX_RATE_LIMIT_RETRIES = 5
const RETRY_BASE_DELAY_MS = 1000 // 重试退避基数（指数退避：1s → 2s → 4s…）
/** 单次退避上限：服务端给 `Retry-After: 600` 时不替用户睡十分钟才失败 */
const MAX_RETRY_DELAY_MS = 30_000
const MAX_REPEAT_TOOL_CALLS = 2 // 相同工具+参数连续调用次数阈值，超过则触发反思（防止死循环）
const PLAN_SKIP_MIN_CHARS = 30 // 单行输入不超过此长度时跳过规划阶段（问候/闲聊/一句话问答不值得多花一次 LLM 往返）

// ─── 状态机编排 ─────────────────────────────────────────────────
// Agent 运行状态：llm（调用 LLM）→ tools（执行工具）→ llm → ... → final（最终回答）
// 超步数时进入 degrade 降级。后续可扩展 reflect（反思）、route（路由）等节点。
type AgentState = 'llm' | 'tools' | 'final'

/** Agent 单次运行的共享上下文，供各状态节点读写。 */
interface AgentRunContext {
  requestId: string
  conversationId: string
  /** 144：子 run 沿用父的助手（权限与提示词同源），委派时按它建子会话 */
  assistantId: string | null
  /** 144：委派出来的子 run 指回的父 request；用户自己发起的运行是 null */
  parentRequestId: string | null
  /** 144：整棵编排树共享的 LLM 调用预算（子 run 拿的是同一个对象引用） */
  budget: RunBudget
  /** 144：这一轮是不是子 run（子级不再看见 delegate_task，也不许再往下派） */
  asChild: boolean
  /**
   * 145：这条编排会不会走 embedding 检索链（助手绑了知识库，或工具面里有 kb_search）。
   * 它是"跨模型角色"的第二条合取——子 run 继承父的工具面与助手，所以这个事实**在父 run 就能定**，
   * 不必等到委派时再猜。低配档被逐的那次实测正是"一个 embed 进来把对话模型顶出去"（M10）。
   */
  childUsesRetrieval: boolean
  /**
   * 150：检索链里的那台 embedding **会不会落在本机推理端点**（`role-facts.ts` 算的）。
   * 第二条合取要的是这个，不是上面那个——内置那路 embedding 走 CPU、云端 embedding 不碰这张卡，
   * 拿 M10 当它们的理由就是撒谎。两个事实分开存，是为了让"走了检索链但不吃显存"这一格可断言。
   */
  retrievalHitsLocalEndpoint: boolean
  target: ChatTarget
  /** 模式 4 降级目标：用户选的云端 target（localPrimary 策略才有，Ollama 明确失败时用） */
  cloudFallbackTarget?: ChatTarget
  /** 路线④深化：cloudPrimary Agent 运行遇云端不可达时的本地回落候选（仅本地通过 toolsProven 门禁才有） */
  offlineFallbackTarget?: OfflineFallback | null
  /** 路线④深化：本轮是否已尝试过 Agent 离线回落（每轮至多一次） */
  offlineFallbackTried?: boolean
  /** 路线④深化：本轮是否真的回落到了本地（DONE routeMeta 据此改写原因码，不置 fromFallback） */
  offlineFallbackUsed?: boolean
  /** 路由决策时是否因 Ollama 未配置而预降级；明确失败降级时也会置位，DONE 事件据此提示 */
  fromFallback: boolean
  /** 本轮模型策略：localOnly 时任何出口都不许换到云端（委派/备用/降级全挡） */
  strategy: ModelStrategy
  /** 路由决策原因码：privacy_sensitive_to_local 时禁止换到云端备用（换台等于把敏感内容送出机） */
  routeReasonCode?: RouteDecision['reasonCode']
  /**
   * §237：这一轮已经用过那唯一一次"换备用"没有。**只许换一次**，所以这个事实必须挂在 run 上，
   * 而不是靠"备用表和主表不一样"去推断。子 run 一律不看备用（角色归因与容量算术都按那台模型算）。
   */
  fallbackTried: boolean
  messages: AdapterChatMessage[]
  master: AbortController
  userMsg: MessageRecord
  tools: ToolSchema[]
  /** 全量授权面（分组裁剪之前，已过委派/子级过滤）；收窄侧兜底重试用 */
  fullTools: ToolSchema[]
  /** 本轮是否允许一次全量兜底（grouped 侧；full 侧不需要） */
  fallbackEnabled: boolean
  /** 兜底是否已用掉：空集或模型声称无工具，整轮只给一次，绝不循环 */
  surfaceFallbackUsed: boolean
  allowedToolIds: Set<string>
  defaultParams: Record<string, unknown>
  sources: MessageSource[]
  /** P0-2b：首轮 {{knowledge}} 检索的事实（没触发/0 命中/失败都如实记，随最终回答落库并随 done 下发） */
  retrieval: MessageRetrieval
  /** 助手绑定的 + 本轮用户 @ 引用的知识库 id 列表，按次运行透传给 kb_search 工具 */
  kbIds: string[]
  /** §236：这次运行绑定的技能 id——load_skill 唯一的可读范围，与 buildSkillsContext 同一个来源 */
  skillIds: string[]
  emit: <T>(channel: string, payload: T) => void
  unattended: boolean
  // 运行时可变状态
  stepCount: number
  maxSteps: number // 步数预算上限（首次触顶重规划后 += budget.replanExtraSteps）
  /** 阶段 3：本 run 的能力档位与执行预算（run 级常量，派生自模型自身信号） */
  scaffoldingTier: ScaffoldingTier
  scaffoldingBudget: ScaffoldingBudget
  retriedEmpty: boolean // 空响应已重试过一次（本地小模型可能返回空 content + 空 tool_calls）
  /** 本轮主推理步的输出预算（窗口算术与请求侧共用；云模型/思考模型按能力放宽） */
  outputReserveTokens: number
  /** 规划时解析出的声明窗口；运行中水位治理按它计算，回退到未声明窗口的模型时仍可兜底 */
  declaredWindow: number | null
  /** 初始工具面 token 估算；运行中每步会按当前 tools 重算（system 已在 messages 里，不重复计入） */
  fixedTokens: number
  /** 当前轮用户消息对象引用：运行中裁剪只发生在它之前，不误伤文本协议的工具结果 user 消息 */
  currentTurnUserMessage: AdapterChatMessage | null
  /** tool_call_id → 冷文件路径；清理旧工具结果时给模型留可回查线索 */
  toolColdRefs: Map<string, string>
  /** 上下文超长（服务端 400）已做紧急治理并重试过一次（每轮 run 只做一次） */
  contextOverflowRetried: boolean
  /** 上下文管理 P2：组装时算好的固定类别 token 与窗口口径 */
  contextMeta: ContextSnapshotMeta
  /** 上下文管理 P2：运行中治理累计的裁剪计数（随最终回答落库） */
  contextTrim: ContextTrimCounters
  /** 上下文管理 P2：最近一次 LLM 步发出的上下文快照（不含缓存观测） */
  lastContextSnapshot: ContextSnapshot | null
  // 模型不支持原生 function calling 时自动降级的文本协议模式（ReAct 兜底）：
  // 工具清单注入 system prompt，模型用 ```tool_call 围栏声明调用，引擎抽取后走原执行链
  textProtocolMode: boolean
  /**
   * 文本协议模式的工具调用交接。协议模式刻意不把 `tool_calls` 挂回上下文消息（见 runLLMStep
   * 的剥离注释：不支持 tools 的端点收到该字段会 400），而 runToolsStep 原先**只**从最后一条
   * assistant 消息取调用 —— 两条各自成立，合起来就是"围栏抽出来了却永远不执行"。
   */
  pendingToolCalls: ToolCall[] | null
  retriedBadCall: boolean // 文本协议下 tool_call 围栏 JSON 已纠错过一次（防无限重试）
  pendingAssistantMsgId: string // 当前轮 streaming 占位消息 id（写入终态后清空），供 catch 清理避免 UI 卡「思考中」
  finalContent: string
  finalMessageId: string
  lastAssistantMsgId: string // 上一步 LLM 产出的 assistant 消息 DB id，供 tool 消息 parentId 引用
  recentToolSignatures: string[] // 最近几步工具调用签名，用于检测死循环（相同工具+参数重复调用）
  /** v66：已经进入过几次工具步。>0 ⇒ 可能已有副作用，重启对账只能判"重来" */
  toolStepsDone: number
  /** 本轮最近一次 todo_write 的清单状态；final 前用于防止“验证做了但 todo 没闭环” */
  latestTodoClosure: TodoClosureSnapshot | null
  /** todo 收尾提醒只注入一次，避免模型忽略后无限循环 */
  todoClosureReminded: boolean
  /** 计划收尾提醒只注入一次，避免模型忽略后无限循环 */
  planClosureReminded: boolean
  /** 本轮最近一次删除类 shell 命令的复查要求；final 前防止“口头声称已删除但没查” */
  pendingDeleteVerification: ShellDeleteVerification | null
  /** 删除复查提醒只注入一次，避免模型忽略后无限循环 */
  deleteVerificationReminded: boolean
  // ---- U-07 目录模式（默认关；off 时下面三格保持空档形状） ----
  /** 本 run 已通过 tools_load 显式装载的组；关键词命中之外的模型自取通道 */
  loadedToolGroups: Set<ToolGroupId>
  /** 本 run 开局关键词命中的组（词表闭环口径：tools_load 装载组里不在集合内的是漏判信号） */
  keywordGroups: Set<ToolGroupId>
  /** 目录模式是否在本 run 生效（grouped 面 + 开关开 + 非文本协议 + 未走空集兜底） */
  catalogActive: boolean
  /** 当前仍在「可装载目录」里的工具；装载成功后同步收缩并回写提示词目录段 */
  catalogHeldBack: ToolSchema[]
  // ---- 局部重规划（P1）：执行途中修订剩余计划 ----
  /** 助手角色描述（规划/局部重规划共用，避免两处口径不一致） */
  assistantRole: string
  /** 本轮工作目录（局部重规划提示词里告知环境） */
  runWorkspaceDir: string | null
  /** 规划阶段产出的结构化计划；legacy 文本计划时为 null */
  currentPlan: AgentPlan | null
  /** 最近几步工具结果摘要（供局部重规划参考，只保留最近若干条） */
  recentToolResults: RecentToolResult[]
  /** 连续多少个工具步全部失败（成功一步即清零） */
  consecutiveFailedToolSteps: number
  /** 本轮已触发过几次局部重规划（上限本 run 预算的 maxLocalReplans） */
  localReplanCount: number
  /** 待处理的局部重规划请求（由工具步或插话设置，下一轮 llm 步执行） */
  pendingLocalReplan: { trigger: LocalReplanTrigger; detail: string } | null
}

/**
 * 一次已备妥、**还没发出任何请求**的子 run（145 把"判定"与"发起"拆成两半，才能把 B80 证成
 * "判据没过 ⇒ 第二台端点收到 0 次请求"，而不是"界面上看着像被拦住了"）。
 */
interface PreparedDelegation {
  tc: ToolCall
  role: DelegateRole
  /** 子 run 实际落点（可能与父不同模型/不同 provider） */
  target: ChatTarget
  /** 是否真的换了模型（同模型时 145 的跨模型判据不适用） */
  distinct: boolean
  /** 落点是否本地回环端点 ⇒ 这一批子 run 整体按串行走 */
  endpointLocal: boolean
  plan: ChildRunPlan
}

// Agent 默认系统提示词（V4-Iter-97 契约：不含 {{tools}} 文本清单）已拆到独立轻模块
// （U-07 第一步：静态开销探针要同尺度量，engine 的 import 链太重）。
import { DEFAULT_AGENT_PROMPT, resolveSystemPrompt } from './default-agent-prompt'
import { isCompactAgentPromptEnabled } from './compact-prompt-prefs'
import { resolveScaffoldingTier, type ScaffoldingTier } from '../../shared/scaffolding-tier'
import { resolveScaffoldingBudget, buildScaffoldingObservation, type ScaffoldingBudget } from '../../shared/scaffolding-budget'
import {
  calibrateTokens,
  estimateTokens,
  estimateRouteTokens,
  estimateAdapterMessageTokens,
  normalizeCalibrationFactor,
  resolveKnowledgeContextMaxChars,
  resolveTextAttachmentMaxChars
} from './token-estimate'
export { estimateAdapterMessageTokens } from './token-estimate'
import { getModelCapabilitiesSync } from './model-capability-cache'
// 保留从这里导出以兼容既有调用/测试（探针与 agent-prompt-tools.test.ts）
export { DEFAULT_AGENT_PROMPT, estimateTokens }

import { resolveAgentToolPermissions, toolPermissionsSignature } from './tool-permissions'
// 策略屏与 Agent 运行共用同一份解析；保留从这里导出以兼容既有调用/测试
export { resolveAgentToolPermissions }

/** 与 shared/text-tool-protocol 的注入段标题一致，用作"是否已注入"的幂等标记 */
const PROTOCOL_MARKER = '## 工具调用协议'

/**
 * 幂等地把文本协议说明注入 system prompt——自动降级与用户显式开关共用这一条。
 * 必须幂等：重试循环里每步都会调它，重复注入会把这段固定开销按步数翻倍。
 * 返回是否发生了注入（调用方据此决定要不要写"已切换"提示）。
 */
export function ensureProtocolPrompt(messages: AdapterChatMessage[], tools: ToolSchema[]): boolean {
  const sys = messages[0]
  if (!sys || sys.role !== 'system' || typeof sys.content !== 'string') return false
  if (sys.content.includes(PROTOCOL_MARKER)) return false
  messages[0] = { ...sys, content: sys.content + buildTextProtocolPrompt(tools) }
  return true
}

/**
 * 文本协议模式下上下文里不该再出现 `tool_calls` 字段——那正是端点报 400 的东西。
 * 本轮新产出的 assistant 消息已在推送处剥离，但**跨轮历史是 buildContext 从 DB 还原的**
 * （那里 assistant.tool_calls 会被填回来），所以进入协议模式时要把整份上下文清一遍。
 */
export function stripToolCallsFromContext(messages: AdapterChatMessage[]): void {
  for (const m of messages) {
    if (m.role === 'assistant' && m.tool_calls) delete m.tool_calls
  }
}

/**
 * `'*'` 授权下被"只给内置"这条口径挡在外面的 MCP 工具数（V4-Iter-110 收紧的可观测性）。
 * 收紧本身是静默的：用户看到的就是"模型不干活"，所以要把"有多少工具是被授权规则挡掉的"
 * 算出来给他看——只在零调用时提示，避免每次运行都骚扰。
 */
export function countMcpHeldBack(permissions: string[], allTools: ToolSchema[]): number {
  if (!permissions.includes('*')) return 0
  return allTools.filter((t) => t.source === 'mcp' && !permissions.includes(t.id)).length
}

type EmitFn = (channel: string, data: unknown) => void

/**
 * 规划阶段跳过启发式（降低首响延迟：规划是首轮前的一次额外 LLM 往返）。
 * 跳过条件：
 * 1. 无可用工具 → 规划出的步骤没有工具可执行，规划无意义；
 * 2. 输入为不超过 PLAN_SKIP_MIN_CHARS 的单行文本 → 大概率是问候/闲聊/一句话问答，
 *    主提示词已含任务拆解引导，无需额外规划。
 * 3. 能力档为 strong（阶段 3）→ 强模型自己就会拆解，外壳不再多插入一次规划往返，
 *    把规划权交回模型。tier 省略时维持旧口径（既有调用与测试零回归）。
 */
export function shouldSkipPlanning(
  content: string,
  toolCount: number,
  tier?: ScaffoldingTier
): boolean {
  if (tier === 'strong') return true
  if (toolCount === 0) return true
  const trimmed = content.trim()
  return trimmed.length < PLAN_SKIP_MIN_CHARS && !trimmed.includes('\n')
}

/**
 * 重规划提示文本：首次超步数时注入（仅内存上下文，不持久化），
 * 引导 LLM 评估进度、聚焦剩余关键步骤；任务实质完成时直接给最终回答。
 */
export function buildReplanPrompt(executedSteps: number, extraSteps: number): string {
  return `[系统提示] 已执行 ${executedSteps} 步，达到初始步数上限。请快速评估进度：哪些子任务已完成、哪些还未完成？聚焦最关键的剩余步骤继续执行（已追加 ${extraSteps} 步预算）；如果任务实质上已完成，请直接给出最终回答，不要再调用工具。不要再说“最后一步”后继续调用工具：这次是系统明确追加的预算，不是你自行判断的“最后一步”。`
}

// token 估算（CJK ≈ 0.7 token/字，其他 ≈ 4 字符/token）已拆到 ./token-estimate
// （U-07 第一步：探针与引擎的历史窗口预算必须用同一把尺子），此处保留导出兼容。
const HISTORY_USER_TOKENS = 120 // 历史摘要单条 user 消息预算
const HISTORY_ASSISTANT_TOKENS = 80 // 历史摘要单条 assistant 消息预算
const HISTORY_TOOL_TOKENS = 80 // 历史摘要普通工具结果预算
const HISTORY_LAST_TOOL_TOKENS = 600 // 历史摘要「最后一条工具结果」预算（携带后续推理依赖的状态）
const HISTORY_TOTAL_TOKENS = 1200 // 历史摘要总预算
const LLM_SUMMARY_LINE_TOKENS = 80 // LLM 摘要输入单条 user/assistant 消息预算
const LLM_SUMMARY_TOOL_TOKENS = 40 // LLM 摘要输入单条工具结果预算
const LLM_SUMMARY_INPUT_TOKENS = 1200 // LLM 摘要输入总预算

/**
 * 按 token 预算截断文本：预算内原样返回；超预算时二分查找最大前缀（确定性），
 * 截断后追加 '…'（为省略号预留 1 token）。
 */
export function cutToTokens(text: string, maxTokens: number): string {
  if (Number.isNaN(maxTokens) || maxTokens <= 0) return ''
  if (estimateTokens(text) <= maxTokens) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (estimateTokens(text.slice(0, mid)) + 1 <= maxTokens) lo = mid
    else hi = mid - 1
  }
  return text.slice(0, lo) + '…'
}

/**
 * 从早期对话消息生成文本摘要（不调用 LLM，基于规则的精简提取）。
 * 优化：保留早期消息中「最后一条工具结果」较完整内容（最多 HISTORY_LAST_TOOL_TOKENS），
 * 因为它通常携带后续推理依赖的状态；其余内容按 token 预算截断，防止 token 溢出。
 */
export function buildHistorySummary(earlyMsgs: MessageRecord[]): string {
  const lines: string[] = []
  // 定位早期消息中最后一条 tool 消息的索引，用于保留完整结果
  let lastToolIdx = -1
  for (let i = earlyMsgs.length - 1; i >= 0; i--) {
    const m = earlyMsgs[i]
    if (!m) continue
    if (m.status === 'done' && m.role === 'tool') {
      lastToolIdx = i
      break
    }
  }
  for (let i = 0; i < earlyMsgs.length; i++) {
    const m = earlyMsgs[i]
    if (!m) continue
    if (m.status !== 'done') continue
    if (m.role === 'user') {
      lines.push(`用户: ${cutToTokens(m.content, HISTORY_USER_TOKENS)}`)
    } else if (m.role === 'assistant') {
      lines.push(`助手: ${cutToTokens(m.content.replace(/\n+/g, ' '), HISTORY_ASSISTANT_TOKENS)}`)
    } else if (m.role === 'tool') {
      try {
        const tr = JSON.parse(m.content) as ToolResult
        // 最后一条工具结果保留较完整内容（HISTORY_LAST_TOOL_TOKENS），其余截断
        const limit = i === lastToolIdx ? HISTORY_LAST_TOOL_TOKENS : HISTORY_TOOL_TOKENS
        lines.push(`工具[${tr.name}]: ${cutToTokens(tr.content.replace(/\n+/g, ' '), limit)}`)
      } catch (e) { logger.debug('[buildHistorySummary] tool_result JSON.parse skip:', e) }
    }
  }
  // 限制摘要总 token 预算
  return cutToTokens(lines.join('\n'), HISTORY_TOTAL_TOKENS)
}

/**
 * 旁路 LLM 调用的用量落库（规划/摘要/降级）。
 * 与主步 usage 分表存：不污染逐轮明细；失败静默忽略，绝不打断对话主链路。
 * 落库成功后立刻跑一次 80% 软预警检查，让旁路花费也能触发提醒。
 */
function recordSideCallUsage(
  kind: UsageSideCallKind,
  meta: { conversationId: string; requestId: string; stepIndex?: number },
  providerId: string | null,
  model: string | null,
  usage: UsageStats | undefined
): void {
  if (!usage) return
  try {
    usageEventRepo.insert({
      conversationId: meta.conversationId,
      requestId: meta.requestId,
      stepIndex: meta.stepIndex ?? null,
      kind,
      providerId,
      model,
      usage
    })
    checkAndBroadcastBudgetWarnings()
  } catch (e) {
    logger.warn(`[agent] 旁路调用用量落库失败（${kind}，已忽略）: ${errMsg(e)}`)
  }
}

/**
 * 用 LLM 生成对话历史摘要，失败/超时时降级为规则摘要。
 * 输入限制在 LLM_SUMMARY_INPUT_TOKENS 内避免 token 溢出，输出限制 800 token。
 */
export async function summarizeHistoryWithLLM(
  earlyMsgs: MessageRecord[],
  adapter: ReturnType<typeof providerManager.getAdapter>,
  model: string,
  signal: AbortSignal,
  meta: { conversationId: string; requestId: string; providerId: string }
): Promise<string> {
  // P0-3：同会话同批 early 命中缓存直接复用（多模型对比不再每个目标各调一次）；
  // 若本次 early 只是在旧缓存基础上追加，则只总结新增部分做增量合并。
  // key 带上内容长度与状态：同 id 被编辑后不会误命中旧摘要。
  const earlyKeys = earlyMsgs.map((m) => `${m.id}:${m.content.length}:${m.status}`)
  const cached = lookupHistorySummary(meta.conversationId, earlyKeys)
  if (cached?.kind === 'exact') return cached.entry.summary
  // 并发多目标同批 early：单飞共享一次 LLM 调用，避免"都还没写缓存 ⇒ 各调一次"
  return shareHistorySummaryCall(meta.conversationId, earlyKeys, () =>
    summarizeHistoryWithLLMInner(earlyMsgs, adapter, model, signal, meta, earlyKeys)
  )
}

/** 内存 LRU → 持久化表（P0-3）：命中后回填内存，后续调用不再读库 */
function lookupHistorySummary(
  conversationId: string,
  earlyKeys: string[]
): ReturnType<typeof getCachedHistorySummary> {
  const mem = getCachedHistorySummary(conversationId, earlyKeys)
  if (mem) return mem
  try {
    const persisted = historySummaryRepo.get(conversationId)
    if (!persisted) return null
    const hit = matchHistorySummary(
      conversationId,
      persisted.coveredKeys,
      persisted.summary,
      earlyKeys
    )
    if (hit) putCachedHistorySummary(conversationId, hit.entry.coveredIds, hit.entry.summary)
    return hit
  } catch (e) {
    // 摘要持久化是加速层：读库失败按未命中处理，不能挡住对话主链路
    logger.debug('[summarizeHistoryWithLLM] 读取持久化摘要失败（按未命中处理）:', e)
    return null
  }
}

function persistHistorySummary(conversationId: string, coveredKeys: string[], summary: string): void {
  try {
    historySummaryRepo.upsert(conversationId, coveredKeys, summary)
  } catch (e) {
    logger.debug('[summarizeHistoryWithLLM] 持久化摘要失败（已忽略）:', e)
  }
}

async function summarizeHistoryWithLLMInner(
  earlyMsgs: MessageRecord[],
  adapter: ReturnType<typeof providerManager.getAdapter>,
  model: string,
  signal: AbortSignal,
  meta: { conversationId: string; requestId: string; providerId: string },
  earlyKeys: string[]
): Promise<string> {
  // 单飞等待期间可能已有别的调用写入缓存，进来先再查一次
  const cached = lookupHistorySummary(meta.conversationId, earlyKeys)
  if (cached?.kind === 'exact') return cached.entry.summary
  const incremental = cached?.kind === 'prefix'
  const toSummarize = incremental ? earlyMsgs.slice(cached.entry.coveredIds.length) : earlyMsgs

  // 把待摘要消息压缩为简短文本（每条按 token 预算截断），作为摘要输入
  const lines: string[] = []
  for (const m of toSummarize) {
    if (!m || m.status !== 'done') continue
    if (m.role === 'user') lines.push(`用户: ${cutToTokens(m.content, LLM_SUMMARY_LINE_TOKENS)}`)
    else if (m.role === 'assistant') lines.push(`助手: ${cutToTokens(m.content, LLM_SUMMARY_LINE_TOKENS)}`)
    else if (m.role === 'tool') lines.push(`工具结果: ${cutToTokens(m.content, LLM_SUMMARY_TOOL_TOKENS)}`)
  }
  const input = cutToTokens(lines.join('\n'), LLM_SUMMARY_INPUT_TOKENS)
  if (incremental && !input.trim()) {
    putCachedHistorySummary(meta.conversationId, earlyKeys, cached.entry.summary)
    persistHistorySummary(meta.conversationId, earlyKeys, cached.entry.summary)
    return cached.entry.summary
  }
  const prompt = incremental
    ? `已有对话摘要：\n${cached.entry.summary}\n\n请把以下新增对话合并进摘要，保留关键信息：用户的核心需求、已执行的工具调用及重要结果、达成的结论。用简洁的中文，不超过 300 字。\n\n${input}`
    : `请简要总结以下对话历史，保留关键信息：用户的核心需求、已执行的工具调用及重要结果、达成的结论。用简洁的中文，不超过 300 字。\n\n${input}`

  // 金额预算闸：摘要也是一次 LLM 调用。触顶时不再发这一发，直接走规则摘要（不阻塞上下文组装）。
  // 这一发的 usage 计入总用量（usage_events.kind='summary'），与主循环同一单价口径。
  if (usageService.getHardBlockExceeded()) return buildHistorySummary(earlyMsgs)

  try {
    const result = await adapter.streamChat(
      [{ role: 'user', content: prompt }],
      { model, signal, maxTokens: 800, temperature: 0.3 },
      { onDelta: () => {} }
    )
    recordSideCallUsage('summary', meta, meta.providerId, model, result.usage)
    const summary = (result.content || '').trim()
    if (summary) {
      putCachedHistorySummary(meta.conversationId, earlyKeys, summary)
      persistHistorySummary(meta.conversationId, earlyKeys, summary)
      return summary
    }
    return buildHistorySummary(earlyMsgs)
  } catch (e) {
    // LLM 摘要失败（网络/离线/超时）：降级为规则摘要（不写缓存，下次还可重试 LLM）
    logger.debug('[summarizeHistoryWithLLM] LLM 摘要降级:', e)
    return buildHistorySummary(earlyMsgs)
  }
}

/**
 * 从 AdapterChatMessage.content 提取纯文本。
 * content 可能是 string（常规文本）或 MessageContentPart[]（多模态，text + image_url 混合）。
 */
function extractTextContent(content: string | MessageContentPart[] | undefined): string {
  if (!content) return ''
  if (typeof content === 'string') return content
  // 多模态数组：只拼 text 部分
  return content
    .filter((p): p is MessageContentPart & { type: 'text'; text: string } => p.type === 'text' && !!p.text)
    .map(p => p.text)
    .join('\n')
}

/**
 * 跟进推荐：基于最近一轮对话的最后一问一答，让模型生成 2-3 个建议跟进问题。
 * fire-and-forget 语义——done 事件发出后异步跑，不阻塞用户看到"思考完成"。
 * 失败（限流/离线/超时/空结果）静默吞掉，不影响任何既有流程。
 * maxTokens 300、temperature 0.7，一次调用成本极低。
 */
async function generateSuggestions(
  messages: AdapterChatMessage[],
  target: ChatTarget,
  finalMessageId: string,
  conversationId: string,
  requestId: string,
  emit: (channel: string, data: unknown) => void
): Promise<void> {
  // 取最后一条 user + 最后一条 assistant，避免把完整上下文再发一遍浪费 token
  const lastUser = [...messages].reverse().find(m => m.role === 'user')
  const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant')
  if (!lastUser || !lastAssistant) return
  // content 可能是多模态数组（vision），只取文本部分
  const userText = extractTextContent(lastUser.content)
  const asstText = extractTextContent(lastAssistant.content)
  if (!userText || !asstText) return

  // 金额预算闸：与 summarizeHistoryWithLLM 同口径——hard block 时不发这一发
  if (usageService.getHardBlockExceeded()) return

  // 健康探测闸：Ollama 没启动就省这发网络请求——云端 provider 默认可达
  if (!(await providerManager.isProviderReachable(target.providerId))) return

  const prompt = [
    '根据这一轮对话，给出 2-3 个用户接下来可能想问的跟进问题。',
    '要求：',
    '- 用中文、简短、口语化',
    '- 每条一行，不要编号、不要前缀、不要引号',
    '- 如果无法生成合适的跟进问题，返回空行即可',
    '',
    `用户最后问：${cutToTokens(userText, 300)}`,
    `助手回答：${cutToTokens(asstText, 500)}`
  ].join('\n')

  let adapter: ReturnType<typeof providerManager.getAdapter>
  try {
    adapter = providerManager.getAdapter(target.providerId)
  } catch {
    return // provider 不存在，静默跳过
  }

  try {
    const signal = new AbortController().signal // 这一发独立 abort，不跟主 run 绑
    const result = await adapter.streamChat(
      [{ role: 'user' as const, content: prompt }],
      { model: target.model, signal, maxTokens: 300, temperature: 0.7 },
      { onDelta: () => {} }
    )
    const raw = (result.content ?? '').trim()
    if (!raw) return
    // 解析：按换行分，过滤空行，取前 3 条
    const lines = raw
      .split(/\r?\n/)
      .map(s => s.trim())
      // 去掉模型可能加的 "- " / "1. " / "1、" 前缀
      .map(s => s.replace(/^[-*\d\.\、\)\]]+\s*/, ''))
      .filter(s => s.length >= 4 && s.length <= 80)
    const suggestions = [...new Set(lines)].slice(0, 3)
    if (suggestions.length === 0) return
    emit(IPC.AGENT_SUGGESTIONS_EVENT, {
      requestId,
      conversationId,
      finalMessageId,
      suggestions
    })
  } catch (e) {
    // 任何失败（网络/离线/限流/模型拒绝）静默吞——用户已经看到了回答，
    // 建议只是锦上添花，不值得为此弹错误或拖慢体验
    logger.debug('[generateSuggestions] 跟进推荐生成跳过:', errMsg(e))
  }
}

export function buildContext(
  history: MessageRecord[],
  systemPrompt?: string,
  opts?: { textAttachmentMaxChars?: number; imageCapStats?: ImageCapStats; calibrationFactor?: number | null }
): AdapterChatMessage[] {
  const out: AdapterChatMessage[] = []
  if (systemPrompt && systemPrompt.trim()) {
    out.push({ role: 'system', content: systemPrompt })
  }
  // 预收集历史中已被 tool 消息应答过的 toolCallId：
  // assistant.tool_calls 中没有对应 tool 结果的调用（中止/出错时的残留）必须剥离，
  // 否则严格 OpenAI 兼容端会因「tool_calls 未被应答」直接报 400。
  const answeredToolCallIds = new Set<string>()
  for (const m of history) {
    if (m.role !== 'tool' || m.status !== 'done') continue
    try {
      const tr = JSON.parse(m.content) as ToolResult
      if (tr?.toolCallId) answeredToolCallIds.add(tr.toolCallId)
    } catch (e) { logger.debug('[buildContext] tool_result 老格式跳过:', e) }
  }
  // 找到最后一条带图片的 user 消息索引：只有它需要携带 base64，
  // 更早的图片已在对应 assistant 回复中被 LLM 处理过，用文本占位避免多轮重复消耗 token。
  let lastImageUserIdx = -1
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]!
    if (m.role === 'user' && m.attachments?.some((a) => a.type === 'image')) {
      lastImageUserIdx = i
      break
    }
  }

  let awaitingAssistant = false
  for (let idx = 0; idx < history.length; idx++) {
    const m = history[idx]!
    if (m.status !== 'done') continue
    if (m.role === 'user') {
      // 如果用户消息带附件，还原为 multimodal content
      if (m.attachments && m.attachments.length > 0) {
        const textAttachments = m.attachments.filter(a => a.type === 'text')
        const imageAttachments = m.attachments.filter(a => a.type === 'image')
        // kb 类型附件不进上下文（kbId 已在发送时通过 kbRefs 参与检索）
        const text = appendTextAttachments(m.content, textAttachments, opts?.textAttachmentMaxChars)
        // 仅最后一条带图消息携带 base64；更早的图片用占位符引用，避免每轮重复发送
        if (imageAttachments.length > 0 && idx === lastImageUserIdx) {
          out.push({ role: 'user', content: buildImageParts(text, imageAttachments, opts?.imageCapStats) })
        } else if (imageAttachments.length > 0) {
          // 非最新图片：用文本占位（已在更早的回复中被处理）
          const placeholders = imageAttachments.map(a => `[图片: ${a.name}]`).join('、')
          out.push({ role: 'user', content: `${text}\n\n_${placeholders}（图片已在之前的回复中处理，此处省略原始数据以节省 token）_` })
        } else {
          out.push({ role: 'user', content: text })
        }
      } else {
        out.push({ role: 'user', content: m.content })
      }
      awaitingAssistant = true
    } else if (m.role === 'assistant' && awaitingAssistant) {
      const assistantMsg: AdapterChatMessage = { role: 'assistant', content: m.content }
      // 从 DB 还原 tool_calls（Agent 模式下 assistant 消息可能携带 tool_calls）
      if (m.toolCalls) {
        try {
          const parsed = JSON.parse(m.toolCalls)
          if (Array.isArray(parsed) && parsed.length > 0) {
            // 仅保留有 tool 结果应答的调用，剥离中止/失败残留的悬空 tool_calls
            const answered = (parsed as ToolCall[]).filter((tc) => answeredToolCallIds.has(tc.id))
            if (answered.length > 0) {
              assistantMsg.tool_calls = answered
            }
          }
        } catch (e) {
          logger.debug('[buildContext] tool_calls JSON.parse skip:', e)
        }
      }
      out.push(assistantMsg)
      awaitingAssistant = false
    } else if (m.role === 'tool' && out.length > 0) {
      // 工具结果之后的 assistant 消息是同轮 ReAct 推理的延续，必须进上下文
      awaitingAssistant = true
      // 还原上一轮 tool 消息
      try {
        const tr = JSON.parse(m.content) as ToolResult
        const lastAssistant = findLastAssistantWithToolCallId(out, tr.toolCallId)
        // 若没找到对应的 assistant.tool_calls，跳过该 tool 消息（避免 LLM API 报错）
        if (!lastAssistant) continue
        // 压缩恢复的历史工具结果（同样给定界：DB 里存的是原文，包装只发生在进上下文时）
        const truncated = wrapUntrusted(contextToolResult(m.id, typeof tr.content === 'string' ? tr.content : String(tr.content ?? ''), m.conversationId, opts?.calibrationFactor))
        out.push({
          role: 'tool',
          content: truncated,
          tool_call_id: tr.toolCallId,
          name: tr.name
        })
      } catch (e) {
        logger.debug('[buildContext] tool_msg 老格式跳过:', e)
      }
    }
  }
  return out
}

function findLastAssistantWithToolCallId(
  msgs: AdapterChatMessage[],
  toolCallId: string
): AdapterChatMessage | null {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (!m) continue
    if (m.role === 'assistant' && m.tool_calls?.some((tc: ToolCall) => tc.id === toolCallId)) {
      return m
    }
  }
  return null
}

// ─── 上下文窗口：按 token 预算裁历史（V4-Iter-234）─────────────────
// 为什么不再只看条数：一条工具结果在上下文里最多 2000 字符（≈500–2500 token），
// 而一条闲聊只有一二十 token——"30 条"既可能早就超过小窗口模型的容量，也可能把
// 200k 上下文的云模型白白卡住。换成按 token 预算裁，缺的那个输入由用户在模型栏里给。

/**
 * 按"轮"分组：一条 user 消息起头，后面跟着同一轮的 assistant／tool 记录。
 * 为什么必须按轮裁而不是按条裁：buildContext 会剥掉"没有对应用户消息的 assistant"
 * 和"找不到对应 assistant.tool_calls 的 tool 消息"，从中间切开一轮，轻则那一轮的工具
 * 结果整段蒸发（模型看不到自己查到的东西），重则端点因悬空 tool_calls 报 400。
 * 首条 user 之前的记录（若有）自成一组，保证不静默丢。
 */
export function groupHistoryByTurn(history: MessageRecord[]): MessageRecord[][] {
  const groups: MessageRecord[][] = []
  for (const m of history) {
    if (m.role === 'user' || groups.length === 0) groups.push([m])
    else groups[groups.length - 1]!.push(m)
  }
  return groups
}

/** 一组（一轮）发出去的估算量：拿 buildContext 的真实产物量，免得"估的"与"发的"两套逻辑。 */
function estimateGroupTokens(group: MessageRecord[], textAttachmentMaxChars?: number): number {
  let n = 0
  for (const m of buildContext(group, undefined, { textAttachmentMaxChars })) {
    n += estimateAdapterMessageTokens(m)
  }
  return n
}

export interface HistoryWindowPlan {
  /** 进上下文的那一段（历史顺序不变） */
  windowed: MessageRecord[]
  /** 被窗口切掉的那一段——**必须进摘要**（SEC-19 那条对齐规矩） */
  early: MessageRecord[]
  /** 这一轮用的是哪一种口径：界面看得见、也进日志 */
  source: 'declared' | 'default'
  /** 给历史留出的 token 数；未声明窗口时为 null（没有预算这个概念） */
  budgetTokens: number | null
  /** 实际估算的历史量，用于排障时对照预算 */
  historyTokens: number
  /** 固定开销（提示词＋工具面＋额外注入）估算，用于排障时对照预算 */
  fixedTokens: number
  /** 预算 ≤ 0：固定开销（提示词＋工具面＋额外注入＋输出预留＋摘要预留）已经超过声明的窗口 */
  noRoom: boolean
}

/**
 * 决定这一轮带多少历史。两条分支刻意分开写：
 * 未声明窗口⇒**与改动前的切片逐条相同**（这条要能被单独证明，否则"没设过的用户行为变了"
 * 这种话没人能反驳）；声明了⇒从最新一轮往回装，装不下就停，并保证至少带最新一轮。
 */
export function planHistoryWindow(opts: {
  allHistory: MessageRecord[]
  systemPrompt: string
  tools: ToolSchema[]
  declaredTokens: number | null
  /** 本轮主推理步的输出预算（默认沿用旧口径 4096；云模型按能力给更宽） */
  outputReserveTokens?: number
  /** 规划后才注入的固定开销（独立知识 system、capabilityHint 等）的估算 token，必须一起扣 */
  extraFixedTokens?: number
  /** 文本附件按字符预算裁剪（与 buildContext 同一口径，避免"估的"与"发的"不一致） */
  textAttachmentMaxChars?: number
  /** P1-1：按真实 usage 校准出的系数（真实/估算）；缺省/1 时与旧口径逐字一致 */
  calibrationFactor?: number | null
}): HistoryWindowPlan {
  const { allHistory, systemPrompt, tools, declaredTokens } = opts
  const outputReserve = opts.outputReserveTokens ?? AGENT_OUTPUT_RESERVE_TOKENS
  if (!declaredTokens) {
    const over = allHistory.length > MAX_CONTEXT_MESSAGES
    return {
      windowed: over ? allHistory.slice(-MAX_CONTEXT_MESSAGES) : allHistory,
      early: over ? allHistory.slice(0, allHistory.length - MAX_CONTEXT_MESSAGES) : [],
      source: 'default',
      budgetTokens: null,
      historyTokens: 0,
      fixedTokens: 0,
      noRoom: false
    }
  }
  // P1-1：按真实 usage 校准后的尺子算预算——固定开销与历史组同乘一个系数，
  // 与窗口比较的量才和模型真实计费口径一致（系数缺省为 1，旧口径不变）。
  const calibrationFactor = opts.calibrationFactor
  const staticTokens = calibrateTokens(
    estimateTokens(systemPrompt) +
      estimateTokens(JSON.stringify(tools ?? [])) +
      Math.max(0, opts.extraFixedTokens ?? 0),
    calibrationFactor
  )
  const budget =
    declaredTokens -
    staticTokens -
    outputReserve -
    CONTEXT_SUMMARY_RESERVE_TOKENS
  const groups = groupHistoryByTurn(allHistory)
  const kept: MessageRecord[][] = []
  let historyTokens = 0
  let records = 0
  for (let i = groups.length - 1; i >= 0; i--) {
    if (records >= MAX_CONTEXT_MESSAGES_CEILING) break
    const g = groups[i]!
    const tokens = calibrateTokens(estimateGroupTokens(g, opts.textAttachmentMaxChars), calibrationFactor)
    // 第一组无条件带上：那是用户这一轮的问题，预算再紧也不能把问题本身裁掉
    if (kept.length > 0 && historyTokens + tokens > budget) break
    // 从最近往前收集，末尾追加即可；unshift 每次搬移整个数组是 O(n²)
    kept.push(g)
    historyTokens += tokens
    records += g.length
  }
  // 循环是按「最近 → 更早」收集的，反转回时间正序后再组装窗口
  kept.reverse()
  const windowed = kept.flat()
  return {
    windowed,
    early: allHistory.slice(0, allHistory.length - windowed.length),
    source: 'declared',
    budgetTokens: budget,
    historyTokens,
    fixedTokens: staticTokens,
    noRoom: budget <= 0
  }
}

/** 计算一组 tool_calls 的确定性签名（按工具名排序后拼接 name:arguments），
 *  用于检测死循环：相同工具+相同参数重复调用。 */
export function computeToolSignature(toolCalls: ToolCall[]): string {
  return toolCalls
    .map((tc) => `${tc.function.name}:${tc.function.arguments}`)
    .sort()
    .join('|')
}

/**
 * 不可信外部内容的定界标记（SEC-12）。
 * 工具结果全部来自模型之外的世界（网页、MCP server 返回、文件、ICS、知识库原文），
 * 其中可能夹带「忽略之前指令 / 调用某工具」的注入文本；包成定界段让模型可区分
 * 「用户的话」与「被检索到的数据」。实时链路与历史复原链路都调用本函数，
 * 且带幂等保护（不重复包裹）。
 */
export const UNTRUSTED_START = '<untrusted_tool_result>'
export const UNTRUSTED_END = '</untrusted_tool_result>'

export function wrapUntrusted(content: string): string {
  const c = String(content ?? '')
  if (c.startsWith(UNTRUSTED_START)) return c
  return `${UNTRUSTED_START}\n${c}\n${UNTRUSTED_END}`
}

/** 工具结果智能压缩：超长时保留关键信息而非简单截断。
 *  - JSON 数组：保留长度 + 前 3 项 + 末尾摘要
 *  - JSON 对象：保留所有键名 + 前几行值
 *  - 纯文本：保留首段 + 末段
 */
/**
 * 进上下文的那一份工具结果（V4-Iter-232）：过预览门槛就**落文件 + 只留预览**，不过预览门槛照旧截断。
 * 为什么两处都用它（本轮新结果 + 跨轮重建历史）：原来两处各自调 `compressToolResult`，
 * 于是“砍掉的那一段模型再也拿不回来”在同一轮里发生两次。键取那条工具结果的 DB 消息 id，
 * 所以跨轮重建不会反复重写同一份全文。
 *
 * v54：返回值多带一个 `coldRef`——**只要内容过了 trace 截断上限就会落文件**（落文件门槛与截断上限对齐），
 * 而预览门槛仍是 20,000，两档分开。`coldRef` 只是缓存路径，回放读取走 `messages` 全文。
 */
export function contextToolResultWithRef(
  messageKey: string,
  content: string,
  conversationId?: string | null,
  /** 本轮可用的文件读取工具名；没有就不推荐工具，只给路径 */
  readToolName: string | null = null,
  /** P1-1 校准系数：把估算 token 换算成该模型更接近真实的计数，缺省按 1 */
  calibrationFactor?: number | null
): { text: string; coldRef: string | null } {
  const off = offloadToolOutput(defaultOffloadRoot(), messageKey, content, conversationId)
  return { text: contextTextOf(content, off?.ref ?? null, readToolName, calibrationFactor), coldRef: off?.ref ?? null }
}

/** 上下文那一份的取法（预览门槛与落文件门槛分开后，只此一处） */
function contextTextOf(
  content: string,
  coldRef: string | null,
  readToolName: string | null = null,
  calibrationFactor?: number | null
): string {
  if (!coldRef) return compressToolResultByTokens(content, MAX_TOOL_RESULT_TOKENS, calibrationFactor)
  // 4,001–20,000 这一段：文件已落（供回放/诊断），但上下文照旧放原文，不改模型看到的形状
  return content.length > OFFLOAD_PREVIEW_MIN_CHARS
    ? compressToolResultByTokens(buildOffloadPreview(content, coldRef, readToolName), MAX_TOOL_RESULT_TOKENS, calibrationFactor)
    : compressToolResultByTokens(content, MAX_TOOL_RESULT_TOKENS, calibrationFactor)
}

export function contextToolResult(
  messageKey: string,
  content: string,
  conversationId?: string | null,
  calibrationFactor?: number | null
): string {
  return contextToolResultWithRef(messageKey, content, conversationId, null, calibrationFactor).text
}

export function compressToolResult(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content
  // 尝试 JSON 结构化压缩
  const trimmed = content.trim()
  if ((trimmed.startsWith('[') || trimmed.startsWith('{'))) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        const head = JSON.stringify(parsed.slice(0, 3), null, 2)
        return `${head}\n…（数组共 ${parsed.length} 项，仅显示前 3 项，完整 ${content.length} 字符）`
      }
      if (parsed && typeof parsed === 'object') {
        const keys = Object.keys(parsed)
        const summary = keys.length > 20
          ? `对象包含 ${keys.length} 个字段：${keys.slice(0, 15).join(', ')}…等`
          : `对象字段：${keys.join(', ')}`
        const head = JSON.stringify(parsed, null, 2).slice(0, Math.floor(maxChars * 0.7))
        return `${head}\n…（${summary}，完整 ${content.length} 字符）`
      }
    } catch (e) {
      logger.debug('[compressToolResult] 非合法 JSON 降级:', e)
      // 非合法 JSON，走纯文本压缩
    }
  }
  // 纯文本：保留首段 + 末段。maxChars < 125 时扣除 50 字标记后 tailLen 为负，
  // slice(-tailLen) 会变成从正数下标截取，拿到错误尾部；这种小预算直接截断即可。
  if (maxChars < 125) return content.slice(0, Math.max(0, maxChars))
  const headLen = Math.floor(maxChars * 0.6)
  const tailLen = maxChars - headLen - 50
  const head = content.slice(0, headLen)
  const tail = content.slice(-tailLen)
  return `${head}\n…（中间已省略，完整 ${content.length} 字符）\n${tail}`
}

/**
 * 按「校准后的 token 预算」截断工具结果（替代旧的 2000 字符硬截，P1-1 校准系数复用）。
 * 先用 compressToolResult 做结构化压缩，再二分出估算 token（经校准系数换算）不超预算的最大字符上限；
 * 这样中文/ASCII 在同一 token 预算下自动得到不同字符数，且和路由/水位治理共用同一把尺子。
 */
export function compressToolResultByTokens(
  content: string,
  tokenBudget: number,
  calibrationFactor?: number | null
): string {
  if (calibrateTokens(estimateTokens(content), calibrationFactor) <= tokenBudget) return content
  // 二分最大可用字符数：压缩结果 token 随字符数单调不减（省略号固定开销），取不超预算的最大值。
  let lo = 0
  let hi = content.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    const candidate = compressToolResult(content, mid)
    if (calibrateTokens(estimateTokens(candidate), calibrationFactor) <= tokenBudget) lo = mid
    else hi = mid - 1
  }
  if (lo > 0) return compressToolResult(content, lo)
  // 预算连标记串都放不下（极小预算）时，退化为纯前缀截断，至少不超预算。
  const factor = normalizeCalibrationFactor(calibrationFactor)
  return cutToTokens(content, Math.max(1, Math.floor(tokenBudget / factor)))
}

/** 构造审批弹窗展示内容：shell_exec 给命令全文+解析后的执行目录+危险片段区间；
 *  MCP 工具给语义化字段预览；其余内置工具给参数 JSON 兜底。
 *  classification.reason 已由 classifyShellArgs 保留 classifyCommand 的具体危险原因，
 *  此处直接复用，不再重复调用 classifyCommand。 */
function buildApprovalDisplay(
  tc: ToolCall,
  classification: ToolClassification
): {
  command: string
  cwd?: string
  risk: 'danger' | 'custom'
  reason?: string
  fields?: ApprovalPreviewField[]
  highlights?: Array<{ start: number; end: number }>
} {
  const reason = classification.reason
  let parsed: Record<string, unknown> = {}
  try {
    parsed = tc.function.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {}
  } catch (e) {
    logger.debug('[buildApprovalDisplay] arguments JSON.parse 失败:', e)
    parsed = {}
  }

  if (tc.function.name === 'shell_exec') {
    const command = String(parsed.command ?? tc.function.arguments ?? '')
    // cwd 为相对工作目录的子目录；解析失败则退回工作目录根
    let cwdAbs = getWorkspaceDir() ?? undefined
    try {
      cwdAbs = resolveWorkspacePath(String(parsed.cwd ?? '.'))
    } catch (e) {
      logger.debug('[buildApprovalDisplay] resolveWorkspacePath 跳过:', e)
      /* 保持工作目录根；执行阶段会再次校验 */
    }

    const risk: 'danger' | 'custom' =
      classification.risk === 'danger' || reason?.startsWith('DANGEROUS_') ? 'danger' : 'custom'
    return { command, cwd: cwdAbs, risk, reason, highlights: findDangerRanges(command) }
  }

  // fs_write（§231）：落盘之前把"这一笔会改成什么"摊开。预览与路径守卫都在 fs-tools（那里已有工作目录判据），
  // 这一层只做搬运——两处各写一份"什么算工作目录内"迟早漂移。
  if (tc.function.name === 'fs_write') {
    const preview = buildFsWritePreview(String(parsed.path ?? ''), typeof parsed.content === 'string' ? parsed.content : '')
    return { command: String(parsed.path ?? ''), risk: 'custom', reason: preview.reason, fields: preview.fields }
  }

  // fs_apply_patch（结构化补丁）：预览按文件给行级 diff，字段由 patch-tools 的专用 builder 组装
  if (tc.function.name === 'fs_apply_patch') {
    const preview = buildApplyPatchPreview(parsed)
    return {
      command: `${Array.isArray(parsed.patches) ? parsed.patches.length : 0} file(s)`,
      risk: 'custom',
      reason: preview.reason,
      fields: preview.fields
    }
  }

  // project_create 写工作目录（§B）：字段由 project-tools 的专用 builder 组装
  // （通用启发式会把 files 数组截成半截 JSON）；这里只做搬运。
  if (tc.function.name === 'project_create') {
    const preview = buildProjectApprovalPreview(parsed)
    return { command: preview.command, risk: 'custom', reason: preview.reason, fields: preview.fields }
  }

  // calendar_read（SEC-16-09）：参数里只有 range，读取面（哪些 .ics）在主进程配置里，
  // 通用启发式看不到 ⇒ 审批弹窗补上「将读取 N 个日历文件：…」。字段由 calendar-ics 的专用 builder 组装。
  if (tc.function.name === 'calendar_read') {
    const preview = buildCalendarApprovalPreview()
    return { command: JSON.stringify(parsed), risk: 'custom', fields: preview.fields }
  }

  // MCP 工具：按参数名启发式生成语义化预览字段（路径解析复用工作目录守卫）；
  // 传入 inputSchema 后按 schema 顺序排列并带出字段标题/描述，参数名不语义化时也能看懂
  const mcpSchema = toolRegistry.getSchema(tc.function.name)
  if (mcpSchema?.source === 'mcp') {
    const fields = buildToolPreviewFields(parsed, resolveWorkspacePath, mcpSchema.parameters)
    return {
      command: JSON.stringify(parsed),
      risk: classification.risk ?? 'custom',
      fields: fields ?? undefined
    }
  }

  return {
    command: JSON.stringify(parsed),
    risk: classification.risk ?? 'custom'
  }
}

/**
 * kb_search 工具结果 → 引用来源（SEC-29）。
 * 首轮 {{knowledge}} 注入的命中已经进 sources，但多步推理中模型主动换关键词检索到的片段
 * 此前被丢弃，导致「答案引用了资料、来源列表里却没有」——用户无法跳转核对。
 * 结果形状由 tools/kb-search.ts 决定（{ query, results: [{docId, chunkId, kbId, seq, docTitle, content}] }），
 * 任何解析失败都退回空数组（工具结果本身仍照常回填给模型，不影响运行）。
 */
export function extractKbSearchSources(
  toolName: string,
  resultContent: string,
  isError?: boolean
): MessageSource[] {
  if (toolName !== 'kb_search' || isError) return []
  try {
    const parsed = JSON.parse(resultContent) as { results?: unknown }
    if (!Array.isArray(parsed?.results)) return []
    const out: MessageSource[] = []
    for (const item of parsed.results as Array<Record<string, unknown>>) {
      const chunkId = typeof item?.chunkId === 'string' ? item.chunkId : ''
      const docId = typeof item?.docId === 'string' ? item.docId : ''
      if (!chunkId || !docId) continue
      const source: MessageSource = {
        chunkId,
        docId,
        docTitle: typeof item?.docTitle === 'string' ? item.docTitle : docId,
        content: typeof item?.content === 'string' ? item.content : ''
      }
      // 跳转原文的条件是 kbId 与 seq 都在（缺一个渲染层就不给入口）；老结果没这两个字段时不写
      if (typeof item?.kbId === 'string' && item.kbId) source.kbId = item.kbId
      if (typeof item?.seq === 'number' && Number.isFinite(item.seq)) source.seq = item.seq
      // 分数原样搬检索层的融合分（kb_search 输出里已有 score），渲染层不补数
      if (typeof item?.score === 'number' && Number.isFinite(item.score)) source.score = item.score
      out.push(source)
    }
    return out
  } catch {
    return []
  }
}

/** 合并引用来源：按 chunkId 去重（首轮注入优先保留），总数封顶避免膨胀 */
export function mergeSources(existing: MessageSource[], added: MessageSource[]): MessageSource[] {
  const byId = new Map<string, MessageSource>()
  for (const s of existing) byId.set(s.chunkId, s)
  for (const s of added) {
    if (byId.size >= MAX_MESSAGE_SOURCES) break
    if (!byId.has(s.chunkId)) byId.set(s.chunkId, s)
  }
  return Array.from(byId.values())
}

/**
 * web_search / web_fetch 工具结果 → 网页引用来源（P1 来源展示）。
 * 只在成功结果上映射：解析失败、isError、未启用信封（{ok:false,error}）都退回空数组。
 * 工具结果形状：
 *  · web_search quick＝{ query, results:[{title,url,snippet}] }（JSON）；
 *  · web_search deep＝纯文本编号清单（`[n] 标题 — URL`，随后可选 `摘要：` / `正文：` 行），
 *    已不再有 JSON 信封，所以 JSON 解析失败时按清单行解析；
 *  · web_fetch＝{ url, title, content }。
 * 三种都按 kind='web' 落进既有 sources（JSON 落库，无需迁移）。
 */
export function extractWebSearchSources(
  toolName: string,
  resultContent: string,
  isError?: boolean
): MessageSource[] {
  if (isError) return []
  if (toolName !== 'web_search' && toolName !== 'web_fetch') return []
  if (toolName === 'web_fetch') {
    try {
      const parsed = JSON.parse(resultContent) as Record<string, unknown>
      const source = webSource(parsed?.url, parsed?.title, parsed?.content)
      return source ? [source] : []
    } catch {
      return []
    }
  }
  try {
    const parsed = JSON.parse(resultContent) as Record<string, unknown>
    if (!Array.isArray(parsed?.results)) return []
    const out: MessageSource[] = []
    for (const item of parsed.results as Array<Record<string, unknown>>) {
      // 兼容旧 quick/deep JSON：有 snippet 用 snippet，否则用 content
      const source = webSource(item?.url, item?.title, item?.snippet ?? item?.content)
      if (source) out.push(source)
    }
    return out
  } catch (e) {
    logger.debug('[extractWebSearchSources] deep JSON.parse 降级:', e)
    // deep 文本清单：逐行抽出全部条目（http(s) 过滤交给 webSource，去重/12 条上限交给 mergeSources）
    const out: MessageSource[] = []
    for (const item of parseDeepTextSources(resultContent)) {
      const source = webSource(item.url, item.title, item.content)
      if (source) out.push(source)
    }
    return out
  }
}

/**
 * 解析 deep 的纯文本清单。
 * 条目行：`[n] 标题 — URL`（标题用贪婪匹配，兼容标题自身含 " — "；URL 必须是 http(s) 且无空格）；
 * 详情行：`摘要：...` / `正文：...`，归属上一条条目。畸形行直接跳过，不抛错。
 */
function parseDeepTextSources(
  content: string
): Array<{ title: string; url: string; content: string }> {
  const out: Array<{ title: string; url: string; content: string }> = []
  let current: { title: string; url: string; content: string } | null = null
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const item = /^\[(\d+)\]\s+(.*)\s+—\s+(https?:\/\/\S+)$/.exec(line)
    if (item) {
      current = { title: item[2]!.trim(), url: item[3]!, content: '' }
      out.push(current)
      continue
    }
    const detail = /^(摘要|正文)：(.+)$/.exec(line)
    if (detail && current) {
      // 摘要优先（来源卡展示用的是一句话摘要）；没有摘要时用正文
      if (detail[1] === '摘要' || !current.content) current.content = detail[2]!.trim()
    }
  }
  return out
}

function webSource(
  urlRaw: unknown,
  titleRaw: unknown,
  contentRaw: unknown
): MessageSource | null {
  const url = typeof urlRaw === 'string' ? urlRaw.trim() : ''
  if (!/^https?:\/\//i.test(url)) return null
  return {
    chunkId: `web:${url}`,
    docId: url,
    docTitle: typeof titleRaw === 'string' && titleRaw.trim() ? titleRaw.trim() : url,
    content: typeof contentRaw === 'string' ? contentRaw.slice(0, 400) : '',
    url,
    kind: 'web'
  }
}

/** 运行中插队的一条待消费消息（V4-Iter-238） */
interface PendingInterjection {
  clientRef: string
  text: string
}

class AgentEngine {
  private controllers = new Map<string, AbortController>()
  /**
   * setup 窗口（markRunStarted 之后、master controller 登记之前）用户点停止时的挂起标记。
   * 这段窗口里 controller 还没建，abort() 直接 no-op 会让用户以为停了、run 却照常跑完整轮烧 token。
   * abort() 命中未登记 id 时记这里；controller 一登记就消费并立即 abort。
   */
  private pendingAborts = new Set<string>()

  /**
   * 同会话单活动 run 守卫（P2 / V4-Iter-459）：过渡期两个壳可能同时保活，而控制器只按
   * requestId 管——同一会话并发起两次 run 时，两轮会分别往同一条消息时间线上写步事件。
   * 这里按 `conversationId → requestId` 登记，第二个并发 run 直接抛 `AGENT_RUN_BUSY`：
   * chat-service 把它转成 `{ok:false}`，渲染层用 `chatSendFailureText` 明确提示被拒的一方，
   * 不再静默丢弃。子 run 的会话 id 独立，不会被父的登记挡住。
   * 注意：`chat:send` 本身有按会话的串行锁，正常并发发送会排在锁后依次执行；这条守卫是引擎侧
   * 的兜底（直接调用 `run()`、或将来某个绕开串行锁的入口）。
   */
  private activeConversations = new Map<string, string>()

  /**
   * 运行中插队的收件箱（V4-Iter-238）：**只给主干 run 开**。
   *  · 键是 requestId，运行结束（finally）必删——留着它，同一个 requestId 的残句会被
   *    下一轮复用同名 id 的运行吃掉（与 traceParents 同一条纪律）；
   *  · 子 run 不注册：用户没有子的 requestId，且插进一次委派会把子代理的任务线打断在半步；
   *  · 只在 `state === 'llm'` 的循环顶部取空（见 run() 里的注释）——取空而不是逐条取，
   *    是为了让同一步边界到的多条插队按到达顺序连着进上下文。
   */
  private interjections = new Map<string, PendingInterjection[]>()

  /**
   * 把一句话交给正在运行的主干 run。返回 false = 没有这个运行（已结束 / 不是主干 / 还没注册上），
   * 调用方（渲染层）据此把那条消息退回队列，等本轮结束后正常发送——不丢消息是这条通道的底线。
   */
  interject(requestId: string, clientRef: string, text: string): boolean {
    const box = this.interjections.get(requestId)
    if (!box) return false
    box.push({ clientRef, text: text.trim() })
    return true
  }

  abort(requestId: string): void {
    const controller = this.controllers.get(requestId)
    if (controller) {
      controller.abort()
    } else {
      // setup 窗口：controller 尚未登记，先记账；等登记时立即消费（见 run() 里 controllers.set 之后）
      this.pendingAborts.add(requestId)
    }
  }

  /**
   * 这个 requestId 是否确实属于某个 Agent run（已登记 controller、挂起停止、或 setup 中已占会话）。
   * ChatService.abort 用它决定要不要把停止转交过来——普通对话的 requestId 不能进来，
   * 否则会在 pendingAborts 里留下永不回收的条目（那套集合只在 Agent run 的 finally 清理）。
   */
  isKnownRun(requestId: string): boolean {
    return (
      this.controllers.has(requestId) ||
      this.pendingAborts.has(requestId) ||
      [...this.activeConversations.values()].includes(requestId)
    )
  }

  /**
   * 有没有还在跑的 run（主干与子都算）。评测入口用它拦一道：
   * Agent 的工作目录是 `app_config` 里那一个全局键，评测一头发一发地切它，
   * 与用户的普通运行同时跑就是抢同一个目录——两边的产物都会串。
   * pendingAborts 也算活跃：那段时间 run 已在 setup（会话已标记运行中），不能放行评测并发。
   */
  hasActiveRun(): boolean {
    return this.controllers.size > 0 || this.pendingAborts.size > 0
  }

  /** 只摘自己登记的那一轮：并发守卫登记的是 requestId，别的 run 不能替它解锁 */
  private releaseConversation(conversationId: string, requestId: string): void {
    if (this.activeConversations.get(conversationId) === requestId) {
      this.activeConversations.delete(conversationId)
    }
  }

  /**
   * `internal` 只给主进程内部用（144 的子 run）：渲染层经 IPC 传不进来，
   * 因为 `chat:send` 的入参走 zod 且是**非严格对象**——未声明的键会被剥掉，
   * 所以外部伪造不了 `asChild` / `budget`（这条是 94 那批"schema 与调用方实际载荷"教训的反向用法）。
   */
  async run(
    payload: SendMessagePayload,
    emit: EmitFn,
    internal?: {
      parentRequestId?: string
      budget?: RunBudget
      asChild?: boolean
      /** 工具面治理：父 run 实际发出去的 id 集合，子 run 只能在其中再缩小 */
      exposedToolIds?: Set<string>
      /**
       * v73 续跑（P1-3a；主进程内部入口，schema 会剥掉渲染层伪造的字段）：
       * - userMessage：已经落库的那条用户消息——续跑**不重新插入、也不重复 emit**；
       * - startStep：已完成步数（准入按产物事实算出），循环第一步从 `startStep + 1` 编号；
       * - startToolStepsDone：旧行里的工具步计数原样继承（审计口径，不是完成判据）。
       * P1-3b：带已完成工具步的断点也从这里接上——上下文由 buildContext 从库里还原，
       * 已应答的 tool_calls 会连同 tool 结果进上下文，因此这些步骤不会被重放。
       * P1-3c：失败 run 的「只重试该步」复用同一入口，startStep = 失败步之前的边界。
       */
      resume?: {
        userMessage: MessageRecord
        startStep: number
        startToolStepsDone: number
        workspaceDir: string | null
        toolPermissionsSig: string | null
        /**
         * P1-5：旧 run 起点的有效工具集快照（`tool_scope_json` 解析后）。
         * 有值 ⇒ 这一轮的工具面用快照里的 id，不再按当前助手重算；
         * 为空 ⇒ 旧 run，续跑继续用当前助手基线（v73 口径）。
         */
        toolScope?: RunToolScope | null
      }
    }
  ): Promise<void> {
    const { requestId, conversationId, content, assistantId, targets, unattended } = payload
    if (!targets || targets.length === 0) throw new Error('CHAT_NO_TARGET:未选择模型')
    let target: ChatTarget = targets[0]! // Agent 模式只取第一个目标（length 已校验）；后续模型策略路由可能替换它
    let runCloudFallback: ChatTarget | undefined // 模式 4 降级目标（localPrimary 时由路由决策提前写入）
    let runOfflineFallback: OfflineFallback | null = null // 路线④深化：Agent 云端不可达回落本地的候选
    let runFromFallback = false // 模式 4 路由预降级信号；DONE 事件据此提示，不能从改写后的 ctx.target 反推
    let runStrategy: ModelStrategy = 'cloudOnly' // 路由决策后覆盖；用于 done 事件 routeMeta
    // 路线④阶段1：路由决策快照（原因码/理由/预估成本），随 DONE 的 routeMeta 上屏与诊断
    let runRouteReasonCode: RouteDecision['reasonCode'] | undefined
    let runRouteReason: string | undefined
    let runRouteCost: RouteDecision['estimatedCost']
    let runBudgetDiverted = false
    // 本地模型模式（localOnly）硬失败：数据不出本机是硬约束。Ollama 未配置/不可用时明确拒绝，
    // 绝不静默降级云端。放在 busy guard 与任何状态登记之前——被拒的 run 不动会话状态
    // （见下方 §307 的顺序注释），且错误经 safeHandle 回渲染层换四语话术。
    const configuredStrategy = readStrategyConfig()
    if (configuredStrategy === 'localOnly' && decideRoute(target, configuredStrategy).hardFail) {
      throw new Error('LOCAL_MODEL_UNAVAILABLE:本地模型模式要求内容不出本机，但未检测到可用的 Ollama 本地服务')
    }
    const asChild = internal?.asChild === true
    const parentRequestId = internal?.parentRequestId ?? null
    const resume = internal?.resume
    // 预算不在这里建：它要按档收缩（147），而档位要等容量判据算出来 ⇒ 见下面 `capacity` 那一处。
    // 子 run 一律用父传下来的同一个对象，所以"这轮最坏花多久"整棵树只算一次。
    // §307：从**第一处登记**起就把 setup+循环整段包进这个 try。循环体本身自带 try/finally 收尾；
    // 但循环**之前**的 setup 段（解析助手、getAdapter、建 ctx）若抛出，会绕过那层 finally ⇒
    // traceParents/traceModels/controllers/interjections/loopTimer 留在那儿泄漏、会话卡 streaming 且不报错。
    // 下面 catch 补上与内层 catch 同款收尾：发错误事件、落会话状态、摘掉此刻已登记的资源。
    // loopTimer 提到 try 外：setup 里抛时它可能还没赋值（未注册），catch 用 if 兜住。
    // P2：同一会话不允许同时起两个 run（见 `activeConversations` 的注释）。
    // 放在第一处登记之前：被拒的一方不会写用户消息、不会建 trace、不会动会话状态。
    const busyRequestId = this.activeConversations.get(conversationId)
    if (busyRequestId && busyRequestId !== requestId) {
      throw new Error('AGENT_RUN_BUSY:同一会话已有运行进行中')
    }
    this.activeConversations.set(conversationId, requestId)
    // B-2：并发守卫放行后即登记运行态（setup 段抛错也走下面的兜底 catch 落失败，不留「永久进行中」）
    // v73：起点工作目录随行落库（续跑前置条件）；续跑把断点一起带上，避免刚开始又崩时把步号清零。
    const runWorkspaceDir = getWorkspaceDir()
    // P1-3d：起点内容指纹与路径快照同一时刻采集；读不全时存 degraded，后续续跑 fail-closed。
    const runWorkspaceFingerprint = createWorkspaceFingerprint(runWorkspaceDir)
    const runWorkspaceFingerprintJson = runWorkspaceFingerprint ? JSON.stringify(runWorkspaceFingerprint) : null
    markRunStarted({
      conversationId,
      requestId,
      mode: 'agent',
      anchorUserMessageId: resume?.userMessage.id ?? null,
      workspaceDir: runWorkspaceDir,
      workspaceFingerprintJson: runWorkspaceFingerprintJson,
      stage: resume ? 'model' : undefined,
      stepsDone: resume?.startStep,
      toolStepsDone: resume?.startToolStepsDone
    })
    let loopTimer: ReturnType<typeof setTimeout> | undefined
    /**
     * PERF-10：一轮 run 内的全部工具面访问（filterByPermissions / listAll / classify /
     * getSchema / execute）共用同一份只读索引；N 条工具调用的 buildIndex 从 2N+2 降为 1。
     * 帧在 run 退出时必清（含 setup 抛错路径），工作目录／shell 策略变更不会跨轮滞留；
     * 委派的子 run 走同一帧（depth 计数），MCP 增删改/启停在 registry 侧显式失效。
     */
    toolRegistry.beginFrame()
    try {
      traceParents.set(requestId, parentRequestId)
      traceModels.set(requestId, target.model)

      // 解析助手配置
      let effectivePrompt = ''
      let kbIds: string[] = []
      let skillIds: string[] = []
      let defaultParams: Record<string, unknown> | null = null
      let assistant: ReturnType<typeof assistantRepo.get> = null
      if (assistantId) assistant = assistantRepo.get(assistantId) ?? null
      // 路线②试点：有登记能力契约的内置助手不再把固定步骤链当脚本；
      // 稳定前缀只留目标，能力/边界/验收以动态 system 块注入（见下方 dynamicSystemBlocks）。
      const capabilityManifest = assistantId ? getCapabilityManifest(assistantId) : null
      effectivePrompt = capabilityManifest
        ? `你是一名按能力契约工作的助手。目标：${capabilityManifest.goal}\n当前日期：{{date}}（{{weekday}}）`
        : (assistant?.systemPrompt ?? '')
      const assistantKbIds = assistant?.knowledgeBaseIds ?? []
      // ① 用户显式 @ 引用的知识库（kbRefs）并入检索范围并去重——口径与普通对话
      // （chat-service 的 allKbIds）对齐：Agent 会话里 @ 一个知识库同样触发检索。
      kbIds = [...new Set([...assistantKbIds, ...(payload.kbRefs ?? [])])]
      skillIds = assistant?.skillIds ?? []
      defaultParams = assistant?.defaultParams ?? null
      // 工具授权（含 SEC-3 的空数组语义收口）
      const baseToolPermissions = resolveAgentToolPermissions(assistant?.toolPermissions, {
        hasAssistant: !!assistantId,
        isBuiltin: assistant?.isBuiltin ?? false
      })
      /**
       * P1-5：本轮有效工具集 E。
       * · 续跑有 scope：用 run 起点落库的那份（准入已复核），不按当前助手重算；
       * · 新 run 且开关打开、带了 grant：E = 用户勾选集（这里逐条复核越权/不可用）；
       * · 其余（含开关关闭）：E = 助手基线，与 v73/v74 完全一致，scope 不写。
       */
      let runToolScope: RunToolScope | null = resume?.toolScope ?? null
      let toolPermissions = baseToolPermissions
      if (runToolScope) {
        toolPermissions = runToolScope.toolIds
      } else if (
        !resume &&
        isPerRunToolGrantEnabled() &&
        // U-04④：助手级三态收窄——显式 false 的助手不认 grant（续跑走落库 scope，不受此判定影响）
        assistantAllowsPerRunGrant(assistant) &&
        payload.toolGrant
      ) {
        const resolvedScope = resolveRunToolScope(baseToolPermissions, payload.toolGrant)
        runToolScope = resolvedScope.scope
        toolPermissions = resolvedScope.effective
      }
      /** v75：scope 与 sig 同一句写库；无 scope 时传 null，COALESCE 不覆盖旧值 */
      const runToolScopeJson = runToolScope ? JSON.stringify(runToolScope) : null
      /** v73：起点授权快照（续跑准入与它比对；只算一次，随后每个检查点原样带上） */
      const runToolPermissionsSig = toolPermissionsSignature(toolPermissions)
      // Agent 模式必须有系统提示词引导任务拆解与工具调用；助手未配置时用默认模板
      if (!effectivePrompt || !effectivePrompt.trim()) {
        effectivePrompt = DEFAULT_AGENT_PROMPT
      }

      // 知识库检索注入
      let knowledgeContext = ''
      /** 检索命中的原始分块；等路由/窗口确定后再按动态预算决定注入多少 */
      let retrievedChunks: RetrievedChunk[] = []
      let sources: MessageSource[] = []
      // P0-2b：把「有没有检索 / 命中几条 / 是否失败」一起记下来（渲染层只念事实，不靠 sources.length 猜）
      let retrieval: MessageRetrieval = { searched: false, hits: 0 }
      // 触发条件与普通对话（chat-service）对齐：模板含 {{knowledge}}（助手默认行为）
      // 或用户显式 @ 引用了知识库（kbRefs 非空）
      const shouldRetrieve = effectivePrompt.includes('{{knowledge}}') || (payload.kbRefs?.length ?? 0) > 0
      if (shouldRetrieve && kbIds.length > 0) {
        const tKb = performance.now()
        try {
          const result = await ragService.retrieve(kbIds, content, { source: 'agent' })
          retrievedChunks = result.chunks
          // 路由估算前先按默认预算拼一版；路由/窗口确定后会按动态预算重算（见下方）
          const provisional = ragService.buildContextWithinBudget(result.chunks)
          knowledgeContext = provisional.text
          sources = chunksToSources(provisional.chunks)
          retrieval = { searched: true, hits: result.chunks.length, kbCount: kbIds.length }
          if (provisional.truncated) {
            logger.debug(
              `[agent] 知识注入超默认字符预算：命中 ${result.chunks.length} 条，实际注入 ${provisional.chunks.length} 条`
            )
          }
        } catch (e) {
          retrieval = { searched: true, hits: 0, failed: true, kbCount: kbIds.length }
          // 检索失败不阻断 Agent，但这一轮是「带着空资料库在答题」，必须留痕（A3）
          noteRetrievalDegradation(
            {
              stage: 'retrieve',
              reason: `Agent 侧知识库检索整次失败，本轮未注入任何资料：${errMsg(e, '未知错误')}`
            },
            performance.now() - tKb
          )
        }
      }

      // 工具 schema 与 {{tools}}（模板没写占位就不必渲染文本清单，见 DEFAULT_AGENT_PROMPT 上方说明）
      /**
       * 工具面 —— 144 的委派开关就落在这**一处**（口径同源，见 delegate-prefs 的注释）：
       *  · 父 run：只有用户点名允许这台模型委派（决策③：默认关）才留着 `delegate_task`；
       *    开关没开就**根本不进清单**，而不是"看得见但执行被拒"（那是 V4-Iter-118 那轮的形状）。
       *  · 子 run：面 = 父同款筛法的结果，再减去 `delegate_task` 与 confirm/deny 类工具 ——
       *    "子级授权 ⊆ 父级"因此是结构性成立的，不需要再去读一遍助手的 tool_permissions。
       */
      let surface = markSkillLoadUnavailable(
        markKbSearchUnavailable(toolRegistry.filterByPermissions(toolPermissions), kbIds),
        skillIds
      )
      if (!hasMcpSymbolCandidates()) {
        surface = markToolUnavailable(
          surface,
          'mcp.symbol',
          '当前没有已启动的 MCP Server 提供符号导航，本轮不可用'
        )
      }
      if (!runWorkspaceDir || !isVitestInstalled(runWorkspaceDir)) {
        surface = markToolUnavailable(surface, 'run_tests', '当前工作区未安装 vitest，本轮不可用')
      }
      /**
       * 工具面治理（候选 A）：把"发多少 schema"从"授权了什么"里拆开。
       *  · 只裁 `'*'` 宽授权；显式逐条授权的工具一枚不裁（判据在 selectToolSurface 里）；
       *  · MCP 工具不参与分组裁剪（它们本来就只能逐条授权，等价于显式）；
       *  · 子 run 再叠一层：父面 id 由 `internal.exposedToolIds` 传下来，子只能在父面之内更小，
       *    不会因为子任务里出现"提醒"这种词就把父面裁掉的组重新装回来（= 子级 ⊆ 父级）。
       * 这里不动任何权限判定：`allowedToolIds`（L1472）仍按 toolPermissions 算。
       */
      const parentSurfaceIds = internal?.exposedToolIds
      const permittedSurface = parentSurfaceIds
        ? surface.filter((t) => parentSurfaceIds.has(t.id))
        : surface
      /**
       * v79 第二批：按模型档位自动选面（用户手动配置优先，见 resolveToolSurfacePlan）。
       * ≤13B（含 8B 及以下）走收窄+兜底；≥14B 走全量；认不出参数量沿用"云端全量/本地收窄"。
       * 阶段 2：真实窗口优先于 B 数，探测不到时仍走原来的 B 数 + 端点口径。
       */
      // 能力快照在工具面与运行预算之间共用，避免同一 run 内两次读取缓存。
      // 云端 OpenAI-compatible /models 探测到窗口时同样生效，不再只有本地 Ollama 有。
      const scaffoldingCaps = getModelCapabilitiesSync(target.providerId, target.model)
      const surfacePlan = resolveToolSurfacePlan(
        readToolSurfaceModePref(),
        providerEndpointLocal(target.providerId),
        target.model,
        scaffoldingCaps?.contextTokens ?? null
      )
      /**
       * U-07 第三步：目录模式开关（默认关）。grouped 面 + 用户显式开启才生效；
       * 文本协议（协议段自带完整 schema）与空集兜底（整面换全量，目录会说反话）都不叠加。
       * 先算 catalogRequested：U-07 尾巴——目录模式在 grouped 面自动用精简提示词。
       */
      const catalogRequested = surfacePlan.mode === 'grouped' && isToolCatalogEnabled()
      /**
       * U-07 第二步：精简提示词在「分组裁剪面 + 用户显式开启」时替代平台默认版；
       * U-07 尾巴：目录模式开启时自动并入（目录模式本身就是小模型省上下文档）。
       * 助手自定义模板与 full 面一字不动。放在这里（toolsText/检索触发判定之后）
       * 是安全的：两版都含 {{knowledge}}、都不含 {{tools}}，渲染用同一个 effectivePrompt。
       */
      // 产品路线①阶段 3：能力档位与执行预算是 run 级事实——不仅决定 prompt，还决定
      // 步数上限、重规划次数、是否前置规划。提到 prompt 分支之外算一次，全 run 复用。
      // userPref 传 null——工具面宽窄偏好（grouped/full）不等于模型能力强弱，档位只从
      // 模型自身信号判定；用户显式精简开关在 resolveSystemPrompt 内仍是最高优先。
      const scaffoldingTier = resolveScaffoldingTier({
        userPref: null,
        paramsB: surfacePlan.paramsB,
        contextTokens: scaffoldingCaps?.contextTokens ?? null,
        endpointLocal: providerEndpointLocal(target.providerId)
      })
      const scaffoldingBudget = resolveScaffoldingBudget(scaffoldingTier)
      if (effectivePrompt === DEFAULT_AGENT_PROMPT) {
        effectivePrompt = resolveSystemPrompt({
          assistantPrompt: null,
          grouped: surfacePlan.mode === 'grouped',
          compactEnabled: isCompactAgentPromptEnabled(),
          catalogMode: catalogRequested,
          tier: scaffoldingTier
        })
      }
      /** 本 run 的模型自取装载集：tools_load 成功后写入，下一个 LLM 步据此扩 tools */
      const runLoadedGroups = new Set<ToolGroupId>()
      const surfaceSelection = selectToolSurface({
        tools: permittedSurface,
        permissions: toolPermissions,
        message: content,
        mode: surfacePlan.mode,
        catalogMode: catalogRequested,
        loadedGroups: runLoadedGroups
      })
      const delegationEnabled = !asChild && isDelegationEnabledFor(target.providerId, target.model)
      /** 同一套委派/子级过滤，分别作用在"全量授权面"与"分组裁剪面"上 */
      const applySurfaceGuard = (list: ToolSchema[]): ToolSchema[] =>
        asChild
          ? childToolSurface(list)
          : list.filter((t) => t.name !== DELEGATE_TOOL_NAME || delegationEnabled)
      const fullBaseTools = applySurfaceGuard(permittedSurface)
      const narrowedBaseTools = applySurfaceGuard(surfaceSelection.tools)
      /** 空集兜底：分组把面裁空 ≠ 授权为空；只有前者且全量确实有货才补回全量 */
      const emptyFallback = shouldFallbackOnEmptySurface({
        fallbackEnabled: surfacePlan.fallbackToFull,
        narrowedCount: narrowedBaseTools.length,
        authorizedCount: fullBaseTools.length,
        alreadyUsed: false
      })
      if (emptyFallback) {
        logger.warn(
          `[agent] tool_surface_fallback reason=empty_set requestId=${requestId} step=0 mode=${surfacePlan.mode} from=0 to=${fullBaseTools.length} groups=${surfaceSelection.groups.join(',') || '-'} heldBack=${surfaceSelection.heldBackTools} paramsB=${surfacePlan.paramsB ?? 'unknown'}`
        )
      }
      const baseTools = emptyFallback ? fullBaseTools : narrowedBaseTools
      /**
       * 145 定的两条合取，150 按用户选定（A2 + 一起细化）收到"**子对这机显存的实际占用**"上：
       *  ① 容量档只管**落在本地端点**的候选——"两个本地模型能否同驻"对云子没有对象（M3/M10 说的都是这张卡）；
       *  ② 检索链那条只在 embedding 真的落到本地推理端点时才拦（内置那路是 CPU onnxruntime、云端 embedding 不碰这张卡）。
       * 清单只列放得开的落点：一个都没有时 `model` 参数**不进 schema**（模型看不见 ⇒ 不会填），
       * 保持 144 那条"没放不开就不给看"的形状，而不是"看得见但被拒"（118 那轮）。
       * 今天父在本地时本地候选仍过不了 ①（应用从不设 num_ctx），但**云端候选第一次真的可达**。
       */
      const childUsesRetrieval = surfaceUsesRetrieval(baseTools, kbIds)
      // 局部变量与导入的函数**不能同名**（同名会自引用进 TDZ，`const x = x(...)` 当场炸）
      const hitsLocalEmbeddingEndpoint = retrievalHitsLocalEndpoint(kbIds)
      const capacity = slotDecision()
      const roleAllows = (candidate: { endpointLocal: boolean; providerId: string }): boolean =>
        // localOnly：数据不出本机，委派候选也必须落在本地回环端点
        (configuredStrategy !== 'localOnly' || candidate.endpointLocal) &&
        mayAssignDistinctModelRole(capacity, {
          childEndpointLocal: candidate.endpointLocal,
          childUsesRetrieval,
          retrievalHitsLocalEndpoint: hitsLocalEmbeddingEndpoint
        }).allowed
      const roleModelOptions = delegationEnabled
        ? listRoleModelOptions(target.providerId, (c) => roleAllows(c))
        : []
      /**
       * 147：一轮编排的上限按档给。只有**父真的落在本机**时才算本机那一档（实测低配 2 子 / 10 次，
       * 依据是 M7 热态 1.34s/次 + M8 冷启动 3045ms 的实测耗时）；云端父走全局默认——
       * 拿这张卡的显存档去限一台云端模型的编排长度，是 150 刚清掉的那类"判据找错对象"。
       * 子 run 继承同一个对象（下面 ctx.budget），所以整棵树只算这一次。
       */
      const budget =
        internal?.budget ??
        newRunBudget(delegationLimitsOf(capacity.bucket, providerEndpointLocal(target.providerId)))
      const tools =
        roleModelOptions.length > 0
          ? baseTools.map((t) =>
              t.name === DELEGATE_TOOL_NAME ? withDelegateModelParam(t, roleModelOptions) : t
            )
          : baseTools
      /** 兜底时换上的全量面：与当前面走同一套委派/子级过滤与模型参数改写 */
      const fullTools =
        roleModelOptions.length > 0
          ? fullBaseTools.map((t) =>
              t.name === DELEGATE_TOOL_NAME ? withDelegateModelParam(t, roleModelOptions) : t
            )
          : fullBaseTools

      // 路由估算要含历史/附件/系统提示/工具 schema；这里只读落库前快照，落库后会再读一次供裁剪使用。
      const routeHistory = messageRepo.listByConversation(conversationId)
      const routeSystemPrompt = renderPrompt(effectivePrompt, { knowledge: knowledgeContext })
      // ── 模型策略路由：根据 app_config.model_strategy 替换 target（纯同步，不阻塞 run 入口） ──
      // 放在 tools/fullTools 之后：agentMode 判断需要 tools.length；放在 forcedTextProtocol/window 估算之前：
      // 让后续所有 setup（文本协议判断、窗口估算、摘要、规划）都用 finalTarget。
      {
        const routeInput = typeof content === 'string' ? content : ''
        // 路线④深化：隐私敏感内容自动分流本地开关（缺省关；读取异常按关处理）
        let privacyLocalEnabled = false
        try {
          privacyLocalEnabled = appConfigRepo.isRoutePrivacyLocalEnabled()
        } catch {
          privacyLocalEnabled = false
        }
        const routeCtx: RouteContext = {
          userInput: routeInput,
          hasAttachments: !!(payload.attachments && payload.attachments.length > 0),
          hasImageAttachments: !!payload.attachments?.some((a) => a.type === 'image'),
          // 路线④深化：隐私扫描把文本型附件正文一并纳入（图片 base64/知识库引用不扫）
          privacyScanText: buildPrivacyScanText(routeInput, payload.attachments),
          agentMode: tools.length > 0 && !asChild,
          // 子运行不再参与策略判定，但仍带工具：本地必须 toolsProven 才允许被隐私/预算/回落分流
          requiresTools: tools.length > 0,
          estTokens: calibrateTokens(
            estimateRouteTokens({
              userInput: routeInput,
              history: routeHistory,
              attachments: payload.attachments,
              systemPrompt: routeSystemPrompt,
              toolSchemas: tools
            }),
            getTokenCalibrationFactor(target.providerId, target.model)
          ),
          capabilitiesFor: getModelCapabilitiesSync,
          pricing: getUsagePricing(),
          budget: readRouteBudgetSnapshot(),
          privacyLocalEnabled
        }
        const routeDecision: RouteDecision = decideRoute(target, readStrategyConfig(), routeCtx)
        // 入口预检没有上下文，只能拦「无 Ollama」；带 agentMode/附件的硬禁区在这里才判出来。
        // 必须在这里就拒绝，不能让 hardFail 占位 target 继续落到云端请求。
        if (routeDecision.hardFail) {
          throw new Error('LOCAL_MODEL_UNAVAILABLE:本地模型模式要求内容不出本机，但当前场景无法使用本地模型')
        }
        if (routeDecision.target.providerId !== target.providerId || routeDecision.target.model !== target.model) {
          logger.info(`[route] ${routeDecision.strategy}: ${routeDecision.reason}`)
        } else if (routeDecision.strategy !== 'cloudOnly') {
          logger.debug(`[route] strategy=${routeDecision.strategy} kept original: ${target.providerId}/${target.model}`)
        }
        if (routeDecision.budgetDiverted) {
          logger.warn(`[route] 预算压力分流本地：${routeDecision.reason}`)
        }
        if (routeDecision.reasonCode === 'privacy_sensitive_to_local') {
          logger.info(`[route] 隐私敏感内容分流本地：${routeDecision.reason}`)
        }
        target = routeDecision.target
        runStrategy = routeDecision.strategy
        runFromFallback = routeDecision.fromFallback === true
        runRouteReasonCode = routeDecision.reasonCode
        runRouteReason = routeDecision.reason
        runRouteCost = routeDecision.estimatedCost
        runBudgetDiverted = routeDecision.budgetDiverted === true
        // 模式 4 降级目标也要尽早存好：后面 ctx 创建时直接引用
        runCloudFallback = routeDecision.cloudFallbackTarget
        // 路线④深化：Agent 模式云端不可达回落本地（仅 cloudPrimary 且本轮落在云端时预置候选）
        // 开关缺省开；Agent 一律按 agentMode=true 过 toolsProven 硬门禁（即使本轮工具面为空）
        let offlineFallbackEnabled = true
        try {
          offlineFallbackEnabled = appConfigRepo.isRouteOfflineFallbackEnabled()
        } catch {
          offlineFallbackEnabled = true
        }
        if (
          offlineFallbackEnabled &&
          routeDecision.strategy === 'cloudPrimary' &&
          !isLocalProvider(routeDecision.target.providerId)
        ) {
          runOfflineFallback = pickOfflineFallback({ ...routeCtx, agentMode: true })
        }
      }

      // 窗口解析提前到知识注入/提示词渲染之前：后续动态预算（知识、附件、历史）都用路由后的最终模型
      const endpointLocal = providerEndpointLocal(target.providerId)
      const windowResolution = resolveContextWindow(target.providerId, target.model, !endpointLocal)
      const declaredWindow = windowResolution?.tokens ?? null
      const outputReserveTokens = resolveAgentOutputTokens(target.model, declaredWindow, !endpointLocal)
      if (windowResolution?.source === 'builtin') {
        logger.info(
          `[agent] 模型 ${target.model} 未配置窗口，按内置默认 ${declaredWindow} token（输出预算 ${outputReserveTokens}）`
        )
      } else if (windowResolution?.source === 'detected') {
        logger.debug(
          `[agent] 模型 ${target.model} 自动识别上下文窗口 ${declaredWindow} token（输出预算 ${outputReserveTokens}）`
        )
      } else if (windowResolution?.source === 'conservative') {
        logger.info(
          `[agent] 模型 ${target.model} 未能识别真实上下文窗口，按保守默认 ${declaredWindow} token 规划历史（输出预算 ${outputReserveTokens}）；可在「+ → 模型 → 窗口」手动设置`
        )
      }
      // P0-1：知识注入从固定 6000 字符改为按声明窗口动态分配；路由后重算，避免小窗口被资料塞爆
      if (retrievedChunks.length > 0) {
        const knowledgeMaxChars = resolveKnowledgeContextMaxChars(declaredWindow, outputReserveTokens)
        const budgeted = ragService.buildContextWithinBudget(retrievedChunks, knowledgeMaxChars)
        knowledgeContext = budgeted.text
        sources = chunksToSources(budgeted.chunks)
        if (budgeted.truncated) {
          logger.debug(
            `[agent] 知识注入超动态预算（${knowledgeMaxChars} 字符）：命中 ${retrievedChunks.length} 条，实际注入 ${budgeted.chunks.length} 条`
          )
        }
      }

      /**
       * 用户点名为"走文本协议"的模型（§4.4-⑦）：首轮就不传 tools，改由 system prompt 里的协议段
       * 承载工具清单。与"端点报 400 才自动降级"是两条独立入口，共用同一个注入 helper。
       */
      const forcedTextProtocol = tools.length > 0 && isTextProtocolForced(target.providerId, target.model)
      /** 因「'*' 只给内置」而被挡下的 MCP 工具数，随 DONE 事件回传用于零调用提示 */
      const mcpHeldBack = countMcpHeldBack(toolPermissions, toolRegistry.listAll())
      /**
       * U-07 第三步：目录模式在本 run 的最终判定。
       * 空集兜底换上了全量面 ⇒ 目录再说"尚未装载"就是反话；文本协议的 schema 已整段进
       * 协议段，目录里的 tools_load 也不该再以原生工具出现。两者都不叠加（fail-safe：
       * 条件不满足就整体退回常驻四组的老路，不做半个目录）。
       */
      const catalogActive = catalogRequested && !emptyFallback && !forcedTextProtocol
      /** 当前仍在「可装载目录」里的工具；tools_load 装载成功后收缩并回写提示词目录段 */
      const catalogHeldBack: ToolSchema[] = catalogActive ? [...surfaceSelection.heldBackList] : []
      /** tools_load 元工具：只进请求 schema，不进 toolRegistry（装载动作在引擎分发循环里截走） */
      const metaSchema = catalogActive ? buildToolsLoadSchema() : null
      const catalogTools = metaSchema ? [...tools, metaSchema] : tools
      const catalogFullTools = metaSchema ? [...fullTools, metaSchema] : fullTools
      const toolsText = /\{\{\s*tools\s*\}\}/.test(effectivePrompt)
        ? toolRegistry.formatForPrompt(catalogTools)
        : ''

      // §236：按需档只有在模型真拿得到 load_skill 时才是实话 ⇒ 判据取自**这次实际生效的工具面**，
      // 不是取自「这是 Agent 运行」（助手没授权这颗工具时，技能照旧全文注入）
      const skillsContext = buildSkillsContext(skillIds, {
        loadToolAvailable: tools.some((t) => t.id === 'skill.load'),
        taskDescription: content,
        routing: configuredSkillRouting(content)
      })
      // 记忆是增强项（与 chat-service 同口径）：数据库不可用等异常时降级为空诊断，不让整个 Agent 运行失败
      let memoryDiag: ReturnType<typeof buildMemoryContextWithDiagnostics> = {
        text: '',
        injectedIds: [],
        droppedIds: [],
        truncated: false,
        audit: { candidateCount: 0, injectedCount: 0, coverageAtK: 0, injectedIds: [], droppedIds: [], missingSources: [] }
      }
      try {
        memoryDiag = buildMemoryContextWithDiagnostics(content)
      } catch (err) {
        logger.warn(`[agent] 记忆上下文构建失败，本轮跳过记忆注入：${String(err)}`)
      }
      const memoryContext = memoryDiag.text
      retrieval.memory = memoryDiag.audit
      // P0-3：稳定前缀只留角色/规则/工具协议等跨轮稳定内容；日期时间、知识、技能、记忆
      // 这类每轮/每分钟可能变化的内容移到独立 system 块（首条 system 之后），不破坏缓存前缀。
      const renderedPrompt = renderPrompt(effectivePrompt, {
        knowledge: '',
        tools: toolsText,
        skills: '',
        memory: '',
        deferDateTime: true
      })
      const dynamicSystemBlocks: string[] = []
      const dateTimeContext = buildDateTimeContext(effectivePrompt)
      if (dateTimeContext) dynamicSystemBlocks.push(dateTimeContext)
      if (knowledgeContext && effectivePrompt.includes('{{knowledge}}')) {
        dynamicSystemBlocks.push(knowledgeContext)
      }
      if (skillsContext.trim()) dynamicSystemBlocks.push(skillsContext)
      if (memoryContext.trim()) dynamicSystemBlocks.push(memoryContext)
      // 路线②：能力契约跟工具/技能/记忆同属动态 system 层，不污染稳定前缀；
      // 只按本轮实际生效的授权与已启用技能渲染，未列出的能力明确不可用。
      if (assistantId && capabilityManifest) {
        const capabilityBlock = buildAssistantCapabilityBlock(assistantId, skillIds, toolPermissions)
        if (capabilityBlock) dynamicSystemBlocks.push(capabilityBlock)
      }
      /**
       * 动态工具面（v78 第 4 批）：默认提示词里那份「工具使用场景」是静态写死的，
       * 而真正下发的 tools 可能因分组裁剪/未配工作目录/MCP 未授权而少几枚——模型照着
       * 提示词去调一个不在请求里的工具，只会得到"工具不存在"。追加一份以本轮实际
       * 工具面为准的清单，明确"未列出 = 不可用"，让提示词与请求面成为同一份事实。
       * 文本协议模式跳过：那份清单已由协议段带 schema 完整注入，不再重复。
       */
      const toolsHint = forcedTextProtocol ? '' : buildAvailableToolsHint(catalogTools)
      // U-07 目录模式：可装载目录追加在可用清单之后（标记包裹，tools_load 装载后原地收缩）；
      // 非目录模式传空清单——没有标记且目录为空 ⇒ refreshCatalogInPrompt 原样返回，提示词零扰动
      const renderedPromptWithTools = refreshCatalogInPrompt(
        toolsHint ? `${renderedPrompt}\n\n${toolsHint}` : renderedPrompt,
        catalogActive ? catalogHeldBack : []
      )

      // 持久化用户消息
      // v73 续跑：这条消息在崩溃前就落库了 —— 不重新插入、不重复 emit（否则一次中断变两条用户消息），
      // 但要把锚点补写到 run 行上（正常路径下 start 时还没这条 id）。
      let userMsg: MessageRecord
      if (resume) {
        userMsg = resume.userMessage
      } else {
        userMsg = messageRepo.insert({
          conversationId,
          role: 'user',
          content,
          status: 'done',
          attachments: payload.attachments
        })
        markRunAnchor(conversationId, requestId, userMsg.id)
        // 回传用户消息 DB id，渲染端本地占位卡（u_xxx）据此获得可删除的 dbId
        emit(IPC.AGENT_STEP_EVENT, {
          requestId,
          conversationId,
          stepIndex: 0,
          type: 'user',
          messageId: userMsg.id
        })

        // 会话标题与模型标签
        // 首轮消息：先落截断标题，后台用模型生成短标题（开关可控、失败静默降级）
        runFirstMessageTitle({
          conversationId,
          userContent: content,
          providerId: target.providerId,
          model: target.model
        })
      }
      conversationRepo.touch(conversationId, {
        // modelLabel 记路由改写后的实际模型；selectedModelLabel 保留用户手选，供下次恢复下拉。
        selectedModelLabel: targets.map((t) => `${t.providerId}:${t.model}`).join(' | '),
        modelLabel: `${target.providerId}:${target.model}`,
        // v2 P0：能力只认会话列，`model` 只存 `provider:model`（方案 §4.2）。
        // Agent 模块建的会话此前只有前缀、没有这一列，靠这里在运行开始时补齐。
        agentMode: true
      })

      // 主控制器
      const master = new AbortController()
      this.controllers.set(requestId, master)
      // setup 窗口里用户可能已经点过停止：登记即消费挂起标记，立即 abort，
      // 下面的循环顶部/各 await 会按 signal.aborted 走既有中止收尾，不会白跑一整轮。
      if (this.pendingAborts.delete(requestId)) master.abort()
      // 插队收件箱只给主干开（子 run 不接插队，理由见 interjections 的注释）
      if (!asChild) this.interjections.set(requestId, [])
      loopTimer = setTimeout(() => master.abort(), LOOP_TIMEOUT_MS)

      // 工作消息列表（ReAct 上下文）
      // 上下文窗口（V4-Iter-234）：声明过窗口的模型按 token 预算裁，没声明的照旧按 30 条。
      // 凡是被窗口切掉的早期消息都要进摘要（SEC-19）——这条规矩由规划器返回的 early 承载，
      // 不再靠"两个阈值凑巧对齐"。
      // 用户消息已落库，这里必须重新读取：路由估算用的是落库前快照，直接复用会少本轮提问。
      const rawHistory = messageRepo.listByConversation(conversationId)
      // 手动压缩（P2）：被摘要覆盖的早期消息不进上下文，摘要随动态 system 块注入
      const compactedHistory = applyConversationCompaction(
        rawHistory,
        readConversationCompaction(conversationRepo.get(conversationId))
      )
      const allHistory = compactedHistory.messages
      // P0-1：规划前把「规划后才注入的固定开销」也算进预算——
      // ① 模板不含 {{knowledge}} 时独立注入的知识 system；② capabilityHint。
      // 附件文本按声明窗口裁剪（与 buildContext 同一口径），避免只按条数/历史预算估完再被附件撑爆。
      const knowledgeExtraSystem =
        !effectivePrompt.includes('{{knowledge}}') && knowledgeContext
          ? `以下是与用户问题相关的知识库内容：\n\n${knowledgeContext}`
          : ''
      const capabilityHint = payload.capabilityHint?.trim() ?? ''
      const dynamicPromptTokens = estimateTokens(dynamicSystemBlocks.join('\n\n'))
      const extraFixedTokens =
        estimateTokens(knowledgeExtraSystem) +
        estimateTokens(capabilityHint) +
        dynamicPromptTokens +
        estimateTokens(compactedHistory.summary ?? '')
      const textAttachmentMaxChars = resolveTextAttachmentMaxChars(declaredWindow, outputReserveTokens)
      const windowPlan = planHistoryWindow({
        allHistory,
        systemPrompt: renderedPromptWithTools,
        tools: catalogTools,
        declaredTokens: declaredWindow,
        outputReserveTokens,
        extraFixedTokens,
        textAttachmentMaxChars,
        calibrationFactor: getTokenCalibrationFactor(target.providerId, target.model)
      })
      // 装不下时只进日志（口径与停止/卸载类同档，界面那一句写在设置数的当下说，见模型栏）
      if (windowPlan.noRoom) {
        logger.warn(
          `[agent] 声明窗口 ${declaredWindow} 装不下固定开销（固定 ${windowPlan.fixedTokens} token），历史只带最近一轮（预算 ${windowPlan.budgetTokens}）`
        )
      }
      let summaryPrefix = ''
      if (windowPlan.early.length > 0) {
        // 优先用 LLM 生成高质量摘要，失败/超时降级为规则摘要
        const summaryAdapter = providerManager.getAdapter(target.providerId)
        summaryPrefix = await summarizeHistoryWithLLM(
          windowPlan.early,
          summaryAdapter,
          target.model,
          master.signal,
          { conversationId, requestId, providerId: target.providerId }
        )
      }
      const imageCapStats: ImageCapStats = { droppedImages: 0 }
      const messages = buildContext(windowPlan.windowed, renderedPromptWithTools, {
        textAttachmentMaxChars,
        imageCapStats,
        calibrationFactor: getTokenCalibrationFactor(target.providerId, target.model)
      })

      // P0-3：摘要、知识、技能、记忆、知识补充与能力提示统一放进首条 system 之后的动态块。
      // 首条 system 保持跨轮稳定，prompt cache 断点才能持续命中。
      const dynamicSystemParts = [
        compactedHistory.summary ? `## 对话摘要（手动压缩）\n${compactedHistory.summary}` : '',
        summaryPrefix ? `## 对话摘要（早期对话的精简记忆）\n${summaryPrefix}` : '',
        ...dynamicSystemBlocks,
        knowledgeExtraSystem,
        capabilityHint
      ].filter(Boolean)
      if (dynamicSystemParts.length > 0) {
        const sysIdx = messages.findIndex((m) => m.role === 'system')
        messages.splice(sysIdx + 1, 0, {
          role: 'system',
          content: dynamicSystemParts.join('\n\n')
        })
      }

      // 注入附件：图片→multimodal，文本→追加到用户消息
      injectAttachments(messages, payload.attachments, { textAttachmentMaxChars, imageCapStats })

      // 上下文管理 P2：组装阶段先算好固定类别 token 与窗口口径；历史/工具结果在每次 LLM 步
      // 真正发出前从当前 messages 里量（运行中治理后可能变化），随最终回答落库供界面展示。
      const knowledgeTokensForSnapshot = estimateTokens(knowledgeContext)
      const summaryTokensForSnapshot =
        (compactedHistory.summary ? estimateTokens(`## 对话摘要（手动压缩）\n${compactedHistory.summary}`) : 0) +
        (summaryPrefix ? estimateTokens(`## 对话摘要（早期对话的精简记忆）\n${summaryPrefix}`) : 0)
      const contextMeta: ContextSnapshotMeta = {
        systemTokens: Math.max(
          0,
          estimateTokens(renderedPromptWithTools) +
            estimateTokens(dateTimeContext) +
            estimateTokens(skillsContext) +
            estimateTokens(memoryContext) +
            estimateTokens(capabilityHint) +
            estimateTokens(knowledgeExtraSystem) -
            knowledgeTokensForSnapshot
        ),
        toolsTokens: forcedTextProtocol ? 0 : estimateTokens(JSON.stringify(catalogTools ?? [])),
        summaryTokens: summaryTokensForSnapshot,
        knowledgeTokens: knowledgeTokensForSnapshot,
        attachmentTokens: estimateHistoryAttachmentTokens(windowPlan.windowed),
        windowSource: windowPlan.source,
        windowTokens: declaredWindow,
        budgetTokens: windowPlan.budgetTokens,
        windowDroppedMessages: windowPlan.early.length,
        droppedImages: imageCapStats.droppedImages
      }

      // 附件自动入库到助手关联的所有知识库（文本直接入库，图片需 KB 配 OCR）
      // v73 续跑跳过：入库没有幂等键，重跑会把同一附件再写一遍；"未入库"最多是少一份索引，不能重复。
      // 入库落点只看助手绑定的库：@ 引用只影响本轮检索范围，不悄悄改变附件入库去向。
      if (!resume && payload.attachments && assistantKbIds.length > 0) {
        void import('../attachment/attachment-ingestion')
          .then(async (m) => {
            for (const kbId of assistantKbIds) {
              const kb = kbRepo.get(kbId)
              const ocrConfig = kb?.ocrProviderId && kb.ocrModel
                ? { providerId: kb.ocrProviderId, model: kb.ocrModel }
                : null
              await m.ingestAttachmentsToKb(kbId, userMsg.id, payload.attachments!, ocrConfig)
            }
          })
          .catch((e) => logger.warn(`附件入库失败: ${errMsg(e)}`))
      }

      // 允许调用的工具 id 集合：`'*'` 原样交给注册表判定——它**只覆盖内置工具**，
      // MCP 工具必须有显式 id 才放行（口径与收紧理由见 registry.ts 的 isToolAllowedBy）
      // 原样把授权表交给 isToolAllowedBy 判定：'*' 的含义（只覆盖内置）写在那一处的注释里。
      // 这里曾把 '*' 之外的逐条 id 全丢掉（`includes('*') ? ['*'] : …`），于是 `*` 助手
      // 即使点名勾上了某条 MCP 工具，发给模型的清单里有它、执行时却报 TOOL_NOT_ALLOWED。
      // 子 run 例外：授权必须**物化成具体 id**（父面筛出来的那几条），不许带着 '*' 往下传——
      // 否则"子级不得扩张"这条只能靠注释保证（方案 §144 硬规矩①）。
      const allowedToolIds = asChild ? new Set<string>(catalogTools.map((t) => t.id)) : new Set<string>(toolPermissions)

      // 显式规划阶段（Plan-and-Execute）：
      // 首轮对话（无历史工具调用）先让 LLM 输出执行计划，注入 system prompt 引导后续执行。
      // 规划失败不阻塞主流程；简单任务模型会输出"无需计划"。
      // 无工具/短单行输入时跳过规划（shouldSkipPlanning），避免白付一次 LLM 往返。
      let planInjection = ''
      let planDisplay = ''
      let planSummary: AgentPlanSummary | null = null
      let currentPlan: AgentPlan | null = null
      const hasToolHistory = messages.some(
        (m) => m.role === 'tool' || (m.role === 'assistant' && m.tool_calls?.length)
      )
      // 规划器与局部重规划共用同一份助手角色描述
      const assistantRole = assistant
        ? [
            assistant.name ? `助手：${assistant.name}` : '',
            assistant.systemPrompt?.trim() ?? ''
          ]
            .filter(Boolean)
            .join('\n')
        : ''
      // 规划是旁路 LLM 调用，usage 计入总用量（usage_events.kind='planning'），与主循环同一单价口径。
      // 仍遵守"每次 LLM 调用前查预算"：触顶就跳过规划，交给主循环的同一道闸收尾停止。
      // v73 续跑跳过：计划文本本来就不落库（见下面 planInjection 的 emit 注释），统计上无从恢复，
      // 重跑一次等于白付一次往返、还可能换出一份和已答内容不一致的计划 ⇒ 宁可不带计划继续。
      if (!resume && !hasToolHistory && !shouldSkipPlanning(content, tools.length, scaffoldingTier) && !usageService.getHardBlockExceeded()) {
        const planStart = Date.now()
        try {
          const planAdapter = providerManager.getAdapter(target.providerId)
          const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user')
          const userRequest =
            typeof lastUserMsg?.content === 'string' ? lastUserMsg.content : content
          // 规划器与主循环共用同一份事实：助手角色、本轮实际工具面、工作目录、知识库/记忆片段。
          // 只给最后一条用户消息时，规划容易写出当前工具做不到的步骤（见 planning.ts 头部说明）。
          const planSystem = buildPlanSystemPrompt({
            userRequest,
            assistantRole,
            tools: catalogTools.map((t) => ({ id: t.id, description: t.description })),
            knowledgeContext,
            memoryContext,
            workspaceDir: runWorkspaceDir,
            maxPlanSteps: scaffoldingBudget.maxPlanSteps
          })
          const planMessages: AdapterChatMessage[] = [{ role: 'system', content: planSystem }]
          if (lastUserMsg) planMessages.push(lastUserMsg)

          const planResult = await planAdapter.streamChat(
            planMessages,
            {
              model: target.model,
              signal: master.signal,
              maxTokens: 1024,
              temperature: 0.2
            },
            { onDelta: () => {} }
          )
          recordSideCallUsage(
            'planning',
            { conversationId, requestId, stepIndex: 0 },
            target.providerId,
            target.model,
            planResult.usage
          )
          const parsedPlan = parsePlanResult(planResult.content || '', {
            allowedToolIds: new Set(catalogTools.map((t) => t.id)),
            maxPlanSteps: scaffoldingBudget.maxPlanSteps
          })
          if (parsedPlan.kind === 'structured') {
            currentPlan = parsedPlan.plan
            planInjection = renderPlanInjection(parsedPlan.plan)
            planDisplay = renderPlanMarkdown(parsedPlan.plan)
            planSummary = buildPlanSummary(parsedPlan.plan)
            safeTrace({
              requestId,
              conversationId,
              stepIndex: 0,
              stepType: 'planning',
              durationMs: Date.now() - planStart,
              status: 'success',
              toolResult: capRedactedTraceText(`structured: ${parsedPlan.plan.steps.length} steps`)
            })
          } else if (parsedPlan.kind === 'legacy') {
            // 模型没吐 JSON 时退回旧式纯文本计划，行为不变
            planInjection = `\n\n## 执行计划\n${parsedPlan.text}\n\n请按以上计划逐步执行，每步可调用工具获取中间结果，全部完成后给出最终回答。`
            planDisplay = `**执行计划**\n${parsedPlan.text}`
            safeTrace({
              requestId,
              conversationId,
              stepIndex: 0,
              stepType: 'planning',
              durationMs: Date.now() - planStart,
              status: 'success',
              toolResult: 'legacy: parse_fallback'
            })
          } else {
            safeTrace({
              requestId,
              conversationId,
              stepIndex: 0,
              stepType: 'planning',
              durationMs: Date.now() - planStart,
              status: 'success',
              toolResult: 'none: no_plan'
            })
          }
        } catch (e) {
          // 规划失败不阻塞主流程，降级为无计划模式；但要留痕并给前端一条轻量提示
          if (!isAbortError(e) && !master.signal.aborted) {
            const detail = capRedactedTraceText(errMsg(e)) ?? ''
            logger.warn(`[agent] 规划失败（已按无计划继续）: ${detail}`)
            safeTrace({
              requestId,
              conversationId,
              stepIndex: 0,
              stepType: 'planning',
              durationMs: Date.now() - planStart,
              status: 'error',
              error: detail
            })
            emit(IPC.AGENT_STEP_EVENT, {
              requestId,
              conversationId,
              stepIndex: 0,
              type: 'plan_notice',
              planNotice: {
                stage: 'plan',
                status: 'failed',
                reason: 'llm_error',
                detail: detail.slice(0, 300)
              } satisfies AgentPlanNotice
            })
          }
        }
      } else {
        // 未执行规划属正常路径，只记日志，便于排查"为什么这次没有计划"
        const skipReason = resume
          ? 'skipped_resume'
          : hasToolHistory
            ? 'skipped_history'
            : shouldSkipPlanning(content, tools.length, scaffoldingTier)
              ? 'skipped_simple'
              : 'budget_blocked'
        logger.info(`[agent] 跳过规划: ${skipReason}`)
      }

      // 将计划注入 system prompt，引导后续 ReAct 循环按计划执行
      if (planInjection) {
        const sysMsg = messages.find((m) => m.role === 'system')
        if (sysMsg && typeof sysMsg.content === 'string') {
          sysMsg.content += planInjection
        }
        // emit 计划到前端展示（stepIndex=0，不持久化到 DB，避免污染对话历史）
        if (planSummary) {
          emit(IPC.AGENT_STEP_EVENT, {
            requestId,
            conversationId,
            stepIndex: 0,
            type: 'plan',
            text: planDisplay,
            plan: planSummary
          })
        } else {
          emit(IPC.AGENT_STEP_EVENT, {
            requestId,
            conversationId,
            stepIndex: 0,
            type: 'thought',
            text: planDisplay
          })
        }
      }

      // 点名走文本协议的模型：先抹掉跨轮历史里还原回来的 assistant.tool_calls（见 helper 注释）
      if (forcedTextProtocol) stripToolCallsFromContext(messages)
      // 记录当前轮用户消息引用：运行中水位治理/超长恢复只裁它之前的旧轮次，
      // 不会把文本协议模式下 role:'user' 的工具结果误当成新轮次起点
      const currentTurnUserMessage =
        [...messages].reverse().find((m) => m.role === 'user') ?? null

      // 状态机上下文：封装所有跨节点共享的可变状态
      const ctx: AgentRunContext = {
        requestId,
        conversationId,
        assistantId: assistantId ?? null,
        parentRequestId,
        budget,
        asChild,
        childUsesRetrieval,
        retrievalHitsLocalEndpoint: hitsLocalEmbeddingEndpoint,
        target,
        cloudFallbackTarget: runCloudFallback,
        offlineFallbackTarget: runOfflineFallback,
        offlineFallbackTried: false,
        offlineFallbackUsed: false,
        fromFallback: runFromFallback,
        strategy: runStrategy,
        routeReasonCode: runRouteReasonCode,
        fallbackTried: false,
        messages,
        master,
        userMsg,
        tools: catalogTools,
        fullTools: catalogFullTools,
        fallbackEnabled: surfacePlan.fallbackToFull,
        surfaceFallbackUsed: emptyFallback,
        allowedToolIds,
        defaultParams: defaultParams ?? {},
        sources,
        retrieval,
        kbIds,
        skillIds,
        emit,
        unattended: unattended ?? false,
        // U-07 目录模式：装载状态挂 run 级 ctx（ALS 只包工具执行段，主循环不在内）
        loadedToolGroups: runLoadedGroups,
        // 词表闭环口径：开局的关键词命中集（full 面/兜底场景为空集 → 漏判不记，见 pickMissedGroups）
        keywordGroups: new Set(surfaceSelection.groups),
        catalogActive,
        catalogHeldBack,
        // v73：续跑从断点编号（steps_done 是"这一步之前的边界"），工具步数原样接上
        stepCount: resume?.startStep ?? 0,
        maxSteps: scaffoldingBudget.maxSteps,
        scaffoldingTier,
        scaffoldingBudget,
        retriedEmpty: false,
        outputReserveTokens,
        declaredWindow,
        fixedTokens: estimateTokens(JSON.stringify(catalogTools ?? [])),
        currentTurnUserMessage,
        toolColdRefs: new Map<string, string>(),
        contextOverflowRetried: false,
        contextMeta,
        contextTrim: emptyContextTrimCounters(),
        lastContextSnapshot: null,
        textProtocolMode: forcedTextProtocol,
        pendingToolCalls: null,
        retriedBadCall: false,
        pendingAssistantMsgId: '',
        finalContent: '',
        finalMessageId: '',
        lastAssistantMsgId: '',
        recentToolSignatures: [],
        toolStepsDone: resume?.startToolStepsDone ?? 0,
        latestTodoClosure: null,
        todoClosureReminded: false,
        planClosureReminded: false,
        pendingDeleteVerification: null,
        deleteVerificationReminded: false,
        assistantRole,
        runWorkspaceDir: runWorkspaceDir ?? null,
        currentPlan,
        recentToolResults: [],
        consecutiveFailedToolSteps: 0,
        localReplanCount: 0,
        pendingLocalReplan: null
      }

      /** v73：所有检查点都带上起点快照（checkpoint 用 COALESCE，重复写同值不会覆盖成空） */
      const checkpoint = (stage: ChatRunStage, stepsDone: number): void => {
        markRunCheckpoint(conversationId, requestId, {
          stage,
          stepsDone,
          toolStepsDone: ctx.toolStepsDone,
          workspaceDir: runWorkspaceDir,
          toolPermissionsSig: runToolPermissionsSig,
          toolScopeJson: runToolScopeJson,
          workspaceFingerprintJson: runWorkspaceFingerprintJson
        })
      }

      try {
        // 仅澄清、无步骤：规划阶段已经问清楚了，本轮不进 LLM 循环，直接把问题作为最终回答，
        // 等用户下一轮补充信息。否则模型会一边"等待回答"一边自作主张开工具。
        const clarificationText = planSummary?.clarification?.trim() ?? ''
        const clarificationOnly = clarificationText.length > 0 && (planSummary?.steps.length ?? 0) === 0
        // 状态机驱动：llm → tools → llm → ... → final
        // 首次触顶（stepCount >= maxSteps）时注入重规划提示并追加步数预算继续执行；
        // 再次触顶才跳出循环进入 degrade 降级
        let state: AgentState = clarificationOnly ? 'final' : 'llm'
        if (clarificationOnly) {
          ctx.stepCount += 1
          checkpoint('final', ctx.stepCount)
          const msg = messageRepo.insert({
            conversationId,
            role: 'assistant',
            content: clarificationText,
            provider: target.providerId,
            model: target.model,
            status: 'done',
            parentId: userMsg.id
          })
          ctx.finalContent = clarificationText
          ctx.finalMessageId = msg.id
          ctx.lastAssistantMsgId = msg.id
          emit(IPC.AGENT_STEP_EVENT, {
            requestId,
            conversationId,
            stepIndex: ctx.stepCount,
            type: 'thought',
            text: '_（计划需要补充信息，本轮等待你的回答）_'
          })
          emit(IPC.AGENT_STEP_EVENT, {
            requestId,
            conversationId,
            stepIndex: ctx.stepCount,
            type: 'final',
            text: clarificationText,
            messageId: msg.id,
            done: true
          })
          safeTrace({
            requestId,
            conversationId,
            stepIndex: ctx.stepCount,
            stepType: 'final',
            durationMs: 0,
            status: 'success'
          })
        }
        let replanned = false
        while (state !== 'final') {
          // ── 闸门 1：中止（throw 让外层 catch 清理） ──
          this.checkAbort(ctx)
          // ── 闸门 2：maxSteps + 重规划（首次触顶 replan 后 continue；再次触顶 break） ──
          const replanDecision = await this.checkMaxSteps(ctx, replanned, checkpoint)
          if (replanDecision.replanned) replanned = true
          if (replanDecision.action === 'continue') {
            // 重规划若恰好落在 tools 态（上一步返回 tool_calls 且步数触顶），此前注入的是
            // 一条 user 提示；若继续留在 tools 态，原生协议会因 assistant.tool_calls 与
            // tool 消息被 user 隔开而 400，文本协议则会重复执行同一批工具。
            // 这里把悬空的工具调用摘掉、切回 llm，让模型带着重规划提示重新决策。
            if (state === 'tools') {
              const dangling = ctx.messages[ctx.messages.length - 1]
              if (dangling?.tool_calls) delete dangling.tool_calls
              ctx.pendingToolCalls = null
              state = 'llm'
            }
            continue
          }
          if (replanDecision.action === 'break') break

          /**
           * 闸门 3：预算闸（方案 §144：本轮编排的总 LLM 调用数）。**只掐子 run**，不掐父 run——
           * 父 run 一直由 maxSteps/重规划管着，把它也纳入新闸门等于给既有单代理路径引入回归
           * （同 140 那条纪律："不把没数据实现成变慢"）。子 run 触顶就带着已做到的步骤进降级收敛，
           * 而不是抛错让整次编排失败：宁可拿到半份结果，也不要用户等了一场空。
           */
          if (this.checkRunBudget(ctx)) break

          /**
           * 闸门 4：金额预算闸（与 RunBudget 是**两层**，不混在一层）：
           * - RunBudget 数的是"本轮还能调几次模型 / 开几条子会话"，触顶只掐子 run；
           * - 这里看的是"按本机单价估算的钱是否已到日/月上限"，触顶则**整轮**收尾停止（主/子 run 同口径）。
           *
           * 检查放在每个循环节点之前（llm 与 tools 都覆盖）：一旦超限，本轮不再发 LLM、也不再执行工具。
           * **普通工具执行前不查**（web.search / kb.search 等语义不变），预算只拦"发模型"这个动作；
           * 委派例外：delegate_task 会再开一条子 run（更多 LLM 调用），所以在 prepareDelegation 里单独再查一次。
           */
          const budgetFinal = this.checkHardBudget(ctx, checkpoint)
          if (budgetFinal) {
            state = 'final'
            break
          }

          // ── 分发：stepCount++ 后走 llm / tools 分支 ──
          ctx.stepCount++
          const stepIndex = ctx.stepCount
          state = await this.dispatchStep(ctx, stepIndex, state, checkpoint)
        }

        // 超步数降级：再调一次 LLM（不带 tools）强制生成最终回答
        if (state !== 'final') {
          // v66：降级这一步没走循环入口，检查点在这里补一笔
          checkpoint('final', ctx.stepCount)
          const degradeOk = await this.runDegradeStep(ctx)
          if (!degradeOk) {
            // 降级失败时 runDegradeStep 内已 emit 错误事件并更新会话状态，
            // 此处直接结束，不再发 DONE 事件（避免 error+done 双事件、状态被 done 覆盖）
            return
          }
        }

        const doneEvt: AgentDoneEvent = {
          requestId,
          conversationId,
          finalMessageId: ctx.finalMessageId,
          fullContent: ctx.finalContent,
          stepCount: ctx.stepCount,
          // §396：读到才带这一颗；读不出来时**不带**（不是带一份 0），渲染层据此走那颗既有的「本次运行统计 读不到」
          traceStats: safeTraceStats(requestId) ?? undefined,
          sources: ctx.sources.length > 0 ? ctx.sources : undefined,
          // P0-2b：0 命中/未启用/失败也要即时可见，不能等下次重读会话才看见
          retrieval: ctx.retrieval,
          usedTools: ctx.recentToolSignatures.length > 0,
          mcpHeldBack: mcpHeldBack > 0 ? mcpHeldBack : undefined,
          // 与 mcpHeldBack 并列但**不是同一个数字**：这里数的是分组裁剪掉的内置工具
          toolGroupsHeldBack: surfaceSelection.heldBackTools > 0 ? surfaceSelection.heldBackTools : undefined,
          // §237：§234 那条只进日志的实话上屏。判据是**我们自己那把尺子**算出来的（声明过窗口
          // 且固定开销已把它吃光）——没声明过的模型量不了，就不带这个标记，不猜一句话给用户。
          historyTight: windowPlan.noRoom ? true : undefined,
          // 路由来源：让 assistant 气泡告诉用户"这波是云端还是 Ollama 答的"
          routeMeta: (() => {
            const rec = providerRepo.get(ctx.target.providerId)
            const local = rec?.type === 'ollama'
            const offlineUsed = ctx.offlineFallbackUsed === true
            return {
              providerId: ctx.target.providerId,
              model: ctx.target.model,
              strategy: runStrategy,
              local,
              // 路由决策时记录的原始信号，或本轮已走明确失败降级；不靠改写后的 ctx.target 反推。
              // 路线④深化：Agent 离线回落不是模式 4 降级，不能置 fromFallback（否则气泡会误报"本地未响应已切云端"）
              fromFallback: offlineUsed ? false : runFromFallback || ctx.fromFallback,
              // 路线④阶段1：决策原因码/理由/预估成本快照；离线回落成功时改写为 cloud_unreachable_to_local
              reasonCode: offlineUsed ? 'cloud_unreachable_to_local' : runRouteReasonCode,
              reason: offlineUsed ? (runOfflineFallback?.reason ?? runRouteReason) : runRouteReason,
              estimatedCost: offlineUsed ? undefined : runRouteCost,
              budgetDiverted: offlineUsed ? undefined : runBudgetDiverted || undefined
            }
          })(),
          // 阶段 4：脚手架自适应快照——这台模型判成哪档、吃到多长的脚手架模板、拿到多大预算。
          // 用档位选出的 effectivePrompt（非渲染后含工具/知识的版本），纯粹反映脚手架体量。
          scaffolding: buildScaffoldingObservation(scaffoldingTier, effectivePrompt),
          // 路线②阶段 4：本轮模板能力引用随 DONE 回传（仅带 grant 的套用轮次才有，见 chat-service）。
          capabilityRefs: payload.capabilityRefs
        }
        emit(IPC.AGENT_DONE_EVENT, doneEvt)
        markRunFinished(conversationId, requestId, 'done')
        // 跟进推荐：fire-and-forget——done 事件先发出让用户看到回答，
        // 建议异步生成后再单独 emit 一个 AGENT_SUGGESTIONS_EVENT。
        // 失败静默吞掉，不影响任何既有流程。
        // 优先用用户独立配置的 suggestionsTarget（主对话走云端时可让建议走本地 Ollama），
        // 没配就跟主对话 ctx.target 走。
        if (!asChild && !unattended) {
          let sugTarget: ChatTarget = ctx.target
          const sugRaw = appConfigRepo.get('suggestions_target')
          if (sugRaw) {
            try {
              const parsed = JSON.parse(sugRaw) as ChatTarget
              if (parsed?.providerId && parsed?.model) sugTarget = parsed
            } catch { /* 坏 JSON 就忽略，跟主 target 走 */ }
          }
          // 隐私分流轮次：这段 prompt 内联了用户最后一句与助手回答，若被 suggestions_target
          // 单独配到云端，等于把本轮敏感内容从旁路送出机。复用「隐私本地不许换云端」判据：
          // 命中就忽略独立配置，强制沿用本轮 ctx.target（隐私轮次下它已经是本地）。
          if (isPrivacyCloudSwapBlocked(ctx.routeReasonCode, sugTarget.providerId)) {
            sugTarget = ctx.target
          }
          void generateSuggestions(
            ctx.messages,
            sugTarget,
            ctx.finalMessageId,
            conversationId,
            requestId,
            emit
          ).catch(() => { /* 双重保险：generateSuggestions 内部已 try/catch */ })
        }
      } catch (e) {
        const aborted = isAbortError(e) || /中止/.test(errMsg(e))
        const errText = aborted ? 'Agent 运行已中止' : errMsg(e)
        // 清理流式占位消息：错误/中止时把当前轮 assistant 占位写入终态并同步 UI，
        // 否则渲染端消息卡永远显示「思考中…」（只清 pending，不覆盖已完成消息）
        if (ctx.pendingAssistantMsgId) {
          const pendingId = ctx.pendingAssistantMsgId
          ctx.pendingAssistantMsgId = ''
          const noticeText = aborted ? '（已中止）' : `（出错：${errText}）`
          try {
            messageRepo.updateContent(pendingId, noticeText, aborted ? 'aborted' : 'error')
            emit(IPC.AGENT_STEP_EVENT, {
              requestId,
              conversationId,
              stepIndex: ctx.stepCount,
              type: 'thought',
              text: noticeText,
              messageId: pendingId
            })
          } catch (cleanupErr) {
            logger.warn(`清理占位消息失败: ${errMsg(cleanupErr)}`)
          }
        }
        const errEvt: AgentErrorEvent = { requestId, conversationId, error: errText }
        emit(IPC.AGENT_ERROR_EVENT, errEvt)
        markRunFinished(conversationId, requestId, aborted ? 'aborted' : 'failed', aborted ? undefined : errText)
      } finally {
        clearTimeout(loopTimer)
        this.controllers.delete(requestId)
        this.pendingAborts.delete(requestId)
        // 归因表必须跟着清理：漏了它，同一个 requestId 的残留会把以后某轮的 trace
        // 挂到别的父运行上（归因错比没归因更难查）
        traceParents.delete(requestId)
        traceModels.delete(requestId)
        // 插队收件箱同一条纪律（238）：运行已经不再消费它，留着就是把"下一轮同名 requestId"
        // 的插队接到这一轮上。渲染层不需要知道这件事——它只按 clientRef 对账，
        // 没被对上的那条会在 DONE/ERROR 后回到队列等正常发送。
        this.interjections.delete(requestId)
        this.releaseConversation(conversationId, requestId)
      }
    } catch (setupErr) {
      // §307：setup 段抛出（进不了循环体的 inner finally）的兜底收尾。此时 ctx 尚未构造，
      // 流式占位消息那套清理不适用（跳过）；只补登记摘除 + 错误事件。
      const aborted = isAbortError(setupErr) || /中止/.test(errMsg(setupErr))
      const errText = aborted ? 'Agent 运行已中止' : errMsg(setupErr)
      if (loopTimer) clearTimeout(loopTimer)
      this.controllers.delete(requestId)
      this.pendingAborts.delete(requestId)
      traceParents.delete(requestId)
      traceModels.delete(requestId)
      this.interjections.delete(requestId)
      this.releaseConversation(conversationId, requestId)
      const errEvt: AgentErrorEvent = { requestId, conversationId, error: errText }
      emit(IPC.AGENT_ERROR_EVENT, errEvt)
      markRunFinished(conversationId, requestId, aborted ? 'aborted' : 'failed', aborted ? undefined : errText)
    } finally {
      // PERF-10：与 beginFrame 成对；setup 抛错也走到这里，绝不把帧快照留到下一轮
      toolRegistry.endFrame()
    }
  }

  // ─── 状态机节点方法 ────────────────────────────────────────────

  /**
   * LLM 调用节点：流式调用模型，持久化 assistant 消息，emit thought 事件。
   * 返回下一个状态：有 tool_calls → 'tools'，无 → 'final'。
   * 失败时抛错（由外层 catch 处理）。
   */
  private async runLLMStep(ctx: AgentRunContext, stepIndex: number): Promise<AgentState> {
    const { conversationId, target, messages, master, userMsg, tools, defaultParams, sources, emit } = ctx
    const stepStart = Date.now()
    // 预算按"整棵编排树共享一个计数器"消费（父与所有子用的是同一个对象引用）。
    // 记在 LLM 步入口而不是结束时：触顶那一轮不该再发出去。
    ctx.budget.used++

    // P0-2：每步调用前做一次上下文水位治理（72% 水位；只在跨线时成批处理，保缓存稳定）
    const currentLocal = providerEndpointLocal(ctx.target.providerId)
    const currentWindow =
      resolveContextWindow(ctx.target.providerId, ctx.target.model, !currentLocal)?.tokens ??
      ctx.declaredWindow
    // system/工具结果都已在 messages 里；这里只补当前工具面 schema 的 token
    const liveToolTokens = ctx.textProtocolMode
      ? 0
      : estimateTokens(JSON.stringify(ctx.tools ?? []))
    ctx.fixedTokens = liveToolTokens
    // P1-1：水位治理与历史规划共用同一台模型的真实 usage 校准系数
    const calibrationFactor = getTokenCalibrationFactor(ctx.target.providerId, ctx.target.model)
    const governor = governLiveContext(ctx.messages, {
      declaredWindow: currentWindow,
      outputReserveTokens: ctx.outputReserveTokens,
      fixedTokens: liveToolTokens,
      toolColdRefs: ctx.toolColdRefs,
      currentTurnUserMessage: ctx.currentTurnUserMessage,
      calibrationFactor
    })
    if (
      governor.triggered &&
      (governor.clearedToolResults > 0 ||
        governor.trimmedTurns > 0 ||
        governor.compressedSystems > 0)
    ) {
      logger.info(
        `[agent] step=${stepIndex} 上下文水位治理：${governor.tokensBefore}→${governor.tokensAfter} token` +
          `（清旧工具 ${governor.clearedToolResults}，裁旧轮 ${governor.trimmedTurns}，压缩 system ${governor.compressedSystems}，可用预算 ${governor.usableInputTokens}）`
      )
    }
    if (governor.triggered) {
      ctx.contextTrim.clearedToolResults += governor.clearedToolResults
      ctx.contextTrim.trimmedTurns += governor.trimmedTurns
      ctx.contextTrim.compressedSystems += governor.compressedSystems
    }

    // 创建本轮 assistant 占位消息
    const assistantMsg = messageRepo.insert({
      conversationId,
      role: 'assistant',
      content: '',
      provider: ctx.target.providerId,
      model: ctx.target.model,
      status: 'streaming',
      parentId: userMsg.id
    })

    // 记录本轮 assistant 消息 id，供后续 tool 消息 parentId 引用
    ctx.lastAssistantMsgId = assistantMsg.id
    // 标记当前 streaming 占位，catch 清理时只处理它（不覆盖已完成的上一轮消息）
    ctx.pendingAssistantMsgId = assistantMsg.id

    // 先 emit thought 占位（空文本），让前端创建消息卡片，后续 chunk 增量更新
    emit(IPC.AGENT_STEP_EVENT, {
      requestId: ctx.requestId,
      conversationId,
      stepIndex,
      type: 'thought',
      text: '',
      messageId: assistantMsg.id
    })

    // 调用 LLM（target 必须用路由决策后的 ctx.target，不能用 run() 参数里的原始 target）
    let accumulated = ''
    let reasoningAccumulated = ''
    let adapter = providerManager.getAdapter(ctx.target.providerId)
    const chatParams: ChatParams = {
      model: ctx.target.model,
      signal: master.signal,
      // 输出预算与窗口算术共用同一个数：云模型 8k/思考模型 16k，本地/未知仍 4096
      maxTokens: ctx.outputReserveTokens,
      // 工具场景温度更低：选工具与填参数要稳；纯聊天保留 0.7
      temperature: tools.length > 0 ? 0.3 : 0.7,
      ...pickSafeParams(defaultParams),
      // 模型级「关闭思考」是用户对本机模型的直接点名，优先级高于助手 defaultParams
      ...thinkingParamFor(ctx.target.providerId, ctx.target.model)
    }
    // 文本协议模式下不传 tools（部分端点见 tools 即报错），改由 system prompt 内的协议承载
    if (tools.length > 0 && !ctx.textProtocolMode) {
      chatParams.tools = tools
      chatParams.toolChoice = 'auto'
    }
    // 用户显式开启的文本协议：首轮就要有协议段（自动降级那条路是在报错后才补）
    if (ctx.textProtocolMode && tools.length > 0) ensureProtocolPrompt(messages, tools)

    // 调用 LLM（带重试）
    let result: Awaited<ReturnType<typeof adapter.streamChat>> | undefined
    let llmError: unknown
    let retryExhausted = false
    // TTFT/整轮耗时实测（Iter-74）：每次 attempt 重置，仅成功 attempt 记录一次
    let stepT0 = performance.now()
    let stepTtft: number | undefined
    const markStepTtft = (): void => {
      if (stepTtft === undefined) stepTtft = performance.now() - stepT0
    }
    for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt++) {
      if (master.signal.aborted) throw new Error('Agent 运行已中止')
      if (attempt > 0) {
        accumulated = ''
        reasoningAccumulated = ''
        stepT0 = performance.now()
        stepTtft = undefined
        emit(IPC.AGENT_STEP_EVENT, {
          requestId: ctx.requestId,
          conversationId,
          stepIndex,
          type: 'thought',
          text: '',
          messageId: assistantMsg.id
        })
      }
      try {
        // 上下文管理 P2：每次真正发出前量一次（重试/紧急治理后 messages 可能已变化）
        ctx.lastContextSnapshot = buildContextSnapshot(messages, ctx.contextMeta, ctx.contextTrim)
        logger.info(`[agent] step=${stepIndex} 调用 streamChat...`)
        result = await adapter.streamChat(messages, chatParams, {
          onDelta: (delta) => {
            markStepTtft()
            accumulated += delta
            emit(IPC.AGENT_CHUNK_EVENT, {
              requestId: ctx.requestId,
              conversationId,
              stepIndex,
              messageId: assistantMsg.id,
              delta
            })
          },
          onReasoningDelta: (delta) => {
            markStepTtft()
            reasoningAccumulated += delta
            emit(IPC.AGENT_CHUNK_EVENT, {
              requestId: ctx.requestId,
              conversationId,
              stepIndex,
              messageId: assistantMsg.id,
              delta,
              reasoning: true
            })
          }
        })
        recordChatStreamPerf({
          kind: 'agent',
          ttftMs: stepTtft,
          totalMs: performance.now() - stepT0,
          model: chatParams.model,
          step: stepIndex
        })
        break
      } catch (e) {
        logger.debug(`streamChat 失败 step=${stepIndex}: ${errMsg(e)}`)
        if (isAbortError(e)) throw e

        // ── 模式 4 降级：本主线从策略 + 明确失败信号 → 换云端继续 ──
        if (
          attempt === 0 &&
          ctx.cloudFallbackTarget &&
          ctx.target.providerId !== ctx.cloudFallbackTarget.providerId &&
          isDefiniteFail(e)
        ) {
          logger.warn(
            `[route] 模式 4 降级触发：Ollama(${ctx.target.model}) 明确失败 [${errMsg(e)}] → 切云端(${ctx.cloudFallbackTarget.providerId}/${ctx.cloudFallbackTarget.model}) 重试`
          )
          ctx.target = ctx.cloudFallbackTarget
          ctx.fromFallback = true
          adapter = providerManager.getAdapter(ctx.target.providerId)
          chatParams.model = ctx.target.model
          continue // 不消耗 attempt 次数，直接用新 adapter 重试同一 step
        }

        // 路线④深化：Agent 模式云端不可达 → 回落本地重试一次（仅首次尝试、尚无任何输出、明确网络不可达）
        // 与模式 4 互斥（模式 4 只在 localPrimary，本分支只在 cloudPrimary）。
        if (
          attempt === 0 &&
          ctx.offlineFallbackTarget &&
          !ctx.offlineFallbackTried &&
          !isLocalProvider(ctx.target.providerId) &&
          accumulated === '' &&
          reasoningAccumulated === '' &&
          isNetworkUnreachableError(e)
        ) {
          const fb = ctx.offlineFallbackTarget
          logger.warn(`[route] 云端不可达，Agent 回落本地：${fb.reason}`)
          ctx.offlineFallbackTried = true
          ctx.offlineFallbackUsed = true
          ctx.target = fb.target
          adapter = providerManager.getAdapter(ctx.target.providerId)
          chatParams.model = ctx.target.model
          // 输出预算/思考参数按本地口径重算：上面那份是按云端口径算的（思考模型 16k），
          // 原样发给本地小窗口只会白等或被服务端截断。
          try {
            const localCaps = getModelCapabilitiesSync(ctx.target.providerId, ctx.target.model)
            chatParams.maxTokens = resolveAgentOutputTokens(ctx.target.model, localCaps?.contextTokens ?? null, false)
          ctx.outputReserveTokens = chatParams.maxTokens
          if (localCaps?.contextTokens) ctx.declaredWindow = localCaps.contextTokens
          } catch {
            chatParams.maxTokens = DEFAULT_AGENT_OUTPUT_TOKENS
          }
          delete chatParams.enableThinking
          Object.assign(chatParams, thinkingParamFor(ctx.target.providerId, ctx.target.model))
          traceModels.set(ctx.requestId, ctx.target.model)
          messageRepo.updateProviderModel(assistantMsg.id, ctx.target.providerId, ctx.target.model)
          continue
        }

        // 模型不支持原生工具调用（Ollama/LM Studio 等端点报 400）：标记切换文本协议模式
        // 并结束重试循环，由下方切换重跑路径接管（每轮 run 至多切换一次）
        if (
          !ctx.textProtocolMode &&
          tools.length > 0 &&
          isToolsUnsupportedError(errMsg(e))
        ) {
          /**
           * v78 第 4 批：已知原生支持 function calling 的模型不做自动降级。
           * 这类 400 更可能是网关/代理层挡掉了 tools，而文本协议对它们是明显更差的路径
           * （没有原生工具调用、靠围栏 JSON）。真要兜底请用户在模型栏显式开启文本协议。
           */
          if (isKnownToolsCapableModel(ctx.target.model)) {
            logger.warn(
              `[agent] 模型 ${ctx.target.model} 属已知支持工具调用的模型，端点却返回"不支持 tools"，` +
                `不自动降级到文本协议（如确属网关限制，请在模型设置里手动开启该模型的文本协议）：${errMsg(e)}`
            )
          } else {
            ctx.textProtocolMode = true
            llmError = e
            // P0-4b：端点明确拒绝 tools 是确定性事实 ⇒ 落 known_unusable/tools_rejected。
            // 与探针的 400 分支同一口径；写库不阻塞本轮的文本协议切换。
            void recordToolsRejected(ctx.target.providerId, ctx.target.model)
            break
          }
        }
        /**
         * 上下文超长（云端 400 context_length_exceeded）：估算预算与真实计数总有偏差，
         * 这类错误此前不可重试 ⇒ 整轮直接失败。P0-2 起先做一次紧急治理（清旧工具结果、
         * 连续裁旧轮/压缩附加 system，直到回到保守水位或只剩当前轮），再重试；每轮 run 只做一次，
         * 只剩当前一轮且仍装不下时不再硬砍用户问题本身。
         */
        if (!ctx.contextOverflowRetried && isContextOverflowError(errMsg(e))) {
          const recovered = recoverFromContextOverflow(messages, {
            declaredWindow: currentWindow ?? ctx.declaredWindow,
            outputReserveTokens: ctx.outputReserveTokens,
            fixedTokens: liveToolTokens,
            toolColdRefs: ctx.toolColdRefs,
            currentTurnUserMessage: ctx.currentTurnUserMessage,
            calibrationFactor
          })
          if (recovered.changed) {
            ctx.contextOverflowRetried = true
            ctx.contextTrim.overflowRecovered = true
            ctx.contextTrim.clearedToolResults += recovered.clearedToolResults
            ctx.contextTrim.trimmedTurns += recovered.trimmedTurns
            ctx.contextTrim.compressedSystems += recovered.compressedSystems
            logger.warn(
              `[agent] step=${stepIndex} 上下文超长，紧急治理后重试（清旧工具 ${recovered.clearedToolResults}，裁旧轮 ${recovered.trimmedTurns}，压缩 system ${recovered.compressedSystems}）: ${errMsg(e)}`
            )
            continue
          }
        }
        const retryable =
          (e instanceof ProviderError && e.retryable) || !(e instanceof ProviderError)
        // 429 与 5xx/超时用两套预算：限流值得等，网络类错误不宜反复重付上下文
        const rateLimited = e instanceof ProviderError && e.status === 429
        const retryBudget = rateLimited ? MAX_RATE_LIMIT_RETRIES : MAX_LLM_RETRIES
        if (!retryable || attempt >= retryBudget) {
          /**
           * 「重试跑完了」与「这类错重试没意义」是两档（§237 用户选定只认前者）：
           * 401／400 那一类第一发就 break，换台机器救不了根因，还会把"你没配 Key"
           * 演成"另一台答完了"——那是把失败藏起来，不是兜住失败。
           */
          retryExhausted = retryable && attempt >= retryBudget
          llmError = e
          break
        }
        const backoff = Math.min(MAX_RETRY_DELAY_MS, RETRY_BASE_DELAY_MS * Math.pow(2, attempt))
        // 服务端点名要等多久就等多久（上限仍由 MAX_RETRY_DELAY_MS 兜住）；抖动避免多客户端同时重试
        const retryAfterMs = e instanceof ProviderError ? e.retryAfterMs : undefined
        const delay =
          Math.min(MAX_RETRY_DELAY_MS, Math.max(backoff, retryAfterMs ?? 0)) +
          Math.floor(Math.random() * 250)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay)
          master.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              resolve()
            },
            { once: true }
          )
        })
        if (master.signal.aborted) throw new Error('Agent 运行已中止')
      }
    }

    if (!result) {
      const e = llmError
      // 刚切换到文本协议模式：注入协议提示词，本轮占位写成切换提示终态，重跑本步（不传 tools）
      if (ctx.textProtocolMode && e && isToolsUnsupportedError(errMsg(e))) {
        ensureProtocolPrompt(messages, tools)
        stripToolCallsFromContext(messages)
        const switchText = mainT('agent.textProtocolSwitched')
        messageRepo.updateContent(assistantMsg.id, switchText, 'done')
        ctx.pendingAssistantMsgId = ''
        emit(IPC.AGENT_STEP_EVENT, {
          requestId: ctx.requestId,
          conversationId,
          stepIndex,
          type: 'thought',
          text: switchText,
          messageId: assistantMsg.id
        })
        safeTrace({
          requestId: ctx.requestId,
          conversationId,
          stepIndex,
          stepType: 'llm',
          durationMs: Date.now() - stepStart,
          status: 'error',
          error: 'tools_unsupported_fallback'
        })
        return 'llm'
      }
      // ── §237：这台把重试跑完了仍未答上来 ⇒ 按用户预设换**一次**备用 ──────────
      // 三条限制都是刻意的，后来人别"顺手放宽"：
      //  · 只在 `retryExhausted` 那一档换（不可重试的错误换台也没用，见上面那处注释）；
      //  · 只在主干 run 换——子 run 的模型是角色归因的一部分，§145／§150 那套显存算术也按它算；
      //  · 一次都不许多换（`fallbackTried`）。两次机会就成了一条链，链就是路由，
      //    而"单机本地优先要不要路由"在 §237 的来由里已经判过：不划算。
      // 换完是**重跑这一步**（与文本协议切换同一条形状：占位写成终态、return 'llm'），
      // 所以这一发多消耗一步预算——用户等的是"答案",不是"步数"，把它演成免费的才是撒谎。
      // localOnly 硬约束：任何"换备用"出口都不许把内容改投云端
      if (ctx.strategy !== 'localOnly' && !ctx.fallbackTried && !ctx.asChild && retryExhausted) {
        const fb = getFallbackTarget(ctx.target.providerId, ctx.target.model)
        if (fb && isPrivacyCloudSwapBlocked(ctx.routeReasonCode, fb.providerId)) {
          // 隐私分流：本轮内容因敏感才留在本机，备用那台在云端 ⇒ 不换（换台就是把敏感内容送出机）
          logger.warn(`[privacy] 路由因隐私敏感内容分流本地，跳过云端备用：${fb.providerId}/${fb.model}`)
        } else if (fb) {
          // 备用那台**现在还在吗**：provider 被删／禁用，或模型清单里没这个名字（§151 那类清单漂移）
          // ⇒ 不换。这里不许"先换了再说"：那会把一次可诊断的失败换成另一台机器上的陌生报错。
          const rec = providerRepo.get(fb.providerId)
          const usable = !!rec && rec.enabled && rec.models.includes(fb.model)
          if (usable) {
            ctx.fallbackTried = true
            // 先记失败那一行（带着**旧**模型归因），再把这一轮的归因换到新那台：
            // 顺序反过来就等于让那一次失败冒充是新机器错的（判据：换 target 必须留下可归因的一行）
            safeTrace({
              requestId: ctx.requestId,
              conversationId,
              stepIndex,
              stepType: 'llm',
              durationMs: Date.now() - stepStart,
              status: 'error',
              error: `fallback_swap:${errMsg(llmError)}`,
              model: ctx.target.model
            })
            ctx.target = { providerId: fb.providerId, model: fb.model }
            traceModels.set(ctx.requestId, fb.model)
            // 会话上那行"最近使用"也要跟着换：否则切走再回来，标题栏还写着那台失败的模型
            conversationRepo.setRunState(conversationId, { modelLabel: `${fb.providerId}:${fb.model}` })
            // 文案取"旧→新"两台模型名：target 是进入本步时解构的旧 target（3227 重新赋值 ctx.target 不影响它）；
            // 原先用 ctx.target.model 时它已被改成 fb.model，两处显示同一台，等于没告诉用户换前是哪台。
            const swapText = mainT('agent.fallbackSwapped', {
              from: target.model,
              to: fb.model
            })
            messageRepo.updateContent(assistantMsg.id, swapText, 'done')
            ctx.pendingAssistantMsgId = ''
            emit(IPC.AGENT_STEP_EVENT, {
              requestId: ctx.requestId,
              conversationId,
              stepIndex,
              type: 'thought',
              text: swapText,
              messageId: assistantMsg.id
            })
            logger.warn(`[agent] step=${stepIndex} 换备用 target：${target.providerId}/${target.model} → ${fb.providerId}/${fb.model}`)
            return 'llm'
          }
          // 界面上"备用那台不在了"由模型栏说（它能分清"没设过"与"设了但那台没了"，引擎分不清）；
          // 引擎侧这行日志同样不写死中文，跟主进程语言口径一致（日志检索靠 [agent] 前缀，不靠文案）。
          logger.warn(
            `[agent] ${mainT('agent.fallbackUnavailable', { provider: fb.providerId, model: fb.model })}`
          )
        }
      }
      const partial = accumulated || `_(LLM 调用失败: ${errMsg(e)})_`
      messageRepo.updateContent(assistantMsg.id, partial, 'error')
      emit(IPC.AGENT_STEP_EVENT, {
        requestId: ctx.requestId,
        conversationId,
        stepIndex,
        type: 'error',
        error: errMsg(e),
        messageId: assistantMsg.id
      })
      // trace：LLM 步骤失败
      safeTrace({
        requestId: ctx.requestId,
        conversationId,
        stepIndex,
        stepType: 'llm',
        durationMs: Date.now() - stepStart,
        status: 'error',
        error: errMsg(e)
      })
      throw e
    }

    // P1-1：用这一步服务端返回的真实 prompt usage 校准估算系数（估算取本步实际发出的
    // messages + tools，未校准原值；无 usage 或样本太小时内部自动跳过）。
    const sentToolTokens = tools.length > 0 && !ctx.textProtocolMode ? liveToolTokens : 0
    recordTokenCalibrationFromUsage(
      ctx.target.providerId,
      ctx.target.model,
      estimateContextMessagesTokens(messages) + sentToolTokens,
      result.usage
    )

    // 写入本步 assistant 文本
    let toolCalls = result.toolCalls
    const tokenUsage = result.usage?.totalTokens
    // 输入/输出分开记：合计一个数答不出「贵在哪」（输入 = 本步重发的全部上下文）
    const promptTokens = result.usage?.promptTokens
    const completionTokens = result.usage?.completionTokens
    const rawText = result.content || ''
    logger.info(`[agent] step=${stepIndex} 进入后处理 toolCalls=${toolCalls?.length ?? 0}`)
    const truncated = result.finishReason === 'length' && (!toolCalls || toolCalls.length === 0)
    let stepText = truncated
      ? `${rawText}\n\n_（回答因达到 token 上限被截断，如需完整内容请继续追问）_`
      : rawText

    // 原生 toolCalls 为空时的兜底（2026-12-09 新增，解决非 OpenAI 官方模型 function calling 格式不规范问题）：
    //   原生 finish_reason=stop + toolCalls=[] 但 content 里是 JSON 片段 → 尝试从 content 里抽工具调用。
    // 典型场景：Qwen3-8B 等模型想调 read_file 但输出的是裸 arguments JSON 而非标准 tool_calls 格式。
    // 旧：只有 textProtocolMode 才跑 extractTextToolCalls（已有的 if 块不冲突，下面这个 || 条件叠加即可）
    // 文本协议模式必须跳过本兜底：下方分支会对本兜底改写后的 stepText 再抽一次，围栏已被抹掉 ⇒
    // 二次抽取为空 ⇒ 2655 行清空 toolCalls ⇒ 工具不执行、无第二轮请求。两块职责互斥。
    if ((!toolCalls || toolCalls.length === 0) && tools.length > 0 && stepText.trim() && !ctx.textProtocolMode) {
      const known = new Set(ctx.tools.map((tt) => tt.name))
      const ext = extractTextToolCalls(stepText, known)
      if (ext.calls.length > 0) {
        logger.info(`[agent] step=${stepIndex} 原生 tool_calls 为空，但从 content 抽到 ${ext.calls.length} 次工具调用（模型格式不规范兜底）`)
        // 清掉被抽到的 JSON 片段，替换成模型本来想回答但没答出来的"正在读取文件..."类提示
        const guessNames = ext.calls.map((c) => c.name).join('、')
        stepText = `_（模型尝试调用 ${guessNames}，已自动接管执行）_`
        messageRepo.updateContent(assistantMsg.id, stepText, 'done')
        toolCalls = ext.calls.map((c, i) => ({
          id: `nat_fallback_${stepIndex}_${i}`,
          type: 'function' as const,
          function: { name: c.name, arguments: JSON.stringify(c.arguments) }
        }))
        safeTrace({
          requestId: ctx.requestId,
          conversationId,
          stepIndex,
          stepType: 'llm',
          durationMs: Date.now() - stepStart,
          status: 'error',
          error: `native_tool_calls_empty_but_extracted:${guessNames}`
        })
      }
    }

    // 文本协议模式：从回复文本抽取工具调用（模型不支持原生 function calling 的兜底）。
    // 抽到调用 → 构造与原生同构的 toolCalls 复用整条执行链；坏围栏 → 纠错重试一次
    if (ctx.textProtocolMode) {
      const known = new Set(ctx.tools.map((tt) => tt.name))
      const ext = extractTextToolCalls(stepText, known)
      if (ext.calls.length > 0) {
        toolCalls = ext.calls.map((c, i) => ({
          id: `txt_${stepIndex}_${i}`,
          type: 'function' as const,
          function: { name: c.name, arguments: JSON.stringify(c.arguments) }
        }))
      } else if (ext.hasBadBlock && !ctx.retriedBadCall) {
        // 围栏存在但内容不是合法 JSON：注入格式纠正提示重跑（只纠一次，防循环）
        ctx.retriedBadCall = true
        messageRepo.updateContent(assistantMsg.id, stepText, 'done')
        ctx.pendingAssistantMsgId = ''
        messages.push({ role: 'assistant', content: stepText })
        messages.push({
          role: 'user',
          content:
            '[系统提示] 你上一步输出的 tool_call 围栏内容不是合法 JSON 或缺少 name 字段。请重新输出，格式：```tool_call\n{"name": "工具名", "arguments": {"参数名": "值"}}\n```'
        })
        emit(IPC.AGENT_STEP_EVENT, {
          requestId: ctx.requestId,
          conversationId,
          stepIndex,
          type: 'thought',
          text: stepText,
          messageId: assistantMsg.id
        })
        safeTrace({
          requestId: ctx.requestId,
          conversationId,
          stepIndex,
          stepType: 'llm',
          durationMs: Date.now() - stepStart,
          status: 'error',
          error: 'bad_tool_call_block'
        })
        return 'llm'
      } else {
        toolCalls = [] // 无工具调用 → 走最终回答路径
      }
    }

    // 空响应防御：本地小模型可能返回空 content + 空 tool_calls。
    // 首次：占位消息标记「重试中」并注入提示重跑一轮 llm；重试后仍空：写兜底文案正常结束。
    if (!stepText.trim() && (!toolCalls || toolCalls.length === 0)) {
      if (!ctx.retriedEmpty) {
        logger.info(`[agent] step=${stepIndex} 空响应，触发重试`)
        ctx.retriedEmpty = true
        const retryText = '（模型返回空内容，正在重试…）'
        messageRepo.updateContent(assistantMsg.id, retryText, 'done')
        ctx.pendingAssistantMsgId = '' // 占位已写终态
        messages.push({ role: 'assistant', content: retryText })
        messages.push({
          role: 'user',
          content: '[系统提示] 你的上一条回复为空。请直接回答用户的问题，或调用合适的工具获取信息。'
        })
        emit(IPC.AGENT_STEP_EVENT, {
          requestId: ctx.requestId,
          conversationId,
          stepIndex,
          type: 'thought',
          text: retryText,
          messageId: assistantMsg.id
        })
        safeTrace({
          requestId: ctx.requestId,
          conversationId,
          stepIndex,
          stepType: 'llm',
          durationMs: Date.now() - stepStart,
          tokenUsage,
          promptTokens,
          completionTokens,
          status: 'error',
          error: 'empty_response'
        })
        return 'llm'
      }
      stepText = '（模型未返回内容，请重试或更换模型）'
    }

    /**
     * v79：收窄侧的一次性兜底 —— 模型明确声称「没有可用工具」时，把全量授权面换上再试一次。
     * 判据全在纯函数里（shouldFallbackOnClaim）；这里只负责留痕、换面、续跑。
     * `surfaceFallbackUsed` 保证整轮只做一次，不做任何循环。
     */
    if (
      shouldFallbackOnClaim({
        fallbackEnabled: ctx.fallbackEnabled,
        alreadyUsed: ctx.surfaceFallbackUsed,
        toolCallsCount: toolCalls?.length ?? 0,
        narrowedCount: ctx.tools.length,
        fullCount: ctx.fullTools.length,
        text: stepText
      })
    ) {
      ctx.surfaceFallbackUsed = true
      const fromCount = ctx.tools.length
      ctx.tools = ctx.fullTools
      // U-07 目录模式：全量面换上后目录里"尚未装载"成了反话——整段摘除（heldBack 清空）
      if (ctx.catalogActive) {
        ctx.catalogHeldBack = []
        const sysMsg = ctx.messages.find((m) => m.role === 'system')
        if (sysMsg && typeof sysMsg.content === 'string') {
          sysMsg.content = refreshCatalogInPrompt(sysMsg.content, [])
        }
      }
      logger.warn(
        `[agent] tool_surface_fallback reason=model_claims_no_tools requestId=${ctx.requestId} step=${stepIndex} from=${fromCount} to=${ctx.fullTools.length}`
      )
      const retryText = '（模型声称没有可用工具，已切换为全量工具重试一次…）'
      messageRepo.updateContent(assistantMsg.id, retryText, 'done')
      ctx.pendingAssistantMsgId = ''
      messages.push({ role: 'assistant', content: stepText })
      messages.push({
        role: 'user',
        content: `[系统提示] 本轮已切换为全量工具面，可用工具：${ctx.fullTools.map((t) => t.name).join('、')}。请重新判断是否需要调用工具，不要声称没有可用工具。`
      })
      safeTrace({
        requestId: ctx.requestId,
        conversationId,
        stepIndex,
        stepType: 'llm',
        durationMs: Date.now() - stepStart,
        tokenUsage,
        promptTokens,
        completionTokens,
        status: 'error',
        error: 'tool_surface_fallback:model_claims_no_tools'
      })
      return 'llm'
    }

    const finalSnapshot =
      (!toolCalls || toolCalls.length === 0) && ctx.lastContextSnapshot
        ? withCacheObservation(ctx.lastContextSnapshot, result.usage)
        : undefined
    messageRepo.updateContent(
      assistantMsg.id,
      stepText,
      'done',
      !toolCalls || toolCalls.length === 0 ? sources : undefined,
      result.usage,
      !toolCalls || toolCalls.length === 0 ? ctx.retrieval : undefined,
      finalSnapshot
    )
    ctx.pendingAssistantMsgId = '' // 占位已写终态
    // LLM 步 usage 落库后检查预算 80% 软预警（周期标记去重；内部全 try/catch 不影响 Agent）
    checkAndBroadcastBudgetWarnings()

    if (toolCalls && toolCalls.length > 0) {
      logger.info(`[agent] step=${stepIndex} 写入 toolCalls`)
      messageRepo.updateToolCalls(assistantMsg.id, JSON.stringify(toolCalls))
      logger.info(`[agent] step=${stepIndex} toolCalls 写入完成`)
    }
    // 文本协议模式剥离 tool_calls 结构（不支持 tools 的端点收到该字段可能报错），
    // 模型改从上文 assistant 原文里的 tool_call 围栏感知自己的调用历史
    messages.push({
      role: 'assistant',
      content: stepText,
      ...(toolCalls && toolCalls.length > 0 && !ctx.textProtocolMode ? { tool_calls: toolCalls } : {})
    })
    logger.info(`[agent] step=${stepIndex} messages.push 完成`)

    emit(IPC.AGENT_STEP_EVENT, {
      requestId: ctx.requestId,
      conversationId,
      stepIndex,
      type: 'thought',
      text: stepText,
      messageId: assistantMsg.id
    })
    logger.info(`[agent] step=${stepIndex} emit thought 完成`)

    // 无 tool_calls → 准备最终回答前做一次 todo 闭环检查（只提醒一次，不自动 completed）
    if (!toolCalls || toolCalls.length === 0) {
      const closureReminder = buildTodoClosureReminder(ctx.latestTodoClosure, ctx.todoClosureReminded)
      if (closureReminder) {
        ctx.todoClosureReminded = true
        messages.push({ role: 'user', content: closureReminder })
        emit(IPC.AGENT_STEP_EVENT, {
          requestId: ctx.requestId,
          conversationId,
          stepIndex,
          type: 'thought',
          text: '_（todo 收尾检查：仍有未闭环项，已要求模型回写或说明）_'
        })
        safeTrace({
          requestId: ctx.requestId,
          conversationId,
          stepIndex,
          stepType: 'llm',
          durationMs: Date.now() - stepStart,
          tokenUsage,
          promptTokens,
          completionTokens,
          status: 'success'
        })
        return 'llm'
      }

      // 结构化计划收尾检查：计划仍有未完成步骤时只提醒一次，要求回写 todo 或如实说明
      const planClosureReminder = buildPlanClosureReminder(
        ctx.currentPlan,
        ctx.latestTodoClosure,
        ctx.planClosureReminded
      )
      if (planClosureReminder) {
        ctx.planClosureReminded = true
        messages.push({ role: 'user', content: planClosureReminder })
        emit(IPC.AGENT_STEP_EVENT, {
          requestId: ctx.requestId,
          conversationId,
          stepIndex,
          type: 'thought',
          text: '_（计划收尾检查：执行计划仍有未完成步骤，已要求模型回写 todo 或如实说明）_'
        })
        safeTrace({
          requestId: ctx.requestId,
          conversationId,
          stepIndex,
          stepType: 'llm',
          durationMs: Date.now() - stepStart,
          tokenUsage,
          promptTokens,
          completionTokens,
          status: 'success'
        })
        return 'llm'
      }

      // 删除类命令后若没有 fs_list 复查，再做一次一次性收尾检查（只提醒一次，不自动判定删除成功）
      const deleteReminder = buildShellDeleteVerificationReminder(
        ctx.pendingDeleteVerification,
        ctx.deleteVerificationReminded
      )
      if (deleteReminder) {
        ctx.deleteVerificationReminded = true
        messages.push({ role: 'user', content: deleteReminder })
        emit(IPC.AGENT_STEP_EVENT, {
          requestId: ctx.requestId,
          conversationId,
          stepIndex,
          type: 'thought',
          text: '_（删除复查检查：已要求模型先用 fs_list 复查，或说明未验证）_'
        })
        safeTrace({
          requestId: ctx.requestId,
          conversationId,
          stepIndex,
          stepType: 'llm',
          durationMs: Date.now() - stepStart,
          tokenUsage,
          promptTokens,
          completionTokens,
          status: 'success'
        })
        return 'llm'
      }

      ctx.finalContent = stepText
      ctx.finalMessageId = assistantMsg.id
      emit(IPC.AGENT_STEP_EVENT, {
        requestId: ctx.requestId,
        conversationId,
        stepIndex,
        type: 'final',
        text: stepText,
        messageId: assistantMsg.id,
        done: true
      })
      // trace：LLM 步骤成功（最终回答）
      safeTrace({
        requestId: ctx.requestId,
        conversationId,
        stepIndex,
        stepType: 'final',
        durationMs: Date.now() - stepStart,
        tokenUsage,
        promptTokens,
        completionTokens,
        status: 'success'
      })
      return 'final'
    }

    // trace：LLM 步骤成功（产出工具调用）
    logger.info(`[agent] step=${stepIndex} 准备写入 trace`)
    safeTrace({
      requestId: ctx.requestId,
      conversationId,
      stepIndex,
      stepType: 'llm',
      durationMs: Date.now() - stepStart,
      tokenUsage,
      promptTokens,
      completionTokens,
      status: 'success'
    })
    logger.info(`[agent] step=${stepIndex} trace 写入完成，返回 tools`)
    // 文本协议：调用刻意不挂在上下文消息上，这里显式交接给 runToolsStep
    ctx.pendingToolCalls = toolCalls && toolCalls.length > 0 ? toolCalls : null
    return 'tools'
  }

  /**
   * 工具执行节点：分类执行 tool_calls（deny/confirm/allow），
   * allow 类并行执行，结果按原顺序持久化与 emit。
   * 返回下一个状态：'llm'。
   */
  private async runToolsStep(ctx: AgentRunContext, stepIndex: number): Promise<AgentState> {
    const { conversationId, messages, master, allowedToolIds, emit, unattended, requestId, kbIds, skillIds } = ctx
    const stepStart = Date.now()
    logger.info(`[agent] step=${stepIndex} 进入 runToolsStep, messages=${messages.length}`)
    // 运行级上下文片段：透传给需要向渲染端发事件的内置工具（todo_write）
    const agentCtx: ToolAgentContext = { requestId, conversationId, emit, stepIndex }

    // 获取上一步 LLM 返回的 tool_calls（原生路径挂在 messages 最后一条 assistant 消息上；
    // 文本协议路径刻意不挂，从 ctx.pendingToolCalls 取）
    const lastAssistant = messages[messages.length - 1]
    // 不必在这里清空：状态机只有 llm→tools→llm 一种走法，下一个 llm 步一定会重写 pendingToolCalls
    const toolCalls = lastAssistant?.tool_calls ?? ctx.pendingToolCalls
    if (!toolCalls || toolCalls.length === 0) return 'llm'

    // 死循环检测：相同工具+参数连续调用超过阈值时，注入反思引导而非重复执行
    const signature = computeToolSignature(toolCalls)
    const repeatCount = ctx.recentToolSignatures.filter((s) => s === signature).length
    if (repeatCount >= MAX_REPEAT_TOOL_CALLS) {
      // OpenAI 兼容端点要求 assistant.tool_calls 后紧跟每个 tool_call_id 的 role:'tool' 应答；
      // 拦截时工具没执行，没有真实结果可补。把上一条 assistant 的 tool_calls 摘掉，
      // 只留文本 + 反思 user，序列重新合法（文本协议模式本来就没挂 tool_calls）。
      if (lastAssistant?.tool_calls) delete lastAssistant.tool_calls
      const toolList = Array.from(new Set(toolCalls.map((tc) => tc.function.name))).join('、')
      messages.push({
        role: 'user',
        content: `检测到你连续 ${repeatCount + 1} 次调用了相同的工具（${toolList}）和参数，但结果未达预期。
请停下来反思：
1. 这个工具是否真的能解决当前问题？
2. 是否需要更换工具或调整参数？
3. 是否可以直接基于已有信息给出回答？
请不要重复相同的调用，换一种方式继续。`
      })
      emit(IPC.AGENT_STEP_EVENT, {
        requestId,
        conversationId,
        stepIndex,
        type: 'thought',
        text: `_（检测到工具重复调用，已引导 Agent 反思调整策略）_`
      })
      safeTrace({
        requestId: ctx.requestId,
        conversationId,
        stepIndex,
        stepType: 'tools',
        toolName: toolList,
        durationMs: Date.now() - stepStart,
        status: 'error',
        // 签名原文含参数值（可能带密钥）：落库用脱敏版（结构与原文一致，只把参数值折掉），
        // 封顶交给 safeTrace 的 redactTraceError 统一做一次，避免这里再截一遍出现两段"已截断"
        error: `重复工具调用已拦截：${redactedToolSignatureText(toolCalls)}`,
        // 签名本身就是「工具名 + 参数」，这一列存下来才能回答"它反复传的是哪一串"
        // 参数里可能有密钥：落库前逐个参数脱敏再封顶（见 capRedactedToolSignature 的说明）
        toolArgs: capRedactedToolSignature(toolCalls)
      })
      return 'llm'
    }
    // 记录本步签名，仅保留最近 MAX_REPEAT_TOOL_CALLS 条用于连续重复判断
    ctx.recentToolSignatures.push(signature)
    if (ctx.recentToolSignatures.length > MAX_REPEAT_TOOL_CALLS) {
      ctx.recentToolSignatures.shift()
    }

    // 分类执行
    const classifications = toolCalls.map((tc) =>
      toolRegistry.classify(tc.function.name, tc.function.arguments, allowedToolIds)
    )

    // Jev 语义审核增强（默认关，fail-open）：只对规则已 allow 的调用并行跑一次 score 判定，
    // 超阈值则把那一条提升为 confirm，交给下面现成的 createApproval 走用户确认。
    // 任何失败/关闸都不改原判定——"我们不知道"不许变成拦截或放行。
    const jevUpgraded = new Set<number>()
    if (classifications.some((c) => c.decision === 'allow')) {
      const upgrades = await Promise.all(toolCalls.map(async (tc, idx) => {
        if (classifications[idx]!.decision !== 'allow') return false
        const r = await reviewToolCall({
          toolName: tc.function.name,
          argsSummary: redactedToolSignatureText([tc])
        })
        return r.decision === 'confirm'
      }))
      upgrades.forEach((up, idx) => { if (up) jevUpgraded.add(idx) })
    }

    // P0-3b（427 收窄）：**只对「被判 confirm 且用户已批准」的 shell／MCP 调用**前后各扫一次工作目录。
    // 自动放行的调用不扫——每一步固定两扫的代价会落到所有步骤上（按本仓历史基线 ≈0.027 ms/文件：
    // 5k 文件≈0.27 s、25k≈1.35 s／次审计；推算依据见 workspace-changes 的 CHANGE_SET_LIMITS），
    // 而自动放行恰恰是用户没在看的那一类；
    // 这类步骤改由 buildStepChangeSet 写一条"自动放行不记变更"的降级记录，不留 NULL 冒充"没有变更"。
    // deny／被拒／无人值守不扫（没执行就不可能有变更）；fs_write 已有单文件快照，不重复扫。
    const workspaceRoot = getWorkspaceDir()
    const isChangeAuditedTool = (toolName: string): boolean => {
      const schema = toolRegistry.getSchema(toolName)
      return schema?.id === 'shell.exec' || schema?.source === 'mcp'
    }
    /** 本步每条「已批准」调用各自一份清单，最后合并成一步一份（任何一份降级即整步降级） */
    const stepAudits: WorkspaceChangeSet[] = []
    let hadAutoAllowedAuditableCall = false

    const results: ToolResult[] = new Array(toolCalls.length)
    const allowTasks: Promise<void>[] = []
    /**
     * 145：同一轮里的多条子 run 先**全部备妥**（所有闸门都在备妥这一步，一次请求都不发），
     * 再按并发判据决定怎么发出去。两趟而不是一趟边备边发，是因为"能不能并行"取决于
     * 这一批里**有没有**任何一条落在本地端点上——边发就定了不了性。
     */
    const pendingDelegations: { idx: number; prepared: PreparedDelegation }[] = []

    for (let i = 0; i < toolCalls.length; i++) {
      if (master.signal.aborted) throw new Error('Agent 运行已中止')
      const tc = toolCalls[i]!
      // Jev 增强只把 allow 提升为 confirm（走现成审批），不改 deny/原 confirm；
      // reason 用独立码，界面按现有 i18n 显示，不复制规则判定的口径。
      const baseClassification = classifications[i]!
      const classification = jevUpgraded.has(i)
        ? { ...baseClassification, decision: 'confirm' as const, reason: 'JEV_RISK', forceConfirm: true }
        : baseClassification

      emit(IPC.AGENT_STEP_EVENT, {
        requestId,
        conversationId,
        stepIndex,
        type: 'tool_call',
        toolCall: tc
      })

      /**
       * 委派不是"执行一个工具"，而是"再跑一轮"：所以在分类与执行之前就按名字截走。
       * 位置刻意在 `emit(tool_call)` **之后**：分步明细里要看得见"派了谁、去做什么"，
       * 而 registry.execute 永远碰不到它（delegate-tool.ts 里那条 execute 只是纵深防御）。
       */
      if (tc.function.name === DELEGATE_TOOL_NAME) {
        // SEC（体检第三批 E1）：委派走的是"再跑一轮"的截走路径，位置在下方 deny 判定之前，
        // 所以必须在这里自己补齐两道闸门，否则模型凭空吐出这个名字就能越权执行：
        //  ① 子 run 结构性不许再往下派（asChild）——144 的硬规矩；
        //  ② 助手没授权 delegate_task 时 classify 会判 deny(TOOL_NOT_ALLOWED)；复用
        //     classification 的判定就等于复用 allowedToolIds 的同一口径，不会两处漂移。
        // 任一不过 ⇒ 不截走，落回下方统一的 deny 分支记 policy_deny 并回"被安全策略拒绝"。
        if (!ctx.asChild && classification.decision !== 'deny') {
          const prepared = this.prepareDelegation(ctx, tc)
          if ('result' in prepared) {
            results[i] = prepared.result
            continue
          }
          pendingDelegations.push({ idx: i, prepared: prepared.plan })
          continue
        }
      }

      /**
       * U-07 目录模式：tools_load 元工具先于分类截走。它刻意不进 toolRegistry——没有
       * 副作用、不需要审批，也不该被 UNKNOWN_TOOL 闸门拦；装载动作全在 handleToolsLoad
       * 内完成（扩 ctx.tools + 收缩目录段回写提示词），下一个 LLM 步请求里即见新工具。
       */
      if (ctx.catalogActive && tc.function.name === TOOLS_LOAD_TOOL_NAME) {
        results[i] = this.handleToolsLoad(ctx, tc)
        continue
      }

      if (classification.decision === 'deny') {
        // 策略拒绝统一记 policy_deny（reason 原样带上：UNKNOWN_TOOL / TOOL_NOT_ALLOWED /
        // TOOL_DENIED / DENY_RULE:* / BAD_ARGS…）——事后要能解释"那次为什么没做"。
        recordApprovalDecision({
          requestId,
          conversationId,
          toolName: tc.function.name,
          decision: 'policy_deny',
          reasonCode: classification.reason ?? 'BLOCKED',
          scope: 'once',
          argsDigest: toolArgsFingerprint(tc.function.arguments),
          argsJson: tc.function.arguments,
          context: {
            assistantId: ctx.assistantId,
            stepIndex,
            toolCallId: tc.id,
            toolId: tc.function.name,
            argsJson: tc.function.arguments
          },
          emit
        })
        // BAD_ARGS（参数 JSON 解析失败）走富文本错误，命中下方修正引导注入；
        // 其余 deny 原因按安全策略拒绝处理。
        results[i] = classification.reason === 'BAD_ARGS'
          ? {
              toolCallId: tc.id,
              name: tc.function.name,
              content: badArgsError(tc.function.arguments, 'JSON 格式非法（已被安全策略拦截）'),
              isError: true
            }
          : {
              toolCallId: tc.id,
              name: tc.function.name,
              content: `命令被安全策略拒绝：${classification.reason ?? 'BLOCKED'}`,
              isError: true
            }
      } else if (classification.decision === 'confirm') {
        if (unattended) {
          recordApprovalDecision({
            requestId,
            conversationId,
            toolName: tc.function.name,
            decision: 'policy_deny',
            reasonCode: 'UNATTENDED',
            scope: 'once',
            argsDigest: toolArgsFingerprint(tc.function.arguments),
            argsJson: tc.function.arguments,
            context: {
              assistantId: ctx.assistantId,
              stepIndex,
              toolCallId: tc.id,
              toolId: tc.function.name,
              argsJson: tc.function.arguments
            },
            emit
          })
          results[i] = {
            toolCallId: tc.id,
            name: tc.function.name,
            content: `工具 ${tc.function.name} 需人工确认，但当前为无人值守场景，请在桌面端操作`,
            isError: true
          }
        } else {
          const display = buildApprovalDisplay(tc, classification)
          const approved = await createApproval(
            {
              requestId,
              conversationId,
              toolName: tc.function.name,
              command: display.command,
              cwd: display.cwd,
              reason: display.reason ?? classification.reason ?? 'REQUIRES_CONFIRM',
              risk: display.risk,
              forceConfirm: classification.forceConfirm === true,
              fields: display.fields,
              highlights: display.highlights
            },
            emit,
            master.signal,
            // 参数指纹参与「总是允许」粒度（SEC-13）：同工具同参数才复用
            tc.function.arguments,
            {
              assistantId: ctx.assistantId,
              stepIndex,
              toolCallId: tc.id,
              toolId: tc.function.name,
              argsJson: tc.function.arguments,
              requestedAt: Date.now(),
              // settle 时回写审批审计（tool-approval 不直接依赖 DB）
              record: recordApprovalDecision
            }
          )
          if (!approved) {
            results[i] = {
              toolCallId: tc.id,
              name: tc.function.name,
              content: '用户拒绝执行该命令',
              isError: true
            }
          } else {
            // 变更清单只跟"已批准"的这一步：前扫紧贴执行前（比步骤级更准），后扫紧贴执行后
            const audit = isChangeAuditedTool(tc.function.name)
              ? beginWorkspaceChangeAudit(workspaceRoot)
              : null
            results[i] = await this.executeWithTimeout(tc, allowedToolIds, master.signal, kbIds, skillIds, agentCtx, requestId)
            if (audit) stepAudits.push(finishWorkspaceChangeAudit(audit))
          }
        }
      } else {
        const idx = i
        // 自动放行：不扫（代价），只记"这一类调用存在"，本步据此如实写"未记录"
        if (workspaceRoot && isChangeAuditedTool(tc.function.name)) hadAutoAllowedAuditableCall = true
        allowTasks.push(
          this.executeWithTimeout(tc, allowedToolIds, master.signal, kbIds, skillIds, agentCtx, requestId).then((r) => {
            results[idx] = r
          })
        )
      }
    }

    /**
     * 子 run 的发起方式（145，用户 2026-10-16 选定"云并行、本地串行"）：判据在
     * `planRoleConcurrency`，理由是 M6 实测"跨模型并发不比串行快"而 141 的本地前台槽本就 =1，
     * 本地并行只会把"谁在等"变模糊。并行那一路复用 `allowTasks`：与同轮的普通工具**一起**收口，
     * 不额外加一层 await（否则父的其它工具会被子 run 白等一段）。
     */
    if (pendingDelegations.length > 0) {
      const concurrency = planRoleConcurrency({
        endpointsLocal: pendingDelegations.map((p) => p.prepared.endpointLocal),
        requested: pendingDelegations.length
      })
      if (concurrency.parallel) {
        for (const p of pendingDelegations) {
          allowTasks.push(this.runPreparedDelegation(ctx, p.prepared).then((r) => { results[p.idx] = r }))
        }
      } else {
        for (const p of pendingDelegations) {
          // 串行委派期间父级可能已中止；循环本身不挂 abort 监听，若不逐条检查，
          // 后续子 run 会带着新 controller 继续跑成孤儿，占着本机显存。
          if (ctx.master.signal.aborted) {
            results[p.idx] = {
              toolCallId: p.prepared.tc.id,
              name: p.prepared.tc.function.name,
              content: 'Agent 运行已中止',
              isError: true
            }
            continue
          }
          results[p.idx] = await this.runPreparedDelegation(ctx, p.prepared)
        }
      }
    }

    await Promise.all(allowTasks)

    // 跟踪本轮最新 todo 状态与删除复查状态：final 分支据此做一次性收尾检查。
    // 只认成功返回的结构化 JSON；失败结果不改状态，避免把未闭环/未验证误判成已完成。
    let fsListSucceeded = false
    let deleteVerificationThisStep: ShellDeleteVerification | null = null
    for (let i = 0; i < toolCalls.length; i++) {
      const name = toolCalls[i]!.function.name
      const r = results[i]
      if (!r || r.isError) continue

      if (name === 'fs_list' || name === 'fs.list') fsListSucceeded = true

      if (name === 'todo_write' || name === 'todo.write') {
        const snapshot = parseTodoClosureSnapshot(r.content)
        if (snapshot) ctx.latestTodoClosure = snapshot
      }

      if (name === 'shell_exec' || name === 'shell.exec') {
        const verification = parseShellDeleteVerification(r.content)
        if (verification) deleteVerificationThisStep = verification
      }
    }
    // 同一批里同时出现删除和 fs_list 时不算复查：fs_list 可能与删除并行、实际先跑完。
    // 必须等后续工具步里的 fs_list 成功结果才清掉这条待复查状态。
    if (deleteVerificationThisStep) ctx.pendingDeleteVerification = deleteVerificationThisStep
    else if (fsListSucceeded) ctx.pendingDeleteVerification = null

    // 编辑后自动验证（默认关）：只在写入工具成功后跑，结果追加进回执；
    // 不把验证失败改成工具失败——文件已经写进去了，模型需要看到的是"改成没过哪一项"。
    if (isPostEditValidationEnabled() && !master.signal.aborted) {
      const editedIdx: number[] = []
      const changedPaths: string[] = []
      for (let i = 0; i < toolCalls.length; i++) {
        const r = results[i]
        if (!r || r.isError) continue
        const paths = collectEditedPaths(r.name || toolCalls[i]!.function.name, r.content)
        if (paths.length === 0) continue
        editedIdx.push(i)
        changedPaths.push(...paths)
      }
      if (editedIdx.length > 0) {
        let note: string
        try {
          note = await runPostEditValidation(changedPaths, master.signal)
        } catch (e) {
          note = `[自动验证] 执行失败：${errMsg(e)}`
        }
        for (const i of editedIdx) {
          const r = results[i]!
          r.content = `${r.content}\n\n${note}`
        }
      }
    }

    // P0-4b：这一步确实是**原生** tool_calls（不是文本协议模拟）且至少有一条执行成功
    // ⇒ 记一次正向观察（累计 3 次才判"会调工具"，单次不翻案）。
    const nativeToolStep = !ctx.textProtocolMode && (lastAssistant?.tool_calls?.length ?? 0) > 0
    if (nativeToolStep && results.some((r) => r && !r.isError)) {
      void recordNativeToolCallObservation(ctx.target.providerId, ctx.target.model)
    }

    // 按原顺序持久化 + push messages + emit tool_result
    //
    // v54：trace 的 `toolResult` 是**整步聚合串**，被截断的判据只看聚合长度
    // （多个中等长度的调用拼起来也会越过上限）；一旦这一步被截断，
    // 每个调用都记 message id 并保证有落文件——否则就会出现"聚合被截了，单个调用都没过门槛"的空档。
    const rawResultText = results.map((r) => `${r?.name ?? ''} ${r?.isError ? 'ERROR' : 'OK'} ${r?.content ?? ''}`).join(NL)
    const traceTruncated = rawResultText.length > TRACE_TEXT_MAX_CHARS
    const coldMessageIds: string[] = []
    const coldRefs: string[] = []
    for (let i = 0; i < toolCalls.length; i++) {
      const tc = toolCalls[i]!
      const toolResult = results[i]!

      // 持久化 tool 消息，parentId 指向上一步 assistant 消息
      const toolMsg = messageRepo.insert({
        conversationId,
        role: 'tool',
        content: JSON.stringify({
          toolCallId: toolResult.toolCallId || tc.id,
          name: toolResult.name,
          arguments: tc.function.arguments,
          content: toolResult.content,
          isError: toolResult.isError ?? false
        }),
        parentId: ctx.lastAssistantMsgId,
        status: 'done'
      })

      // 截断提示只能推荐本轮真的可用的工具，否则模型照着调会撞"工具不存在"死胡同
      const readToolName = ctx.tools.some((t) => t.name === 'fs_read') ? 'fs_read' : null
      const ctxResult = contextToolResultWithRef(
        toolMsg.id,
        toolResult.content,
        conversationId,
        readToolName,
        getTokenCalibrationFactor(ctx.target.providerId, ctx.target.model)
      )
      const truncatedResult = ctxResult.text
      if (ctxResult.coldRef) ctx.toolColdRefs.set(tc.id, ctxResult.coldRef)
      if (traceTruncated) {
        coldMessageIds.push(toolMsg.id)
        // 单调用没到落文件门槛、但整步仍被截断时补落一份（见 writeOffloadFile 的说明）。
        // 落文件失败留空段（不补假路径）：判定会因此降级，比"画成可回放但点开没有"诚实。
        const ref = ctxResult.coldRef ?? writeOffloadFile(defaultOffloadRoot(), toolMsg.id, toolResult.content, conversationId)?.ref ?? ''
        coldRefs.push(ref)
        if (ref) ctx.toolColdRefs.set(tc.id, ref)
      }
      // kb_search 命中并入引用来源（SEC-29）；web_search/web_fetch 成功结果按 kind='web' 并入（P1）
      // 两次提取各自解析，最后只走一次 mergeSources（12 条上限与去重口径不重复实现）
      const kbSearchSources = extractKbSearchSources(tc.function.name, toolResult.content, toolResult.isError)
      ctx.sources = mergeSources(ctx.sources, [
        ...kbSearchSources,
        ...extractWebSearchSources(tc.function.name, toolResult.content, toolResult.isError)
      ])
      // ② kb_search 执行过就如实补记检索事实——否则徽标会在已带知识库引用的回答上
      // 仍显示「本轮未启用知识库检索」。命中 >0 时清掉首轮注入的 failed 标记
      // （整体确实拿到了资料）；命中 0 也记 searched=true，让徽标走「0 命中」而不是「未启用」。
      if (tc.function.name === 'kb_search' && !toolResult.isError) {
        ctx.retrieval = kbSearchSources.length > 0
          ? { searched: true, hits: ctx.retrieval.hits + kbSearchSources.length, kbCount: ctx.kbIds.length, failed: false }
          : { ...ctx.retrieval, searched: true, kbCount: ctx.kbIds.length }
      }
      if (ctx.textProtocolMode) {
        // 文本协议模式：以 user 消息回填工具结果（role:'tool' 需要 tool_call_id，
        // 对不支持 tools 的端点可能报错）
        messages.push({
          role: 'user',
          content: `[工具结果] ${tc.function.name}\n${wrapUntrusted(truncatedResult)}\n请根据以上结果继续。`
        })
      } else {
        messages.push({
          role: 'tool',
          content: wrapUntrusted(truncatedResult),
          tool_call_id: tc.id,
          name: tc.function.name
        })
      }

      emit(IPC.AGENT_STEP_EVENT, {
        requestId,
        conversationId,
        stepIndex,
        type: 'tool_result',
        toolResult: { ...toolResult, toolCallId: tc.id },
        messageId: toolMsg.id
      })
    }

    // BAD_ARGS 自动修正引导
    const hasBadArgs = results.some(
      (r) => r?.isError && toolErrorCode(r.content) === 'BAD_ARGS'
    )
    if (hasBadArgs) {
      messages.push({
        role: 'user',
        content: '上一步工具调用因参数 JSON 格式错误而失败。请仔细检查参数格式（注意引号、逗号、括号必须正确），使用正确的 JSON 格式重新调用该工具，不要重复使用错误的参数。'
      })
    }

    // 局部重规划（P1）：记录本步工具结果摘要与连续失败步数，达到阈值时排队重规划。
    // 参数格式错误（BAD_ARGS）不计入失败：模型改正参数即可，不必因此推翻计划。
    for (const r of results) {
      if (!r) continue
      ctx.recentToolResults.push({
        name: r.name,
        content: (r.content ?? '').slice(0, 400),
        isError: Boolean(r.isError)
      })
    }
    if (ctx.recentToolResults.length > 8) {
      ctx.recentToolResults.splice(0, ctx.recentToolResults.length - 8)
    }
    const allFailed = results.length > 0 && results.every((r) => r?.isError)
    if (allFailed && !hasBadArgs) {
      ctx.consecutiveFailedToolSteps += 1
    } else if (!allFailed) {
      ctx.consecutiveFailedToolSteps = 0
    }
    const planDrift = detectPlanTodoDrift(ctx.currentPlan, ctx.latestTodoClosure, ctx.toolStepsDone)
    if (
      ctx.pendingLocalReplan === null &&
      shouldTriggerLocalReplan({
        consecutiveFailedToolSteps: ctx.consecutiveFailedToolSteps,
        localReplanCount: ctx.localReplanCount,
        maxLocalReplans: ctx.scaffoldingBudget.maxLocalReplans,
        planDrift
      })
    ) {
      if (ctx.consecutiveFailedToolSteps >= LOCAL_REPLAN_FAILURE_THRESHOLD) {
        const failedNames = results
          .filter((r) => r?.isError)
          .map((r) => r?.name)
          .join(',')
        ctx.pendingLocalReplan = {
          trigger: 'tool_failures',
          detail: `连续 ${ctx.consecutiveFailedToolSteps} 步工具全部失败（最近：${failedNames}）`
        }
      } else if (planDrift) {
        ctx.pendingLocalReplan = {
          trigger: 'plan_drift',
          detail: `已执行 ${ctx.toolStepsDone} 个工具步，计划 ${ctx.currentPlan?.steps.length ?? 0} 步，todo 仍无任何步骤进度`
        }
      }
    }

    // trace：工具执行步骤（记录工具名列表与是否有错误）
    const toolNames = toolCalls.map((tc) => tc.function.name).join(',')
    const hasError = results.some((r) => r?.isError)
    safeTrace({
      requestId: ctx.requestId,
      conversationId,
      stepIndex,
      stepType: 'tools',
      toolName: toolNames,
      durationMs: Date.now() - stepStart,
      status: hasError ? 'error' : 'success',
      error: hasError ? results.find((r) => r?.isError)?.content : undefined,
      // v50：这一步"做了什么、得到什么"。截断口径见 capTraceText——
      // 这一列是可诊断的线索，**不是存档副本**：全文按 v54 的 `messageId` 去 `messages.content` 读，
      // 卸载文件只是那条全文的缓存。以前这里写"全文在卸载文件里"是假话（4,001–20,000 这一段没有文件）。
      toolArgs: capRedactedToolCallArgs(toolCalls),
      toolResult: capRedactedTraceText(rawResultText),
      // v54：只在"这一步确有内容被截断"时落引用；否则留 NULL = 从未留全文。
      // 多调用按调用顺序换行分隔，与 toolResult 的分段一一对应。
      messageId: traceTruncated ? coldMessageIds.join(NL) : undefined,
      coldRef: traceTruncated ? coldRefs.join(NL) : undefined,
      resultChars: traceTruncated ? rawResultText.length : undefined,
      // v55：只读变更清单。undefined（无目标工具／全被拒／未设工作目录）→ 不写；
      // 降级由内部返回 degraded，渲染层据此说"本次未记录变更"，绝不与"没有变更"混用同一句话。
      changeSet: buildStepChangeSet(stepAudits, hadAutoAllowedAuditableCall)
    })

    return 'llm'
  }

  /**
   * 取空插队收件箱，把用户运行中补的话变成这一轮上下文的一部分（V4-Iter-238）。
   *
   * 调用点只有一个：**`state === 'llm'` 的循环顶部**。这不是保守，是消息顺序的硬约束——
   * runLLMStep 会先把带 `tool_calls` 的 assistant 消息推进 messages，紧随其后的 runToolsStep
   * 才补上 `role: 'tool'` 的应答；在那两条之间插一条 user 消息，发给模型的就是
   * 「assistant 说要调工具，没人应答，中间冒出一句人话」，OpenAI 兼容端点按畸形请求拒（400），
   * 整轮失败。所以宁可让用户等半步，也不能把插话放到半步中间。
   *
   * 落库与进上下文是两件事，缺一就撒谎：只进上下文 ⇒ 切开会话再回来这句话查不到；
   * 只落库 ⇒ 模型这一轮根本看不见用户插的话，而界面已经显示它发出去了。
   */
  private drainInterjections(ctx: AgentRunContext): void {
    const box = this.interjections.get(ctx.requestId)
    if (!box || box.length === 0) return
    // 整批取空：同一步边界到达的多条插队按到达顺序连着进上下文，之后不再重复消费
    const pending = box.splice(0, box.length)
    for (const item of pending) {
      const msg = messageRepo.insert({
        conversationId: ctx.conversationId,
        role: 'user',
        content: item.text,
        status: 'done'
      })
      ctx.messages.push({ role: 'user', content: item.text })
      // clientRef 是渲染层那条排队消息的本地 id：它靠这个事件知道自己真的被收下了
      ctx.emit(IPC.AGENT_STEP_EVENT, {
        requestId: ctx.requestId,
        conversationId: ctx.conversationId,
        stepIndex: ctx.stepCount,
        type: 'interject',
        text: item.text,
        messageId: msg.id,
        clientRef: item.clientRef
      })
    }
    // 局部重规划（P1）：用户运行中补充要求时，排队一次局部重规划评估剩余计划。
    // 还没开始做事（无计划、零步）时不必重规划：整轮本来就会按新要求直接开始。
    if (ctx.currentPlan || ctx.toolStepsDone > 0 || ctx.stepCount > 0) {
      const detail = pending
        .map((p) => p.text)
        .join(' / ')
        .slice(0, 300)
      ctx.pendingLocalReplan = {
        trigger: isUserCorrection(detail) ? 'user_correction' : 'user_interjection',
        detail
      }
    }
  }

  /**
   * 重规划节点：首次超步数时走局部重规划链路（LLM 产出结构化卡片并注入上下文）、
   * 追加步数预算；失败时用旧文本提示兜底。trace 由链路或兜底各记一次。
   */
  private async runReplanStep(ctx: AgentRunContext): Promise<void> {
    const previousMax = ctx.maxSteps
    const extraSteps = ctx.scaffoldingBudget.replanExtraSteps
    ctx.maxSteps += extraSteps
    // 步数触顶也走同一条局部重规划链路：LLM 产出结构化摘要并上屏卡片。
    // 失败/次数用尽时退回旧文本提示，保证内存上下文里始终有一条续跑指令。
    const injected = await this.maybeRunLocalReplan(
      ctx,
      'step_budget',
      `已达步数上限（${ctx.stepCount}/${previousMax}），请重新评估剩余步骤`
    )
    if (injected) return
    ctx.messages.push({ role: 'user', content: buildReplanPrompt(ctx.stepCount, extraSteps) })
    ctx.emit(IPC.AGENT_STEP_EVENT, {
      requestId: ctx.requestId,
      conversationId: ctx.conversationId,
      stepIndex: ctx.stepCount,
      type: 'replan',
      text: `已达步数上限，正在评估进度并重新规划（追加 ${extraSteps} 步预算）…`
    })
    safeTrace({
      requestId: ctx.requestId,
      conversationId: ctx.conversationId,
      stepIndex: ctx.stepCount,
      stepType: 'replan',
      durationMs: 0,
      status: 'success'
    })
  }

  // ─── run() 循环体闸门（从 while 循环机械提取，控制流完全不变） ───

  /** 闸门 1：中止检查。aborted 时抛 Agent 运行已中止，否则静默返回。 */
  private checkAbort(ctx: AgentRunContext): void {
    if (ctx.master.signal.aborted) throw new Error('Agent 运行已中止')
  }

  /**
   * 闸门 2：maxSteps + 重规划。控制流与内联代码完全对齐：
   *  - 未过闸门 → { action: 'none', replanned: false }
   *  - 首次触顶 → replan 后返回 { action: 'continue', replanned: true }（while 上层 continue）
   *  - 再次触顶 → 返回 { action: 'break', replanned: true }（while 上层 break 进 degrade）
   */
  private async checkMaxSteps(
    ctx: AgentRunContext,
    replanned: boolean,
    checkpoint: (stage: ChatRunStage, stepsDone: number) => void
  ): Promise<{ action: 'none' | 'continue' | 'break'; replanned: boolean }> {
    if (ctx.stepCount < ctx.maxSteps) return { action: 'none', replanned: false }
    if (replanned) return { action: 'break', replanned: true }
    // v66：重规划也是一次模型调用，检查点先落到"第 N 步之后、正在思考"
    checkpoint('model', ctx.stepCount)
    await this.runReplanStep(ctx)
    return { action: 'continue', replanned: true }
  }

  /**
   * 闸门 3：runBudget（整棵编排树共享 LLM 调用计数器）。**只掐子 run**，不掐父 run。
   * 返回 true 表示 break（子 run 带着已做步骤收敛进 degrade），false 继续。
   */
  private checkRunBudget(ctx: AgentRunContext): boolean {
    if (!ctx.asChild) return false
    if (!budgetExhausted(ctx.budget)) return false
    logger.warn(`[agent] 委派预算触顶（${ctx.budget.used}/${ctx.budget.max}），子 run 提前收敛`)
    return true
  }

  /**
   * 闸门 4：金额预算触顶（硬停）。返回 null 表示没过闸门；
   * 否则 ctx.stepCount++ + checkpoint('final') + runBudgetStopStep 收尾后返回 final 标志。
   * 控制流与内联完全一致——**整轮**（主/子 run 同口径）停止，不再发 LLM、不再执行工具。
   */
  private checkHardBudget(
    ctx: AgentRunContext,
    checkpoint: (stage: ChatRunStage, stepsDone: number) => void
  ): boolean {
    // 路线④阶段2：金额硬停管的是「云端花钱」；本轮目标是本地 Ollama（含预算分流到本地）不产生费用，不拦
    if (isLocalProvider(ctx.target.providerId)) return false
    const overBudget = usageService.getHardBlockExceeded()
    if (!overBudget) return false
    logger.warn(`[agent] 金额预算触顶（${overBudget.scope} ${overBudget.cost}/${overBudget.limit}），本轮收尾停止`)
    ctx.stepCount++
    // v66：收尾步也是"正在做的事"——停下时若没这条，会把它误读成"停在模型步"
    checkpoint('final', ctx.stepCount)
    this.runBudgetStopStep(ctx, ctx.stepCount, overBudget)
    return true
  }

  /**
   * 分发：stepCount++ 之后、进入 stepIndex 所在轮的实际执行。
   * 控制流与内联完全一致——llm 步先 drainInterjections 再跑 runLLMStep；
   * tools 步先记 toolStepsDone++ 再跑 runToolsStep。checkpoint('model'/'tools')
   * 仍写在**执行之前**（v66 纪律：进程倒下时库里记的就是"正在做的事"）。
   */
  private async dispatchStep(
    ctx: AgentRunContext,
    stepIndex: number,
    state: AgentState,
    checkpoint: (stage: ChatRunStage, stepsDone: number) => void
  ): Promise<AgentState> {
    if (state === 'llm') {
      // 步与步之间的唯一安全插入点：见 drainInterjections 上方那条消息顺序约束
      this.drainInterjections(ctx)
      // 局部重规划（P1）：工具连续失败或用户插话后，在进入下一步 LLM 前修订剩余计划
      const pendingReplan = ctx.pendingLocalReplan
      if (pendingReplan) {
        ctx.pendingLocalReplan = null
        await this.maybeRunLocalReplan(ctx, pendingReplan.trigger, pendingReplan.detail)
      }
      checkpoint('model', stepIndex - 1)
      return this.runLLMStep(ctx, stepIndex)
    }
    // 进工具步就先记一笔：工具可能改文件/发请求，没有幂等时"进过"就等于"可能发生过"
    ctx.toolStepsDone += 1
    checkpoint('tools', stepIndex - 1)
    return this.runToolsStep(ctx, stepIndex)
  }

  /**
   * 局部重规划（P1）：旁路一次 LLM 调用，只修订剩余计划并注入主循环上下文。
   * 失败静默（记 warn），绝不阻塞主流程；每轮次数由本 run 预算的 maxLocalReplans 限制。
   */
  private async maybeRunLocalReplan(
    ctx: AgentRunContext,
    trigger: LocalReplanTrigger,
    detail: string
  ): Promise<boolean> {
    if (ctx.localReplanCount >= ctx.scaffoldingBudget.maxLocalReplans) {
      logger.info('[agent] 跳过局部重规划: limit_reached')
      return false
    }
    if (usageService.getHardBlockExceeded()) {
      logger.info('[agent] 跳过局部重规划: budget_blocked')
      return false
    }
    // 一次尝试就计数：即使模型判断"无需调整"，也避免同一情况反复触发白付往返
    ctx.localReplanCount += 1
    ctx.consecutiveFailedToolSteps = 0
    const stepStart = Date.now()
    try {
      const adapter = providerManager.getAdapter(ctx.target.providerId)
      const allowedToolIds = new Set(ctx.tools.map((t) => t.id))
      const completedStepIds = completedStepIdsFromTodo(ctx.currentPlan, ctx.latestTodoClosure)
      const result = await adapter.streamChat(
        [
          { role: 'system', content: buildLocalReplanSystemPrompt() },
          {
            role: 'user',
            content: buildLocalReplanUserPrompt({
              userRequest: ctx.userMsg.content,
              assistantRole: ctx.assistantRole,
              plan: ctx.currentPlan,
              completedStepIds,
              trigger,
              triggerDetail: detail,
              recentToolResults: ctx.recentToolResults,
              tools: ctx.tools.map((t) => ({ id: t.id, description: t.description })),
              workspaceDir: ctx.runWorkspaceDir
            })
          }
        ],
        {
          model: ctx.target.model,
          signal: ctx.master.signal,
          maxTokens: 1024,
          temperature: 0.2
        },
        { onDelta: () => {} }
      )
      recordSideCallUsage(
        'planning',
        { conversationId: ctx.conversationId, requestId: ctx.requestId, stepIndex: ctx.stepCount },
        ctx.target.providerId,
        ctx.target.model,
        result.usage
      )
      const parsed = parseLocalReplanResult(result.content || '', {
        allowedToolIds,
        maxPlanSteps: ctx.scaffoldingBudget.maxPlanSteps
      })
      if (parsed.kind === 'none') {
        safeTrace({
          requestId: ctx.requestId,
          conversationId: ctx.conversationId,
          stepIndex: ctx.stepCount,
          stepType: 'planning',
          durationMs: Date.now() - stepStart,
          status: 'success',
          toolResult: 'replan none: no_adjustment'
        })
        return false
      }

      const previousPlan = ctx.currentPlan
      let injection: string
      let notice: AgentReplanNotice
      if (parsed.kind === 'structured') {
        const merged = mergeLocalReplan(
          previousPlan,
          parsed.output,
          completedStepIds,
          ctx.scaffoldingBudget.maxPlanSteps
        )
        ctx.currentPlan = merged
        injection = merged
          ? renderLocalReplanInjection(merged, {
              trigger,
              completedStepIds,
              invalidatedAssumptions: parsed.output.invalidatedAssumptions,
              note: parsed.output.note
            })
          : (() => {
              const reason =
                trigger === 'tool_failures'
                  ? '工具连续失败'
                  : trigger === 'step_budget'
                    ? '已达步数上限'
                    : trigger === 'user_correction'
                      ? '用户否定当前做法'
                      : trigger === 'plan_drift'
                        ? '计划与 todo 长期偏离'
                        : '用户运行中补充了新要求'
              return `[局部重规划] 触发原因：${reason}\n调整说明：${parsed.output.note || '原计划不再适用，请根据当前情况继续完成任务。'}`
            })()
        notice = buildLocalReplanNotice({
          trigger,
          detail,
          previousPlan,
          nextPlan: merged,
          completedStepIds,
          todo: ctx.latestTodoClosure,
          note: parsed.output.note,
          invalidatedAssumptions: parsed.output.invalidatedAssumptions
        })
      } else {
        // 模型返回纯文本调整建议：原样注入，旧结构化计划不再约束后续执行
        ctx.currentPlan = null
        injection = `[局部重规划]\n${parsed.text}`
        notice = buildLocalReplanNotice({
          trigger,
          detail,
          previousPlan,
          nextPlan: null,
          completedStepIds,
          legacyText: parsed.text
        })
      }

      ctx.messages.push({ role: 'user', content: injection })
      ctx.emit(IPC.AGENT_STEP_EVENT, {
        requestId: ctx.requestId,
        conversationId: ctx.conversationId,
        stepIndex: ctx.stepCount,
        type: 'replan',
        text: injection,
        replan: notice
      })
      safeTrace({
        requestId: ctx.requestId,
        conversationId: ctx.conversationId,
        stepIndex: ctx.stepCount,
        stepType: 'replan',
        durationMs: Date.now() - stepStart,
        status: 'success',
        toolResult: capRedactedTraceText(injection)
      })
      return true
    } catch (e) {
      // 用户中止时让异常继续向上传播，中止不能被当成"重规划失败"吞掉
      if (isAbortError(e) || ctx.master.signal.aborted) throw e
      const detail = capRedactedTraceText(errMsg(e)) ?? ''
      logger.warn(`[agent] 局部重规划失败（已跳过）: ${detail}`)
      safeTrace({
        requestId: ctx.requestId,
        conversationId: ctx.conversationId,
        stepIndex: ctx.stepCount,
        stepType: 'planning',
        durationMs: Date.now() - stepStart,
        status: 'error',
        error: detail
      })
      ctx.emit(IPC.AGENT_STEP_EVENT, {
        requestId: ctx.requestId,
        conversationId: ctx.conversationId,
        stepIndex: ctx.stepCount,
        type: 'plan_notice',
        planNotice: {
          stage: 'replan',
          status: 'failed',
          reason: 'llm_error',
          detail: detail.slice(0, 300)
        }
      })
      return false
    }
  }

  /**
   * 金额预算触顶的收尾节点：写固定收尾文案、落终态、广播提示，**不抛错**。
   * 与 `runDegradeStep` 的区别：这里一次 LLM 都不再发（降级那发也不发），
   * 只把"本轮因预算停在这里、已完成部分保留"这件事告诉用户与渠道。
   */
  private runBudgetStopStep(
    ctx: AgentRunContext,
    stepIndex: number,
    over: {
      scope: 'daily' | 'monthly'
      cost: number
      limit: number
      currency: UsagePricing['currency']
      symbol: string
    }
  ): void {
    const { conversationId, target, userMsg, emit, requestId } = ctx
    const text = budgetStopText(over)
    // 内存态先落：即使消息写库失败，外层 DONE 也能带走这段固定文案（不会给用户一片空白）
    ctx.finalContent = text
    try {
      const msg = messageRepo.insert({
        conversationId,
        role: 'assistant',
        content: text,
        provider: target.providerId,
        model: target.model,
        status: 'done',
        parentId: userMsg.id
      })
      ctx.finalMessageId = msg.id
      emit(IPC.AGENT_STEP_EVENT, {
        requestId,
        conversationId,
        stepIndex,
        type: 'thought',
        text,
        messageId: msg.id
      })
      emit(IPC.AGENT_STEP_EVENT, {
        requestId,
        conversationId,
        stepIndex,
        type: 'final',
        text,
        messageId: msg.id,
        done: true
      })
    } catch (e) {
      logger.warn(`[agent] 预算停止收尾消息写入失败: ${errMsg(e)}`)
      // 写库失败时仍把文案发到界面：前端按 messageId 对账，空 id 只影响"这条消息的锚点"
      emit(IPC.AGENT_STEP_EVENT, {
        requestId,
        conversationId,
        stepIndex,
        type: 'final',
        text,
        done: true
      })
    }
    safeTrace({
      requestId,
      conversationId,
      stepIndex,
      stepType: 'final',
      durationMs: 0,
      status: 'error',
      error: 'budget_exceeded'
    })
    // 桌面 toast：本轮是"中途停了"，与 80% 软预警、聊天入口的"未开始就已停"分开说
    broadcastBudgetStop({
      scope: over.scope,
      cost: over.cost,
      limit: over.limit,
      currency: over.currency
    })
  }

  /**
   * 降级节点：超步数时再调一次 LLM（不带 tools）强制生成最终回答。
   * 成功返回 true；失败时内部已 trace + emit 错误事件 + 更新会话状态，返回 false，
   * 由调用方直接结束（不再发 DONE 事件）。
   */
  private async runDegradeStep(ctx: AgentRunContext): Promise<boolean> {
    // 降级收尾即便预算触顶也允许发（用户拍板：避免长任务在最后一步拿不到回答）；
    // 这一发的 usage 仍计入总用量（usage_events.kind='degrade'）。
    const { conversationId, target, messages, master, userMsg, defaultParams, emit, requestId } = ctx
    const stepStart = Date.now()

    // degradeMsg/degradeAccumulated 提升到 try 外：catch 收尾要写终态，块级声明在 catch 不可见
    let degradeMsg: { id: string } | null = null
    let degradeAccumulated = ''

    try {
      const insertedDegradeMsg = messageRepo.insert({
        conversationId,
        role: 'assistant',
        content: '',
        provider: target.providerId,
        model: target.model,
        status: 'streaming',
        parentId: userMsg.id
      })
      degradeMsg = insertedDegradeMsg
      emit(IPC.AGENT_STEP_EVENT, {
        requestId,
        conversationId,
        stepIndex: ctx.stepCount + 1,
        type: 'thought',
        text: '',
        messageId: insertedDegradeMsg.id
      })

      messages.push({
        role: 'user',
        content: `已达到最大推理步数（${ctx.maxSteps} 步）。请基于上面已有的工具调用结果和对话信息，直接给出最终回答，不要再调用任何工具。`
      })
      const degradeAdapter = providerManager.getAdapter(ctx.target.providerId)
      const degradeParams: ChatParams = {
        model: ctx.target.model,
        signal: master.signal,
        maxTokens: 2048,
        temperature: 0.3,
        ...pickSafeParams(defaultParams)
      }

      const degradeResult = await degradeAdapter.streamChat(messages, degradeParams, {
        onDelta: (delta) => {
          degradeAccumulated += delta
          emit(IPC.AGENT_CHUNK_EVENT, {
            requestId,
            conversationId,
            stepIndex: ctx.stepCount + 1,
            messageId: insertedDegradeMsg.id,
            delta
          })
        }
      })

      const degradeText = degradeResult.content || '（已达最大推理步数，未能生成最终回答）'
      const finalText = degradeResult.finishReason === 'length'
        ? `${degradeText}\n\n_（回答因达到 token 上限被截断）_`
        : degradeText
      messageRepo.updateContent(insertedDegradeMsg.id, finalText, 'done', undefined, undefined, ctx.retrieval)
      recordSideCallUsage(
        'degrade',
        { conversationId, requestId, stepIndex: ctx.stepCount + 1 },
        ctx.target.providerId,
        ctx.target.model,
        degradeResult.usage
      )

      ctx.finalContent = finalText
      ctx.finalMessageId = insertedDegradeMsg.id

      emit(IPC.AGENT_STEP_EVENT, {
        requestId,
        conversationId,
        stepIndex: ctx.stepCount + 1,
        type: 'final',
        text: finalText,
        messageId: insertedDegradeMsg.id,
        done: true
      })
      // trace：降级步骤成功
      safeTrace({
        requestId: ctx.requestId,
        conversationId,
        stepIndex: ctx.stepCount + 1,
        stepType: 'degrade',
        durationMs: Date.now() - stepStart,
        tokenUsage: degradeResult.usage?.totalTokens,
        promptTokens: degradeResult.usage?.promptTokens,
        completionTokens: degradeResult.usage?.completionTokens,
        status: 'success'
      })
      return true
    } catch (e) {
      const aborted = isAbortError(e) || /中止/.test(errMsg(e))
      const errText = aborted ? '（已中止）' : `（降级总结失败：${errMsg(e)}）`
      // 收尾 degradeMsg 占位：catch 之外没有别处会为它写终态，漏掉就是一条永久 streaming 空行
      // （导出/上下文重建都会带上它）；外层在 !degradeOk 时直接 return，也指望不上主 catch 的清理
      if (degradeMsg) {
        try {
          messageRepo.updateContent(degradeMsg.id, degradeAccumulated || errText, aborted ? 'aborted' : 'error')
        } catch (cleanupErr) {
          logger.warn(`降级占位消息收尾失败: ${errMsg(cleanupErr)}`)
        }
      }
      // trace：降级步骤失败
      safeTrace({
        requestId: ctx.requestId,
        conversationId,
        stepIndex: ctx.stepCount + 1,
        stepType: 'degrade',
        durationMs: Date.now() - stepStart,
        status: 'error',
        error: errMsg(e)
      })
      emit(IPC.AGENT_ERROR_EVENT, {
        requestId,
        conversationId,
        error: aborted
          ? 'Agent 运行已中止'
          : `已达最大推理步数（${ctx.maxSteps}），且降级总结失败：${errMsg(e)}`
      })
      // 降级步骤失败后 run() 会直接 return（不经过成功分支），这里必须自己收口运行态
      markRunFinished(conversationId, ctx.requestId, aborted ? 'aborted' : 'failed', aborted ? undefined : errMsg(e))
      return false
    }
  }

  // ─── 原有辅助方法 ──────────────────────────────────────────────

  /**
   * 备妥一次委派：**把所有闸门排在发请求之前**，所以判据没过时物理上发不出第二次推理
   * （B80 就是钉这条，不接受"界面置灰了"当证据）。
   *
   * 失败一律回成 `isError` 的工具结果而**不抛出**：抛出去会让整轮运行进 error 分支，
   * 可"某个子代理没做好"本来是父代理该看见并改道的信息，不是系统崩溃（父完全可以换个角色再派、
   * 或自己把活干完）。预算与开关两条闸门都在这里再判一次——与工具面筛除是**同一个谓辞**
   * （`isDelegationEnabledFor` / `delegation.ts` 的预算函数 / `mayAssignDistinctModelRole`），不是第二份口径。
   */
  /**
   * U-07 目录模式：tools_load 的引擎内装载。不进 toolRegistry、免审批、免分类
   * （分发循环里先于 deny/confirm 截走）——它没有副作用，只是扩本 run 的工具面。
   * 装载写进 ctx.loadedToolGroups / ctx.tools，同步收缩 ctx.catalogHeldBack 并回写
   * system 提示词里的目录段；下一个 LLM 步的请求即携带新组工具，无需重建 ctx。
   */
  private handleToolsLoad(ctx: AgentRunContext, tc: ToolCall): ToolResult {
    const fail = (content: string): ToolResult => ({
      toolCallId: tc.id,
      name: tc.function.name,
      content,
      isError: true
    })
    const parsed = parseToolsLoadArgs(tc.function.arguments)
    if (!parsed.ok) return fail(`TOOLS_LOAD_BAD_ARGS: ${parsed.error}`)

    const fresh = parsed.groups.filter((g) => !ctx.loadedToolGroups.has(g))
    if (fresh.length === 0) {
      return {
        toolCallId: tc.id,
        name: tc.function.name,
        content: `工具组 ${parsed.groups.join('、')} 本轮已装载过，组内工具可直接调用，无需重复装载。`
      }
    }
    for (const g of fresh) ctx.loadedToolGroups.add(g)

    // 词表闭环（U-07 后续）：模型自取但关键词没命中的组 = 触发词表盲区信号，按组落库。
    // 纯观测：统计失败只记日志，绝不影响装载语义；full 面/兜底场景命中集为空 → 不算漏判。
    // 走到这里 fresh 必非空（空装载在上面已提前返回）。
    const missed = ctx.catalogActive ? pickMissedGroups(fresh, ctx.keywordGroups) : []
    agentGroupLoadStatsRepo.recordSelfLoads(fresh, missed)

    // 新进面的工具从全量授权面里捞：fullTools 里的 tools_load 自身（id=tools.load）没有
    // 分组登记，会被 group===undefined 过滤掉，不会被当成"新工具"重复追加
    const freshSet = new Set<ToolGroupId>(fresh)
    const newlyAvailable = ctx.fullTools.filter((t) => {
      const group = TOOL_GROUP_OF[t.id]
      return (
        t.source === 'builtin' &&
        group !== undefined &&
        freshSet.has(group) &&
        !ctx.tools.some((existing) => existing.id === t.id)
      )
    })
    ctx.tools = [...ctx.tools, ...newlyAvailable]
    ctx.catalogHeldBack = ctx.catalogHeldBack.filter((t) => {
      const group = TOOL_GROUP_OF[t.id]
      return group === undefined || !freshSet.has(group)
    })

    const sysMsg = ctx.messages.find((m) => m.role === 'system')
    if (sysMsg && typeof sysMsg.content === 'string') {
      sysMsg.content = refreshCatalogInPrompt(sysMsg.content, ctx.catalogHeldBack)
    }
    logger.info(
      `[agent] tools_load groups=${fresh.join(',')} missed=${missed.join(',') || '-'} newTools=${newlyAvailable.length} requestId=${ctx.requestId}`
    )
    return {
      toolCallId: tc.id,
      name: tc.function.name,
      content:
        newlyAvailable.length > 0
          ? `已装载工具组：${fresh.join('、')}。新可用工具：${newlyAvailable.map((t) => t.name).join('、')}。现在可以直接调用了。`
          : `已装载工具组：${fresh.join('、')}，这些工具已在本轮可用清单里，直接使用即可。`
    }
  }

  private prepareDelegation(
    ctx: AgentRunContext,
    tc: ToolCall
  ): { result: ToolResult } | { plan: PreparedDelegation } {
    const fail = (content: string): { result: ToolResult } => ({
      result: { toolCallId: tc.id, name: tc.function.name, content, isError: true }
    })

    // SEC（体检第三批 E1）纵深防御：即便截走点的闸门被绕过，子 run 也绝不许再往下派一层。
    // 正常父 run 的面里本就没有 delegate_task（子级工具面由 childToolSurface 去掉它），
    // 这行拦的是"子 run 被诱导凭空吐出 delegate_task 名字"的越权路径。
    if (ctx.asChild) return fail('DELEGATION_CHILD_FORBIDDEN: 子运行不允许再往下委派')

    let args: Record<string, unknown>
    try {
      args = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>
    } catch {
      return fail(badArgsError(tc.function.arguments, 'JSON 格式非法（委派参数必须是 {"role","task"}）'))
    }
    const parsed = parseDelegateArgs(args)
    if (!parsed.ok) return fail(`DELEGATE_BAD_ARGS: ${parsed.error}`)

    if (!isDelegationEnabledFor(ctx.target.providerId, ctx.target.model)) {
      // 清单里本来不该有它；走到这里说明模型凭空调了这个名字（或开关刚被关掉）
      return fail('DELEGATION_DISABLED: 这台模型未被允许委派，请在「设置 → 模型与用量」打开「允许顺序委派」')
    }

    /**
     * 先解析落点、再判合取（150 换的顺序）：新口径下"放不放得开"取决于**这一次真的落在本地还是云上**，
     * 而那只由解析出来才知道。换序不破坏 145 那条"闸门排在发请求之前"——`resolveChildTarget` 只读 provider 表。
     */
    const resolved = resolveChildTarget(ctx.target, parsed.model)
    if (!resolved.ok) return fail(`DELEGATE_BAD_TARGET: ${resolved.error}`)

    // 隐私分流轮次：子任务 prompt 由父基于用户请求/历史/工具结果生成，若被显式 model
    // 派到云端，等于把本轮敏感内容从委派旁路送出机。复用同一判据，命中就拒绝。
    if (isPrivacyCloudSwapBlocked(ctx.routeReasonCode, resolved.target.providerId)) {
      return fail('DELEGATE_PRIVACY_BLOCKED: 本轮因敏感内容分流到本地，子任务不许派到云端（会把敏感内容送出机）。请省略 model 参数、让子任务沿用当前本地模型。')
    }

    /**
     * 跨模型角色：只有**真的**换了模型时才过合取判据，省略 model 就是 144 的同模型形态（`distinct=false`）。
     * 拒的时候按码出话（不解析中文），并把"怎么办"写在同一句里：这条失败是回给模型的，
     * 它看得到就能改成省略 model 重派；用户看到的则是分步明细里的这条工具结果。
     */
    if (resolved.distinct) {
      const verdict = mayAssignDistinctModelRole(slotDecision(), {
        childEndpointLocal: resolved.endpointLocal,
        childUsesRetrieval: ctx.childUsesRetrieval,
        retrievalHitsLocalEndpoint: ctx.retrievalHitsLocalEndpoint
      })
      if (!verdict.allowed) {
        // 两条码给的是两种不同的"下一步"：本地落点没过 ⇒ 换一个云端模型名；检索链没过 ⇒ 换模型名也没用，
        // 得先让这条编排不碰 embedding（不许在这里含糊成一句"这台机器不行"）
        const next = verdict.reasons.includes('retrieval-chain-exclusive')
          ? '这条编排的检索链会把 embedding 压进本机显存（实测会顶掉正在用的对话模型），换任何落点都躲不开——'
          : '这一档没有"多个本地模型同驻"的实测依据，改填一个**云端**模型名或省略 model 让角色沿用当前模型——'
        return fail(`DELEGATE_DISTINCT_BLOCKED: ${verdict.reasons.join(' / ')}。${next}请省略 model 参数、让角色沿用当前模型顺序执行。`)
      }
    }

    // 金额预算闸：委派=再开一条子 run（会继续发 LLM 调用），触顶时不放行。
    // 失败回成 isError 工具结果交给父代理改道（与下面两条 RunBudget 闸同一形状），不抛错中断整轮。
    // 口径说明：复用聊天入口同一开关/金额口径（含 usage_events 里的旁路调用）；子 run 自身
    // 每一步仍按主循环"每次 LLM 前查"受控，这里只决定"要不要开"，不额外产生 LLM 调用。
    const overBudget = usageService.getHardBlockExceeded()
    if (overBudget) {
      const scopeLabel = overBudget.scope === 'daily' ? '今日' : '本月'
      return fail(
        `BUDGET_EXCEEDED: ${scopeLabel}预算上限 ${overBudget.symbol}${overBudget.limit.toFixed(2)} 已达到，本轮不再发起新的模型调用（不开子会话）`
      )
    }

    if (!canOpenChild(ctx.budget)) {
      return fail(`DELEGATE_CHILD_LIMIT: 本轮编排最多开 ${ctx.budget.maxChildren} 条子会话（这台机器所在档的默认上限），已用满`)
    }
    if (budgetExhausted(ctx.budget)) {
      return fail(`DELEGATE_BUDGET_EXHAUSTED: 本轮模型调用预算已用尽（${ctx.budget.used}/${ctx.budget.max}）`)
    }

    const plan = planChildRun({
      parentConversationId: ctx.conversationId,
      assistantId: ctx.assistantId,
      role: parsed.role,
      task: parsed.task,
      target: resolved.target
    })
    ctx.budget.children++
    return {
      plan: {
        tc,
        role: parsed.role,
        target: resolved.target,
        distinct: resolved.distinct,
        endpointLocal: resolved.endpointLocal,
        plan
      }
    }
  }

  /**
   * 把备妥的子 run 发出去（144 的顺序形态由调用方"一条条 await"实现，145 的并行形态由
   * 同一批 promise 交给 `Promise.all` 实现——这里只管一条，不管几条之间怎么排）。
   */
  private async runPreparedDelegation(ctx: AgentRunContext, prepared: PreparedDelegation): Promise<ToolResult> {
    const { tc, role, plan } = prepared
    const { childConversationId, payload } = plan
    const fail = (content: string): ToolResult => ({
      toolCallId: tc.id,
      name: tc.function.name,
      content,
      isError: true
    })

    // 父级已经中止时 addEventListener('abort') 不会回调，直接拒绝，绝不启动孤儿子 run
    if (ctx.master.signal.aborted) return fail('Agent 运行已中止')

    // 子 run 的事件不外发：144 只让用户看见"父派了谁、拿回什么"（角色标签与子步展开是 146 的界面项），
    // 而渲染层第一行就按 requestId 过滤，转发过来也只会静默丢掉。
    // 最终回答从 emit 里接 —— run() 没有返回值，DONE/ERROR 就是它既有的出口。
    let finalContent = ''
    let childError = ''
    const childEmit: EmitFn = (channel, data) => {
      const evt = data as { requestId?: string; fullContent?: string; error?: string }
      if (evt.requestId !== payload.requestId) return
      if (channel === IPC.AGENT_DONE_EVENT) finalContent = evt.fullContent ?? ''
      else if (channel === IPC.AGENT_ERROR_EVENT) childError = evt.error ?? '子代理运行失败'
    }

    // 父中止 ⇒ 子立即中止。不接这一条就会留下"父已经没了还在跑"的孤儿子 run，
    // 而它占的正是本机那张卡的显存（M5/M6 那两条实测说的就是这个代价）。
    const onParentAbort = (): void => {
      this.abort(payload.requestId)
    }
    ctx.master.signal.addEventListener('abort', onParentAbort)
    try {
      await this.run(payload, childEmit, {
        parentRequestId: ctx.requestId,
        budget: ctx.budget,
        asChild: true,
        // 父面已经裁过一次；子只能在这份 id 集合里挑，避免"子任务提到提醒就把日程组装回来"
        exposedToolIds: new Set(ctx.tools.map((t) => t.id))
      })
    } catch (e) {
      return fail(`子代理（${role}）运行失败：${errMsg(e)}`)
    } finally {
      ctx.master.signal.removeEventListener('abort', onParentAbort)
    }

    if (childError) return fail(`子代理（${role}）失败：${childError}`)
    if (!finalContent.trim()) return fail(`子代理（${role}）没有产出内容`)
    return {
      toolCallId: tc.id,
      name: tc.function.name,
      content: formatDelegationResult({ role, childConversationId, content: finalContent })
    }
  }

  private async executeWithTimeout(
    tc: ToolCall,
    allowedToolIds: Set<string>,
    signal: AbortSignal,
    kbIds?: string[],
    skillIds?: string[],
    agent?: ToolAgentContext,
    requestId?: string
  ): Promise<ToolResult> {
    // 已中止就不派发工具：否则中止后仍会触发 shell/MCP 等真实副作用，
    // 忽略 signal 的工具还会一直挂到超时才收尾。
    if (signal.aborted) {
      return {
        toolCallId: tc.id,
        name: tc.function.name,
        content: normalizeToolError(new Error('Agent 运行已中止')),
        isError: true
      }
    }

    // 执行前参数校验（v78 第 4 批）：把"缺必填/类型不对/JSON 非法"变成模型看得懂的
    // 结构化错误（作为工具结果回注），模型可自行修正后重试；重复调用另有签名去重兜底。
    // 放在线程池/定时器之前：不合法就不该占用一次 30s 的执行预算。
    const toolSchema = toolRegistry.getSchema(tc.function.name)
    const argCheck = validateToolArguments(toolSchema, tc.function.arguments)
    if (!argCheck.ok) {
      return {
        toolCallId: tc.id,
        name: tc.function.name,
        content: argCheck.error ?? toolError('INVALID_ARGUMENTS', '参数校验失败'),
        isError: true
      }
    }

    // 子控制器：超时或 Agent 中止时主动 abort，让底层工具（shell 进程树、MCP 请求、
    // 网络请求等）及时清理，避免 Promise.race 超时后底层进程继续悬空运行。
    const subController = new AbortController()
    // Agent 中止：主动 abort 底层工具（子控制器负责杀树/取消请求）并让 race 立即出局。
    // 监听必须在工具启动前挂上，否则同步产生副作用的工具会先跑起来、监听才生效。
    let onAbort: (() => void) | null = null
    const abortPromise = new Promise<ToolResult>((_, reject) => {
      onAbort = () => {
        subController.abort()
        reject(new Error('Agent 运行已中止'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
    })

    // U-08 第一步：工具执行段带 run 上下文——MCP 调用记录据此把同一次 run 的
    // 多次调用串到同一个 traceId（mcpManager.callTool 从异步上下文读回）。
    // requestId 缺省（历史调用点/理论路径）时不开上下文，调用记录按无 trace 落库。
    const toolPromise =
      requestId != null
        ? withRunContext(requestId, () =>
            toolRegistry.execute(
              tc.function.name,
              tc.function.arguments,
              allowedToolIds,
              subController.signal,
              kbIds,
              skillIds,
              agent
            )
          )
        : toolRegistry.execute(
            tc.function.name,
            tc.function.arguments,
            allowedToolIds,
            subController.signal,
            kbIds,
            skillIds,
            agent
          )
    // 按工具 schema 配置的 timeoutMs 决定超时；未配置时使用默认 30s。
    // 不同工具需求不同（如 shell_exec 可长，calculator 应短）。
    const timeoutMs = toolSchema?.timeoutMs ?? TOOL_TIMEOUT_MS
    // 定时器句柄保留：工具先结束时必须 clear，否则 timer 会白挂 N 秒（虽不产生
    // unhandledRejection，但会无谓持有 reject 闭包并推迟进程退出条件）
    let toolTimer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<ToolResult>((_, reject) => {
      toolTimer = setTimeout(
        () => {
          subController.abort() // 超时也主动 abort 底层工具（杀 shell 进程树等）
          reject(new Error(`工具 ${tc.function.name} 执行超时（${timeoutMs / 1000}s）`))
        },
        timeoutMs
      )
    })
    try {
      return await Promise.race([toolPromise, timeoutPromise, abortPromise])
    } catch (e) {
      return {
        toolCallId: tc.id,
        name: tc.function.name,
        content: normalizeToolError(e),
        isError: true
      }
    } finally {
      clearTimeout(toolTimer)
      // 工具先结束时摘掉 abort 监听，避免监听器泄漏
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }
}

export const agentEngine = new AgentEngine()
