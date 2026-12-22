// 记忆策略（纯函数，零依赖）：写入时的重复/冲突判定 + 注入侧的按相关度与时间衰减排序/去重
//
// 三条原则：
//  ① 宁可不合并，也不静默覆盖用户记忆：只有规范化后同义（编辑相似度 ≥ 0.85）或
//    否定极性翻转且高度相似（≥ 0.6）才覆盖旧条目，其余一律按新条目写入；
//  ② 时间衰减只影响注入排序与预算竞争（旧且无关的排到后面、被预算裁掉），不删数据库里的任何一行；
//  ③ 文本规范化只用于比较，不改写落库原文。
import type { UserMemoryRecord } from '../../shared/types'

/** 参与比较的记忆行最小形状（repo 记录与测试桩都满足） */
export interface MemoryLike {
  id: string
  content: string
  updatedAt: number
}

/** 近重复阈值：规范化编辑相似度 ≥ 0.85 视为同一句话的改写（只差虚词/标点） */
export const MEMORY_NEAR_DUPLICATE_THRESHOLD = 0.85
/** 冲突阈值：否定极性翻转且编辑相似度 ≥ 0.6 视为新旧矛盾（如「喜欢简洁回复」vs「不喜欢简洁回复」） */
export const MEMORY_CONFLICT_SIMILARITY = 0.6
/** 时间衰减半衰期（天）：90 天前的记忆时间权重减半，越旧越靠后 */
export const MEMORY_DECAY_HALF_LIFE_DAYS = 90
/** 排序打分权重：相关度为主（0.85），时间新鲜度为辅（0.15）——
 *  部分相关但较旧的记忆也要排在「新但完全无关」的记忆之前，新鲜度只做同相关度内的次序 */
export const MEMORY_RELEVANCE_WEIGHT = 0.85
export const MEMORY_RECENCY_WEIGHT = 0.15

/** 比较用的归一化上限：注入侧单条也只展示 200 字，更长的尾部不影响判定 */
const COMPARE_MAX_CHARS = 200
const DAY_MS = 24 * 60 * 60 * 1000

/** 否定标记：中文否定词 + 常见英文否定（不取裸「别」，避免「特别」这类误判） */
const NEGATION_RE = /不|没有|没|未|勿|禁止|避免|取消|停止|无需|never|\bnot\b|\bno\b|\bdon'?t\b|\bdoesn'?t\b|\bavoid\b/i

function toHalfWidth(s: string): string {
  return s
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
}

