// 路线③ 阶段2：召回精度
// 三件事各钉一组证据：
// 1) RRF 加权：原查询 1.0 / Multi-Query 变体 0.6，变体不能把原查询命中挤下去；
// 2) 本地词面重排兜底：未配 LLM 重排或 LLM 真正降级时，把词面命中高的片段提上来；LLM 成功时不叠加；
// 3) 粒度自适应装配：返回前把相邻同文档重叠块合并、同内容重复块只留最高分，保证编号与 sources 一致。
import { describe, it, expect, vi, beforeEach } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { buildFtsMatchQuery } from '../src/main/knowledge/fts-query'

const H = vi.hoisted(() => ({
  kbs: {} as Record<string, unknown>,
  knn: (() => []) as (vec: unknown, ids: string[], limit: number) => unknown[],
  bm25: (() => []) as (q: string, ids: string[], limit: number) => unknown[],
  multiQueries: null as string[] | null,
  rerankMode: 'none' as 'none' | 'ok' | 'fallback',
  rerankCalls: 0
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
  generateMultiQueries: async () => H.multiQueries,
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
    H.rerankCalls++
    if (H.rerankMode === 'fallback') {
      onDegrade?.('模型调用失败')
      onFallback?.()
    }
    return chunks
  },
  parseRerankScores: () => null
}))

vi.mock('../src/main/steward/perf-probe', () => ({ recordPerf: vi.fn(), logPerfDebug: vi.fn() }))

import {
  ragService,
  rrfFuse,
  RRF_QUERY_WEIGHT,
  RRF_VARIANT_WEIGHT
} from '../src/main/knowledge/rag'
import { lexicalRerank, lexicalScore, extractQueryTerms } from '../src/main/knowledge/lexical-rerank'
import { assembleChunks, ASSEMBLE_MERGE_MAX_CHARS } from '../src/main/knowledge/chunk-assembly'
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
  H.kbs = {}
  H.knn = () => []
  H.bm25 = () => []
  H.multiQueries = null
  H.rerankMode = 'none'
  H.rerankCalls = 0
})

describe('RRF 加权：原查询 1.0 / 变体 0.6', () => {
  it('rrfFuse 按路权重计分', () => {
    const orig = chunk({ chunkId: 'orig' })
    const variant = chunk({ chunkId: 'variant' })
    const fused = rrfFuse([[orig], [variant]], ['vector', 'vector-variant'], [RRF_QUERY_WEIGHT, RRF_VARIANT_WEIGHT])
    expect(fused.map((c) => c.chunkId)).toEqual(['orig', 'variant'])
    expect(fused[0]!.score).toBeCloseTo(1 / 61)
    expect(fused[1]!.score).toBeCloseTo(0.6 / 61)
  })

  it('rrfFuse 不传 weights 时保持旧口径（各路等权）', () => {
    const a = chunk({ chunkId: 'a' })
    const b = chunk({ chunkId: 'b' })
    const fused = rrfFuse([[a, b]], ['bm25'])
    expect(fused[0]!.score).toBeCloseTo(1 / 61)
    expect(fused[1]!.score).toBeCloseTo(1 / 62)
  })

  it('检索链路：变体第 1 名不会挤掉原查询第 2 名', async () => {
    H.kbs = { kb1: mkKb({ multiQueryProviderId: 'p1', multiQueryModel: 'm1' }) }
    H.multiQueries = ['变体查询']
    const filler = chunk({ chunkId: 'filler', content: '占位内容' })
    const origHit = chunk({ chunkId: 'orig-hit', content: '原查询命中' })
    const variantHit = chunk({ chunkId: 'variant-hit', content: '变体命中' })
    H.bm25 = (q) => {
      if (q === '原查询') return [filler, origHit]
      if (q === '变体查询') return [variantHit]
      return []
    }
    const { result } = await ragService.retrieveWithDiagnostics(['kb1'], '原查询')
    expect(result.chunks.map((c) => c.chunkId)).toEqual(['orig-hit', 'filler', 'variant-hit'])
    const vScore = result.chunks.find((c) => c.chunkId === 'variant-hit')!.score
    expect(vScore).toBeCloseTo(0.6 / 61)
  })
})

