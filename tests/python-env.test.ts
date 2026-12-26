// python-env 测试
//
// 覆盖 src/main/mcp/python-env.ts：
// - sanitizeRequirements：pip 依赖白名单与长度/数量闸；
// - rewriteVenvHomeText：随盘修复 home 时不把 $ 当替换元字符；
// - getEnvState：portable 同平台升级后按 Python 版本判 stale。
//
// 策略：mock ../portable 避开 electron，临时目录里造 venv + marker，spawn 用假的 --version 输出。
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { McpServerRecord } from '../src/shared/types'

const TEST_ROOT = `${process.cwd()}/.tmp-python-env-${process.pid}`

const h = vi.hoisted(() => {
  let spawnImpl: ((cmd: string, args: string[]) => unknown) | null = null
  return {
    basePython: '',
    resolveCalls: 0,
    versions: new Map<string, string>(),
    getSpawn: () => spawnImpl,
    setSpawn: (fn: typeof spawnImpl) => { spawnImpl = fn },
    reset: () => {
      spawnImpl = null
      h.basePython = ''
      h.resolveCalls = 0
      h.versions.clear()
    }
  }
})

vi.mock('../src/main/portable', () => ({
  MCP_EXTENSIONS_DIR: `${process.cwd()}/.tmp-python-env-${process.pid}`
}))
vi.mock('node:child_process', () => ({
  spawn: (cmd: string, args: string[]) => {
    const impl = h.getSpawn()
    if (!impl) throw new Error('spawn impl 未设置')
    return impl(cmd, args)
  }
}))
vi.mock('../src/main/mcp/interpreter', () => ({
  resolveInterpreter: () => {
    h.resolveCalls++
    return h.basePython
  }
}))
vi.mock('../src/main/python-runtime', () => ({ currentPlatformKey: () => 'win32-x64' }))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, debug: () => {}, error: () => {} })
}))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: { get: () => null, set: () => {} }
}))

import {
  rewriteVenvHomeText,
  sanitizeRequirements,
  pythonEnvService,
  venvDir
} from '../src/main/mcp/python-env'

describe('sanitizeRequirements — pip 依赖校验', () => {
  // ── 正常通过 ──────────────────────────────────────────
  it('简单包名 → 通过', () => {
    expect(sanitizeRequirements(['requests'])).toEqual(['requests'])
  })

  it('包名 + 版本约束 → 通过', () => {
    expect(sanitizeRequirements(['requests>=2.28.0'])).toEqual(['requests>=2.28.0'])
  })

  it('包名 + 精确版本 → 通过', () => {
    expect(sanitizeRequirements(['numpy==1.26.0'])).toEqual(['numpy==1.26.0'])
  })

  it('包名 + extras → 通过', () => {
    expect(sanitizeRequirements(['pytest[all]'])).toEqual(['pytest[all]'])
  })

  it('环境标记 → 通过（含引号数字）', () => {
    expect(sanitizeRequirements(['requests; python_version >= "3.8"'])).toEqual([
      'requests; python_version >= "3.8"'
    ])
  })

  it('多个有效依赖 → 全部通过', () => {
    expect(sanitizeRequirements(['requests', 'numpy==1.26.0', 'pytest>=7.0'])).toEqual([
      'requests',
      'numpy==1.26.0',
      'pytest>=7.0'
    ])
  })

  // ── 过滤空行/注释 ─────────────────────────────────────
  it('空行 → 跳过', () => {
    expect(sanitizeRequirements(['', 'requests', ''])).toEqual(['requests'])
  })

  it('注释行 → 跳过', () => {
    expect(sanitizeRequirements(['# this is a comment', 'requests'])).toEqual(['requests'])
  })

  it('空白行 → 跳过', () => {
    expect(sanitizeRequirements(['   ', 'requests', '\t'])).toEqual(['requests'])
  })

  // ── 安全拒绝 ──────────────────────────────────────────
  it('以 - 开头（pip 选项行）→ 抛错', () => {
    expect(() => sanitizeRequirements(['--index-url https://evil.com'])).toThrow(
      '不允许在依赖中使用 pip 选项'
    )
  })

  it('含 URL（http://）→ 抛错', () => {
    expect(() => sanitizeRequirements(['https://example.com/pkg.tar.gz'])).toThrow(
      '不支持 URL/路径类依赖'
    )
  })

  it('含 git+ → 抛错', () => {
    expect(() => sanitizeRequirements(['git+https://github.com/x/y.git'])).toThrow(
      '不支持 URL/路径类依赖'
    )
  })

  it('含 @ 符号 → 抛错', () => {
    expect(() => sanitizeRequirements(['pkg @ https://example.com/x'])).toThrow(
      '不支持 URL/路径类依赖'
    )
  })

  it('含路径穿越 ../ → 抛错', () => {
    expect(() => sanitizeRequirements(['../evil/pkg'])).toThrow('不支持 URL/路径类依赖')
  })

  it('非字母数字开头 → 抛错', () => {
    expect(() => sanitizeRequirements(['.hidden-pkg'])).toThrow('依赖格式无效')
  })

  it('尾随 --no-deps 选项 → 抛错', () => {
    expect(() => sanitizeRequirements(['pkg --no-deps'])).toThrow('不允许在依赖行中夹带 pip 选项')
  })

  it('尾随带引号的 --trusted-host → 抛错', () => {
    expect(() => sanitizeRequirements(['pkg "--trusted-host=evil.com"'])).toThrow(
      '不允许在依赖行中夹带 pip 选项'
    )
  })

  // ── 长度/数量限制 ─────────────────────────────────────
  it('超过 200 字符 → 抛错', () => {
    const long = 'a'.repeat(201)
    expect(() => sanitizeRequirements([long])).toThrow('依赖描述过长')
  })

  it('恰好 200 字符 → 通过', () => {
    const ok = 'a'.repeat(200)
    expect(sanitizeRequirements([ok])).toEqual([ok])
  })

  it('超过 50 个依赖 → 抛错', () => {
    const many = Array.from({ length: 51 }, (_, i) => `pkg${i}`)
    expect(() => sanitizeRequirements(many)).toThrow('依赖数量不能超过 50')
  })

  it('恰好 50 个依赖 → 通过', () => {
    const ok = Array.from({ length: 50 }, (_, i) => `pkg${i}`)
    expect(sanitizeRequirements(ok)).toHaveLength(50)
  })
})

