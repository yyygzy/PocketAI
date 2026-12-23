// V4-Iter-541：原子写并发同目标不得共用临时文件、不得串写
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeFileAtomicSync } from '../src/main/files/atomic-write'

let dir = ''
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pai-atomic-541-'))
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('writeFileAtomicSync 并发唯一临时文件（V4-Iter-541）', () => {
  it('同一目标交错调用两次：临时文件路径不同，目标内容为完整的一份，无残留', () => {
    const target = path.join(dir, 'report.md')
    const origWrite = fs.writeFileSync
    const tmpPaths: string[] = []
    let nested = false
    vi.spyOn(fs, 'writeFileSync').mockImplementation(((...args: any[]) => {
      const p = args[0] as string
      if (String(p).includes('.pocketai-tmp')) tmpPaths.push(p)
      const r = origWrite.apply(fs, args as any)
      // 第一次写完 tmp、还没 rename 时，第二次写同一目标插进来
      if (String(p).includes('.pocketai-tmp') && !nested) {
        nested = true
        writeFileAtomicSync(target, 'BBB-BBB-BBB')
      }
      return r
    }) as typeof fs.writeFileSync)

    writeFileAtomicSync(target, 'AAA-AAA-AAA')
    expect(tmpPaths).toHaveLength(2)
    expect(new Set(tmpPaths).size).toBe(2)
    // 后 rename 的胜出，但两份内容都是完整的，绝不出现串写/半份
    expect(['AAA-AAA-AAA', 'BBB-BBB-BBB']).toContain(fs.readFileSync(target, 'utf8'))
    expect(fs.readdirSync(dir)).toEqual(['report.md'])
  })

  it('mode 透传且临时文件命名带 .pocketai-tmp 并成功清理', () => {
    const target = path.join(dir, 'a.txt')
    const origWrite = fs.writeFileSync
    const tmpPaths: string[] = []
    vi.spyOn(fs, 'writeFileSync').mockImplementation(((...args: any[]) => {
      const p = args[0] as string
      if (String(p).includes('.pocketai-tmp')) tmpPaths.push(p)
      return origWrite.apply(fs, args as any)
    }) as typeof fs.writeFileSync)
    writeFileAtomicSync(target, 'ok', { mode: 0o600 })
    expect(tmpPaths).toHaveLength(1)
    expect(fs.readFileSync(target, 'utf8')).toBe('ok')
    expect(fs.readdirSync(dir)).toEqual(['a.txt'])
  })
})
