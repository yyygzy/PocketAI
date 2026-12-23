// 记忆策略（纯函数，零依赖）：写入时的重复/冲突判定 + 注入侧的按相关度与时间衰减排序/去重
//
// 三条原则：
//  ① 宁可不合并，也不静默覆盖用户记忆：只有规范化后同义（编辑相似度 ≥ 0.85）或
//    否定极性翻转且高度相似（≥ 0.6）才覆盖旧条目，其余一律按新条目写入；
//  ② 时间衰减只影响注入排序与预算竞争（旧且无关的排到后面、被预算裁掉），不删数据库里的任何一行；
//  ③ 文本规范化只用于比较，不改写落库原文。
import type { MemoryConflictFinding, MemoryRecallAudit, UserMemoryRecord } from '../../shared/types'

export type { MemoryConflictFinding, MemoryRecallAudit }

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

/** 粗粒度字符直方图桶数：只用于 DP 前的快速剪枝（同桶异字被视作相同 ⇒ L1 只会偏小 ⇒ 下界偏松、绝不误杀） */
const HIST_BUCKETS = 64

interface PreparedMemoryText {
  norm: string
  hist: Uint16Array
  /** 双字（bigram）多重集：key = c1 * 65536 + c2，比单字直方图更能剪掉「字频相近但顺序乱」的配对 */
  bigrams: Map<number, number>
  bigramCount: number
}

/** 每条记忆只归一化/建直方图/双字表一次（去重与冲突审计是 O(n²) 配对，不能每对重算） */
function prepareMemoryText(text: string): PreparedMemoryText {
  const norm = normalizeMemoryText(text).slice(0, COMPARE_MAX_CHARS)
  const hist = new Uint16Array(HIST_BUCKETS)
  for (let i = 0; i < norm.length; i++) hist[norm.charCodeAt(i) & (HIST_BUCKETS - 1)]!++
  const bigrams = new Map<number, number>()
  for (let i = 0; i + 1 < norm.length; i++) {
    const key = norm.charCodeAt(i) * 65536 + norm.charCodeAt(i + 1)
    bigrams.set(key, (bigrams.get(key) ?? 0) + 1)
  }
  return { norm, hist, bigrams, bigramCount: Math.max(0, norm.length - 1) }
}

/**
 * 编辑距离下界（只用于剪枝，绝不误杀）：
 * - |lenA-lenB|：每次编辑最多改长度 1
 * - L1(单字直方图差)/2：单次编辑最多让直方图 L1 变化 2
 * - L1(双字多重集差)/4：单次编辑最多影响 4 个 bigram 的 L1 差
 */
function editDistanceLowerBound(a: PreparedMemoryText, b: PreparedMemoryText): number {
  let l1 = 0
  for (let k = 0; k < HIST_BUCKETS; k++) {
    const d = a.hist[k]! - b.hist[k]!
    if (d !== 0) l1 += d > 0 ? d : -d
  }
  const [small, big] = a.bigrams.size <= b.bigrams.size ? [a, b] : [b, a]
  let overlap = 0
  for (const [g, c] of small.bigrams) {
    const o = big.bigrams.get(g)
    if (o !== undefined) overlap += c < o ? c : o
  }
  const bigramL1 = a.bigramCount + b.bigramCount - 2 * overlap
  return Math.max(Math.abs(a.norm.length - b.norm.length), l1 / 2, bigramL1 / 4)
}

/** 相似度上界（≤ 真实相似度）：上界都够不到阈值就不必跑 Levenshtein DP */
function similarityUpperBound(a: PreparedMemoryText, b: PreparedMemoryText): number {
  const maxLen = Math.max(a.norm.length, b.norm.length)
  if (maxLen === 0) return 0
  return 1 - editDistanceLowerBound(a, b) / maxLen
}

/** 带上限的编辑距离（带形 DP，只算 |i-j| ≤ maxDist 的格子）；超过 maxDist 返回 maxDist+1 */
function boundedLevenshtein(a: string, b: string, maxDist: number): number {
  const m = a.length
  const n = b.length
  if (Math.abs(m - n) > maxDist) return maxDist + 1
  if (m === 0) return n
  if (n === 0) return m
  const INF = maxDist + 1
  let prev = new Array<number>(n + 1).fill(INF)
  let curr = new Array<number>(n + 1).fill(INF)
  for (let j = 0; j <= Math.min(n, maxDist); j++) prev[j] = j
  for (let i = 1; i <= m; i++) {
    const jLo = Math.max(1, i - maxDist)
    const jHi = Math.min(n, i + maxDist)
    curr[0] = i <= maxDist ? i : INF
    if (jLo > 1) curr[jLo - 1] = INF
    const ca = a.charCodeAt(i - 1)
    for (let j = jLo; j <= jHi; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1
      const del = prev[j]! + 1
      const ins = curr[j - 1]! + 1
      const sub = prev[j - 1]! + cost
      const v = del < ins ? del : ins
      curr[j] = sub < v ? sub : v
    }
    if (jHi < n) curr[jHi + 1] = INF
    const tmp = prev
    prev = curr
    curr = tmp
  }
  return prev[n]!
}

