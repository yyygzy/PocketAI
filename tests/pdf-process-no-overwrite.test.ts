// 体检第三批 E5 回归：PDF 合并/拆分绝不能把输入或既有文件静默覆盖。
// @vitest-environment node
import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PDFDocument } from 'pdf-lib'
import { mergePdf, splitPdf } from '../src/main/tools/pdf-process'

const dirs: string[] = []

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-pdf-sec3-'))
  dirs.push(dir)
  return dir
}

async function makePdf(title: string): Promise<Buffer> {
  const doc = await PDFDocument.create()
  doc.addPage([120, 120])
  doc.setTitle(title)
  return Buffer.from(await doc.save())
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('pdf-process 独占写入（体检第三批 E5）', () => {
  it('合并输出指向输入文件时改名，输入字节保持不变', async () => {
    const dir = tempDir()
    const a = path.join(dir, 'a.pdf')
    const b = path.join(dir, 'b.pdf')
    fs.writeFileSync(a, await makePdf('a'))
    fs.writeFileSync(b, await makePdf('b'))
    const before = fs.readFileSync(a)

    const r = await mergePdf({ inputs: [a, b], output: a })
    if (!r.ok) throw new Error(r.error)

    expect(r.output).not.toBe(path.resolve(a))
    expect(fs.existsSync(r.output)).toBe(true)
    expect(fs.readFileSync(a)).toEqual(before)
  }, 10_000)

  it('拆分输出撞上既有文件时加后缀，不覆盖既有文件或输入源', async () => {
    const dir = tempDir()
    const src = path.join(dir, 'doc.pdf')
    const occupied = path.join(dir, 'doc_split_1.pdf')
    fs.writeFileSync(src, await makePdf('doc'))
    fs.writeFileSync(occupied, Buffer.from('occupied'))
    const before = fs.readFileSync(src)

    const r = await splitPdf({ input: src, range: '1' })
    if (!r.ok) throw new Error(r.error)

    expect(r.outputs).toHaveLength(1)
    expect(r.outputs[0]!.file).not.toBe(occupied)
    expect(fs.existsSync(r.outputs[0]!.file)).toBe(true)
    expect(fs.readFileSync(occupied).toString()).toBe('occupied')
    expect(fs.readFileSync(src)).toEqual(before)
  }, 10_000)

  it('合并成功后不留 60s 的超时定时器', async () => {
    const dir = tempDir()
    const a = path.join(dir, 'a.pdf')
    fs.writeFileSync(a, await makePdf('a'))
    // 只伪造 setTimeout/clearTimeout，避免影响 fs 的异步 IO
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      expect(vi.getTimerCount()).toBe(0)
      const r = await mergePdf({ inputs: [a] })
      expect(r.ok).toBe(true)
      // 改前这里会是 1：Promise.race 赢了但 60s 的 timer 还挂在事件循环里
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  }, 10_000)

  it('拆分中途失败时回滚已写出的分片，不留半截结果（V4-Iter-581）', async () => {
    const dir = tempDir()
    const src = path.join(dir, 'doc.pdf')
    const doc = await PDFDocument.create()
    doc.addPage([120, 120])
    doc.addPage([120, 120])
    fs.writeFileSync(src, Buffer.from(await doc.save()))
    const origOpen = fs.promises.open
    vi.spyOn(fs.promises, 'open').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p).endsWith('doc_split_2.pdf')) {
        return Promise.reject(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }))
      }
      return (origOpen as (...args: unknown[]) => Promise<fs.promises.FileHandle>)(p, ...rest)
    }) as typeof fs.promises.open)
    try {
      const r = await splitPdf({ input: src, range: '1, 2' })
      expect(r.ok).toBe(false)
      expect(fs.existsSync(path.join(dir, 'doc_split_1.pdf'))).toBe(false)
      expect(fs.readdirSync(dir)).toEqual(['doc.pdf'])
    } finally {
      vi.restoreAllMocks()
    }
  }, 10_000)
})
