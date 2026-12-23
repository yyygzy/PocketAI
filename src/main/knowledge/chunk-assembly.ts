// 检索结果的粒度自适应装配（路线③ 阶段2）
//
// 分块是为了索引；注入上下文时，被切开的一句话/一段话如果恰好跨块命中，
// 拆成两条既浪费 topN 名额，也让模型看到半句话。本模块在 topN 选定之后、返回之前做两件事：
//  1. 同一库内同内容重复块只留最高分的一条（重复上传/重叠切分产生的副本；不同库互不影响）；
//  2. 同文档相邻分块（seq 相差 1）且首尾有重叠文本时合并，并去掉重叠部分；
//     合并后正文不超过上限才合并（否则保留两条，避免一条吞掉整个上下文预算）。
// 输出顺序保持「排名靠前的位置优先」，保证 buildContext 的编号与 sources 一一对应。
import type { RetrievedChunk } from '../../shared/types'

/** 合并后正文的字符上限：默认块长 800，两块合并 1600 以内，超过就不合并 */
export const ASSEMBLE_MERGE_MAX_CHARS = 1600
/** 判定首尾重叠的最少字符数：太短的重叠（如单个标点/单字）不算真正的分块重叠 */
export const ASSEMBLE_MIN_OVERLAP_CHARS = 10
/** 合并时允许在下一块开头多长的前缀里找重叠（Markdown 分块会给每块重复加标题链前缀） */
const ASSEMBLE_OVERLAP_SEARCH_WINDOW = 200
/** 查找重叠时最多比较的字符数（默认块长 800，留足余量） */
const ASSEMBLE_MAX_OVERLAP_CHARS = 1000

function normalizeContent(content: string): string {
  return content.replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * 找 prev 尾部与 next 头部重叠的文本：
 * - 返回 overlap（prev 尾部重复长度）与 nextStart（next 中跳过重叠后的起点）；
 * - next 开头可能带标题链等前缀，所以在开头窗口内查找 prev 后缀出现的位置；
 * - 找不到 ≥ ASSEMBLE_MIN_OVERLAP_CHARS 的重叠返回 null。
 */
function findOverlap(prev: string, next: string): { overlap: number; nextStart: number } | null {
  const maxOverlap = Math.min(prev.length, next.length, ASSEMBLE_MAX_OVERLAP_CHARS)
  const window = Math.min(next.length, ASSEMBLE_OVERLAP_SEARCH_WINDOW)
  for (let k = maxOverlap; k >= ASSEMBLE_MIN_OVERLAP_CHARS; k--) {
    const suffix = prev.slice(-k)
    const idx = next.indexOf(suffix)
    if (idx >= 0 && idx <= window) return { overlap: k, nextStart: idx + k }
  }
  return null
}

function unionSources(
  a?: RetrievedChunk['sources'],
  b?: RetrievedChunk['sources']
): RetrievedChunk['sources'] {
  if (!a && !b) return undefined
  const set = new Set<NonNullable<RetrievedChunk['sources']>[number]>()
  for (const s of a ?? []) set.add(s)
  for (const s of b ?? []) set.add(s)
  return Array.from(set)
}

function maxDefined(a?: number, b?: number): number | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return Math.max(a, b)
}

/** 装配过程中的条目：记录已合并分块覆盖的 seq 区间，用于支持 3 块以上链式合并 */
type AssemblyEntry = { chunk: RetrievedChunk; seqMin: number; seqMax: number }

/** 尝试合并两条装配条目；不满足「同库同文档、seq 区间相邻、首尾有重叠、合并后不超上限」返回 null */
function tryMerge(a: AssemblyEntry, b: AssemblyEntry): AssemblyEntry | null {
  const ac = a.chunk
  const bc = b.chunk
  if (ac.docId !== bc.docId || ac.kbId !== bc.kbId) return null
  const adjacent = a.seqMax + 1 === b.seqMin || b.seqMax + 1 === a.seqMin
  if (!adjacent) return null
  const first = a.seqMin < b.seqMin ? a : b
  const second = first === a ? b : a
  const match = findOverlap(first.chunk.content, second.chunk.content)
  if (!match) return null
  const content = first.chunk.content + second.chunk.content.slice(match.nextStart)
  if (content.length > ASSEMBLE_MERGE_MAX_CHARS) return null
  // 位置沿用排名靠前的 a（保持输出槽位），chunkId/seq 取靠前分块
  const seqMin = Math.min(a.seqMin, b.seqMin)
  const seqMax = Math.max(a.seqMax, b.seqMax)
  const merged: RetrievedChunk = {
    ...ac,
    chunkId: first.chunk.chunkId,
    seq: first.chunk.seq,
    content,
    score: Math.max(ac.score, bc.score)
  }
  // 合并块覆盖 seqMin..seqMax：显式带上区间上界，供评测按分块 seq 命中时识别
  if (seqMax > seqMin) merged.seqEnd = seqMax
  else delete merged.seqEnd
  const sources = unionSources(ac.sources, bc.sources)
  if (sources) merged.sources = sources
  else delete merged.sources
  const similarity = maxDefined(ac.similarity, bc.similarity)
  if (similarity !== undefined) merged.similarity = similarity
  else delete merged.similarity
  return {
    chunk: merged,
    seqMin,
    seqMax
  }
}

/** 装配统计（诊断回填用）：deduped = 去掉的同内容重复条数，merged = 相邻块合并次数 */
export interface AssembleStats {
  deduped: number
  merged: number
}

/**
 * 对最终选中的 chunks 做粒度自适应装配：
 * - 同库同内容（忽略空白/大小写）重复块只留分数最高的一条，槽位沿用先出现的；
 * - 相邻同文档重叠分块合并（位置沿用排名靠前的那条），可链式合并直到触达长度上限。
 * 无变化时尽量返回原数组（不额外分配）。
 */
export function assembleChunks(chunks: RetrievedChunk[], stats?: AssembleStats): RetrievedChunk[] {
  if (chunks.length <= 1) return chunks

  // 1. 同库同内容去重：保留分数最高的一条（跨库不合并：不同库各自独立，别的库的资料不能被滤掉）
  const deduped: RetrievedChunk[] = []
  const byContent = new Map<string, number>()
  for (const c of chunks) {
    const normalized = normalizeContent(c.content)
    if (!normalized) {
      deduped.push(c)
      continue
    }
    const key = `${c.kbId}\u0000${normalized}`
    const existingIdx = byContent.get(key)
    if (existingIdx === undefined) {
      byContent.set(key, deduped.length)
      deduped.push(c)
      continue
    }
    if (stats) stats.deduped += 1
    const existing = deduped[existingIdx]!
    if (c.score > existing.score) deduped[existingIdx] = c
  }

  // 2. 相邻同文档重叠分块合并（反复扫描直到没有可合并对，支持 3 块以上链式合并）
  let entries: AssemblyEntry[] = deduped.map((c) => ({ chunk: c, seqMin: c.seq, seqMax: c.seq }))
  let mergedAny = true
  while (mergedAny) {
    mergedAny = false
    outer: for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const merged = tryMerge(entries[i]!, entries[j]!)
        if (!merged) continue
        if (stats) stats.merged += 1
        const next = entries.slice()
        next[i] = merged
        next.splice(j, 1)
        entries = next
        mergedAny = true
        break outer
      }
    }
  }
  const result = entries.map((e) => e.chunk)
  return result.length === chunks.length && result.every((c, i) => c === chunks[i])
    ? chunks
    : result
}
