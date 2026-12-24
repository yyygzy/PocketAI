// V4-Iter-568 加固回归：
// 1) kb-eval-runner：k 为 NaN/小数/越界时规整成 [1, 50] 整数（不再让 LIMIT 报 datatype mismatch 或指标变 NaN）；
// 2) privacy-signal：超大文本附件只拼接装得下的部分，不先整份复制进内存（输出前缀与旧口径一致）；
// 3) tool-preview：MCP schema 的 description（外部内容）截断到 400 字，不整份带进审批 IPC 载荷。
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildPrivacyScanText, detectPrivacySignal, MAX_PRIVACY_SCAN_CHARS } from '../src/shared/privacy-signal'
import { buildToolPreviewFields } from '../src/shared/tool-preview'

const mocks = vi.hoisted(() => ({
  retrieve: vi.fn(),
  kb: {
    id: 'kb1',
    topN: 4,
    embeddingProviderId: 'p',
    embeddingModel: 'm'
  } as Record<string, unknown>,
  docs: [{ id: 'd1', enabled: true, title: 'T', source: 's' }]
}))

vi.mock('../src/main/db/repositories/kb.repo', () => ({
  kbRepo: { get: (id: string) => (id === 'kb1' ? mocks.kb : null) }
}))
vi.mock('../src/main/db/repositories/kb-doc.repo', () => ({
  kbDocRepo: { list: () => mocks.docs }
}))
vi.mock('../src/main/knowledge/rag', () => ({
  ragService: { retrieve: mocks.retrieve }
}))
vi.mock('../src/main/steward/perf-probe', () => ({
  recordPerf: () => {},
  logPerfDebug: () => {}
}))

import { runKbEvalSet } from '../src/main/knowledge/kb-eval-runner'

// ---------- 1) 评测 k 规整 ----------

describe('runKbEvalSet k 非整数/非有限数规整', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-kb-eval-568-'))
  const setFile = path.join(dir, 'set.json')

  beforeAll(() => {
    fs.writeFileSync(
      setFile,
      JSON.stringify({
        version: 1,
        kbId: 'kb1',
        name: '卷子',
        cases: [{ id: 'c1', query: '退款', expected: [{ docId: 'd1' }] }]
      }),
      'utf8'
    )
    mocks.retrieve.mockResolvedValue({ chunks: [{ docId: 'd1', seq: 0, docTitle: 'T' }] })
  })

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const runWithK = async (k: unknown) => {
    mocks.retrieve.mockClear()
    const r = await runKbEvalSet({ kbId: 'kb1', filePath: setFile, k: k as number | undefined })
    const passedTopN = (mocks.retrieve.mock.calls[0]![2] as { topN: number }).topN
    return { topN: passedTopN, metricK: r.metrics.k, recall: r.metrics.recallAtK }
  }

  it('k=NaN 回落该库 topN（4），检索与指标都不再是 NaN', async () => {
    const { topN, metricK, recall } = await runWithK(Number.NaN)
    expect(topN).toBe(4)
    expect(metricK).toBe(4)
    expect(Number.isFinite(recall)).toBe(true)
  })

  it('k=2.7 取整为 2；k=0 / -3 夹到 1；k=999 夹到 50；k=Infinity 按硬上限 50', async () => {
    expect((await runWithK(2.7)).topN).toBe(2)
    expect((await runWithK(0)).topN).toBe(1)
    expect((await runWithK(-3)).topN).toBe(1)
    expect((await runWithK(999)).topN).toBe(50)
    expect((await runWithK(Number.POSITIVE_INFINITY)).topN).toBe(50)
  })

  it('k 不传用库 topN；库 topN 也是 NaN 时回落默认 5', async () => {
    expect((await runWithK(undefined)).topN).toBe(4)
    mocks.kb.topN = Number.NaN
    try {
      const r = await runWithK(undefined)
      expect(r.topN).toBe(5)
      expect(r.metricK).toBe(5)
    } finally {
      mocks.kb.topN = 4
    }
  })
})

// ---------- 2) 隐私扫描拼接 ----------

describe('buildPrivacyScanText 超大附件只拼装得下的部分', () => {
  it('输出长度恰为上限，前缀与旧口径一致（输入 + 换行 + 附件前段）', () => {
    const huge = 'x'.repeat(MAX_PRIVACY_SCAN_CHARS + 50_000)
    const scan = buildPrivacyScanText('摘要', [{ type: 'text', data: huge }])
    expect(scan.length).toBe(MAX_PRIVACY_SCAN_CHARS)
    expect(scan).toBe(`摘要\n${'x'.repeat(MAX_PRIVACY_SCAN_CHARS - 3)}`)
  })

  it('多个附件按剩余容量依次填充，后续附件不再追加', () => {
    const scan = buildPrivacyScanText('a', [
      { type: 'text', data: 'b'.repeat(MAX_PRIVACY_SCAN_CHARS - 2) },
      { type: 'text', data: 'c'.repeat(1000) }
    ])
    expect(scan.length).toBe(MAX_PRIVACY_SCAN_CHARS)
    expect(scan).toBe(`a\n${'b'.repeat(MAX_PRIVACY_SCAN_CHARS - 2)}`)
  })

  it('保留前缀里的敏感信息仍能被识别', () => {
    const huge = `${'y'.repeat(100)}13800138000${'z'.repeat(MAX_PRIVACY_SCAN_CHARS)}`
    const scan = buildPrivacyScanText('帮我看看', [{ type: 'text', data: huge }])
    expect(scan.length).toBe(MAX_PRIVACY_SCAN_CHARS)
    expect(detectPrivacySignal(scan)).not.toBeNull()
  })
})

// ---------- 3) 审批预览 schema 描述截断 ----------

describe('buildToolPreviewFields schema description 截断', () => {
  it('超长 description 截断到 400 字加省略号，label 仍取前 40 字', () => {
    const long = '描'.repeat(1000)
    const schema = { type: 'object', properties: { q: { type: 'string', description: long } } }
    const fields = buildToolPreviewFields({ q: 'x' }, undefined, schema)
    expect(fields![0]!.description!.length).toBe(401)
    expect(fields![0]!.description!.endsWith('…')).toBe(true)
    expect(fields![0]!.label!.length).toBe(41)
  })

  it('恰好 400 字的 description 原样保留（不加省略号）', () => {
    const exact = '描'.repeat(400)
    const schema = { type: 'object', properties: { q: { type: 'string', description: exact } } }
    const fields = buildToolPreviewFields({ q: 'x' }, undefined, schema)
    expect(fields![0]!.description).toBe(exact)
  })
})
