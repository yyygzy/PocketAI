// 上下文超长自动恢复（v78 第 3 批）+ 运行中渐进式上下文治理（P0-2）
//
// 为什么需要：窗口是按 token 估算裁出来的，估得再准也会遇到"服务端真实计数比估算大"
// 或"工具结果临时撑爆"的情况。云 API 对这类错误的回应是 400（context_length_exceeded），
// 而今天这条 400 不可重试 ⇒ 整轮直接失败。这里只做一件事：**识别 + 砍掉最早一轮再试一次**，
// 不做无限缩短（否则会把用户的问题本身也砍掉）。
//
// P0-2：Agent 长任务运行中消息只增不减，不能等 400 才处理。每步 LLM 调用前按水位
// （声明窗口的 72%）分档治理：① 批量清理旧工具结果（保留最近 3 条，仅留 coldRef 占位）；
// ② 仍超再裁最早轮次（不碰当前用户问题）；③ 仍超再把旧工具结果清到只剩最近 1 条；
// ④ 最后压缩非首条 system（知识/capabilityHint）。只在跨过水位时成批处理，避免每步
// 小修小补反复击穿 prompt cache。
import type { AdapterChatMessage } from '../providers/types'
import {
  calibrateTokens,
  estimateAdapterMessageTokens,
  normalizeCalibrationFactor
} from './token-estimate'

/** 每步调用前的治理水位：可用输入预算的 72% */
export const CONTEXT_GOVERNOR_THRESHOLD_RATIO = 0.72
/** 正常运行中保留最近几条工具结果原文 */
export const CONTEXT_GOVERNOR_KEEP_RECENT_TOOL_CALLS = 3
/** 旧工具结果清理占位前缀（再次治理时用于识别已清理项，避免重复计数） */
export const TOOL_CLEARED_PREFIX = '[旧工具结果已清理'
const TEXT_PROTOCOL_CLEARED_PREFIX = '[工具结果已清理'
const COMPRESSED_SYSTEM_MARK = '…（已按上下文预算压缩）'

/**
 * 各家云服务对"上下文超长"的报错文案（OpenAI / DeepSeek / Qwen / vLLM 系）。
 * 刻意不匹配裸的 "length"：那会撞上 `finish_reason=length` 之类的正常语义。
 */
export function isContextOverflowError(message: string): boolean {
  const m = String(message ?? '')
  return /context (?:length|window)|maximum context|prompt is too long|input (?:is )?too long|too many tokens|exceeds? the (?:model'?s )?(?:maximum|context)|reduce the length|token limit exceeded/i.test(
    m
  )
}

/**
 * 砍掉最早的一整轮对话（首个 user 起、到下一个 user 前）。
 * 返回是否真的砍了：只剩当前这一轮时返回 false——把用户的问题本身删掉等于没答。
 * 只切完整"轮"是为了不留下悬空的 assistant.tool_calls / tool 消息（端点会因此报 400）。
 * 直接原地修改数组：调用方正持有同一份 messages。
 */
export function trimOldestConversationTurn(messages: AdapterChatMessage[]): boolean {
  const firstUser = messages.findIndex((m) => m.role === 'user')
  if (firstUser < 0) return false
  const nextUser = messages.findIndex((m, i) => i > firstUser && m.role === 'user')
  if (nextUser < 0) return false
  messages.splice(firstUser, nextUser - firstUser)
  return true
}

/**
 * P0-2：只裁"当前轮用户消息之前"的最早一轮。
 * 为什么不能直接用 trimOldestConversationTurn：文本协议模式下工具结果也是 role:'user'
 * （`[工具结果] ...`），按任意 user 切会把当前问题和半截工具链一起切走。
 * currentTurnUserMessage 用对象引用定位当前轮起点；找不到时退回旧实现。
 */
export function trimOldestTurnBefore(
  messages: AdapterChatMessage[],
  currentTurnUserMessage?: AdapterChatMessage | null
): boolean {
  const currentIdx = currentTurnUserMessage ? messages.indexOf(currentTurnUserMessage) : -1
  if (currentIdx <= 0) {
    if (currentIdx === 0) return false
    return trimOldestConversationTurn(messages)
  }
  const firstUser = messages.findIndex(
    (m, i) => i < currentIdx && m.role === 'user'
  )
  if (firstUser < 0) return false
  // 找当前轮之前的下一个真实 user；找不到说明中间全是旧轮的 assistant/tool，
  // 直接整段切到当前用户消息之前。
  const nextUser = messages.findIndex(
    (m, i) => i > firstUser && i < currentIdx && m.role === 'user'
  )
  if (nextUser > firstUser) {
    messages.splice(firstUser, nextUser - firstUser)
  } else {
    messages.splice(firstUser, currentIdx - firstUser)
  }
  return true
}

