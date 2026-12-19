// 路线④深化：知识库 embedding 的隐私门禁。
//
// 口径（宁严不松）：
//  - 查询侧：隐私开关开启且该库用云端 embedding ⇒ 跳过向量路（只走 BM25），并留一条降级说明；
//  - 入库侧：同一条件 ⇒ 拒绝把文档内容发往云端 embedding（由契约闸门钉住接线）；
//  - 内置本地 embedding 不受影响（数据本来就在本机）。
import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  isBuiltinEmbedding,
  mustSkipCloudEmbedding,
  PRIVACY_EMBEDDING_SKIP_REASON
} from '../src/shared/kb-privacy'

const H = vi.hoisted(() => ({
  kbs: {} as Record<string, unknown>,
  privacyOn: false,
  knnCalls: 0,
  bm25Calls: 0
}))

function mkChunks(kbId: string, n: number): unknown[] {
  return Array.from({ length: n }, (_, i) => ({
    chunkId: `c-${kbId}-${i}`,
    docId: `d-${kbId}-${i}`,
    kbId,
    seq: i,
    docTitle: '',
    content: `内容-${i}`,
    score: 0
  }))
}

vi.mock('../src/main/db/repositories/kb.repo', () => ({
  kbRepo: { get: (id: string) => H.kbs[id] ?? undefined }
}))
vi.mock('../src/main/db/repositories/kb-chunk.repo', () => ({
  cosineSimilarity: () => 0,
  kbChunkRepo: {
    knnSearch: (_vec: unknown, ids: string[], limit: number) => {
      H.knnCalls += 1
      return mkChunks(ids[0] ?? 'kb1', limit)
    },
    bm25Search: (_q: string, ids: string[], limit: number) => {
      H.bm25Calls += 1
      return mkChunks(ids[0] ?? 'kb1', limit)
    },
    loadEmbeddingsByIds: () => new Map()
  }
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
vi.mock('../src/main/steward/perf-probe', () => ({ recordPerf: vi.fn(), logPerfDebug: vi.fn() }))
vi.mock('../src/main/agent/privacy-divert-lazy', () => ({
  tryIsPrivacyLocalEnabled: async () => H.privacyOn,
  tryResolvePrivacyLocalTarget: async () => null,
  tryResolvePrivacyImageLocalTarget: async () => null
}))

import { ragService } from '../src/main/knowledge/rag'

const kb = (id: string, embeddingProviderId: string | null): unknown => ({
  id,
  name: id,
  embeddingProviderId,
  embeddingModel: embeddingProviderId ? 'm1' : null,
  chunkSize: 800,
  chunkOverlap: 200,
  topK: 5,
  topN: 2,
  hydeProviderId: null,
  hydeModel: null,
  rerankProviderId: null,
  rerankModel: null,
  multiQueryProviderId: null,
  multiQueryModel: null
})

beforeEach(() => {
  H.kbs = {}
  H.privacyOn = false
  H.knnCalls = 0
  H.bm25Calls = 0
})

describe('知识库 embedding 隐私判定（纯函数）', () => {
  it('内置本地 embedding 不受隐私开关影响；云端 embedding 在开关开启时必须跳过', () => {
    expect(isBuiltinEmbedding('builtin')).toBe(true)
    expect(isBuiltinEmbedding('p-cloud')).toBe(false)
    expect(isBuiltinEmbedding(null)).toBe(false)

    expect(mustSkipCloudEmbedding('p-cloud', true)).toBe(true)
    expect(mustSkipCloudEmbedding('p-cloud', false)).toBe(false)
    expect(mustSkipCloudEmbedding('builtin', true)).toBe(false)
    expect(mustSkipCloudEmbedding(null, true), '没配 embedding 的库本来就不走向量路').toBe(false)
  })
})

describe('检索查询侧的隐私门禁（真 ragService）', () => {
  it('隐私开启 + 云端 embedding ⇒ 跳过向量路，只走 BM25，并留下降级说明', async () => {
    H.privacyOn = true
    H.kbs['kb1'] = kb('kb1', 'p-cloud')

    const { diagnostics } = await ragService.retrieveWithDiagnostics(
      ['kb1'],
      '我的身份证号 110105199003071234'
    )

    expect(H.knnCalls, '云端 embedding 会出机 ⇒ 不许再打向量路').toBe(0)
    expect(H.bm25Calls, '关键词路不出机，照常可用').toBe(1)
    expect(diagnostics.degradations.map((d) => d.reason)).toContain(PRIVACY_EMBEDDING_SKIP_REASON)
  })

  it('隐私开启 + 内置本地 embedding ⇒ 向量路照常', async () => {
    H.privacyOn = true
    H.kbs['kb1'] = kb('kb1', 'builtin')

    await ragService.retrieve(['kb1'], '普通问题')

    expect(H.knnCalls).toBe(1)
    expect(H.bm25Calls).toBe(1)
  })

  it('隐私关闭 ⇒ 云端 embedding 行为不变（反向对照）', async () => {
    H.privacyOn = false
    H.kbs['kb1'] = kb('kb1', 'p-cloud')

    const { diagnostics } = await ragService.retrieveWithDiagnostics(['kb1'], '普通问题')

    expect(H.knnCalls).toBe(1)
    expect(diagnostics.degradations.map((d) => d.reason)).not.toContain(PRIVACY_EMBEDDING_SKIP_REASON)
  })
})