describe('lexicalRerank — 本地词面重排兜底', () => {
  it('词面命中的片段被提到前面', () => {
    const list = [
      chunk({ chunkId: 'irrelevant', content: '今天天气不错，适合散步' }),
      chunk({ chunkId: 'relevant', content: '退款政策说明：签收后 7 天内可申请全额退款' })
    ]
    const out = lexicalRerank('退款政策', list)
    expect(out.map((c) => c.chunkId)).toEqual(['relevant', 'irrelevant'])
  })

  it('整组没有任何词面命中时原样返回同一数组引用', () => {
    const list = [
      chunk({ chunkId: 'a', content: '今天天气不错' }),
      chunk({ chunkId: 'b', content: '周末去爬山' })
    ]
    expect(lexicalRerank('退款政策', list)).toBe(list)
  })

  it('空查询或纯标点返回原数组', () => {
    const list = [
      chunk({ chunkId: 'a', content: '退款政策' }),
      chunk({ chunkId: 'b', content: '其他' })
    ]
    expect(lexicalRerank('', list)).toBe(list)
    expect(lexicalRerank('？！。', list)).toBe(list)
  })

  it('微弱词面差异不推翻原序先验（只出现查询的一个词时保持原顺序）', () => {
    const list = [
      chunk({ chunkId: 'p0', content: '下单 7 天内可申请全额退款' }),
      chunk({ chunkId: 'p1', content: '生鲜类商品不支持退款' })
    ]
    expect(lexicalRerank('退款期限是几天', list).map((c) => c.chunkId)).toEqual(['p0', 'p1'])
  })

  it('位置加权：同一词项出现在开头得分高于出现在末尾', () => {
    expect(lexicalScore('退款', '退款说明')).toBeGreaterThan(
      lexicalScore('退款', '这是一段很长的说明文字最后才提到退款')
    )
  })

  it('长度归一：同前缀下长正文得分不高于短正文', () => {
    const short = lexicalScore('退款政策', '退款政策说明')
    const long = lexicalScore('退款政策', '退款政策说明' + '补充说明。'.repeat(80))
    expect(long).toBeLessThanOrEqual(short)
  })

  it('英文/数字整词按词项匹配，中文按 bigram/trigram 切分', () => {
    expect(lexicalScore('Ollama model', 'This is about ollama local model')).toBeGreaterThan(0)
    expect(lexicalScore('Ollama model', '完全不相关的中文正文')).toBe(0)
    const terms = extractQueryTerms('Ollama 3.5 模型')
    expect(terms.some((t) => t.term === 'ollama')).toBe(true)
    expect(terms.some((t) => t.term === '模型')).toBe(true)
  })

  it('重复堆词折减：反复堆叠同一短语的长块得分低于精准短块，正常提及两次仍保留分值', () => {
    const q = 'WebDAV 备份增量上传与附件去重'
    const exact = lexicalScore(q, 'WebDAV 备份增量上传与附件去重')
    const stuffed = lexicalScore(q, 'WebDAV 备份增量上传与附件去重 '.repeat(12) + '运维手册目录索引说明配置步骤'.repeat(6))
    const twice = lexicalScore(q, 'WebDAV 备份增量上传与附件去重；另见 WebDAV 备份增量上传与附件去重 的历史记录')
    expect(stuffed).toBeLessThan(exact)
    expect(twice).toBeGreaterThan(0)
    expect(twice).toBeLessThanOrEqual(exact)
  })

  it('SEC-18 短板①：FTS5 OR 滑窗让堆砌长块排前，词面重排把精准短块提回第一', () => {
    const q = 'WebDAV 备份增量上传与附件去重'
    const match = buildFtsMatchQuery(q)!
    const db = new Database(':memory:')
    db.exec("CREATE VIRTUAL TABLE t USING fts5(content, tokenize='trigram')")
    const docs = [
      'WebDAV 备份增量上传与附件去重',
      'WebDAV 备份增量上传与附件去重 '.repeat(12) + '运维手册目录索引说明配置步骤'.repeat(6),
      'WebDAV 备份增量上传 附件去重 数据同步 版本管理 配置说明'.repeat(3)
    ]
    for (let i = 0; i < 40; i++) docs.push(`普通笔记条目 ${i} 日常记录 配置说明 运维手册目录索引说明`)
    const ins = db.prepare('INSERT INTO t(rowid, content) VALUES (?, ?)')
    docs.forEach((d, i) => ins.run(i + 1, d))
    const rows = db.prepare('SELECT rowid, content FROM t WHERE t MATCH ? ORDER BY bm25(t) ASC LIMIT 5').all(match) as Array<{ rowid: number; content: string }>
    expect(rows.map((r) => r.rowid)[0]).toBe(2) // 复现：bm25 把堆砌长块排在精准短块前
    const chunks = rows.map((r) => chunk({ chunkId: String(r.rowid), content: r.content }))
    expect(lexicalRerank(q, chunks).map((c) => c.chunkId)[0]).toBe('1')
    db.close()
  })
})

