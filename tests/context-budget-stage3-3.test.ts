// 路线③ 阶段3：知识注入字符预算（buildContextWithinBudget 纯函数）
// 语义：按排名装入完整分块；超预算的靠后分块不注入并标 truncated；首条即超预算时保留首条并截断正文补「…」；
// 返回的 chunks 是实际注入列表，供调用方生成与编号一一对应的 sources。
import { describe, it, expect, vi } from 'vitest'

vi.mock('../src/main/db/repositories/kb.repo', () => ({ kbRepo: { get: () => undefined } }))
vi.mock('../src/main/db/repositories/kb-chunk.repo', () => ({ kbChunkRepo: {} }))
vi.mock('../src/main/db/repositories/kb-doc.repo', () => ({ kbDocRepo: {} }))
vi.mock('../src/main/knowledge/embedding', () => ({ embedQuery: vi.fn() }))
vi.mock('../src/main/providers/manager', () => ({
  providerManager: { getAdapter: () => null }
}))
vi.mock('../src/main/steward/perf-probe', () => ({ recordPerf: vi.fn(), logPerfDebug: vi.fn() }))

import {
  ragService,
  KNOWLEDGE_CONTEXT_MAX_CHARS,
  KNOWLEDGE_CONTEXT_MIN_CHARS,
  resolveKnowledgeContextMaxChars
} from '../src/main/knowledge/rag'
import type { RetrievedChunk } from '../src/shared/types'

function chunk(id: string, content: string, docTitle = `文档${id}`): RetrievedChunk {
  return { chunkId: id, docId: `doc-${id}`, kbId: 'kb1', seq: 0, docTitle, content, score: 0.5 }
}

describe('resolveKnowledgeContextMaxChars — P0-1 动态知识预算', () => {
  it('未声明窗口沿用默认 6000 字（旧行为不变）', () => {
    expect(resolveKnowledgeContextMaxChars(null)).toBe(KNOWLEDGE_CONTEXT_MAX_CHARS)
  })

  it('小窗口按可用窗口收紧：8k / 输出预留 4096 ⇒ 约 668 字', () => {
    expect(resolveKnowledgeContextMaxChars(8000, 4096)).toBe(668)
  })

  it('大窗口回到 6000 字上限；极小窗口兜底到最小 400 字', () => {
    expect(resolveKnowledgeContextMaxChars(128_000, 4096)).toBe(KNOWLEDGE_CONTEXT_MAX_CHARS)
    expect(resolveKnowledgeContextMaxChars(4000, 4096)).toBe(KNOWLEDGE_CONTEXT_MIN_CHARS)
  })
})

describe('buildContextWithinBudget — 知识注入字符预算', () => {
  it('空列表返回空串、空分块、未截断', () => {
    expect(ragService.buildContextWithinBudget([])).toEqual({ text: '', chunks: [], truncated: false })
  })

  it('预算充足：文本与 buildContext 一致，分块原样返回（同一引用），未截断', () => {
    const chunks = [chunk('a', '内容A'), chunk('b', '内容B')]
    const out = ragService.buildContextWithinBudget(chunks)
    expect(out.truncated).toBe(false)
    expect(out.chunks).toBe(chunks)
    expect(out.text).toBe(ragService.buildContext(chunks))
  })

  it('预算不足：保留能完整装入的最大前缀，靠后分块不注入，编号连续', () => {
    const a = chunk('a', '甲'.repeat(100))
    const b = chunk('b', '乙'.repeat(100))
    const c = chunk('c', '丙'.repeat(100))
    const maxChars = ragService.buildContext([a]).length
    const out = ragService.buildContextWithinBudget([a, b, c], maxChars)
    expect(out.truncated).toBe(true)
    expect(out.chunks).toEqual([a])
    expect(out.text).toBe(ragService.buildContext([a]))
    expect(out.text.length).toBeLessThanOrEqual(maxChars)
    expect(out.text).not.toContain('[2.')
    expect(out.text).not.toContain('乙')
  })

  it('多条能装入时保留前缀并保持 [1][2] 编号，丢掉第 3 条', () => {
    const a = chunk('a', '甲'.repeat(2000))
    const b = chunk('b', '乙'.repeat(2000))
    const c = chunk('c', '丙'.repeat(2000))
    const out = ragService.buildContextWithinBudget([a, b, c], KNOWLEDGE_CONTEXT_MAX_CHARS)
    expect(out.truncated).toBe(true)
    expect(out.chunks.map((x) => x.chunkId)).toEqual(['a', 'b'])
    expect(out.text).toContain('[1. 文档a]')
    expect(out.text).toContain('[2. 文档b]')
    expect(out.text).not.toContain('[3.')
    expect(out.text.length).toBeLessThanOrEqual(KNOWLEDGE_CONTEXT_MAX_CHARS)
  })

  it('首条即超预算：保留首条并截断正文补「…」，文本不超过预算', () => {
    const huge = chunk('huge', '长'.repeat(5000), '超长文档')
    const maxChars = 1000
    const out = ragService.buildContextWithinBudget([huge], maxChars)
    expect(out.truncated).toBe(true)
    expect(out.chunks).toHaveLength(1)
    expect(out.chunks[0]!.chunkId).toBe('huge')
    expect(out.chunks[0]!.content.length).toBeLessThan(5000)
    expect(out.chunks[0]!.content.endsWith('…')).toBe(true)
    expect(out.text.length).toBeLessThanOrEqual(maxChars)
    expect(out.text).toContain('[1. 超长文档]')
    // 原对象不被修改
    expect(huge.content.length).toBe(5000)
  })

  it('默认预算为 6000 字符：超长命中按默认预算截断', () => {
    const chunks = [chunk('a', '甲'.repeat(4000)), chunk('b', '乙'.repeat(4000))]
    const out = ragService.buildContextWithinBudget(chunks)
    expect(out.truncated).toBe(true)
    expect(out.chunks.map((x) => x.chunkId)).toEqual(['a'])
    expect(out.text.length).toBeLessThanOrEqual(KNOWLEDGE_CONTEXT_MAX_CHARS)
  })
})
