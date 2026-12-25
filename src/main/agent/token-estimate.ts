// token 估算口径（项目统一，历史截断预算与静态开销探针都用它）。
//
// 从 engine.ts 拆出（U-07 第一步）：静态开销探针（tests/agent-static-token-probe.test.ts）
// 需要和引擎的历史窗口预算（planHistoryWindow 的 staticTokens）用**同一把尺子**，
// 而 engine 的 import 链太重。2026-12-04 按真机对照把中文系数从 1.0 收到 0.7
// （原口径对中文为主上下文高估约 43%：同一段 5364 → 真分词 3742），避免 8k 本地窗口
// 的历史/摘要预算系统性偏紧。其他字符仍按 ≈ 4 字符/token。
import type { AdapterChatMessage } from '../providers/types'

export const CJK_CHAR_RE = /[\u3000-\u9fff\uf900-\ufaff\uac00-\ud7af\uff00-\uffef]/
/** 中文为主的上下文：实测约 0.7 token/字（原 1.0 高估 43%）。 */
export const CJK_TOKEN_RATIO = 0.7

/** 估算文本 token 数：CJK ≈ 0.7 token/字，其他 ≈ 4 字符/token（向上取整）。 */
export function estimateTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (const ch of text) {
    if (CJK_CHAR_RE.test(ch)) cjk++
    else other++
  }
  return Math.ceil(cjk * CJK_TOKEN_RATIO) + Math.ceil(other / 4)
}

// ─── P1-1：真实 usage 校准（纯数学部分，持久化在 token-calibration.ts）──────────
// estimateTokens 是一把固定尺子，但各家分词器、chat template、工具 schema 序列化开销
// 各不相同。这里按 provider::model 维护 factor = 真实 prompt tokens / 估算 prompt tokens：
//   - 样本太小时不记（避免固定开销噪声带偏系数）；
//   - EWMA 平滑，抗单次异常（例如一次超长工具结果把比例拉歪）；
//   - 系数夹在 [0.5, 2.0]，冷启动/无样本为 1（与旧口径逐字一致）。
export const TOKEN_CALIBRATION_MIN_SAMPLE_TOKENS = 256
export const TOKEN_CALIBRATION_ALPHA = 0.3
export const TOKEN_CALIBRATION_MIN_FACTOR = 0.5
export const TOKEN_CALIBRATION_MAX_FACTOR = 2

export interface TokenCalibrationEntry {
  factor: number
  samples: number
  updatedAt: number
}

function roundCalibration(n: number): number {
  return Math.round(n * 10000) / 10000
}

function clampCalibrationFactor(n: number): number {
  return Math.min(TOKEN_CALIBRATION_MAX_FACTOR, Math.max(TOKEN_CALIBRATION_MIN_FACTOR, n))
}

/** 无效/缺省系数回落到 1；合法系数夹到 [0.5, 2.0]。 */
export function normalizeCalibrationFactor(factor: number | null | undefined): number {
  if (typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 0) return 1
  return clampCalibrationFactor(factor)
}

/** 把估算 token 按校准系数换算成「更接近真实计数」的值；缺省/1 时原样返回。 */
export function calibrateTokens(estimatedTokens: number, factor?: number | null): number {
  const n =
    typeof estimatedTokens === 'number' && Number.isFinite(estimatedTokens)
      ? Math.max(0, estimatedTokens)
      : 0
  if (typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 0) return Math.round(n)
  const f = normalizeCalibrationFactor(factor)
  if (f === 1) return Math.round(n)
  return Math.ceil(n * f)
}

