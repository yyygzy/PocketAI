// @vitest-environment jsdom
//
// 搜索防抖 + 长列表窗口化的回归闸门（2026-12-12 体检优化）：
//  · NotesModule 搜索每敲一键即发 IPC ⇒ 加 200ms debounce，迟到响应判据（§311）仍有效；
//  · KbDetail 文档列表全量 map ⇒ 接入 useVirtualizer，但只在「行数够多 + 容器高度可测」时启用，
//    jsdom/未挂载高度为 0 必须走全量渲染（否则按 index 取按钮的旧用例会碎）。
import { describe, it, expect, beforeEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { KbDetail } from '../src/renderer/src/modules/knowledge/KnowledgeModule'
import type { KnowledgeBase, KbDocument } from '../src/shared/types'

const ROOT = join(__dirname, '..')
const kb = (over: Partial<KnowledgeBase> = {}): KnowledgeBase => ({
  id: 'kbVirt', name: '库', description: '', embeddingProviderId: 'p1', embeddingModel: 'm1',
  embeddingDim: 3, chunkSize: 800, chunkOverlap: 200, topK: 20, topN: 5, minScore: 0,
  rerankProviderId: null, rerankModel: null, hydeProviderId: null, hydeModel: null,
  multiQueryProviderId: null, multiQueryModel: null, ocrProviderId: null, ocrModel: null,
  documentCount: 3, chunkCount: 3, createdAt: 0, ...over
})
const doc = (id: string): KbDocument => ({
  id, kbId: 'kbVirt', source: `${id}.md`, sourceType: 'txt', title: `文档${id}`,
  chunkCount: 1, status: 'ready', contentHash: null,
  error: null, enabled: true, createdAt: 0, updatedAt: 0
})

function kbSource(): string {
  return readFileSync(join(ROOT, 'src/renderer/src/modules/knowledge/KnowledgeModule.tsx'), 'utf8')
}
function notesSource(): string {
  return readFileSync(join(__dirname, '..', 'src/renderer/src/modules/notes/NotesModule.tsx'), 'utf-8')
}

describe('§搜索防抖 + 长列表窗口化闸门', () => {
  beforeEach(() => {
    stubPocketai({
      listKbDocuments: () => Promise.resolve([]),
      listProviders: () => Promise.resolve([]),
      listKbAskSessions: () => Promise.resolve([]),
      getKbAskRetention: () => Promise.resolve({ keepCount: 0, keepDays: 0 }),
      onKbAskChunk: () => () => {},
      onKbAskDone: () => () => {},
      onKbAskError: () => () => {},
      reindexKbDocument: () => Promise.resolve({ ok: true }),
      deleteKbDocument: () => Promise.resolve({ ok: true }),
      setKbDocumentEnabled: () => Promise.resolve({ ok: true })
    })
  })

  it('NotesModule 搜索必须 200ms 防抖，且保留 keywordRef 迟到守卫', () => {
    const src = notesSource()
    expect(src).toMatch(/setTimeout\(\(\) => load\(keyword\), 200\)/)
    expect(src).toMatch(/clearTimeout\(timer\)/)
    expect(src, '迟到响应判据仍在（§311 不能被防抖顶掉）').toMatch(/keywordRef\.current/)
  })

  it('KbDetail 文档列表窗口化判据：useVirtualizer + 行数阈值 + 高度可测才启用', () => {
    const src = kbSource()
    expect(src).toMatch(/useVirtualizer/)
    expect(src).toMatch(/docs\.length >= 80/)
    expect(src).toMatch(/viewportHeight > 0/)
    expect(src, 'jsdom 高度 0 时必须保留全量渲染分支').toMatch(/docs\.map/)
    expect(src).toMatch(/getVirtualItems\(\)/)
    expect(src).toMatch(/measureElement/)
  })

  it('jsdom（高度为 0）下文档列表全量渲染：3 篇都在屏上，窗口化不误伤', async () => {
    stubPocketai({
      listKbDocuments: () => Promise.resolve([doc('d1'), doc('d2'), doc('d3')]),
      listProviders: () => Promise.resolve([]),
      listKbAskSessions: () => Promise.resolve([]),
      getKbAskRetention: () => Promise.resolve({ keepCount: 0, keepDays: 0 }),
      onKbAskChunk: () => () => {},
      onKbAskDone: () => () => {},
      onKbAskError: () => () => {}
    })
    // viewportHeight 默认 0（无 ResizeObserver / clientHeight=0），useWindowing=false
    mountWithProviders(<KbDetail kb={kb()} onChanged={() => {}} />)
    await waitFor(() => expect(screen.getByText('文档d1')).toBeTruthy())
    expect(screen.getByText('文档d2')).toBeTruthy()
    expect(screen.getByText('文档d3')).toBeTruthy()
  })
})
