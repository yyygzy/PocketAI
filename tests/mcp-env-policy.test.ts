// M8：MCP env 危险变量在配置入口拒绝、运行时合并时后置覆盖
import { describe, it, expect } from 'vitest'
import { mcpServerSaveSchema } from '../src/shared/schemas/mcp'
import { envValue, mergeMcpEnv, sanitizeMcpEnv } from '../src/main/mcp/env-policy'

describe('MCP_SERVER_SAVE env 键名校验', () => {
  it('危险键在配置入口直接拒绝', () => {
    for (const key of [
      'LD_PRELOAD',
      'LD_LIBRARY_PATH',
      'DYLD_INSERT_LIBRARIES',
      'NODE_OPTIONS',
      'PYTHONPATH',
      'PYTHONHOME',
      'ComSpec',
      'PATHEXT',
      'PATH'
    ]) {
      expect(mcpServerSaveSchema.safeParse({ name: 'x', env: { [key]: 'evil' } }).success).toBe(false)
    }
  })

  it('普通业务变量照常放行', () => {
    expect(
      mcpServerSaveSchema.safeParse({ name: 'x', env: { API_KEY: 'secret', DEBUG: '1' } }).success
    ).toBe(true)
  })
})

// U-01 第一步：server id 是 spawn cwd 的目录名（MCP_EXTENSIONS_DIR/{id}）。
// 白名单 ^[a-zA-Z0-9_-]{1,64}$ 保证目录名不会带分隔符或穿越段——一旦放行 '../x'，
// 子进程的启动目录就落在专用沙箱目录之外，cwd 这层软隔离即告失效。
describe('MCP Server id 目录名白名单（cwd 软隔离的前提）', () => {
  it('穿越段、路径分隔符、空白与点目录一律拒绝', () => {
    for (const bad of ['../evil', 'a/b', 'a\\b', '..', '.', 'a..b', 'a b', '中文id', '']) {
      expect(
        mcpServerSaveSchema.safeParse({ name: 'x', id: bad }).success,
        `id=${JSON.stringify(bad)} 应被拒绝`
      ).toBe(false)
    }
  })

  it('合法 id（字母/数字/下划线/短横线，≤64）照常放行', () => {
    for (const ok of ['srv-1', 'a'.repeat(64), 'ABC_012-xyz']) {
      expect(mcpServerSaveSchema.safeParse({ name: 'x', id: ok }).success).toBe(true)
    }
  })
})

describe('运行时 env 合并', () => {
  it('危险键被丢弃，普通变量保留', () => {
    expect(
      sanitizeMcpEnv({
        LD_PRELOAD: '/tmp/evil.so',
        NODE_OPTIONS: '--require=evil.js',
        Path: 'C:\\evil',
        API_KEY: 'k'
      })
    ).toEqual({ API_KEY: 'k' })
  })

  it('自有 __proto__ 环境变量键不被原型 setter 吞掉', () => {
    const userEnv = JSON.parse('{"__proto__":"v","API_KEY":"k"}')
    const sanitized = sanitizeMcpEnv(userEnv)
    expect(Object.prototype.hasOwnProperty.call(sanitized, '__proto__')).toBe(true)
    expect(sanitized.__proto__).toBe('v')
    const merged = mergeMcpEnv(userEnv, {}, { PATH: '/usr/bin' }, 'linux')
    expect(Object.prototype.hasOwnProperty.call(merged, '__proto__')).toBe(true)
    expect(merged.__proto__).toBe('v')
    expect(merged.API_KEY).toBe('k')
    expect(merged.PATH).toBe('/usr/bin')
  })

  it('应用环境覆盖用户配置，安全值最后写入', () => {
    const merged = mergeMcpEnv(
      { API_KEY: 'user', PATH: 'evil', NODE_OPTIONS: '--require=evil.js' },
      { PATH: 'safe-venv' },
      { API_KEY: 'app', PATH: 'app-path', OTHER: 'v' }
    )
    expect(merged.API_KEY).toBe('app')
    expect(merged.PATH).toBe('safe-venv')
    expect(merged.OTHER).toBe('v')
    expect(merged.NODE_OPTIONS).toBeUndefined()
  })

  it('PATH/Path 大小写不敏感读取（needsCmdShim 与 spawn 同一口径）', () => {
    expect(envValue({ Path: 'C:\\nodejs' }, 'PATH')).toBe('C:\\nodejs')
    expect(envValue({ PATH: '/usr/bin' }, 'PATH')).toBe('/usr/bin')
  })

  it('V4-Iter-597：Windows 下 Path/PATH 不共存，安全覆盖仍是最先读到的值；POSIX 不合并大小写', () => {
    const merged = mergeMcpEnv(
      {},
      { PATH: 'C:\\venv\\Scripts' },
      { Path: 'C:\\Windows\\system32', OTHER: 'v' },
      'win32'
    )
    expect(envValue(merged, 'PATH')).toBe('C:\\venv\\Scripts')
    expect(Object.keys(merged).filter((k) => k.toLowerCase() === 'path')).toEqual(['PATH'])
    expect(merged.OTHER).toBe('v')
    // POSIX 大小写敏感：Path 与 PATH 是两个变量，不互相删除
    const posix = mergeMcpEnv({}, { PATH: '/venv/bin' }, { Path: '/custom', PATH: '/usr/bin' }, 'linux')
    expect(posix.Path).toBe('/custom')
    expect(posix.PATH).toBe('/venv/bin')
  })
})
