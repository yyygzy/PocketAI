// V4-Iter-535：导出临时文件与附件入库失败清理回归
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const H = vi.hoisted(() => ({
  TMP: '',
  writeCalls: [] as Array<{ p: unknown; opts: unknown }>
}))
H.TMP = path.join(os.tmpdir(), 'pocketai-535-export')

vi.mock('electron', () => ({
  app: { getPath: () => H.TMP },
  BrowserWindow: class {
    webContents = {
      printToPDF: async () => new Uint8Array([1, 2, 3]),
      setWindowOpenHandler: () => {},
      on: () => {}
    }
    loadURL = async () => {}
    loadFile = async () => {}
    isDestroyed = () => false
    destroy = () => {}
  }
}))

vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../src/main/db/repositories/kb-doc.repo', () => ({
  kbDocRepo: { insert: vi.fn(), delete: vi.fn(), listIdsBySource: vi.fn(() => []) }
}))
vi.mock('../src/main/db/repositories/message.repo', () => ({
  messageRepo: { getById: vi.fn(() => ({ id: 'm1' })) }
}))
vi.mock('../src/main/knowledge/ingestion', () => ({
  ingestionService: { ingestText: vi.fn(async () => {}) }
}))
vi.mock('../src/main/knowledge/ocr', () => ({
  ocrImageDataUrl: vi.fn(async () => 'OCR正文')
}))

import { writeDragTempFile } from '../src/main/export/drag-temp'
import { htmlToPdf } from '../src/main/export/pdf'
import { ingestAttachmentsToKb } from '../src/main/attachment/attachment-ingestion'
import { kbDocRepo } from '../src/main/db/repositories/kb-doc.repo'
import { ingestionService } from '../src/main/knowledge/ingestion'

beforeEach(() => {
  fs.rmSync(H.TMP, { recursive: true, force: true })
  fs.mkdirSync(H.TMP, { recursive: true })
  H.writeCalls = []
  vi.mocked(kbDocRepo.insert).mockReset()
  vi.mocked(kbDocRepo.delete).mockReset()
  vi.mocked(ingestionService.ingestText).mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(H.TMP, { recursive: true, force: true })
})

describe('导出临时文件清理（V4-Iter-535）', () => {
  it('P1：writeDragTempFile 写失败时删掉已创建的半截敏感文件', () => {
    const dir = path.join(H.TMP, 'drag')
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation(((...args: unknown[]) => {
      H.writeCalls.push({ p: args[0], opts: args[2] })
      if (typeof args[0] === 'number') throw new Error('ENOSPC 模拟')
      throw new Error('非预期 writeFileSync 调用')
    }) as any)
    // 用真实 fs 的 openSync，因此文件确实被创建；只拦截 writeFileSync 注入写失败
    expect(() => writeDragTempFile('会话', 'md', '敏感正文', 1000, dir)).toThrow('ENOSPC 模拟')
    expect(spy).toHaveBeenCalled()
    expect(fs.existsSync(dir)).toBe(true)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('P1：PDF 临时 HTML 以 0o600 + wx 独占创建，用完即删', async () => {
    const spy = vi.spyOn(fs, 'writeFileSync')
    const pdf = await htmlToPdf('<html><body>会话正文</body></html>')
    expect(pdf).toEqual(new Uint8Array([1, 2, 3]))
    const htmlCalls = spy.mock.calls.filter((c) => typeof c[0] === 'string' && String(c[0]).endsWith('.html'))
    expect(htmlCalls).toHaveLength(1)
    expect(htmlCalls[0]![2]).toMatchObject({ encoding: 'utf8', mode: 0o600, flag: 'wx' })
    expect(fs.readdirSync(H.TMP).filter((f) => f.endsWith('.html'))).toEqual([])
  })
})

describe('附件入库失败清理（V4-Iter-535）', () => {
  it('P1：ingestText 失败时删除已插入的空文档，避免重试产生重复空文档', async () => {
    vi.mocked(kbDocRepo.insert).mockReturnValue({ id: 'docX' } as any)
    vi.mocked(ingestionService.ingestText).mockRejectedValue(new Error('模拟入库失败'))
    await ingestAttachmentsToKb(
      'kb1',
      'm1',
      [{ type: 'text', name: 'a.txt', mimeType: 'text/plain', size: 3, data: '内容' }],
      null
    )
    expect(kbDocRepo.delete).toHaveBeenCalledWith('docX')
  })
})
