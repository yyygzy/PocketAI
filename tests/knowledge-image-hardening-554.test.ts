// V4-Iter-554：知识库分块/同步/检索日志 + 图片默认文件名 加固定向回归
// ① chunkText / splitToCharBudget（经 enforceTokenBudget）切点落在代理对中间时不产孤立代理项（旧实现会把 emoji 切成两半）
// ② retrieval-log clipRedacted 截断超长错误/降级原因时不切代理对
// ③ checkKbFileUpdates 的 issues 按契约「changed 在前、missing 在后」排序（旧实现按文档原序，missing 可能排在 changed 前）
// ④ defaultImageFileName 对带内部点的 Windows 保留设备名（CON.foo.txt / nul.a.b.png）同样前置下划线
// ⑤ fts-query 的 buildFtsMatchQuery / buildShortFtsMatchQuery 在无可产出的词项（maxTerms<=0）时返回 null，不返回空串
import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const H = vi.hoisted(() => ({ docs: [] as Array<Record<string, unknown>> }))

vi.mock('../src/main/steward/perf-probe', () => ({ logPerfDebug: vi.fn() }))
vi.mock('../src/main/db/repositories/kb-doc.repo', () => ({
  kbDocRepo: { list: () => H.docs }
}))

import { chunkText, enforceTokenBudget, estimateTokens } from '../src/main/knowledge/chunker'
import {
  sanitizeRetrievalError,
  summarizeRetrievalDegradations,
  RETRIEVAL_LOG_REASON_MAX_CHARS,
  RETRIEVAL_LOG_ERROR_MAX_CHARS
} from '../src/main/knowledge/retrieval-log'
import { checkKbFileUpdates, hashFile } from '../src/main/knowledge/sync-check'
import { defaultImageFileName } from '../src/main/images/data-url'
import { buildFtsMatchQuery, buildShortFtsMatchQuery } from '../src/main/knowledge/fts-query'

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

const tmpDirs: string[] = []
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  H.docs = []
})

describe('① chunker：切点不落在代理对中间', () => {
  it('chunkText 无边界整块切落在 emoji 中间：整对并入前块，不产孤立代理项', () => {
    const text = `${'a'.repeat(4)}😀${'b'.repeat(5)}` // 11 码元，chunkSize=5 时切点正落在 😀 两个码元之间
    const chunks = chunkText(text, { chunkSize: 5, chunkOverlap: 0 })
    expect(chunks.map((c) => c.content)).toEqual(['aaaa😀', 'bbbbb'])
    expect(chunks.every((c) => !LONE_SURROGATE.test(c.content))).toBe(true)
  })

  it('chunkText 重叠回退点落在 emoji 中间：让开代理对，仍不产孤立代理项', () => {
    const text = `x${'😀'.repeat(3)}y`
    const chunks = chunkText(text, { chunkSize: 5, chunkOverlap: 3 })
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.every((c) => !LONE_SURROGATE.test(c.content))).toBe(true)
    expect(chunks[0]!.content.startsWith('x')).toBe(true)
    expect(chunks.at(-1)!.content.endsWith('y')).toBe(true)
    expect(chunks.some((c) => c.content.includes('😀'))).toBe(true)
  })

  it('enforceTokenBudget 按字符预算切超长块：不在 emoji 中间断、拼回原文一致、仍不超预算', () => {
    const src = `a${'😀'.repeat(3)}b`
    const out = enforceTokenBudget([{ content: src, sequence: 0 }], 4)
    expect(out.length).toBeGreaterThan(1)
    expect(out.every((c) => !LONE_SURROGATE.test(c.content))).toBe(true)
    expect(out.every((c) => estimateTokens(c.content) <= 4)).toBe(true)
    expect(out.map((c) => c.content).join('')).toBe(src)
    expect(out.map((c) => c.sequence)).toEqual(out.map((_, i) => i))
  })
})