export function estimateContextMessagesTokens(
  messages: AdapterChatMessage[],
  fixedTokens = 0
): number {
  let n = Math.max(0, fixedTokens)
  for (const m of messages) n += estimateAdapterMessageTokens(m)
  return n
}

function isTextProtocolToolResult(m: AdapterChatMessage): boolean {
  return (
    m.role === 'user' &&
    typeof m.content === 'string' &&
    m.content.startsWith('[工具结果]')
  )
}

function isToolResultMessage(m: AdapterChatMessage): boolean {
  return m.role === 'tool' || isTextProtocolToolResult(m)
}

function isAlreadyCleared(m: AdapterChatMessage): boolean {
  return (
    typeof m.content === 'string' &&
    (m.content.startsWith(TOOL_CLEARED_PREFIX) ||
      m.content.startsWith(TEXT_PROTOCOL_CLEARED_PREFIX))
  )
}

/** 清理旧工具结果正文，保留最近 keepRecent 条；返回清理条数与节省估算 token。 */
export function clearOldToolResults(
  messages: AdapterChatMessage[],
  keepRecent = CONTEXT_GOVERNOR_KEEP_RECENT_TOOL_CALLS,
  toolColdRefs?: Map<string, string>
): { cleared: number; savedTokens: number } {
  const indices: number[] = []
  for (let i = 0; i < messages.length; i++) {
    if (isToolResultMessage(messages[i]!)) indices.push(i)
  }
  const keep = Math.max(0, keepRecent)
  if (indices.length <= keep) return { cleared: 0, savedTokens: 0 }
  const toClear = indices.slice(0, indices.length - keep)
  let cleared = 0
  let savedTokens = 0
  for (const idx of toClear) {
    const m = messages[idx]!
    if (isAlreadyCleared(m)) continue
    const before = estimateAdapterMessageTokens(m)
    if (m.role === 'tool') {
      const name = m.name ?? 'tool'
      const coldRef = m.tool_call_id ? toolColdRefs?.get(m.tool_call_id) : undefined
      m.content = `${TOOL_CLEARED_PREFIX}：${name}${
        coldRef ? `；完整结果见 ${coldRef}` : '；如需可重新调用工具获取'
      }]\n（旧结果正文已省略以节省上下文）`
    } else {
      const firstLine = typeof m.content === 'string' ? m.content.split('\n')[0] ?? '' : ''
      const name = firstLine.replace(/^\[工具结果\]\s*/, '').trim() || 'tool'
      m.content = `${TEXT_PROTOCOL_CLEARED_PREFIX}：${name}]`
    }
    savedTokens += Math.max(0, before - estimateAdapterMessageTokens(m))
    cleared++
  }
  return { cleared, savedTokens }
}

/** 压缩非首条 system 消息（独立知识注入 / capabilityHint），保留首条主提示词不动。 */
export function compressSecondarySystemMessages(
  messages: AdapterChatMessage[]
): { compressed: number; savedTokens: number } {
  const firstSystem = messages.findIndex((m) => m.role === 'system')
  let compressed = 0
  let savedTokens = 0
  for (let i = 0; i < messages.length; i++) {
    if (i === firstSystem) continue
    const m = messages[i]!
    if (m.role !== 'system' || typeof m.content !== 'string') continue
    if (m.content.includes(COMPRESSED_SYSTEM_MARK)) continue
    // 压缩后必须严格短于原文：标记 12 字，原文 201–212 字时 keep=200 反而更长
    if (m.content.length <= 200 + COMPRESSED_SYSTEM_MARK.length) continue
    const before = estimateAdapterMessageTokens(m)
    const keep = Math.max(200, Math.floor(m.content.length * 0.5))
    m.content = `${m.content.slice(0, keep)}${COMPRESSED_SYSTEM_MARK}`
    savedTokens += Math.max(0, before - estimateAdapterMessageTokens(m))
    compressed++
  }
  return { compressed, savedTokens }
}

export interface ContextGovernorOptions {
  /** 声明的模型窗口；未声明时不做水位治理（沿用旧行为） */
  declaredWindow: number | null
  outputReserveTokens?: number
  /** 规划时固定开销（主提示词＋工具面＋额外注入）的估算 token */
  fixedTokens?: number
  thresholdRatio?: number
  keepRecentToolCalls?: number
  /** tool_call_id → 冷文件路径，用于清理旧工具结果时给模型留线索 */
  toolColdRefs?: Map<string, string>
  /** 当前轮用户消息对象引用；裁剪只发生在它之前 */
  currentTurnUserMessage?: AdapterChatMessage | null
  /** P1-1：真实 usage 校准系数（真实/估算）；缺省/1 与旧口径一致 */
  calibrationFactor?: number | null
}

