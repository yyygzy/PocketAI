// V4-Iter-578 加固回归：createZip 写盘失败不留半截 zip（占用碰撞序号）
// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

vi.mock('archiver', () => {
  const create = () => {
    const handlers: Record<string, Array<(e?: unknown) => void>> = {}
    return {
      on: (k: string, fn: (e?: unknown) => void) => {
        ;(handlers[k] ||= []).push(fn)
      },
      pipe: () => {},
      file: () => {},
      abort: () => {},
      finalize: () => {
        setTimeout(() => {
          for (const fn of handlers.error ?? []) fn(new Error('ENOSPC'))
        }, 0)
      }
    }
  }
  return { default: Object.assign(create, { create }) }
})

import { createZip } from '../src/main/tools/archive-process'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('archive-process — createZip 失败不留半截输出（V4-Iter-578）', () => {
  it('archiver 报 ENOSPC 时清理刚创建的输出 zip', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-zip-578-'))
    dirs.push(dir)
    const src = path.join(dir, 'a.txt')
    fs.writeFileSync(src, 'hello')
    const out = path.join(dir, 'out.zip')

    const r = await createZip({ inputs: [src], output: out })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('ENOSPC')
    expect(fs.existsSync(out)).toBe(false)
  })
})
