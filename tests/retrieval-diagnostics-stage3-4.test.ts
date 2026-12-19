// 路线③ 阶段4：检索诊断回填
// 锁定阶段2/阶段3 新增可观测字段：词面重排兜底、装配合并/去重数、上下文预算截断与实际注入量。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const H = vi.hoisted(() => ({
  kbs: {} as Record<string, unknown>,
  knn: (() => []) as (vec: unknown, ids: string[], limit: number) => unknown[],
  bm25: (() => []) as (q: string, ids: string[], limit: number) => unknown[],
  rerankMode: 'none' as 'none' | 'ok' | 'fallback'
}))

vi.mock('../src/main/db/repositories/kb.repo', () => ({
  kbRepo: { get: (id: string) => H.kbs[id] ?? undefined }
}))
vi.mock('../src/main/db/repositories/kb-chunk.repo', () => ({
  kbChunkRepo: {
    knnSearch: (vec: unknown, ids: string[], limit: number) => H.knn(vec, ids, limit),
    bm25Search: (q: string, ids: string[], limit: number) => H.bm25(q, ids, limit),
    loadEmbeddingsByIds: () => new Map()
  },
  cosineSimilarity: () => 0
}))
vi.mock('../src/main/db/repositories/kb-doc.repo', () => ({
  kbDocRepo: { get: () => ({ title: '某文档' }) }
}))
vi.mock('../src/main/knowledge/embedding', () => ({
  embedQuery: async () => new Float32Array([1, 0])
}))
vi.mock('../src/main/providers/manager', () => ({
  providerManager: { getAdapter: () => null }
}))
vi.mock('../src/main/knowledge/hyde', () => ({
  generateHypotheticalDoc: async () => null
}))
vi.mock('../src/main/knowledge/multi-query', () => ({
  generateMultiQueries: async () => null,
  MAX_MULTI_QUERIES: 4
}))
vi.mock('../src/main/knowledge/reranker', () => ({
  rerankChunks: async (
    _q: string,
    chunks: unknown[],
    _p: string,
    _m: string,
    onDegrade?: (reason: string) => void,
    _onSent?: unknown,
    onFallback?: () => void
  ) => {
    if (H.rerankMode === 'fallback') {
      onDegrade?.('模型调用失败')
      onFallback?.()
    }
    return chunks
  },
  parseRerankScores: () => null
}))
vi.mock('../src/main/steward/perf-probe', () => ({ recordPerf: vi.fn(), logPerfDebug: vi.fn() }))

import { ragService, KNOWLEDGE_CONTEXT_MAX_CHARS } from '../src/main/knowledge/rag'
import type { RetrievedChunk } from '../src/shared/types'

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

function mkKb(over: Record<string, unknown> = {}): unknown {
  return {
    id: 'kb1',
    name: 'kb1',
    embeddingProviderId: 'p1',
    embeddingModel: 'm1',
    chunkSize: 800,
    chunkOverlap: 200,
    topK: 5,
    topN: 5,
    hydeProviderId: null,
    hydeModel: null,
    rerankProviderId: null,
    rerankModel: null,
    multiQueryProviderId: null,
    multiQueryModel: null,
    ...over
  }
}

beforeEach(() => {
  H.kbs = { kb1: mkKb() }
  H.knn = () => []
  H.bm25 = () => []
  H.rerankMode = 'none'
})

