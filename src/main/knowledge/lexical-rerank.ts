// 本地词面重排：LLM 重排未配置或降级时的兜底（路线③ 阶段2）
//
// 为什么需要：LLM 重排没配（大多数库）或模型调用失败时，候选顺序就停在 RRF 融合序上——
// 融合只看各路名次，不看「这段正文到底有没有出现查询词」。本地词面打分零成本，
// 能把真正提到查询词的片段提到前面；但词面信号弱，不能一票推翻向量/全文的强信号，
// 所以最终分 = 词面分 * LEXICAL_WEIGHT + 原序先验 * RANK_PRIOR_WEIGHT。
import type { RetrievedChunk } from '../../shared/types'

/** 词面分权重（最高 1）：词面命中足够强时能越过原序先验 */
export const LEXICAL_WEIGHT = 0.7
/** 原序先验权重：保住原有强信号（向量相似度 / BM25 名次）不被微弱词面差异推翻 */
export const RANK_PRIOR_WEIGHT = 0.3
/** 参与打分的查询长度上限，避免超长查询构造爆炸的词项 */
const MAX_QUERY_CHARS = 200
/** 单块参与打分的正文长度上限（超出部分对词面覆盖几乎无贡献，还拖慢速度） */
const MAX_CONTENT_CHARS = 4000
/** 单查询词重复计数上限：只为惩罚「堆词」，不为长文线性增长开销 */
const MAX_REPEAT_COUNT = 16
/** 重复堆词折减系数：每个词平均多出现 1 次，词面分乘 1/(1+0.15) */
const REPEAT_PENALTY = 0.15
/** 词项权重：三字词比二字词更具区分度；英文/数字词按整词匹配 */
const TERM_WEIGHTS = { bigram: 1, trigram: 1.5, word: 1.2 } as const

interface QueryTerm {
  term: string
  weight: number
}

/** 从查询中提取词面词项：CJK 二元组 + 三元组，英文/数字整词（小写） */
export function extractQueryTerms(query: string): QueryTerm[] {
  const text = query.slice(0, MAX_QUERY_CHARS).toLowerCase()
  const terms: QueryTerm[] = []
  const seen = new Set<string>()
  const add = (term: string, weight: number): void => {
    if (!term || seen.has(term)) return
    seen.add(term)
    terms.push({ term, weight })
  }
  // 英文/数字整词（长度 ≥ 2，避免单字母噪声）
  for (const m of text.matchAll(/[a-z0-9_]{2,}/g)) add(m[0], TERM_WEIGHTS.word)
  // CJK 连续片段：二元组 + 三元组（中文无空格，滑窗 n-gram 是零依赖的可行口径）
  for (const m of text.matchAll(/[\u3400-\u9fff]+/g)) {
    const run = m[0]
    for (let i = 0; i + 1 < run.length; i++) add(run.slice(i, i + 2), TERM_WEIGHTS.bigram)
    for (let i = 0; i + 2 < run.length; i++) add(run.slice(i, i + 3), TERM_WEIGHTS.trigram)
  }
  return terms
}

/**
 * 词面得分（0~1）：查询词项在正文中的加权覆盖率。
 * - 位置加权：越靠前出现越加分（正文开头通常是主题句）；
 * - 长度归一：长片段天然更容易「碰巧包含」查询词，按对数长度轻微折减；
 * - 重复堆词折减：FTS5 OR 滑窗把同一短语反复堆砌的长块因多窗口累加占优，
 *   按词项平均重复次数折减，保住精准命中的短块（SEC-18 已知短板 ①）。
 */
export function lexicalScore(query: string, content: string, terms?: QueryTerm[]): number {
  const list = terms ?? extractQueryTerms(query)
  if (list.length === 0) return 0
  const text = content.slice(0, MAX_CONTENT_CHARS).toLowerCase()
  if (!text) return 0
  let total = 0
  let matched = 0
  let repeatExcess = 0
  for (const { term, weight } of list) {
    total += weight
    let idx = text.indexOf(term)
    if (idx < 0) continue
    const firstIdx = idx
    // 位置加权：命中在开头给 1.0，命中在末尾给 0.8（不让位置完全盖过覆盖率）
    const posBonus = 1 - 0.2 * Math.min(1, firstIdx / Math.max(1, text.length))
    matched += weight * posBonus
    let count = 1
    let from = firstIdx + term.length
    while (count < MAX_REPEAT_COUNT) {
      idx = text.indexOf(term, from)
      if (idx < 0) break
      count++
      from = idx + term.length
    }
    repeatExcess += (count - 1) * weight
  }
  if (total === 0 || matched === 0) return 0
  const coverage = matched / total
  const lengthFactor = 1 / (1 + 0.1 * Math.log1p(text.length / 500))
  const repeatFactor = 1 / (1 + REPEAT_PENALTY * (repeatExcess / total))
  return Math.min(1, coverage * lengthFactor * repeatFactor)
}

/**
 * 按库分组内的本地重排：返回重排后的新数组；若整组没有任何词面命中则原样返回同一数组引用
 * （调用方据此判断「未改动」，避免无谓的分数回填与重排）。
 * 原序先验按传入顺序计算（调用方保证传入顺序即融合分降序）。
 */
export function lexicalRerank(query: string, chunks: RetrievedChunk[]): RetrievedChunk[] {
  if (chunks.length <= 1) return chunks
  const terms = extractQueryTerms(query)
  if (terms.length === 0) return chunks
  const scores = chunks.map((c) => lexicalScore(query, c.content, terms))
  if (!scores.some((s) => s > 0)) return chunks
  const n = chunks.length
  const ranked = chunks.map((chunk, i) => ({
    chunk,
    index: i,
    value: LEXICAL_WEIGHT * scores[i]! + RANK_PRIOR_WEIGHT * (1 - i / Math.max(1, n))
  }))
  ranked.sort((a, b) => b.value - a.value || a.index - b.index)
  return ranked.map((r) => r.chunk)
}