function similarityOfPrepared(a: PreparedMemoryText, b: PreparedMemoryText): number {
  const na = a.norm
  const nb = b.norm
  if (!na || !nb) return 0
  if (na === nb) return 1
  const maxLen = Math.max(na.length, nb.length)
  // 长度差超过一半时相似度上限 < 0.5，低于任何判定阈值，直接判 0 省掉一次 DP
  if (Math.abs(na.length - nb.length) / maxLen > 0.5) return 0
  const dist = levenshtein(na, nb)
  return Math.max(0, 1 - dist / maxLen)
}

/**
 * 达到阈值时返回精确相似度，否则返回 0：用带形 DP 只算「可能达标」的格子，
 * 并先用多重集下界剪掉明显不达标的配对（O(n²) 审计在 1000 行规模下的主要加速点）。
 */
function similarityIfAtLeast(a: PreparedMemoryText, b: PreparedMemoryText, threshold: number): number {
  const na = a.norm
  const nb = b.norm
  if (!na || !nb) return 0
  if (na === nb) return 1
  if (similarityUpperBound(a, b) < threshold) return 0
  const maxLen = Math.max(na.length, nb.length)
  // 相似度 ≥ threshold ⇔ dist ≤ (1-threshold)*maxLen；+1e-9 抵消 0.4*10 这类浮点误差
  const maxDist = Math.floor((1 - threshold) * maxLen + 1e-9)
  const dist = boundedLevenshtein(na, nb, maxDist)
  if (dist > maxDist) return 0
  return Math.max(0, 1 - dist / maxLen)
}

/** 两条记忆的编辑相似度（0~1，规范化后比较；1 = 同义） */
export function memorySimilarity(a: string, b: string): number {
  return similarityOfPrepared(prepareMemoryText(a), prepareMemoryText(b))
}

/** 注入审计最多暴露的冲突/近重复对数：记忆上限 1000 行，避免 O(n²) 结果本身再撑爆上下文 */
const MAX_CONFLICT_AUDIT = 200

/**
 * 只读审计现有记忆里互相打架/重复的行，不改变任何写入判定。
 * 口径与 classifyMemoryWrite 一致：否定极性翻转且相似度 ≥ 0.6 才算冲突；
 * 「喜欢猫 / 喜欢狗」「住在北京 / 住在上海」这类同句式不同取值不误报。
 */
export function detectMemoryConflicts(rows: MemoryLike[]): MemoryConflictFinding[] {
  const findings: MemoryConflictFinding[] = []
  // 每条只归一化/建直方图一次；上界低于冲突阈值（0.6，已是最低阈值）的配对直接剪掉，省掉 DP
  const prepared = rows.map((r) => prepareMemoryText(r.content))
  const negated = rows.map((r) => hasNegation(r.content))
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const pi = prepared[i]!
      const pj = prepared[j]!
      // 阈值化相似度（冲突阈值 0.6 已是最低阈值）：达不到直接跳过，达标返回精确值
      const similarity = similarityIfAtLeast(pi, pj, MEMORY_CONFLICT_SIMILARITY)
      if (similarity === 0 || similarity >= 1) continue
      const a = rows[i]!
      const b = rows[j]!
      const flip = negated[i] !== negated[j]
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
  const candidatePrepared = prepareMemoryText(trimmed)
  let bestUpdate: { target: MemoryLike; similarity: number } | null = null
  let bestConflict: { target: MemoryLike; similarity: number } | null = null

  for (const m of existing) {
    const prepared = prepareMemoryText(m.content)
    // 阈值化相似度：达不到最低阈值（冲突 0.6）直接返回 0，省掉 DP；达标时返回精确值
    const similarity = similarityIfAtLeast(prepared, candidatePrepared, MEMORY_CONFLICT_SIMILARITY)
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
  const kept: Array<{ row: T; prepared: PreparedMemoryText }> = []
  for (const row of rows) {
    const prepared = prepareMemoryText(row.content)
    const duplicate = kept.some(
      (k) => similarityIfAtLeast(k.prepared, prepared, MEMORY_NEAR_DUPLICATE_THRESHOLD) >= MEMORY_NEAR_DUPLICATE_THRESHOLD
    )
    if (!duplicate) kept.push({ row, prepared })
  }
  return kept.map((k) => k.row)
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
