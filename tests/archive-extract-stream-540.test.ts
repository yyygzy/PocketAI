// V4-Iter-540：解压流错误与真实字节上限（zip 头声明可伪造）
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Readable } from 'node:stream'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const M = vi.hoisted(() => {
  const state: { files: any[] } = { files: [] }
  return { state, Open: { file: vi.fn(async () => ({ files: state.files })) } }
})
vi.mock('unzipper', () => ({ __esModule: true, default: { Open: M.Open }, Open: M.Open }))

import { extractZip } from '../src/main/tools/archive-process'

let dir = ''
let zipPath = ''
let outDir = ''

function entryOf(name: string, stream: () => Readable, uncompressedSize = 10): any {
  return {
    type: 'File',
    path: name,
    uncompressedSize,
    stream
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pocketai-zip-540-'))
  zipPath = join(dir, 'in.zip')
  outDir = join(dir, 'out')
  writeFileSync(zipPath, 'PK')
  M.state.files = []
  M.Open.file.mockClear()
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('解压流加固（V4-Iter-540）', () => {
  it('损坏的 deflate 流：entry.stream() 发 error 时返回 {ok:false} 且清 staging，不抛出未捕获异常', async () => {
    M.state.files = [entryOf('bad.txt', () => {
      const s = new Readable({ read() {} })
      process.nextTick(() => s.emit('error', new Error('invalid deflate stream')))
      return s
    })]

    const res = await extractZip({ input: zipPath, outputDir: outDir })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toContain('invalid deflate stream')
    expect(existsSync(outDir + '.staging')).toBe(false)
    expect(existsSync(outDir)).toBe(false)
  })

  it('zip 头声明远小于实际：超过单文件 200MB 上限即截断并清 staging', async () => {
    const chunk = Buffer.alloc(8 * 1024 * 1024)
    M.state.files = [entryOf('bomb.bin', () => Readable.from((function* () {
      for (let i = 0; i < 26; i++) yield chunk
    })()), 10)]

    const res = await extractZip({ input: zipPath, outputDir: outDir })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toContain('上限 200MB')
    expect(existsSync(outDir + '.staging')).toBe(false)
    expect(existsSync(outDir)).toBe(false)
  })

  it('正常条目仍完整解压并搬到目标目录', async () => {
    M.state.files = [entryOf('ok.txt', () => Readable.from([Buffer.from('hello 540')]), 9)]
    const res = await extractZip({ input: zipPath, outputDir: outDir })
    expect(res.ok, JSON.stringify(res)).toBe(true)
    if (res.ok) {
      expect(res.totalFiles).toBe(1)
      expect(res.totalBytes).toBe(9)
    }
    expect(existsSync(join(outDir, 'ok.txt'))).toBe(true)
    expect(existsSync(outDir + '.staging')).toBe(false)
  })
})
