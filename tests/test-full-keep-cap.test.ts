// scripts/test-full.mjs 的 --keep 诊断目录保留上限：
// 只留最近 KEEP_MAX_DIRS 份 pocketai-test-full-*，按 mtime 取新、整目录删旧；
// 源码闸门钉住「函数确实接进主流程」（只定义不调用等于没做）。
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync, rmSync, utimesSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { pruneKeptDirs, KEEP_MAX_DIRS } from '../scripts/test-full.mjs'

const created: string[] = []
afterEach(() => {
  for (const p of created.splice(0)) {
    try { rmSync(p, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function fakeBase(): string {
  const base = mkdtempSync(path.join(tmpdir(), 'keep-cap-test-'))
  created.push(base)
  return base
}

describe('pruneKeptDirs — 诊断目录保留上限', () => {
  it('6 份带不同 mtime 的目录 → 只留最新 3 份，旧 3 份整目录消失', () => {
    const base = fakeBase()
    const names: string[] = []
    for (let i = 0; i < 6; i++) {
      const name = `pocketai-test-full-old${i}`
      const dir = path.join(base, name)
      mkdirSync(dir)
      writeFileSync(path.join(dir, 'full.json'), `{"i":${i}}`)
      // 越往后越新：mtime 相隔 1 分钟
      const t = new Date(Date.UTC(2026, 0, 1, 0, i))
      utimesSync(dir, t, t)
      names.push(name)
    }
    const { kept, removed } = pruneKeptDirs(base, 3)
    // 返回顺序按 mtime 从新到旧，集合对即可
    expect([...kept].sort()).toEqual(names.slice(3))
    expect([...removed].sort()).toEqual(names.slice(0, 3))
    const left = readdirSync(base).sort()
    expect(left).toEqual(names.slice(3).sort())
    for (const old of names.slice(0, 3)) expect(existsSync(path.join(base, old))).toBe(false)
    // 留下的目录内容没被碰
    const newest = names.at(-1)!
    expect(readFileSync(path.join(base, newest, 'full.json'), 'utf8')).toBe(`{"i":5}`)
  })

  it('同名前缀的普通文件不参与清扫；无关目录不受影响', () => {
    const base = fakeBase()
    const file = path.join(base, 'pocketai-test-full-file.json')
    writeFileSync(file, 'x')
    const other = path.join(base, 'unrelated')
    mkdirSync(other)
    const r = pruneKeptDirs(base, 3)
    expect(r).toEqual({ kept: [], removed: [] })
    expect(existsSync(file)).toBe(true)
    expect(existsSync(other)).toBe(true)
  })

  it('目录数未超上限 → 一份都不删；max=0 → 全删', () => {
    const base = fakeBase()
    for (const n of ['a', 'b']) mkdirSync(path.join(base, `pocketai-test-full-${n}`))
    expect(pruneKeptDirs(base, 3).removed).toEqual([])
    expect(pruneKeptDirs(base, 0).removed).toHaveLength(2)
    expect(readdirSync(base)).toEqual([])
  })

  it('源码闸门：主流程启动时与 --keep 收尾时都调用了 pruneKeptDirs', () => {
    const src = readFileSync(new URL('../scripts/test-full.mjs', import.meta.url), 'utf8')
    const mainBody = src.slice(src.indexOf('function main()'))
    expect(mainBody.match(/pruneKeptDirs\(\)/g)?.length).toBe(2)
    expect(KEEP_MAX_DIRS).toBe(3)
    expect(src).toContain('KEEP_MAX_DIRS = 3')
    expect(src).toContain('当前共 ${kept.length} 份')
  })
})