describe('检索链路的重排兜底', () => {
  const bm25Fixture = () => [
    chunk({ chunkId: 'irrelevant', content: '今天天气不错，适合散步' }),
    chunk({ chunkId: 'relevant', content: '退款政策说明：签收后 7 天内可申请全额退款' })
  ]

  it('未配置 LLM 重排 ⇒ 本地词面重排兜底把命中片段提到前面，且不算降级', async () => {
    H.kbs = { kb1: mkKb() }
    H.bm25 = bm25Fixture
    const { result, diagnostics } = await ragService.retrieveWithDiagnostics(['kb1'], '退款政策')
    expect(result.chunks[0]!.chunkId).toBe('relevant')
    expect(diagnostics.rerankUsed).toBe(false)
    expect(diagnostics.degradations).toEqual([])
  })

  it('LLM 重排真正放弃 ⇒ 同组改用本地词面重排兜底，降级仍留痕', async () => {
    H.kbs = { kb1: mkKb({ rerankProviderId: 'p1', rerankModel: 'm1' }) }
    H.rerankMode = 'fallback'
    H.bm25 = bm25Fixture
    const { result, diagnostics } = await ragService.retrieveWithDiagnostics(['kb1'], '退款政策')
    expect(H.rerankCalls).toBe(1)
    expect(result.chunks[0]!.chunkId).toBe('relevant')
    expect(diagnostics.degradations.map((d) => d.stage)).toEqual(['rerank'])
  })

  it('LLM 重排成功 ⇒ 不叠加本地词面重排（尊重模型顺序）', async () => {
    H.kbs = { kb1: mkKb({ rerankProviderId: 'p1', rerankModel: 'm1' }) }
    H.rerankMode = 'ok'
    H.bm25 = bm25Fixture
    const { result, diagnostics } = await ragService.retrieveWithDiagnostics(['kb1'], '退款政策')
    expect(result.chunks.map((c) => c.chunkId)).toEqual(['irrelevant', 'relevant'])
    expect(diagnostics.rerankUsed).toBe(true)
    expect(diagnostics.degradations).toEqual([])
  })
})