/** 记一次样本后的新系数；估算量太小或真实计数无效时返回 null（不更新）。 */
export function nextTokenCalibration(
  prev: TokenCalibrationEntry | undefined,
  estimatedTokens: number,
  actualPromptTokens: number,
  now = Date.now()
): TokenCalibrationEntry | null {
  if (!Number.isFinite(estimatedTokens) || estimatedTokens < TOKEN_CALIBRATION_MIN_SAMPLE_TOKENS) {
    return null
  }
  if (!Number.isFinite(actualPromptTokens) || actualPromptTokens <= 0) return null
  const ratio = clampCalibrationFactor(actualPromptTokens / estimatedTokens)
  const hasPrev = !!prev && prev.samples > 0 && Number.isFinite(prev.factor) && prev.factor > 0
  const base = hasPrev ? normalizeCalibrationFactor(prev!.factor) : ratio
  const factor = hasPrev ? clampCalibrationFactor(base + (ratio - base) * TOKEN_CALIBRATION_ALPHA) : ratio
  return {
    factor: roundCalibration(factor),
    samples: hasPrev ? Math.floor(prev!.samples) + 1 : 1,
    updatedAt: now
  }
}

/** 知识上下文默认字符上限（路线③ 阶段3）；声明窗口时用 resolveKnowledgeContextMaxChars 动态收紧 */
export const KNOWLEDGE_CONTEXT_MAX_CHARS = 6000
/** 声明窗口时知识上下文最多占可用窗口的比例；小窗口不再硬塞 6000 字 */
export const KNOWLEDGE_CONTEXT_BUDGET_RATIO = 0.12
export const KNOWLEDGE_CONTEXT_MIN_CHARS = 400

/**
 * 知识上下文字符预算（P0-1）：未声明窗口沿用 6000 字；声明窗口时按可用窗口（扣输出预留）
 * 的 12% token 预算、再按 CJK 保守换算（0.7 token/字）折成字符，并夹在 [400, 6000]。
 * 例：8k 窗口/输出预留 4096 ⇒ 约 668 字；32k ⇒ 约 4800 字；≥40k 回到 6000 字。
 */
export function resolveKnowledgeContextMaxChars(
  declaredTokens: number | null,
  outputReserveTokens = 0
): number {
  if (!declaredTokens) return KNOWLEDGE_CONTEXT_MAX_CHARS
  const usable = Math.max(0, declaredTokens - Math.max(0, outputReserveTokens))
  const tokenBudget = Math.floor(usable * KNOWLEDGE_CONTEXT_BUDGET_RATIO)
  const chars = Math.floor(tokenBudget / CJK_TOKEN_RATIO)
  return Math.max(
    KNOWLEDGE_CONTEXT_MIN_CHARS,
    Math.min(KNOWLEDGE_CONTEXT_MAX_CHARS, chars)
  )
}

/** 一张图进上下文按固定额度算；base64 原文不能喂给 estimateTokens，否则会把窗口撑爆。 */
export const IMAGE_ROUTE_TOKEN_ESTIMATE = 1024

/** 文本附件在上下文里最多占可用窗口的比例（P0-1：附件也纳入预算，不能无限撑爆） */
export const TEXT_ATTACHMENT_BUDGET_RATIO = 0.15
export const TEXT_ATTACHMENT_MIN_CHARS = 400
export const TEXT_ATTACHMENT_MAX_CHARS = 20_000

/**
 * 按声明窗口给本轮文本附件留多少字符。未声明窗口返回 undefined（沿用旧行为，不截断）；
 * 声明窗口时按 CJK 保守换算（0.7 token/字），并限制在 [400, 20000] 字符内。
 */
export function resolveTextAttachmentMaxChars(
  declaredTokens: number | null,
  outputReserveTokens = 0
): number | undefined {
  if (!declaredTokens) return undefined
  const usable = Math.max(0, declaredTokens - Math.max(0, outputReserveTokens))
  const tokenBudget = Math.floor(usable * TEXT_ATTACHMENT_BUDGET_RATIO)
  const chars = Math.floor(tokenBudget / CJK_TOKEN_RATIO)
  return Math.max(TEXT_ATTACHMENT_MIN_CHARS, Math.min(TEXT_ATTACHMENT_MAX_CHARS, chars))
}

