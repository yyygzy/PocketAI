// 文档导入与双语稿导出（P2-3）
// 主进程 IPC 行为：多文件读取/合并/截断、空文档报错、双语稿 Markdown 对照与回退格式。
// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (e: unknown, ...args: unknown[]) => unknown>(),
  savePath: '',
  openPaths: [] as string[]
}))

vi.mock('electron', () => ({
  app: { isPackaged: false, getLocale: () => 'zh-CN', getPath: () => '', getAppPath: () => process.cwd() },
  ipcMain: {
    handle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => mocks.handlers.set(ch, fn)
  },
  BrowserWindow: class {
    static getAllWindows() {
      return [{}]
    }
    static fromWebContents() {
      return {}
    }
  },
  dialog: {
    showMessageBox: async () => ({ response: 1 }),
    showSaveDialog: async () => ({ canceled: !mocks.savePath, filePath: mocks.savePath }),
    showOpenDialog: async () => ({
      canceled: mocks.openPaths.length === 0,
      filePaths: mocks.openPaths
    })
  }
}))

vi.mock('../src/main/translate/translate-service', () => ({
  runTranslate: vi.fn(),
  abortTranslate: vi.fn()
}))

vi.mock('../src/main/db/repositories/translation.repo', () => ({
  translationRepo: {
    historyList: () => [],
    historyDelete: () => {},
    historyClear: () => {},
    glossaryList: () => [],
    historyFindMatch: () => null,
    glossaryAdd: (v: unknown) => v,
    glossaryUpdate: () => null,
    glossaryDelete: () => {}
  }
}))

vi.mock('../src/main/ipc/broadcast', () => ({ broadcast: vi.fn() }))

import { IPC } from '../src/shared/types'
import { TRANSLATE_MAX_TEXT_CHARS } from '../src/shared/schemas/translate'
import {
  registerTranslateHandlers,
  buildBilingualMarkdown
} from '../src/main/ipc/handlers/translate'

const call = (channel: string, ...args: unknown[]) =>
  mocks.handlers.get(channel)!({ sender: null }, ...args) as Promise<any>

let tmpDir = ''

beforeEach(async () => {
  mocks.handlers.clear()
  mocks.savePath = ''
  mocks.openPaths = []
  registerTranslateHandlers()
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-doc-'))
})

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('文档导入', () => {
  it('多文件批量读取：去 BOM 并以空行合并，返回数量', async () => {
    const a = path.join(tmpDir, 'a.md')
    const b = path.join(tmpDir, 'b.txt')
    fs.writeFileSync(a, '\uFEFF# 标题\n\n第一段')
    fs.writeFileSync(b, 'Second doc')
    mocks.openPaths = [a, b]

    const r = await call(IPC.TRANSLATE_IMPORT_DOCUMENT)
    expect(r).toEqual({
      ok: true,
      text: '# 标题\n\n第一段\n\nSecond doc',
      truncated: false,
      count: 2
    })
  })

  it('超出上限时截断并标记 truncated；空文档返回 DOCUMENT_IMPORT_EMPTY', async () => {
    const big = path.join(tmpDir, 'big.txt')
    fs.writeFileSync(big, 'x'.repeat(TRANSLATE_MAX_TEXT_CHARS + 50))
    mocks.openPaths = [big]
    const r = await call(IPC.TRANSLATE_IMPORT_DOCUMENT)
    expect(r.ok).toBe(true)
    expect(r.truncated).toBe(true)
    expect(r.text.length).toBe(TRANSLATE_MAX_TEXT_CHARS)

    const empty = path.join(tmpDir, 'empty.txt')
    fs.writeFileSync(empty, '   \n')
    mocks.openPaths = [empty]
    const bad = await call(IPC.TRANSLATE_IMPORT_DOCUMENT)
    expect(bad.ok).toBe(false)
    expect(String(bad.error)).toContain('DOCUMENT_IMPORT_EMPTY')

    mocks.openPaths = []
    const canceled = await call(IPC.TRANSLATE_IMPORT_DOCUMENT)
    expect(canceled).toEqual({ ok: true, canceled: true })
  })
})

describe('双语稿导出', () => {
  it('段落数一致时逐段对照，并按界面语言输出标题', () => {
    const md = buildBilingualMarkdown(
      {
        sourceText: '第一段\n\n第二段',
        targetText: 'First\n\nSecond',
        sourceLang: 'zh',
        targetLang: 'en',
        style: 'standard',
        lang: 'en'
      },
      'zh-CN'
    )
    expect(md).toContain('# Bilingual Draft')
    expect(md).toContain('## Source\n\n第一段\n\n## Translation\n\nFirst')
    expect(md).toContain('## Source\n\n第二段\n\n## Translation\n\nSecond')
    expect(md).toContain('\n\n---\n\n')
  })

  it('段落数不一致时回退为原文/译文两段式，避免错位配对', () => {
    const md = buildBilingualMarkdown(
      {
        sourceText: '第一段\n\n第二段',
        targetText: 'One paragraph only',
        sourceLang: 'zh',
        targetLang: 'en',
        style: 'standard',
        lang: 'zh'
      },
      'en-US'
    )
    expect(md).toContain('# 双语对照稿')
    expect(md).toContain('## 原文\n\n第一段\n\n第二段')
    expect(md).toContain('## 译文\n\nOne paragraph only')
    expect(md).not.toContain('---')
  })

  it('IPC 导出写入 Markdown 文件；取消返回 canceled', async () => {
    mocks.savePath = path.join(tmpDir, 'bilingual.md')
    const payload = {
      sourceText: '你好',
      targetText: 'Hello',
      sourceLang: 'zh',
      targetLang: 'en',
      style: 'fluent',
      lang: 'zh'
    }
    const r = await call(IPC.TRANSLATE_EXPORT_BILINGUAL, payload)
    expect(r).toEqual({ ok: true, path: mocks.savePath })
    const content = fs.readFileSync(mocks.savePath, 'utf8')
    expect(content).toContain('# 双语对照稿')
    expect(content).toContain('zh → en · fluent')
    expect(content).toContain('## 原文\n\n你好')
    expect(content).toContain('## 译文\n\nHello')

    mocks.savePath = ''
    const canceled = await call(IPC.TRANSLATE_EXPORT_BILINGUAL, payload)
    expect(canceled).toEqual({ ok: true, canceled: true })
  })
})
