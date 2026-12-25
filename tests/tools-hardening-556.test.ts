// @vitest-environment node
// V4-Iter-556：工具层纯规则加固
//  · format_convert：1.5e20 / 100000000000000000000.5 这类"字面是浮点、解析后是超范围整数"的 JSON 数字也要拒绝
//  · pdf split：0-2 不能静默当 1-2；2abc / 1-3-5 不能被 parseInt 前缀悄悄吞掉
//  · image_process：convert 的 quality 与 compress 同口径校验；输出绝不静默覆盖输入或既有文件
import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PDFDocument } from 'pdf-lib'

const imgMock = vi.hoisted(() => ({ encodeCalls: [] as string[] }))

vi.mock('sharp', () => {
  class FakePipe {
    resize(): this { return this }
    jpeg(): this { imgMock.encodeCalls.push('jpeg'); return this }
    png(): this { imgMock.encodeCalls.push('png'); return this }
    webp(): this { return this }
    avif(): this { return this }
    heif(): this { return this }
    tiff(): this { return this }
    gif(): this { return this }
    async toBuffer(): Promise<Buffer> {
      return Buffer.from('fake-image-bytes')
    }
    async metadata(): Promise<{ width: number; height: number; format: string }> {
      return { width: 2, height: 2, format: 'png' }
    }
  }
  const sharp = (_input: unknown): FakePipe => new FakePipe()
  return { default: sharp }
})

import { convertFormat } from '../src/main/tools/format-convert'
import { splitPdf } from '../src/main/tools/pdf-process'
import { runImageProcess, type ImageProcessResult } from '../src/main/tools/image-process'

const dirs: string[] = []

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-tools-556-'))
  dirs.push(dir)
  return dir
}

async function makePdf(pages: number): Promise<Buffer> {
  const doc = await PDFDocument.create()
  for (let i = 0; i < pages; i++) doc.addPage([120, 120])
  return Buffer.from(await doc.save())
}

