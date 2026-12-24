// V4-Iter-581 加固回归：
// 1) extractZip 同毫秒并发调用使用唯一 staging（mkdtempSync），不撞名
// 2) raiseUpdatesWatermark 用原子写，rename 失败不留临时文件
// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const H = vi.hoisted(() => ({ stagings: [] as string[] }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    mkdtempSync: (prefix: string, ...rest: unknown[]) => {
      const p = (actual.mkdtempSync as (...args: unknown[]) => string)(prefix, ...rest)
      H.stagings.push(p)
      return p
    }
  }
})
vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }))

import { extractZip } from '../src/main/tools/archive-process'
import { raiseUpdatesWatermark, readUpdatesWatermark } from '../src/main/license/updates-watermark'

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('archive-process — 并发解压 staging 唯一（V4-Iter-581）', () => {
  it('冻结 Date.now 后同毫秒两次 extractZip 生成不同 staging（V4-Iter-581）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-zip-581-'))
    dirs.push(dir)
    // 坏 zip 让两次调用都在创建 staging 后、最终 rename 前失败，只观察 staging 唯一性
    const badZip = path.join(dir, 'bad.zip')
    fs.writeFileSync(badZip, 'not-a-real-zip')

    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    H.stagings.length = 0

    const out = path.join(dir, 'out')
    const [r1, r2] = await Promise.all([
      extractZip({ input: badZip, outputDir: out }),
      extractZip({ input: badZip, outputDir: out })
    ])
    expect(r1.ok).toBe(false)
    expect(r2.ok).toBe(false)
    expect(H.stagings).toHaveLength(2)
    expect(new Set(H.stagings).size).toBe(2)
  })
})

describe('updates-watermark — 原子写失败不留临时文件（V4-Iter-581）', () => {
  it('renameSync 抛错时清理临时文件，不残留 .pocketai-tmp.*', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-wm-581-'))
    dirs.push(dir)
    const file = path.join(dir, 'license-updates.json')
    const origRename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation(((a: string, b: string) => {
      if (typeof a === 'string' && a.startsWith(file)) throw new Error('EPERM')
      return origRename(a, b)
    }) as typeof fs.renameSync)

    const value = Date.now() + 86_400_000
    expect(raiseUpdatesWatermark(value, file)).toBe(value)
    expect(readUpdatesWatermark(file)).toBeNull()
    expect(fs.readdirSync(dir)).toEqual([])
  })
})