describe('rewriteVenvHomeText — 随盘修复 home 路径', () => {
  it('普通路径：只替换 home 行，保留其余配置', () => {
    const text = 'home = /old/python/bin\ninclude-system-site-packages = false\nversion = 3.12.14\n'
    expect(rewriteVenvHomeText(text, '/new/python/bin')).toBe(
      'home = /new/python/bin\ninclude-system-site-packages = false\nversion = 3.12.14\n'
    )
  })

  it('路径含 $& / $1 等替换元字符时原样写入', () => {
    const text = 'home = /old/python/bin\nversion = 3.12.14\n'
    const expected = '/Volumes/My$&Drive/$1/python/bin'
    expect(rewriteVenvHomeText(text, expected)).toBe(
      `home = ${expected}\nversion = 3.12.14\n`
    )
  })
})

describe('getEnvState — portable Python 代际比对', () => {
  const id = 'srv-upgrade'
  const packages = ['mcp-server-fetch']
  const requirementsHash = createHash('sha256').update(packages.join('\n')).digest('hex')
  const venvExe = () =>
    process.platform === 'win32'
      ? path.join(venvDir(id), 'Scripts', 'python.exe')
      : path.join(venvDir(id), 'bin', 'python3')

  function record(): McpServerRecord {
    return {
      id,
      name: 'py-portable',
      transport: 'stdio',
      runtime: 'python',
      command: 'portable',
      args: [],
      env: {},
      url: null,
      headers: {},
      createdAt: 0,
      trustReadOnly: false,
      pythonPackages: packages,
      interpreterRef: 'portable'
    }
  }

  function writeMarker(pythonVersion: string): void {
    fs.writeFileSync(
      path.join(venvDir(id), 'pai-marker.json'),
      JSON.stringify({
        requirementsHash,
        basePython: h.basePython,
        platform: 'win32-x64',
        pythonVersion,
        indexUrl: 'https://pypi.org/simple',
        installedAt: Date.now()
      })
    )
  }

  beforeAll(() => {
    fs.mkdirSync(TEST_ROOT, { recursive: true })
  })

  afterAll(() => {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true })
  })

  beforeEach(() => {
    h.reset()
    h.basePython = path.join(TEST_ROOT, 'base', 'python.exe')
    fs.mkdirSync(path.dirname(h.basePython), { recursive: true })
    fs.writeFileSync(h.basePython, '')
    const exe = venvExe()
    fs.mkdirSync(path.dirname(exe), { recursive: true })
    fs.writeFileSync(exe, '')
    fs.writeFileSync(path.join(venvDir(id), 'pyvenv.cfg'), `home = ${path.dirname(h.basePython)}\n`)
    h.setSpawn((cmd) => {
      const proc = new EventEmitter()
      const stdout = new EventEmitter()
      const stderr = new EventEmitter()
      Object.assign(proc, { stdout, stderr })
      const version = h.versions.get(cmd) ?? '3.12.14'
      process.nextTick(() => {
        stdout.emit('data', Buffer.from(`Python ${version}\n`))
        proc.emit('close', 0)
      })
      return proc
    })
  })

  it('版本一致 → ready', async () => {
    writeMarker('3.12.14')
    h.versions.set(h.basePython, '3.12.14')
    h.versions.set(venvExe(), '3.12.14')
    expect((await pythonEnvService.getEnvState(record())).status).toBe('ready')
  })

  it('无依赖 portable → 先返回 none，不做解释器解析副作用', async () => {
    const state = await pythonEnvService.getEnvState({ ...record(), pythonPackages: [] })
    expect(state.status).toBe('none')
    expect(state.basePython).toBeNull()
    expect(h.resolveCalls).toBe(0)
  })

  it('同平台便携运行时升级 → stale，不再复用旧 venv', async () => {
    writeMarker('3.12.13')
    // venv 是 --copies，旧二进制仍自报旧版本；当前 base 已是新版本
    h.versions.set(h.basePython, '3.12.14')
    h.versions.set(venvExe(), '3.12.13')
    expect((await pythonEnvService.getEnvState(record())).status).toBe('stale')
  })

  it('V4-Iter-601：便携运行时升级后 installForServer 重建 venv 并写回新版本，最终 ready', async () => {
    writeMarker('3.12.13')
    h.versions.set(h.basePython, '3.12.14')
    h.versions.set(venvExe(), '3.12.13')
    let venvRebuilt = false
    h.setSpawn((cmd, args) => {
      const proc = new EventEmitter()
      const stdout = new EventEmitter()
      const stderr = new EventEmitter()
      Object.assign(proc, { stdout, stderr })
      process.nextTick(() => {
        if (args.includes('-m') && args.includes('venv')) {
          venvRebuilt = true
          // 真 venv 会重建 Scripts/python.exe；假 spawn 需补上，供后续 probeVersion 使用
          fs.mkdirSync(path.dirname(venvExe()), { recursive: true })
          fs.writeFileSync(venvExe(), '')
          fs.writeFileSync(path.join(venvDir(id), 'pyvenv.cfg'), `home = ${path.dirname(h.basePython)}\n`)
          h.versions.set(venvExe(), '3.12.14')
        }
        if (args.includes('--version')) {
          stdout.emit('data', Buffer.from(`Python ${h.versions.get(cmd) ?? '3.12.14'}\n`))
        }
        proc.emit('close', 0)
      })
      return proc
    })
    const state = await pythonEnvService.installForServer(record())
    expect(venvRebuilt).toBe(true)
    expect(state.status).toBe('ready')
    const marker = JSON.parse(
      fs.readFileSync(path.join(venvDir(id), 'pai-marker.json'), 'utf8')
    ) as { pythonVersion: string }
    expect(marker.pythonVersion).toBe('3.12.14')
    expect((await pythonEnvService.getEnvState(record())).status).toBe('ready')
  })
})