/** 比较用归一化：去首尾引号、「用户」前缀、全半角/大小写、空白与标点 */
export function normalizeMemoryText(text: string): string {
  return toHalfWidth(text)
    .toLowerCase()
    .replace(/^[\s「『"'“]+|[\s」』"'”]+$/g, '')
    .replace(/^用户/, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

function hasNegation(text: string): boolean {
  return NEGATION_RE.test(text)
}

function levenshtein(a: string, b: string): number {
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m
  let prev = new Array<number>(n + 1)
  let curr = new Array<number>(n + 1)
  for (let j = 0; j <= n; j++) prev[j] = j
  for (let i = 1; i <= m; i++) {
    curr[0] = i
    const ca = a.charCodeAt(i - 1)
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost)
    }
    const tmp = prev
    prev = curr
    curr = tmp
  }
  return prev[n]!
}

/** 两条记忆的编辑相似度（0~1，规范化后比较；1 = 同义） */
export function memorySimilarity(a: string, b: string): number {
  const na = normalizeMemoryText(a).slice(0, COMPARE_MAX_CHARS)
  const nb = normalizeMemoryText(b).slice(0, COMPARE_MAX_CHARS)
  if (!na || !nb) return 0
  if (na === nb) return 1
  const maxLen = Math.max(na.length, nb.length)
  // 长度差超过一半时相似度上限 < 0.5，低于任何判定阈值，直接判 0 省掉一次 DP
  if (Math.abs(na.length - nb.length) / maxLen > 0.5) return 0
  const dist = levenshtein(na, nb)
  return Math.max(0, 1 - dist / maxLen)
}

/** 注入审计最多暴露的冲突/近重复对数：记忆上限 1000 行，避免 O(n²) 结果本身再撑爆上下文 */
const MAX_CONFLICT_AUDIT = 200

export interface MemoryConflictFinding {
  leftId: string
  rightId: string
  /** 否定翻转＝真正口径冲突；近重复＝两行在说同一句话，注入侧应只保留一条 */
  kind: 'negation-flip' | 'near-duplicate'
  similarity: number
}

/**
 * 只读审计现有记忆里互相打架/重复的行，不改变任何写入判定。
 * 口径与 classifyMemoryWrite 一致：否定极性翻转且相似度 ≥ 0.6 才算冲突；
 * 「喜欢猫 / 喜欢狗」「住在北京 / 住在上海」这类同句式不同取值不误报。
 */
export function detectMemoryConflicts(rows: MemoryLike[]): MemoryConflictFinding[] {
  const findings: MemoryConflictFinding[] = []
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i]!
      const b = rows[j]!
      const similarity = memorySimilarity(a.content, b.content)
      if (similarity >= 1) continue
      const flip = hasNegation(a.content) !== hasNegation(b.content)
      if (flip && similarity >= MEMORY_CONFLICT_SIMILARITY) {
        findings.push({ leftId: a.id, rightId: b.id, kind: 'negation-flip', similarity })
      } else if (!flip && similarity >= MEMORY_NEAR_DUPLICATE_THRESHOLD) {
        findings.push({ leftId: a.id, rightId: b.id, kind: 'near-duplicate', similarity })
      }
    }
  }
  findings.sort(
    (a, b) =>
      b.similarity - a.similarity ||
      a.leftId.localeCompare(b.leftId) ||
      a.rightId.localeCompare(b.rightId)
  )
  return findings.slice(0, MAX_CONFLICT_AUDIT)
}

/** 召回审计：注入覆盖率 + 被预算裁掉但仍与本轮查询相关的条目（对齐 kb-eval 的 missingSources 口径） */
export interface MemoryRecallAudit {
  candidateCount: number
  injectedCount: number
  /** 注入条数 / 候选条数；空候选取 0，与 kb-eval 空卷零值一致 */
  coverageAtK: number
  injectedIds: string[]
  droppedIds: string[]
  missingSources: Array<{ id: string; relevance: number; updatedAt: number }>
}

export function auditMemoryRecall(
  rows: MemoryLike[],
  query: string,
  injectedIds: ReadonlySet<string> | string[]
): MemoryRecallAudit {
  const injected = injectedIds instanceof Set ? injectedIds : new Set(injectedIds)
  const used = rows.filter((r) => injected.has(r.id))
  const dropped = rows.filter((r) => !injected.has(r.id))
  const q = query.trim()
  return {
    candidateCount: rows.length,
    injectedCount: used.length,
    coverageAtK: rows.length === 0 ? 0 : used.length / rows.length,
    injectedIds: used.map((r) => r.id),
    droppedIds: dropped.map((r) => r.id),
    missingSources: q
      ? dropped.flatMap((r) => {
          const relevance = memoryRelevance(query, r.content)
          return relevance > 0 ? [{ id: r.id, relevance, updatedAt: r.updatedAt }] : []
        })
      : []
  }
}

export type MemoryWriteDecision =
  | { kind: 'duplicate'; target: MemoryLike }
  | { kind: 'update'; target: MemoryLike; similarity: number }
  | { kind: 'conflict'; target: MemoryLike; similarity: number }
  | { kind: 'new' }

