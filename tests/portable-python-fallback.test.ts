// 便携 Python 本机缓存降级测试（P4）
//
// 覆盖 src/main/mcp/portable-python-fallback.ts：
// - 源文件不可执行（模拟 exFAT）→ 复制到本机缓存 + chmod，返回缓存路径
// - 幂等：缓存有效不重复复制；源发行版变化（mtime/size）后重新复制
// - 源文件已可执行 → 原地返回，不产生缓存
// - 源文件缺失 / Windows 平台 → 原样返回源路径，交给上层处理
// 平台通过 Object.defineProperty 临时切换（与 python-runtime.test.ts 同手法）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureLocalPortablePython } from '../src/main/mcp/portable-python-fallback'

const realPlatform = process.platform
let root: string
let sourceRoot: string
let cacheRoot: string
let sourceExe: string
/** 模拟 mac/Linux 的 chmod 语义：缓存副本 chmod 后可判定为可执行 */
const executableSources = new Set<string>()
const fakeDeps = {
  isExecutable: (file: string) => file.startsWith(cacheRoot) || executableSources.has(file),
  chmodBin: () => {}
}

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true })
}

beforeEach(() => {
  setPlatform('darwin')
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pai-fallback-'))
  sourceRoot = path.join(root, 'source', 'python-darwin-x64')
  cacheRoot = path.join(root, 'cache')
  const binDir = path.join(sourceRoot, 'python', 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  sourceExe = path.join(binDir, 'python3')
  fs.writeFileSync(sourceExe, '#!/bin/fake\n')
  fs.chmodSync(sourceExe, 0o644) // exFAT：无执行位
  executableSources.clear()
})

afterEach(() => {
  setPlatform(realPlatform)
  fs.rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('ensureLocalPortablePython', () => {
  it('源文件无执行位：复制到本机缓存并 chmod，返回缓存解释器', () => {
    const result = ensureLocalPortablePython(sourceRoot, sourceExe, 'darwin-x64', cacheRoot, fakeDeps)
    expect(result).toBe(path.join(cacheRoot, 'darwin-x64', 'python', 'bin', 'python3'))
    expect(fs.existsSync(result)).toBe(true)
    expect(fs.readFileSync(result, 'utf8')).toBe('#!/bin/fake\n')
  })

  it('幂等：缓存有效时复用，且不覆盖用户对缓存的改动', () => {
    const first = ensureLocalPortablePython(sourceRoot, sourceExe, 'darwin-x64', cacheRoot, fakeDeps)
    fs.writeFileSync(first, 'modified\n')
    const second = ensureLocalPortablePython(sourceRoot, sourceExe, 'darwin-x64', cacheRoot, fakeDeps)
    expect(second).toBe(first)
    expect(fs.readFileSync(second, 'utf8')).toBe('modified\n')
  })

  it('源发行版更换（mtime 变化）后重新复制', () => {
    const first = ensureLocalPortablePython(sourceRoot, sourceExe, 'darwin-x64', cacheRoot, fakeDeps)
    fs.writeFileSync(sourceExe, '#!/bin/fake v2\n')
    const future = Date.now() + 60_000
    fs.utimesSync(sourceExe, future / 1000, future / 1000)
    const second = ensureLocalPortablePython(sourceRoot, sourceExe, 'darwin-x64', cacheRoot, fakeDeps)
    expect(second).toBe(first)
    expect(fs.readFileSync(second, 'utf8')).toBe('#!/bin/fake v2\n')
  })

  it('源文件已有执行位：原地返回，不产生缓存目录', () => {
    executableSources.add(sourceExe) // 模拟源文件已有 +x（Windows 主机 chmod 不产生 exec 位）
    const result = ensureLocalPortablePython(sourceRoot, sourceExe, 'darwin-x64', cacheRoot, fakeDeps)
    expect(result).toBe(sourceExe)
    expect(fs.existsSync(cacheRoot)).toBe(false)
  })

  it('源文件不存在：原样返回源路径（上层按「未就位」处理）', () => {
    fs.rmSync(sourceExe)
    const result = ensureLocalPortablePython(sourceRoot, sourceExe, 'darwin-x64', cacheRoot, fakeDeps)
    expect(result).toBe(sourceExe)
  })

  it('Windows 无 POSIX 权限位：直接返回源路径', () => {
    setPlatform('win32')
    const result = ensureLocalPortablePython(sourceRoot, sourceExe, 'win32-x64', cacheRoot)
    expect(result).toBe(sourceExe)
    expect(fs.existsSync(cacheRoot)).toBe(false)
  })
})