afterEach(() => {
  imgMock.encodeCalls.length = 0
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('format-convert — 超范围整数的浮点/科学计数写法（V4-Iter-556）', () => {
  it('1.5e20 解析后是超范围整数 → 拒绝', () => {
    expect(() =>
      convertFormat({ from: 'json', to: 'yaml', input: '{"n":1.5e20}' })
    ).toThrow(/超出 JS 安全整数范围/)
  })

  it('100000000000000000000.5 解析后是超范围整数 → 拒绝', () => {
    expect(() =>
      convertFormat({ from: 'json', to: 'yaml', input: '{"n":100000000000000000000.5}' })
    ).toThrow(/超出 JS 安全整数范围/)
  })

  it('1e20 仍按原口径拒绝', () => {
    expect(() =>
      convertFormat({ from: 'json', to: 'yaml', input: '{"n":1e20}' })
    ).toThrow(/超出 JS 安全整数范围/)
  })

  it('普通小数与极小指数不误拒', () => {
    const out = convertFormat({ from: 'json', to: 'yaml', input: '{"a":1.5,"b":1e-3}' })
    expect(out.output).toContain('1.5')
    expect(out.output).toContain('0.001')
  })
})

describe('pdf split — 页码范围严格校验（V4-Iter-556）', () => {
  it('0-2 不再静默当成 1-2，明确报无效范围', async () => {
    const dir = tempDir()
    const src = path.join(dir, 'doc.pdf')
    fs.writeFileSync(src, await makePdf(3))
    const r = await splitPdf({ input: src, range: '0-2' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/无效范围: 0-2/)
    expect(fs.readdirSync(dir)).toEqual(['doc.pdf'])
  }, 10_000)

  it('2abc / 1-3-5 不再被 parseInt 前缀吞掉', async () => {
    const dir = tempDir()
    const src = path.join(dir, 'doc.pdf')
    fs.writeFileSync(src, await makePdf(3))
    for (const range of ['2abc', '1-3-5']) {
      const r = await splitPdf({ input: src, range })
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).toContain(`无效范围: ${range}`)
    }
    expect(fs.readdirSync(dir)).toEqual(['doc.pdf'])
  }, 10_000)

  it('合法范围仍正常拆分', async () => {
    const dir = tempDir()
    const src = path.join(dir, 'doc.pdf')
    fs.writeFileSync(src, await makePdf(3))
    const r = await splitPdf({ input: src, range: '1-2' })
    if (!r.ok) throw new Error(r.error)
    expect(r.outputs.map((o) => o.pages)).toEqual([[1, 2]])
    expect(r.totalInputPages).toBe(3)
  }, 10_000)
})

describe('image-process — 参数校验与输出独占（V4-Iter-556）', () => {
  it('convert 的 quality 与 compress 同口径校验（0 / 101 拒绝）', async () => {
    const dir = tempDir()
    const file = path.join(dir, 'in.png')
    fs.writeFileSync(file, Buffer.from('src'))
    for (const quality of [0, 101]) {
      await expect(
        runImageProcess({
          input: file,
          operations: [{ type: 'convert', format: 'jpeg', quality }]
        })
      ).rejects.toThrow(/quality 超出 1-100/)
    }
    // 校验失败不能落盘
    expect(fs.readdirSync(dir)).toEqual(['in.png'])
  })

  it('resize 的 width 为 NaN 时明确报 IMAGE_INVALID，不把脏值交给 sharp', async () => {
    const dir = tempDir()
    const file = path.join(dir, 'in.png')
    fs.writeFileSync(file, Buffer.from('src'))
    await expect(
      runImageProcess({
        input: file,
        operations: [{ type: 'resize', width: Number.NaN, height: 100 }]
      })
    ).rejects.toThrow(/width 超出 1-4096/)
  })

  it('convert format=jpg 归一化为 jpeg 编码，输出 .jpg（V4-Iter-589）', async () => {
    const dir = tempDir()
    const file = path.join(dir, 'in.png')
    fs.writeFileSync(file, Buffer.from('src'))
    const r = (await runImageProcess({
      input: file,
      operations: [{ type: 'convert', format: 'jpg' }]
    })) as ImageProcessResult
    expect(r.ok).toBe(true)
    expect(imgMock.encodeCalls).toEqual(['jpeg'])
    expect(path.extname(r.output)).toBe('.jpg')
  })

  it('output 指向输入文件时改名，输入字节保持不变', async () => {
    const dir = tempDir()
    const file = path.join(dir, 'in.png')
    fs.writeFileSync(file, Buffer.from('src'))
    const r = (await runImageProcess({
      input: file,
      output: file,
      operations: [{ type: 'convert', format: 'png' }]
    })) as ImageProcessResult
    expect(r.ok).toBe(true)
    expect(r.output).not.toBe(path.resolve(file))
    expect(path.basename(r.output)).toBe('in_1.png')
    expect(fs.readFileSync(file).toString()).toBe('src')
    expect(fs.readFileSync(r.output).toString()).toBe('fake-image-bytes')
  })

  it('output 撞上既有文件时加后缀，不覆盖既有文件', async () => {
    const dir = tempDir()
    const file = path.join(dir, 'in.png')
    const occupied = path.join(dir, 'out.png')
    fs.writeFileSync(file, Buffer.from('src'))
    fs.writeFileSync(occupied, Buffer.from('occupied'))
    const r = (await runImageProcess({
      input: file,
      output: occupied,
      operations: [{ type: 'convert', format: 'png' }]
    })) as ImageProcessResult
    expect(r.output).not.toBe(path.resolve(occupied))
    expect(path.basename(r.output)).toBe('out_1.png')
    expect(fs.readFileSync(occupied).toString()).toBe('occupied')
  })

  it('批量两项指向同一 output 时各自落不同文件，互不覆盖', async () => {
    const dir = tempDir()
    const a = path.join(dir, 'a.png')
    const b = path.join(dir, 'b.png')
    const out = path.join(dir, 'same.png')
    fs.writeFileSync(a, Buffer.from('src-a'))
    fs.writeFileSync(b, Buffer.from('src-b'))
    const list = (await runImageProcess({
      input: a,
      output: out,
      operations: [{ type: 'convert', format: 'png' }],
      batch: [
        { input: a, output: out, operations: [{ type: 'convert', format: 'png' }] },
        { input: b, output: out, operations: [{ type: 'convert', format: 'png' }] }
      ]
    })) as ImageProcessResult[]
    expect(list).toHaveLength(2)
    expect(list[0]!.output).not.toBe(list[1]!.output)
    expect([list[0]!.output, list[1]!.output].map((p) => path.basename(p)).sort()).toEqual([
      'same.png',
      'same_1.png'
    ])
  })
})
