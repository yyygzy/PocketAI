// rag 检索结束落日志：成功/失败/降级三条路都要带上来源与摘要
//
// 只 mock 依赖与写库入口（retrieval-log），验证 rag 传给它的字段是否齐：
// source 来自调用方 opts、chunkCount/topScore 来自结果、degradations 来自本次收集、
// 失败时 ok=false + error 且有 error 文本（不吞异常）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const H = vi.hoisted(() => ({
  kbs: {} as Record<string, unknown>,
  embedThrows: false,
  kbGetThrows: false,
  recorded: [] as unknown[]
}))

vi.mock('../src/main/db/repositories/kb.repo', () => ({
  kbRepo: {
    get: (id: string) => {
      if (H.kbGetThrows) throw new Error('数据库读取失败')
      return H.kbs[id] ?? undefined
    }
  }
}))

vi.mock('../src/main/db/repositories/kb-chunk.repo', () => ({
  kbChunkRepo: {
    knnSearch: (_vec: unknown, _ids: string[], limit: number) =>
      Array.from({ length: limit }, (_, i) => ({
        chunkId: `v-${i}`,
        docId: `doc-v-${i}`,
        kbId: 'kb1',
        seq: i,
        docTitle: '',
        content: `内容-${i}`,
        score: 0
      })),
    bm25Search: () => [],
    loadEmbeddingsByIds: () => new Map()
  }
}))

vi.mock('../src/main/db/repositories/kb-doc.repo', () => ({
  kbDocRepo: { get: () => ({ title: '某文档' }) }
}))

vi.mock('../src/main/knowledge/embedding', () => ({
  embedQuery: async () => {
    if (H.embedThrows) throw new Error('embedding 服务 502')
    return new Float32Array([1, 0])
  }
}))

vi.mock('../src/main/providers/manager', () => ({
  providerManager: { getAdapter: () => null }
}))

vi.mock('../src/main/knowledge/retrieval-degrade', () => ({
  noteRetrievalDegradation: () => {}
}))

vi.mock('../src/main/steward/perf-probe', () => ({
  recordPerf: vi.fn(),
  logPerfDebug: vi.fn()
}))

import { ragService } from '../src/main/knowledge/rag'
import { setRetrievalLogSink } from '../src/main/knowledge/retrieval-log'

const kb = (over: Record<string, unknown> = {}): unknown => ({
  id: 'kb1',
  name: 'kb1',
  embeddingProviderId: 'p1',
  embeddingModel: 'm1',
  chunkSize: 800,
  chunkOverlap: 200,
  topK: 5,
  topN: 2,
  hydeProviderId: null,
  hydeModel: null,
  rerankProviderId: null,
  rerankModel: null,
  multiQueryProviderId: null,
  multiQueryModel: null,
  ...over
})

beforeEach(() => {
  H.kbs = { kb1: kb() }
  H.embedThrows = false
  H.kbGetThrows = false
  H.recorded = []
  setRetrievalLogSink((evt) => {
    H.recorded.push(evt)
  })
})

afterEach(() => {
  setRetrievalLogSink(null)
})

describe('rag 检索日志落库接线', () => {
  it('成功：带 source/命中数/最高分/无降级', async () => {
    await ragService.retrieve(['kb1'], '退款政策', { source: 'chat' })
    expect(H.recorded).toHaveLength(1)
    const evt = H.recorded[0] as Record<string, unknown>
    expect(evt.source).toBe('chat')
    expect(evt.kbIds).toEqual(['kb1'])
    expect(evt.queryDigest).toMatch(/^[0-9a-f]{12}$/)
    expect(evt.queryChars).toBe('退款政策'.length)
    expect(JSON.stringify(evt)).not.toContain('退款政策')
    expect(evt.ok).toBe(true)
    expect(evt.chunkCount).toBe(2)
    expect(typeof evt.topScore).toBe('number')
    expect(evt.degradations).toEqual([])
    expect(evt.error).toBeNull()
    expect(typeof evt.durationMs).toBe('number')
  })

  it('降级：本次收集到的 degradations 也写进日志（即使 diag=null 的主链路）', async () => {
    H.embedThrows = true
    await ragService.retrieve(['kb1'], '退款政策', { source: 'agent' })
    const evt = H.recorded[0] as Record<string, unknown>
    expect(evt.source).toBe('agent')
    const degs = evt.degradations as Array<{ stage: string; reason: string }>
    expect(degs.map((d) => d.stage)).toContain('vector')
    expect(degs[0]!.reason).toContain('embedding 服务 502')
  })

  it('诊断版默认 source=debug，失败也记一条 ok=false 且不吞异常', async () => {
    await ragService.retrieveWithDiagnostics(['kb1'], '诊断问题')
    expect((H.recorded[0] as Record<string, unknown>).source).toBe('debug')

    H.recorded = []
    H.kbGetThrows = true
    await expect(ragService.retrieve(['kb1'], '坏查询', { source: 'ask' })).rejects.toThrow('数据库读取失败')
    expect(H.recorded).toHaveLength(1)
    const fail = H.recorded[0] as Record<string, unknown>
    expect(fail.source).toBe('ask')
    expect(fail.ok).toBe(false)
    expect(fail.chunkCount).toBe(0)
    expect(fail.topScore).toBeNull()
    expect(String(fail.error)).toContain('数据库读取失败')
  })
})