export interface ContextGovernorResult {
  triggered: boolean
  tokensBefore: number
  tokensAfter: number
  usableInputTokens: number
  clearedToolResults: number
  trimmedTurns: number
  compressedSystems: number
  /** 治理后仍超过可用输入预算（只剩当前轮/固定开销太大时可能发生） */
  overBudget: boolean
}

/**
 * 每步 LLM 调用前的水位治理。只在超过阈值时成批处理一次；返回统计供日志/测试。
 * 原地修改 messages。
 */
export function governLiveContext(
  messages: AdapterChatMessage[],
  opts: ContextGovernorOptions
): ContextGovernorResult {
  const fixedTokens = Math.max(0, opts.fixedTokens ?? 0)
  const factor = normalizeCalibrationFactor(opts.calibrationFactor)
  const measure = (): number =>
    calibrateTokens(estimateContextMessagesTokens(messages, fixedTokens), factor)
  const tokensBefore = measure()
  const declaredWindow = opts.declaredWindow
  if (!declaredWindow) {
    return {
      triggered: false,
      tokensBefore,
      tokensAfter: tokensBefore,
      usableInputTokens: 0,
      clearedToolResults: 0,
      trimmedTurns: 0,
      compressedSystems: 0,
      overBudget: false
    }
  }
  const usableInputTokens = Math.max(
    0,
    declaredWindow - Math.max(0, opts.outputReserveTokens ?? 0)
  )
  const thresholdRatio = opts.thresholdRatio ?? CONTEXT_GOVERNOR_THRESHOLD_RATIO
  const threshold = Math.floor(usableInputTokens * thresholdRatio)
  let total = tokensBefore
  if (usableInputTokens > 0 && total <= threshold) {
    return {
      triggered: false,
      tokensBefore,
      tokensAfter: total,
      usableInputTokens,
      clearedToolResults: 0,
      trimmedTurns: 0,
      compressedSystems: 0,
      overBudget: false
    }
  }

  let clearedToolResults = 0
  let trimmedTurns = 0
  let compressedSystems = 0

  // ① 批量清理旧工具结果（保留最近 N 条）
  clearedToolResults += clearOldToolResults(
    messages,
    opts.keepRecentToolCalls ?? CONTEXT_GOVERNOR_KEEP_RECENT_TOOL_CALLS,
    opts.toolColdRefs
  ).cleared
  total = measure()

  // ② 仍超：从最早轮次开始裁，直到回到水位以下或只剩当前轮
  let guard = messages.length + 1
  while (total > threshold && guard-- > 0) {
    if (!trimOldestTurnBefore(messages, opts.currentTurnUserMessage)) break
    trimmedTurns++
    total = measure()
  }

  // ③ 仍超（当前轮工具步太多）：把旧工具结果清到只剩最近 1 条
  if (total > threshold) {
    clearedToolResults += clearOldToolResults(messages, 1, opts.toolColdRefs).cleared
    total = measure()
  }

  // ④ 仍超：压缩非首条 system（知识注入 / capabilityHint）
  if (total > threshold) {
    compressedSystems += compressSecondarySystemMessages(messages).compressed
    total = measure()
  }

  return {
    triggered: true,
    tokensBefore,
    tokensAfter: total,
    usableInputTokens,
    clearedToolResults,
    trimmedTurns,
    compressedSystems,
    overBudget: total > usableInputTokens
  }
}

/**
 * 服务端已报上下文超长时的紧急恢复：按更保守的水位（85%）执行一次治理；
 * 未声明窗口时退回旧策略——清旧工具结果 + 砍一轮旧历史。返回 changed 表示是否有可重试的变化。
 */
export function recoverFromContextOverflow(
  messages: AdapterChatMessage[],
  opts: ContextGovernorOptions & { thresholdRatio?: number }
): ContextGovernorResult & { changed: boolean } {
  if (opts.declaredWindow) {
    const res = governLiveContext(messages, {
      ...opts,
      thresholdRatio: opts.thresholdRatio ?? 0.85,
      keepRecentToolCalls: 1
    })
    const changed =
      res.clearedToolResults + res.trimmedTurns + res.compressedSystems > 0
    return { ...res, changed }
  }
  const fixedTokens = Math.max(0, opts.fixedTokens ?? 0)
  const before = estimateContextMessagesTokens(messages, fixedTokens)
  const cleared = clearOldToolResults(messages, 1, opts.toolColdRefs).cleared
  let trimmed = 0
  if (trimOldestTurnBefore(messages, opts.currentTurnUserMessage)) trimmed++
  const after = estimateContextMessagesTokens(messages, fixedTokens)
  return {
    triggered: true,
    tokensBefore: before,
    tokensAfter: after,
    usableInputTokens: 0,
    clearedToolResults: cleared,
    trimmedTurns: trimmed,
    compressedSystems: 0,
    overBudget: true,
    changed: cleared + trimmed > 0
  }
}
