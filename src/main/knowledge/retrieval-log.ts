// 检索日志的摘要/脱敏与写入入口（Iter-70 推迟项闭环）
//
// 写库前统一在这里做三件事：
//  1. 查询只留指纹（sha256 前 12 位）+ 字符数，原文不落库也不进 IPC；
//  2. 降级原因/错误摘要先打码密钥、再把本机绝对路径替换成 <path>，最后截断；
//  3. 写库失败只记 debug perf，不影响本次检索结果。
import { createHash } from 'node:crypto'
import { redactStrings } from '../mcp/call-summary'
import { logPerfDebug } from '../steward/perf-probe'
import { errMsg } from '../error'
import type { RetrievalDegradation, RetrievalLogEvent, RetrievalLogSource } from '../../shared/types'

/** 单条降级原因写入前的长度上限 */
export const RETRIEVAL_LOG_REASON_MAX_CHARS = 160
/** 单次检索最多落库几条降级摘要 */
export const RETRIEVAL_LOG_MAX_DEGRADATIONS = 8
/** 错误摘要写入前的长度上限 */
export const RETRIEVAL_LOG_ERROR_MAX_CHARS = 300

/** 查询指纹：sha256(query) 前 12 位 hex，可对账「同查询/不同查询」但不可反推原文 */
export function queryDigest(query: string): string {
  return createHash('sha256').update(query, 'utf8').digest('hex').slice(0, 12)
}

/** 绝对路径脱敏：错误/降级文本里可能带用户磁盘路径（Iter-79 隐私口径：路径不出本机日志原文） */
function scrubPaths(text: string): string {
  return text
    .replace(/[A-Za-z]:\\[^\s"'`<>|]+/g, '<path>')
    .replace(/\/(?:Users|home|root|var|tmp|opt|mnt)\/[^\s"'`<>|]+/g, '<path>')
}

function clipRedacted(text: string, max: number): string {
  const cleaned = scrubPaths(redactStrings(text)).replace(/\s+/g, ' ').trim()
  if (cleaned.length <= max) return cleaned
  let end = Math.max(0, max - 1)
  // 截断点落在代理对中间时退一位，不把半个 emoji 写进库（孤立代理项）
  if (end > 0) {
    const code = cleaned.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return `${cleaned.slice(0, end)}…`
}

/** 降级摘要：先截条数，再逐条脱敏截断（顺序固定，避免先截断把半截密钥留下） */
export function summarizeRetrievalDegradations(list: RetrievalDegradation[]): RetrievalDegradation[] {
  return list.slice(0, RETRIEVAL_LOG_MAX_DEGRADATIONS).map((d) => ({
    stage: d.stage,
    ...(d.kbId ? { kbId: d.kbId } : {}),
    reason: clipRedacted(d.reason, RETRIEVAL_LOG_REASON_MAX_CHARS)
  }))
}

/** 错误摘要脱敏截断；空串按无错误处理 */
export function sanitizeRetrievalError(error: string | null): string | null {
  if (!error) return null
  const out = clipRedacted(error, RETRIEVAL_LOG_ERROR_MAX_CHARS)
  return out || null
}

export interface RecordRetrievalLogInput {
  source: RetrievalLogSource
  kbIds: string[]
  query: string
  ok: boolean
  durationMs: number
  chunkCount: number
  topScore: number | null
  degradations: RetrievalDegradation[]
  error: string | null
}

/** 落库 sink：由主进程注册时接上（rag 不静态依赖 database/portable，纯检索单测不会被拖挂） */
export type RetrievalLogSink = (evt: RetrievalLogEvent) => void
let sink: RetrievalLogSink | null = null

export function setRetrievalLogSink(fn: RetrievalLogSink | null): void {
  sink = fn
}

/** 组装落库摘要：查询只留指纹+字符数，降级/错误先脱敏截断 */
export function buildRetrievalLogEvent(input: RecordRetrievalLogInput): RetrievalLogEvent {
  return {
    source: input.source,
    kbIds: [...input.kbIds],
    queryDigest: queryDigest(input.query),
    queryChars: input.query.length,
    ok: input.ok,
    durationMs: input.durationMs,
    chunkCount: input.chunkCount,
    topScore: input.topScore,
    degradedCount: input.degradations.length,
    degradations: summarizeRetrievalDegradations(input.degradations),
    error: sanitizeRetrievalError(input.error)
  }
}

/** 组装摘要并交给已注册 sink；任何异常都在这里吞掉并记一条 debug perf */
export function recordRetrievalLog(input: RecordRetrievalLogInput): void {
  try {
    const evt = buildRetrievalLogEvent(input)
    if (!sink) {
      logPerfDebug('kb.retrievalLog', 0, 'sink not registered')
      return
    }
    sink(evt)
  } catch (e) {
    // 检索日志是旁路：写库失败（库未打开/锁/磁盘满）绝不能把检索结果打挂
    logPerfDebug('kb.retrievalLog', 0, `record failed: ${errMsg(e, '未知错误')}`)
  }
}