describe('② retrieval-log：截断不切代理对', () => {
  it('错误摘要上限 300：截断点落在 emoji 中间时退一位，不产孤立代理项', () => {
    const err = `${'a'.repeat(298)}😀tail` // 298 + 2 + 4 码元；旧实现在第 299 个码元切断留下高代理
    const out = sanitizeRetrievalError(err)!
    expect(out.endsWith('…')).toBe(true)
    expect(out.length).toBeLessThanOrEqual(RETRIEVAL_LOG_ERROR_MAX_CHARS)
    expect(LONE_SURROGATE.test(out)).toBe(false)
  })

  it('降级原因上限 160：同样退位，不产孤立代理项', () => {
    const reason = `${'b'.repeat(158)}🚀tail`
    const out = summarizeRetrievalDegradations([{ stage: 'rerank', reason }])[0]!.reason
    expect(out.endsWith('…')).toBe(true)
    expect(out.length).toBeLessThanOrEqual(RETRIEVAL_LOG_REASON_MAX_CHARS)
    expect(LONE_SURROGATE.test(out)).toBe(false)
  })
})

describe('③ sync-check：issues 按契约 changed 在前、missing 在后', () => {
  it('缺失与变更交错时 changed 全部排在 missing 之前，同类保持原文档顺序，unchanged 单独计数', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-sync-554-'))
    tmpDirs.push(dir)
    const changedFile = path.join(dir, 'changed.md')
    const sameFile = path.join(dir, 'same.md')
    fs.writeFileSync(changedFile, 'new content')
    fs.writeFileSync(sameFile, 'same content')
    const sameHash = await hashFile(sameFile)
    H.docs = [
      { id: 'd1', sourceType: 'file', contentHash: 'deadbeef', source: path.join(dir, 'missing-a.md'), title: '先出现的丢失文档' },
      { id: 'd2', sourceType: 'file', contentHash: 'oldhash', source: changedFile, title: '已变更文档' },
      { id: 'd3', sourceType: 'file', contentHash: sameHash, source: sameFile, title: '未变更文档' },
      { id: 'd4', sourceType: 'file', contentHash: 'whatever', source: path.join(dir, 'missing-b.md'), title: '' }
    ]
    const r = await checkKbFileUpdates('kb1')
    expect(r.checked).toBe(4)
    expect(r.unchanged).toBe(1)
    expect(r.issues.map((i) => i.kind)).toEqual(['changed', 'missing', 'missing'])
    expect(r.issues.map((i) => i.docId)).toEqual(['d2', 'd1', 'd4'])
    expect(r.issues[2]!.title).toBe(path.join(dir, 'missing-b.md')) // 空标题兜底 source
  })
})

describe('④ defaultImageFileName：带内部点的 Windows 保留设备名同样规避', () => {
  it('CON.foo.txt / nul.a.b.png 前置下划线', () => {
    expect(defaultImageFileName('CON.foo.txt', 'png')).toBe('_CON.foo.txt')
    expect(defaultImageFileName('nul.a.b.png', 'png')).toBe('_nul.a.b.png')
  })

  it('非保留名不误伤（console.txt / COM10.txt）', () => {
    expect(defaultImageFileName('console.txt', 'png')).toBe('console.txt')
    expect(defaultImageFileName('COM10.txt', 'png')).toBe('COM10.txt')
  })

  it('既有口径不变：裸 CON / com1.jpg 仍前置下划线', () => {
    expect(defaultImageFileName('CON', 'png')).toBe('_CON.png')
    expect(defaultImageFileName('com1.jpg', 'jpg')).toBe('_com1.jpg')
  })
})

describe('⑤ fts-query：无可产出词项时返回 null 而非空串', () => {
  it('buildFtsMatchQuery：maxTerms=0 / 负数 → null', () => {
    expect(buildFtsMatchQuery('how does BM25 work', 0)).toBeNull()
    expect(buildFtsMatchQuery('how does BM25 work', -1)).toBeNull()
    expect(buildFtsMatchQuery('向量检索', 0)).toBeNull()
  })

  it('buildShortFtsMatchQuery：maxTerms=0 / 负数 → null', () => {
    expect(buildShortFtsMatchQuery('内存 abc', 0)).toBeNull()
    expect(buildShortFtsMatchQuery('内存 abc', -1)).toBeNull()
  })

  it('maxTerms=2 仍正常截断为 2 个词项', () => {
    const q = buildFtsMatchQuery('how does BM25 work', 2)!
    expect(q.split(' OR ')).toHaveLength(2)
  })
})
