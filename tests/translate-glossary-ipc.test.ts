// 术语表管理增强（P2-2）：去重 / 编辑 / 导入导出
// 主进程 IPC 行为：重复术语拒绝、更新落库与冲突检查、JSON 导出与导入（坏行/重复跳过）。
// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (e: unknown, ...args: unknown[]) => unknown>(),
  savePath: '',
  openPaths: [] as string[],
  seq: 0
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

vi.mock('../src/main/db/repositories/translation.repo', () => {
  const terms: Array<{
    id: string
    sourceTerm: string
    targetTerm: string
    sourceLang: string
    targetLang: string
    createdAt: number
  }> = []
  return {
    __terms: terms,
    translationRepo: {
      historyList: () => [],
      historyDelete: () => {},
      historyClear: () => {},
      glossaryList: () => terms,
      glossaryAdd: (input: {
        sourceTerm: string
        targetTerm: string
        sourceLang: string
        targetLang: string
      }) => {
        const term = { id: `g${++mocks.seq}`, ...input, createdAt: 1 }
        terms.push(term)
        return term
      },
      glossaryUpdate: (
        id: string,
        input: { sourceTerm: string; targetTerm: string; sourceLang: string; targetLang: string }
      ) => {
        const i = terms.findIndex((t) => t.id === id)
        if (i < 0) return null
        terms[i] = { ...terms[i]!, ...input }
        return terms[i]!
      },
      glossaryDelete: () => {}
    }
  }
})

vi.mock('../src/main/ipc/broadcast', () => ({ broadcast: vi.fn() }))

import { IPC } from '../src/shared/types'
import { registerTranslateHandlers } from '../src/main/ipc/handlers/translate'

const call = (channel: string, ...args: unknown[]) =>
  mocks.handlers.get(channel)!({ sender: null }, ...args) as Promise<any>

let tmpDir = ''

beforeEach(async () => {
  mocks.handlers.clear()
  mocks.savePath = ''
  mocks.openPaths = []
  mocks.seq = 0
  registerTranslateHandlers()
  const mod = await import('../src/main/db/repositories/translation.repo')
  ;(mod as unknown as { __terms: unknown[] }).__terms.length = 0
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-glossary-'))
})

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('术语表去重与编辑', () => {
  it('同语向重复术语（忽略大小写/首尾空白）被拒绝', async () => {
    const first = await call(IPC.GLOSSARY_SAVE, {
      sourceTerm: 'Artificial Intelligence',
      targetTerm: '人工智能',
      sourceLang: 'en',
      targetLang: 'zh'
    })
    expect(first.id).toBe('g1')

    const dup = await call(IPC.GLOSSARY_SAVE, {
      sourceTerm: '  artificial intelligence ',
      targetTerm: '人工智能2',
      sourceLang: 'en',
      targetLang: 'zh'
    })
    expect(dup.ok).toBe(false)
    expect(String(dup.error)).toContain('GLOSSARY_DUPLICATE')
  })

  it('不同语向允许同源词；编辑时可改内容，但与别的条目冲突仍被拒绝', async () => {
    const a = await call(IPC.GLOSSARY_SAVE, {
      sourceTerm: 'AI',
      targetTerm: '人工智能',
      sourceLang: 'en',
      targetLang: 'zh'
    })
    const b = await call(IPC.GLOSSARY_SAVE, {
      sourceTerm: 'AI',
      targetTerm: '人工知能',
      sourceLang: 'en',
      targetLang: 'ja'
    })
    expect(b.id).toBe('g2')

    const updated = await call(IPC.GLOSSARY_UPDATE, a.id, {
      sourceTerm: 'AI',
      targetTerm: '人工智能（AI）',
      sourceLang: 'en',
      targetLang: 'zh'
    })
    expect(updated.targetTerm).toBe('人工智能（AI）')

    // 把 b 改成与 a 同语向同源词 → 冲突
    const conflict = await call(IPC.GLOSSARY_UPDATE, b.id, {
      sourceTerm: 'AI',
      targetTerm: 'AI',
      sourceLang: 'en',
      targetLang: 'zh'
    })
    expect(conflict.ok).toBe(false)
    expect(String(conflict.error)).toContain('GLOSSARY_DUPLICATE')

    const missing = await call(IPC.GLOSSARY_UPDATE, 'nope', {
      sourceTerm: 'X',
      targetTerm: 'Y',
      sourceLang: 'en',
      targetLang: 'zh'
    })
    expect(missing.ok).toBe(false)
    expect(String(missing.error)).toContain('GLOSSARY_NOT_FOUND')
  })
})

describe('术语表导入导出', () => {
  it('导出写入 JSON，可被导入读回；坏行与重复跳过', async () => {
    await call(IPC.GLOSSARY_SAVE, {
      sourceTerm: 'term-a',
      targetTerm: '术语A',
      sourceLang: 'en',
      targetLang: 'zh'
    })
    mocks.savePath = path.join(tmpDir, 'glossary.json')
    const exported = await call(IPC.GLOSSARY_EXPORT)
    expect(exported.ok).toBe(true)
    expect(exported.count).toBe(1)
    const json = JSON.parse(fs.readFileSync(mocks.savePath, 'utf8'))
    expect(json.terms[0]).toEqual({
      sourceTerm: 'term-a',
      targetTerm: '术语A',
      sourceLang: 'en',
      targetLang: 'zh'
    })

    // 导出文件里本来就含库中已有的 term-a，再追加重复项、缺字段项、合法新项
    json.terms.push(
      { sourceTerm: 'term-a', targetTerm: '重复', sourceLang: 'en', targetLang: 'zh' },
      { sourceTerm: 'bad', sourceLang: 'en', targetLang: 'zh' },
      { sourceTerm: 'term-b', targetTerm: '术语B', sourceLang: 'en', targetLang: 'ja' }
    )
    const importPath = path.join(tmpDir, 'import.json')
    fs.writeFileSync(importPath, JSON.stringify(json))
    mocks.openPaths = [importPath]
    const imported = await call(IPC.GLOSSARY_IMPORT)
    // 已有 term-a、文件内重复 term-a、缺字段 bad 各跳 1 条
    expect(imported).toEqual({ ok: true, imported: 1, skipped: 3 })

    const list = await call(IPC.GLOSSARY_LIST)
    expect(list.map((g: { sourceTerm: string }) => g.sourceTerm)).toEqual(['term-a', 'term-b'])
  })

  it('非法 JSON 返回 GLOSSARY_IMPORT_INVALID；取消导出返回 canceled', async () => {
    const badPath = path.join(tmpDir, 'bad.json')
    fs.writeFileSync(badPath, '{not json')
    mocks.openPaths = [badPath]
    const bad = await call(IPC.GLOSSARY_IMPORT)
    expect(bad.ok).toBe(false)
    expect(String(bad.error)).toContain('GLOSSARY_IMPORT_INVALID')

    mocks.savePath = ''
    const canceled = await call(IPC.GLOSSARY_EXPORT)
    expect(canceled).toEqual({ ok: true, canceled: true })
  })
})