/** 写入判定：完全相同/同义 → 重复；否定翻转且相似 → 冲突；近似改写 → 更新；否则新增 */
export function classifyMemoryWrite(existing: MemoryLike[], candidate: string): MemoryWriteDecision {
  const trimmed = candidate.trim()
  const exact = existing.find((m) => m.content === trimmed)
  if (exact) return { kind: 'duplicate', target: exact }

  const candidateNeg = hasNegation(trimmed)
  let bestUpdate: { target: MemoryLike; similarity: number } | null = null
  let bestConflict: { target: MemoryLike; similarity: number } | null = null

  for (const m of existing) {
    const similarity = memorySimilarity(m.content, trimmed)
    if (similarity >= 1) return { kind: 'duplicate', target: m }
    const conflict = hasNegation(m.content) !== candidateNeg
    if (conflict && similarity >= MEMORY_CONFLICT_SIMILARITY) {
      if (
        !bestConflict ||
        similarity > bestConflict.similarity ||
        (similarity === bestConflict.similarity && m.updatedAt > bestConflict.target.updatedAt)
      ) {
        bestConflict = { target: m, similarity }
      }
    } else if (!conflict && similarity >= MEMORY_NEAR_DUPLICATE_THRESHOLD) {
      if (
        !bestUpdate ||
        similarity > bestUpdate.similarity ||
        (similarity === bestUpdate.similarity && m.updatedAt > bestUpdate.target.updatedAt)
      ) {
        bestUpdate = { target: m, similarity }
      }
    }
  }

  if (bestConflict) return { kind: 'conflict', ...bestConflict }
  if (bestUpdate) return { kind: 'update', ...bestUpdate }
  return { kind: 'new' }
}

/** 注入侧去重：同义/近重复只保留先出现的一条（repo 按 updated_at DESC，即最新一条） */
export function dedupeMemories<T extends MemoryLike>(rows: T[]): T[] {
  const kept: T[] = []
  for (const row of rows) {
    const duplicate = kept.some(
      (k) => memorySimilarity(k.content, row.content) >= MEMORY_NEAR_DUPLICATE_THRESHOLD
    )
    if (!duplicate) kept.push(row)
  }
  return kept
}

/** 查询的字符二元组（CJK 与英文同样适用；去重后作为相关度分母） */
function queryBigrams(query: string): string[] {
  const nq = normalizeMemoryText(query)
  if (!nq) return []
  if (nq.length === 1) return [nq]
  const grams: string[] = []
  for (let i = 0; i + 2 <= nq.length; i++) grams.push(nq.slice(i, i + 2))
  return Array.from(new Set(grams))
}

/** 记忆与本轮查询的词面相关度（0~1）：查询二元组在记忆文本中的覆盖率 */
export function memoryRelevance(query: string, content: string): number {
  const grams = queryBigrams(query)
  if (grams.length === 0) return 0
  const nc = normalizeMemoryText(content)
  if (!nc) return 0
  let hit = 0
  for (const g of grams) {
    if (nc.includes(g)) hit++
  }
  return hit / grams.length
}

/** 时间权重（0~1）：按 updatedAt 指数衰减，半衰期 90 天；未来时间按 0 天算 */
export function memoryRecency(updatedAt: number, now: number): number {
  const ageDays = Math.max(0, (now - updatedAt) / DAY_MS)
  return 0.5 ** (ageDays / MEMORY_DECAY_HALF_LIFE_DAYS)
}

/**
 * 注入排序：相关度（0.85）+ 时间新鲜度（0.15）。
 * 旧且无关的排到后面，在条数/总字数预算竞争时自然被裁（该忘的忘）；返回全部行，不做物理删除。
 */
export function rankMemories<T extends MemoryLike>(rows: T[], query: string, now: number): T[] {
  const indexed = rows.map((row, index) => ({
    row,
    index,
    score:
      memoryRelevance(query, row.content) * MEMORY_RELEVANCE_WEIGHT +
      memoryRecency(row.updatedAt, now) * MEMORY_RECENCY_WEIGHT
  }))
  indexed.sort((a, b) => b.score - a.score || b.row.updatedAt - a.row.updatedAt || a.index - b.index)
  return indexed.map((x) => x.row)
}

/** 记录形状约束（编译期自证：UserMemoryRecord 满足 MemoryLike） */
export type _MemoryRecordLikeCheck = UserMemoryRecord extends MemoryLike ? true : never