describe('installForServer — portable 空 command 可达性', () => {
  const id = 'srv-null-command'
  function record(patch: Partial<McpServerRecord> = {}): McpServerRecord {
    return {
      id,
      name: 'py-portable',
      transport: 'stdio',
      runtime: 'python',
      command: null,
      args: [],
      env: {},
      url: null,
      headers: {},
      createdAt: 0,
      trustReadOnly: false,
      pythonPackages: ['mcp-server-fetch'],
      interpreterRef: 'portable',
      ...patch
    }
  }

  beforeAll(() => {
    fs.mkdirSync(TEST_ROOT, { recursive: true })
  })

  it('portable + null command：不再被 schema 拦住，走「便携解释器未就位」业务分支', async () => {
    h.basePython = path.join(TEST_ROOT, '__missing_null_command_portable__.exe')
    await expect(pythonEnvService.installForServer(record())).rejects.toThrow(
      '当前平台尚未就位便携 Python'
    )
  })

  it('custom + null command：仍给「请先选择解释器」业务提示', async () => {
    h.basePython = path.join(TEST_ROOT, '__missing_null_command_custom__.exe')
    await expect(
      pythonEnvService.installForServer(record({ interpreterRef: 'custom' }))
    ).rejects.toThrow('请先选择 Python 解释器')
  })
})