/** 一条要发出去的消息估多少 token：文本按 estimateTokens，图片按固定额度，工具调用按参数串。 */
export function estimateAdapterMessageTokens(m: AdapterChatMessage): number {
  let n = 0
  if (typeof m.content === 'string') n += estimateTokens(m.content)
  else if (Array.isArray(m.content)) {
    for (const part of m.content) {
      if (part.type === 'text') n += estimateTokens(part.text ?? '')
      else n += IMAGE_ROUTE_TOKEN_ESTIMATE
    }
  }
  for (const tc of m.tool_calls ?? []) {
    n += estimateTokens(`${tc.function?.name ?? ''}${tc.function?.arguments ?? ''}`)
  }
  return n
}

/** 路由估算只认这几个字段，避免把 ChatAttachment / MessageRecord 全类型拖进来。 */
export interface RouteAttachmentLike {
  type?: string
  mimeType?: string
  name?: string
  data?: string
}

export interface RouteHistoryLike {
  role?: string
  content?: string
  attachments?: RouteAttachmentLike[]
}

export interface RouteTokenEstimateInput {
  /** 本轮用户输入；单独计一次，history 里若含同一条会被自动跳过 */
  userInput: string
  /** Already-in-conversation history（不含本轮，调用方保证） */
  history?: Array<string | RouteHistoryLike>
  /** 本轮附件：文本按正文，图片按固定额度，kb 引用不计正文 */
  attachments?: RouteAttachmentLike[]
  /** 已渲染的 system prompt（含知识库/技能等注入） */
  systemPrompt?: string
  /** 本轮随请求下发的工具 schema；传数组时按 JSON wire 口径估 */
  toolSchemas?: unknown[] | string
  /** P1-1：该目标模型按真实 usage 校准出的系数；缺省/1 时与旧口径一致 */
  calibrationFactor?: number | null
}

function estimateRouteAttachment(a: RouteAttachmentLike): number {
  if (a.type === 'image' || (a.mimeType ?? '').startsWith('image/')) {
    return IMAGE_ROUTE_TOKEN_ESTIMATE
  }
  if (a.type === 'kb') return 0
  return estimateTokens(a.data ?? '') + estimateTokens(a.name ?? '')
}

/**
 * 模型路由专用的全量上下文估算：历史 + 附件 + 系统提示词 + 工具面 + 本轮输入。
 *
 * 与 estimateTokens 的分工：后者是「一段文本多少 token」的尺子；这里回答的是
 * 「这一轮真正要塞进窗口的东西有多少」。宁可略高（保守转云端）也不能只看用户一句话——
 * 否则 8k 本地模型会在带着长历史/大 schema 时被误判为装得下。
 */
export function estimateRouteTokens(input: RouteTokenEstimateInput): number {
  const userInput = input.userInput ?? ''
  let total = estimateTokens(userInput)
  const history = input.history ?? []
  // 重生成/改参重跑会把本轮 user 消息带在 history 里；只跳过那一条，别把同一句算两遍。
  let currentIndex = -1
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]!
    const content = typeof m === 'string' ? m : m.content
    if (content === userInput && (typeof m === 'string' || !m.role || m.role === 'user')) {
      currentIndex = i
      break
    }
  }
  for (let i = 0; i < history.length; i++) {
    const m = history[i]!
    if (typeof m === 'string') {
      total += estimateTokens(i === currentIndex ? '' : m)
      continue
    }
    total += estimateTokens(i === currentIndex ? '' : (m.content ?? ''))
    // V4-Iter-597：命中的本轮消息整条跳过（附件也算过一遍了），否则重生成/改参重跑时
    // 同一条消息的附件会在 history 与 input.attachments 里各算一次
    if (i !== currentIndex) {
      for (const a of m.attachments ?? []) total += estimateRouteAttachment(a)
    }
  }
  for (const a of input.attachments ?? []) total += estimateRouteAttachment(a)
  total += estimateTokens(input.systemPrompt ?? '')
  const tools = input.toolSchemas
  if (Array.isArray(tools)) {
    if (tools.length > 0) total += estimateTokens(JSON.stringify(tools))
  } else if (tools) {
    total += estimateTokens(tools)
  }
  return calibrateTokens(total, input.calibrationFactor)
}
