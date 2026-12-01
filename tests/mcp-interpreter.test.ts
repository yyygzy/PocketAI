// resolveInterpreter 单一解析点测试（v91 便携 MCP）
//
// 覆盖 src/main/mcp/interpreter.ts 的分支语义：
// - custom（缺省）：command 绝对路径按 path.resolve 返回，行为与旧版一致
// - portable：绑定逻辑身份，返回当前平台便携解释器路径，并触发可执行位修复
// - portable 只对 stdio+python 生效：其他 runtime 的 portable 值一律按 custom 处理
// 口径：manager 与 python-env 都必须经它取解释器（禁止直读 record.command），本测试是该约定的锚点。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { McpServerRecord } from '../src/shared/types'

const mocks = vi.hoisted(() => ({
  portableExe: 'X:\\runtime\\python-win32-x64\\python\\python.exe',
  resolveCalls: 0
}))

vi.mock('../src/main/python-runtime', () => ({
  resolvePortablePythonExe: () => {
    mocks.resolveCalls++
    return mocks.portableExe
  }
}))

const { resolveInterpreter } = await import('../src/main/mcp/interpreter')

function record(patch: Partial<McpServerRecord> = {}): McpServerRecord {
  return {
    id: 'srv-1',
    name: 'srv',
    transport: 'stdio',
    runtime: 'python',
    command: 'E:\\tools\\python.exe',
    args: [],
    env: {},
    url: null,
    headers: {},
    createdAt: 0,
    trustReadOnly: false,
    pythonPackages: ['mcp-server-time'],
    ...patch
  }
}

beforeEach(() => {
  mocks.resolveCalls = 0
})

describe('resolveInterpreter：custom（缺省）', () => {
  it('原样返回 command（裸命令/绝对路径均不 resolve，旧行为不变）', () => {
    const r = resolveInterpreter(record())
    expect(r).toBe('E:\\tools\\python.exe')
    expect(mocks.resolveCalls).toBe(0)
  })

  it('interpreterRef 显式 custom 与缺省一致', () => {
    expect(resolveInterpreter(record({ interpreterRef: 'custom' }))).toBe('E:\\tools\\python.exe')
  })

  it('command 为空返回 null', () => {
    expect(resolveInterpreter(record({ command: null }))).toBeNull()
  })
})

describe('resolveInterpreter：portable', () => {
  it('返回当前平台便携解释器路径，忽略 command，并触发可执行位修复', () => {
    const r = resolveInterpreter(record({ interpreterRef: 'portable', command: 'portable' }))
    expect(r).toBe(mocks.portableExe)
    expect(mocks.resolveCalls).toBe(1)
  })

  it('portable 与 command 为 null 正交：照样解析便携解释器', () => {
    expect(resolveInterpreter(record({ interpreterRef: 'portable', command: null }))).toBe(
      mocks.portableExe
    )
  })

  it('portable 不作用于非 python runtime（portable 只对 python 解释器有定义）', () => {
    const r = resolveInterpreter(
      record({ runtime: 'node', interpreterRef: 'portable', command: 'npx' })
    )
    expect(r).toBe('npx')
    expect(mocks.resolveCalls).toBe(0)
  })

  it('portable 不作用于 http 传输', () => {
    const r = resolveInterpreter(
      record({ transport: 'http', interpreterRef: 'portable', command: null })
    )
    expect(r).toBeNull()
    expect(mocks.resolveCalls).toBe(0)
  })
})
