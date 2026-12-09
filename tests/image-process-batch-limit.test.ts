// 体检第三批 E6 回归：批量图片处理必须有条目上限和有界并发，结果顺序不能乱。
// @vitest-environment node
import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ImageProcessResult } from '../src/main/tools/image-process'

const S = vi.hoisted(() => ({ active: 0, maxActive: 0 }))

vi.mock('sharp', () => {
  class FakePipe {
    resize(): this { return this }
    jpeg(): this { return this }
    png(): this { return this }
    webp(): this { return this }
    avif(): this { return this }
    heif(): this { return this }
    tiff(): this { return this }
    gif(): this { return this }
    async toBuffer(): Promise<Buffer> {
      S.active++
      S.maxActive = Math.max(S.maxActive, S.active)
      await new Promise((r) => setTimeout(r, 20))
      S.active--
      return Buffer.from('fake-image-bytes')
    }
    async metadata(): Promise<{ width: number; height: number; format: string }> {
      return { width: 2, height: 2, format: 'png' }
    }
  }
  const sharp = (_input: unknown): FakePipe => new FakePipe()
  return { default: sharp }
})

import { runImageProcess } from '../src/main/tools/image-process'

const dirs: string[] = []

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-image-sec3-'))
  dirs.push(dir)
  return dir
}

function makeInputs(dir: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const file = path.join(dir, `in_${i}.png`)
    fs.writeFileSync(file, Buffer.from('src'))
    return file
  })
}

afterEach(() => {
  S.active = 0
  S.maxActive = 0
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('image-process 批量有界并发（体检第三批 E6）', () => {
  it('最多 20 项，超出直接拒绝且不开始处理', async () => {
    await expect(
      runImageProcess({
        input: '',
        operations: [{ type: 'convert', format: 'png' }],
        batch: Array.from({ length: 21 }, () => ({ input: '', operations: [{ type: 'convert', format: 'png' }] }))
      })
    ).rejects.toThrow(/batch 最多 20 项/)
    expect(S.active).toBe(0)
  })

  it('6 项按 2 路并发处理，结果按输入顺序回填', async () => {
    const files = makeInputs(tempDir(), 6)
    const result = await runImageProcess({
      input: files[0]!,
      operations: [{ type: 'convert', format: 'png' }],
      batch: files.map((file) => ({ input: file, operations: [{ type: 'convert', format: 'png' }] }))
    })
    const list = result as ImageProcessResult[]
    expect(list).toHaveLength(6)
    expect(S.maxActive, '并发池不能退化成串行').toBe(2)

    list.forEach((r, i) => {
      expect(path.basename(r.output)).toBe(`in_${i}_optimized.png`)
      expect(r.ok).toBe(true)
    })
  })
})