describe('RetrievalDiagnostics 路线③新字段', () => {
  it('未配 LLM 重排：标记词面重排兜底；小结果不截断时注入量等于命中数', async () => {
    H.bm25 = () => [
      chunk({ chunkId: 'a', content: '退款政策甲' }),
      chunk({ chunkId: 'b', content: '退款政策乙' })
    ]
    const { result, diagnostics } = await ragService.retrieveWithDiagnostics(['kb1'], '退款政策')

    expect(diagnostics.rerankUsed).toBe(false)
    expect(diagnostics.lexicalRerankUsed).toBe(true)
    expect(diagnostics.mergedChunks).toBe(0)
    expect(diagnostics.dedupedChunks).toBe(0)
    expect(diagnostics.contextTruncated).toBe(false)
    expect(diagnostics.contextInjectedChunks).toBe(result.chunks.length)
    expect(diagnostics.contextChars).toBe(ragService.buildContext(result.chunks).length)
  })

  it('LLM 重排成功：不标词面兜底', async () => {
    H.kbs = {
      kb1: mkKb({ rerankProviderId: 'p1', rerankModel: 'm1' })
    }
    H.rerankMode = 'ok'
    H.bm25 = () => [chunk({ chunkId: 'a', content: '退款政策甲' }), chunk({ chunkId: 'b', content: '退款政策乙' })]
    const { diagnostics } = await ragService.retrieveWithDiagnostics(['kb1'], '退款政策')

    expect(diagnostics.rerankUsed).toBe(true)
    expect(diagnostics.lexicalRerankUsed).toBe(false)
    expect(diagnostics.degradations).toEqual([])
  })

  it('LLM 重排失败放弃：同时标重排降级与词面重排兜底', async () => {
    H.kbs = {
      kb1: mkKb({ rerankProviderId: 'p1', rerankModel: 'm1' })
    }
    H.rerankMode = 'fallback'
    H.bm25 = () => [chunk({ chunkId: 'a', content: '退款政策甲' }), chunk({ chunkId: 'b', content: '退款政策乙' })]
    const { diagnostics } = await ragService.retrieveWithDiagnostics(['kb1'], '退款政策')

    expect(diagnostics.rerankUsed).toBe(true)
    expect(diagnostics.lexicalRerankUsed).toBe(true)
    expect(diagnostics.degradations.map((d) => d.stage)).toContain('rerank')
  })

  it('装配统计：相邻重叠块合并记 mergedChunks，同内容重复块记 dedupedChunks', async () => {
    const overlap = '重叠文本十字符内容测试'
    H.bm25 = () => [
      chunk({ chunkId: 'a', docId: 'd1', seq: 0, content: `退款政策${'甲'.repeat(20)}${overlap}` }),
      chunk({ chunkId: 'b', docId: 'd1', seq: 1, content: `${overlap}${'乙'.repeat(20)}` })
    ]
    const mergedRes = await ragService.retrieveWithDiagnostics(['kb1'], '退款政策')
    expect(mergedRes.result.chunks).toHaveLength(1)
    expect(mergedRes.diagnostics.mergedChunks).toBe(1)
    expect(mergedRes.diagnostics.dedupedChunks).toBe(0)

    H.bm25 = () => [
      chunk({ chunkId: 'c1', docId: 'd1', seq: 0, content: '退款政策 重复内容' }),
      chunk({ chunkId: 'c2', docId: 'd2', seq: 0, content: '退款政策  重复内容' })
    ]
    const dedupedRes = await ragService.retrieveWithDiagnostics(['kb1'], '退款政策')
    expect(dedupedRes.result.chunks).toHaveLength(1)
    expect(dedupedRes.diagnostics.dedupedChunks).toBe(1)
    expect(dedupedRes.diagnostics.mergedChunks).toBe(0)
  })

  it('超默认字符预算：标记 contextTruncated，记录实际注入条数与字符数，命中结果仍完整返回', async () => {
    H.bm25 = () => [
      chunk({ chunkId: 'a', docId: 'd1', content: `退款政策${'甲'.repeat(4000)}` }),
      chunk({ chunkId: 'b', docId: 'd2', content: `退款政策${'乙'.repeat(4000)}` })
    ]
    const { result, diagnostics } = await ragService.retrieveWithDiagnostics(['kb1'], '退款政策')

    expect(result.chunks).toHaveLength(2)
    expect(diagnostics.contextTruncated).toBe(true)
    expect(diagnostics.contextInjectedChunks).toBe(1)
    expect(diagnostics.contextChars).toBeLessThanOrEqual(KNOWLEDGE_CONTEXT_MAX_CHARS)
    expect(diagnostics.contextChars).toBe(ragService.buildContext(result.chunks.slice(0, 1)).length)
  })
})
