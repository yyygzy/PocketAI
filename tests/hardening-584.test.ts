// V4-Iter-584 加固回归：extractZip overwrite 时 rename 失败不丢失旧目录
// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const H = vi.hoisted(() => ({ failRenameTo: null as string | null }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    promises: {
      ...actual.promises,
      rename: (a: string, b: string) => {
        // 第一次 rename(out → backup) 放行；第二次 rename(staging → out) 注入失败
        if (H.failRenameTo && b === H.failRenameTo && a !== H.failRenameTo) {
          H.failRenameTo = null // 只注入一次，放行随后的 backup → out 回滚
          return Promise.reject(new Error('EPERM'))
        }
        return actual.promises.rename(a, b)
      }
    }
  }
})

import { createZip, extractZip } from '../src/main/tools/archive-process'

const dirs: string[] = []
afterEach(() => {
  H.failRenameTo = null
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('extractZip — overwrite 失败回滚旧目录（V4-Iter-584）', () => {
  it('staging → out 的 rename 失败时，旧 out 目录被完整还原且无 backup 残留', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-unzip-584-'))
    dirs.push(dir)
    const src = path.join(dir, 'new.txt')
    fs.writeFileSync(src, 'new')
    const zip = path.join(dir, 'in.zip')
    const created = await createZip({ inputs: [src], output: zip })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    const out = path.join(dir, 'out')
    fs.mkdirSync(out)
    fs.writeFileSync(path.join(out, 'old.txt'), 'precious')
    H.failRenameTo = out

    const r = await extractZip({ input: zip, outputDir: out, overwrite: true })
    expect(r.ok).toBe(false)
    expect(fs.readFileSync(path.join(out, 'old.txt'), 'utf8')).toBe('precious')
    expect(fs.existsSync(path.join(out, 'new.txt'))).toBe(false)
    expect(fs.readdirSync(dir).filter((n) => n.includes('.backup-'))).toEqual([])
  })
})
