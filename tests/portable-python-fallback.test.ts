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
/** 模拟 mac/Linux 的 POSIX 执行位：只有真的“chmod”过的文件才判定为可执行 */
const executableFiles = new Set<string>()
const chmodCalls: string[] = []
const fakeDeps = {
  isExecutable: (file: string) => executableFiles.has(file),
  chmodBin: (dir: string) => {
    chmodCalls.push(dir)
    const walk = (current: string): void => {
      for (const ent of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, ent.name)
        if (ent.isDirectory()) walk(full)
        else executableFiles.add(full)
      }
    }
    walk(dir)
  }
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
  executableFiles.clear()
  chmodCalls.length = 0
})

afterEach(() => {
  setPlatform(realPlatform)
  fs.rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('ensureLocalPortablePython', () => {
  it('源文件无执行位：复制到本机缓存并 chmod，返回可执行的缓存解释器', () => {
    const result = ensureLocalPortablePython(sourceRoot, sourceExe, 'darwin-x64', cacheRoot, fakeDeps)
    expect(result).toBe(path.join(cacheRoot, 'darwin-x64', 'python', 'bin', 'python3'))
    expect(fs.existsSync(result)).toBe(true)
    expect(fs.readFileSync(result, 'utf8')).toBe('#!/bin/fake\n')
    // 不做 blanket isExecutable：只有生产代码真的 chmod 过缓存 bin 目录，结果才可用
    const expectedBin = path.join(cacheRoot, 'darwin-x64', 'python', 'bin')
    expect(chmodCalls).toContain(expectedBin)
    expect(executableFiles.has(result)).toBe(true)
  })

  it('幂等：缓存有效时复用，且不重复 chmod', () => {
    const first = ensureLocalPortablePython(sourceRoot, sourceExe, 'darwin-x64', cacheRoot, fakeDeps)
    const callsAfterFirst = chmodCalls.length
    fs.writeFileSync(first, 'modified\n')
    const second = ensureLocalPortablePython(sourceRoot, sourceExe, 'darwin-x64', cacheRoot, fakeDeps)
    expect(second).toBe(first)
    expect(fs.readFileSync(second, 'utf8')).toBe('modified\n')
    expect(chmodCalls.length).toBe(callsAfterFirst)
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
    executableFiles.add(sourceExe) // 模拟源文件已有 +x（Windows 主机 chmod 不产生 exec 位）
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

  it('缓存解释器文件被删但旧 stamp 还在：不得凭旧凭据命中，必须重建', () => {
    const first = ensureLocalPortablePython(sourceRoot, sourceExe, 'darwin-x64', cacheRoot, fakeDeps)
    expect(fs.existsSync(first)).toBe(true)
    // 模拟半成品缓存：解释器丢失（如复制中断），stamp 未清
    fs.rmSync(first)
    const stampPath = path.join(cacheRoot, 'darwin-x64', '.pai-source-stamp.json')
    expect(fs.existsSync(stampPath)).toBe(true)
    const callsBefore = chmodCalls.length
    const second = ensureLocalPortablePython(sourceRoot, sourceExe, 'darwin-x64', cacheRoot, fakeDeps)
    expect(second).toBe(first)
    expect(fs.existsSync(second)).toBe(true)
    expect(fs.readFileSync(second, 'utf8')).toBe('#!/bin/fake\n')
    // 走了重建（重新 chmod），且 stamp 重新就位
    expect(chmodCalls.length).toBeGreaterThan(callsBefore)
    expect(fs.existsSync(stampPath)).toBe(true)
  })

  it('缓存解释器不可执行（exec 判定失败）但 stamp 匹配：重建恢复可用', () => {
    const first = ensureLocalPortablePython(sourceRoot, sourceExe, 'darwin-x64', cacheRoot, fakeDeps)
    // 模拟缓存解释器权限被破坏 / 内容损坏导致 exec 探测失败
    executableFiles.delete(first)
    fs.writeFileSync(first, 'corrupted\n')
    const second = ensureLocalPortablePython(sourceRoot, sourceExe, 'darwin-x64', cacheRoot, fakeDeps)
    expect(second).toBe(first)
    // 重建后内容回到源发行版且真的可执行
    expect(fs.readFileSync(second, 'utf8')).toBe('#!/bin/fake\n')
    expect(executableFiles.has(second)).toBe(true)
  })

  it('重建失败（chmod 抛错）：清 stamp、返回源路径；下一次调用可重建成功', () => {
    const failingDeps = {
      isExecutable: fakeDeps.isExecutable,
      chmodBin: () => {
        throw new Error('磁盘写入失败')
      }
    }
    const failed = ensureLocalPortablePython(sourceRoot, sourceExe, 'darwin-x64', cacheRoot, failingDeps)
    expect(failed).toBe(sourceExe)
    // 失败绝不留 stamp，否则坏缓存会被旧凭据钉死
    expect(fs.existsSync(path.join(cacheRoot, 'darwin-x64', '.pai-source-stamp.json'))).toBe(false)
    // 恢复后可正常重建
    const recovered = ensureLocalPortablePython(sourceRoot, sourceExe, 'darwin-x64', cacheRoot, fakeDeps)
    expect(recovered).toBe(path.join(cacheRoot, 'darwin-x64', 'python', 'bin', 'python3'))
    expect(executableFiles.has(recovered)).toBe(true)
  })

  it('stamp 原子落盘：成功重建后无 .tmp 残留', () => {
    ensureLocalPortablePython(sourceRoot, sourceExe, 'darwin-x64', cacheRoot, fakeDeps)
    const localDir = path.join(cacheRoot, 'darwin-x64')
    const leftovers = fs.readdirSync(localDir).filter((n) => n.includes('.tmp'))
    expect(leftovers).toEqual([])
    expect(fs.existsSync(path.join(localDir, '.pai-source-stamp.json'))).toBe(true)
  })
})
