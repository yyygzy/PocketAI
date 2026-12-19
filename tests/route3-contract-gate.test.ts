// 路线③ 契约闸门：把「记忆与检索质量」三阶段的关键承诺钉成常量与行为契约，
// 任何后续改动若破坏这些底线（静默覆盖记忆、变体反超原查询、跨库误去重、上下文无上限注入）会在这里直接变红。
import { describe, it, expect, vi } from 'vitest'

vi.mock('../src/main/db/repositories/kb.repo', () => ({ kbRepo: { get: () => undefined } }))
vi.mock('../src/main/db/repositories/kb-chunk.repo', () => ({ kbChunkRepo: {} }))
vi.mock('../src/main/db/repositories/kb-doc.repo', () => ({ kbDocRepo: {} }))
vi.mock('../src/main/knowledge/embedding', () => ({ embedQuery: vi.fn() }))
vi.mock('../src/main/providers/manager', () => ({ providerManager: { getAdapter: () => null } }))
vi.mock('../src/main/steward/perf-probe', () => ({ recordPerf: vi.fn(), logPerfDebug: vi.fn() }))

import {
  classifyMemoryWrite,
  dedupeMemories,
  rankMemories,
  MEMORY_DECAY_HALF_LIFE_DAYS,
  MEMORY_RELEVANCE_WEIGHT,
  MEMORY_RECENCY_WEIGHT
} from '../src/main/assistant/memory-policy'
import { lexicalRerank, LEXICAL_WEIGHT, RANK_PRIOR_WEIGHT } from '../src/main/knowledge/lexical-rerank'
import {
  assembleChunks,
  ASSEMBLE_MERGE_MAX_CHARS,
  ASSEMBLE_MIN_OVERLAP_CHARS
} from '../src/main/knowledge/chunk-assembly'
import {
  ragService,
  RRF_QUERY_WEIGHT,
  RRF_VARIANT_WEIGHT,
  KNOWLEDGE_CONTEXT_MAX_CHARS
} from '../src/main/knowledge/rag'
import type { RetrievedChunk } from '../src/shared/types'

const DAY = 24 * 60 * 60 * 1000
const NOW = 1_800_000_000_000

function chunk(over: Partial<RetrievedChunk> & { chunkId: string }): RetrievedChunk {
  return {
    docId: `doc-${over.chunkId}`,
    kbId: 'kb1',
    seq: 0,
    docTitle: '',
    content: '',
    score: 0,
    ...over
  }
}

describe('路线③契约闸门：记忆（阶段1）', () => {
  it('否定极性翻转且高度相似判为冲突，不静默覆盖', () => {
    const existing = [{ id: 'm1', content: '用户喜欢简洁回复', updatedAt: NOW }]
    const decision = classifyMemoryWrite(existing, '用户不喜欢简洁回复')
    expect(decision.kind).toBe('conflict')
  })

  it('时间衰减半衰期 90 天；相关度权重高于新鲜度，旧但相关的记忆排在新而无关之前', () => {
    expect(MEMORY_DECAY_HALF_LIFE_DAYS).toBe(90)
    expect(MEMORY_RELEVANCE_WEIGHT).toBeGreaterThan(MEMORY_RECENCY_WEIGHT)
    const rows = [
      { id: 'old-rel', content: '用户偏好深色主题界面', updatedAt: NOW - 200 * DAY },
      { id: 'new-irr', content: '用户昨天提到天气不错', updatedAt: NOW - DAY }
    ]
    const ranked = rankMemories(rows, '深色主题', NOW)
    expect(ranked.map((r) => r.id)).toEqual(['old-rel', 'new-irr'])
  })

  it('注入侧近重复去重只保留先出现的一条', () => {
    const rows = [
      { id: 'new', content: '用户喜欢简洁回复', updatedAt: NOW },
      { id: 'old', content: '喜欢简洁回复', updatedAt: NOW - DAY }
    ]
    expect(dedupeMemories(rows).map((r) => r.id)).toEqual(['new'])
  })
})

describe('路线③契约闸门：召回精度（阶段2）', () => {
  it('RRF 权重：原查询 1.0 / 变体 0.6', () => {
    expect(RRF_QUERY_WEIGHT).toBe(1)
    expect(RRF_VARIANT_WEIGHT).toBe(0.6)
  })

  it('词面重排权重 0.7 + 原序先验 0.3；无命中时原样返回同一引用', () => {
    expect(LEXICAL_WEIGHT).toBe(0.7)
    expect(RANK_PRIOR_WEIGHT).toBe(0.3)
    const chunks = [chunk({ chunkId: 'a', content: '无关内容' }), chunk({ chunkId: 'b', content: '也无关' })]
    expect(lexicalRerank('退款政策', chunks)).toBe(chunks)
  })

  it('装配常量：合并上限 1600 字、最小重叠 10 字', () => {
    expect(ASSEMBLE_MERGE_MAX_CHARS).toBe(1600)
    expect(ASSEMBLE_MIN_OVERLAP_CHARS).toBe(10)
  })

  it('跨库同内容块不去重（各库资料独立）', () => {
    const chunks = [
      chunk({ chunkId: 'a', kbId: 'kbA', content: '同一段内容', score: 0.9 }),
      chunk({ chunkId: 'b', kbId: 'kbB', content: '同一段内容', score: 0.8 })
    ]
    expect(assembleChunks(chunks)).toHaveLength(2)
  })

  it('同库相邻重叠块合并并去掉重叠部分', () => {
    const overlap = '重叠文本十字符内容测试'
    const merged = assembleChunks([
      chunk({ chunkId: 'a', docId: 'd1', kbId: 'kb1', seq: 0, content: `前缀${overlap}`, score: 0.9 }),
      chunk({ chunkId: 'b', docId: 'd1', kbId: 'kb1', seq: 1, content: `${overlap}后缀`, score: 0.8 })
    ])
    expect(merged).toHaveLength(1)
    expect(merged[0]!.content).toBe(`前缀${overlap}后缀`)
    expect(merged[0]!.seq).toBe(0)
  })
})

describe('路线③契约闸门：上下文预算（阶段3）', () => {
  it('默认知识注入预算 6000 字符；超预算不静默注入全部，实际注入列表与文本一致', () => {
    expect(KNOWLEDGE_CONTEXT_MAX_CHARS).toBe(6000)
    const chunks = [
      chunk({ chunkId: 'a', docId: 'd1', docTitle: '文档A', content: '甲'.repeat(4000) }),
      chunk({ chunkId: 'b', docId: 'd2', docTitle: '文档B', content: '乙'.repeat(4000) })
    ]
    const budgeted = ragService.buildContextWithinBudget(chunks)
    expect(budgeted.truncated).toBe(true)
    expect(budgeted.chunks.map((c) => c.chunkId)).toEqual(['a'])
    expect(budgeted.text).toBe(ragService.buildContext([chunks[0]!]))
    expect(budgeted.text.length).toBeLessThanOrEqual(KNOWLEDGE_CONTEXT_MAX_CHARS)
  })

  it('首条即超预算：保留首条并截断正文补省略号，注入文本不超预算', () => {
    const huge = chunk({ chunkId: 'h', docTitle: '长文', content: '长'.repeat(9000) })
    const budgeted = ragService.buildContextWithinBudget([huge], 1000)
    expect(budgeted.truncated).toBe(true)
    expect(budgeted.chunks).toHaveLength(1)
    expect(budgeted.chunks[0]!.content.endsWith('…')).toBe(true)
    expect(budgeted.text.length).toBeLessThanOrEqual(1000)
  })
})