describe('assembleChunks — 粒度自适应装配', () => {
  const overlap = '共享重叠部分甲乙丙丁戊己'

  it('相邻同文档重叠分块合并：去掉重复重叠段，保留靠前位置与最高分、来源并集', () => {
    const a = chunk({
      chunkId: 'd1-0',
      docId: 'd1',
      kbId: 'kb1',
      seq: 0,
      content: `第一段内容，${overlap}`,
      score: 0.3,
      sources: ['vector']
    })
    const b = chunk({
      chunkId: 'd1-1',
      docId: 'd1',
      kbId: 'kb1',
      seq: 1,
      content: `${overlap}，第二段新内容`,
      score: 0.5,
      sources: ['bm25']
    })
    const out = assembleChunks([b, a])
    expect(out).toHaveLength(1)
    expect(out[0]!.chunkId).toBe('d1-0')
    expect(out[0]!.seq).toBe(0)
    expect(out[0]!.seqEnd).toBe(1)
    expect(out[0]!.content).toBe('第一段内容，共享重叠部分甲乙丙丁戊己，第二段新内容')
    expect(out[0]!.score).toBe(0.5)
    expect([...(out[0]!.sources ?? [])].sort()).toEqual(['bm25', 'vector'])
  })

  it('相邻但无文本重叠（如段落边界）不合并', () => {
    const a = chunk({ chunkId: 'd1-0', docId: 'd1', seq: 0, content: '退款额说明', score: 0.5 })
    const b = chunk({ chunkId: 'd1-1', docId: 'd1', seq: 1, content: '附录', score: 0.4 })
    const out = assembleChunks([a, b])
    expect(out.map((c) => c.chunkId)).toEqual(['d1-0', 'd1-1'])
  })

  it('不同文档即使 seq 相邻、内容重叠也不合并', () => {
    const a = chunk({ chunkId: 'a', docId: 'd1', seq: 0, content: `甲${overlap}`, score: 0.5 })
    const b = chunk({ chunkId: 'b', docId: 'd2', seq: 1, content: `${overlap}乙`, score: 0.4 })
    expect(assembleChunks([a, b])).toHaveLength(2)
  })

  it('合并后超过长度上限就不合并', () => {
    const padA = '甲'.repeat(900 - overlap.length)
    const padB = '乙'.repeat(900 - overlap.length)
    const a = chunk({ chunkId: 'd1-0', docId: 'd1', seq: 0, content: `${padA}${overlap}`, score: 0.5 })
    const b = chunk({ chunkId: 'd1-1', docId: 'd1', seq: 1, content: `${overlap}${padB}`, score: 0.4 })
    expect(`${padA}${overlap}${padB}`.length).toBeGreaterThan(ASSEMBLE_MERGE_MAX_CHARS)
    expect(assembleChunks([a, b])).toHaveLength(2)
  })

  it('三块连续重叠可链式合并', () => {
    const o1 = '重叠部分甲乙丙丁戊己庚'
    const o2 = '另一段重叠子丑寅卯辰巳午'
    const c0 = chunk({ chunkId: 'd1-0', docId: 'd1', seq: 0, content: `开头内容${o1}`, score: 0.5 })
    const c1 = chunk({ chunkId: 'd1-1', docId: 'd1', seq: 1, content: `${o1}中间内容${o2}`, score: 0.4 })
    const c2 = chunk({ chunkId: 'd1-2', docId: 'd1', seq: 2, content: `${o2}结尾内容`, score: 0.3 })
    const out = assembleChunks([c0, c1, c2])
    expect(out).toHaveLength(1)
    expect(out[0]!.content).toBe(`开头内容${o1}中间内容${o2}结尾内容`)
    expect(out[0]!.seq).toBe(0)
    expect(out[0]!.seqEnd).toBe(2)
  })

  it('同内容重复块只留最高分的一条（忽略空白差异）', () => {
    const a = chunk({ chunkId: 'dup-a', content: '重复的段落内容', score: 0.2 })
    const b = chunk({ chunkId: 'dup-b', content: '  重复的段落内容 ', score: 0.9 })
    const out = assembleChunks([a, b])
    expect(out).toHaveLength(1)
    expect(out[0]!.chunkId).toBe('dup-b')
    expect(out[0]!.score).toBe(0.9)
  })

  it('不同库的同内容块不去重（各库独立，互不影响）', () => {
    const a = chunk({ chunkId: 'a', kbId: 'kbA', content: '相同内容', score: 0.5 })
    const b = chunk({ chunkId: 'b', kbId: 'kbB', content: '相同内容', score: 0.4 })
    expect(assembleChunks([a, b])).toHaveLength(2)
  })

  it('Markdown 分块重复的标题前缀在合并时被去掉', () => {
    const a = chunk({ chunkId: 'd1-0', docId: 'd1', seq: 0, content: `# 退款\n正文一${overlap}`, score: 0.5 })
    const b = chunk({ chunkId: 'd1-1', docId: 'd1', seq: 1, content: `# 退款\n${overlap}正文二`, score: 0.4 })
    const out = assembleChunks([a, b])
    expect(out).toHaveLength(1)
    expect(out[0]!.content).toBe(`# 退款\n正文一${overlap}正文二`)
  })
})

describe('检索返回前的装配与编号一致', () => {
  const overlap = '共享重叠部分甲乙丙丁戊己'

  it('topN 内相邻重叠块合并成一条，buildContext 编号与返回 chunks 一致', async () => {
    H.kbs = { kb1: mkKb({ topN: 5 }) }
    H.bm25 = () => [
      chunk({ chunkId: 'd1-0', docId: 'd1', seq: 0, content: `第一段${overlap}`, score: 0 }),
      chunk({ chunkId: 'd1-1', docId: 'd1', seq: 1, content: `${overlap}第二段`, score: 0 })
    ]
    const result = await ragService.retrieve(['kb1'], '退款政策')
    expect(result.chunks).toHaveLength(1)
    expect(result.chunks[0]!.content).toBe(`第一段${overlap}第二段`)
    expect(result.chunks[0]!.docTitle).toBe('某文档')
    const ctx = ragService.buildContext(result.chunks)
    expect(ctx).toContain('[1. 某文档]')
    expect(ctx).not.toContain('[2.')
  })

  it('检索返回前同内容重复块只留最高分', async () => {
    H.kbs = { kb1: mkKb({ topN: 5 }) }
    H.bm25 = () => [
      chunk({ chunkId: 'dup-a', docId: 'd1', seq: 0, content: '同一段内容', score: 0 }),
      chunk({ chunkId: 'dup-b', docId: 'd2', seq: 0, content: '同一段内容', score: 0 })
    ]
    const result = await ragService.retrieve(['kb1'], '退款政策')
    expect(result.chunks).toHaveLength(1)
    expect(result.chunks[0]!.chunkId).toBe('dup-a')
  })
})
