import { describe, it, expect } from 'vitest'
import type { McpServerRecord } from '../src/shared/types'
import {
  buildMcpExportPayload,
  REDACTED_PLACEHOLDER,
  PYTHON_PACKAGES_KEY,
  INTERPRETER_REF_KEY,
  PORTABLE_EXPORT_COMMAND
} from '../src/shared/mcp-export'
import { parseMcpServersJson } from '../src/shared/mcp-import'

function rec(partial: Partial<McpServerRecord> & Pick<McpServerRecord, 'name' | 'transport'>): McpServerRecord {
  return {
    id: `id-${partial.name}`,
    runtime: 'node',
    command: null,
    args: [],
    env: {},
    url: null,
    headers: {},
    createdAt: 1700000000000,
    trustReadOnly: false,
    pythonPackages: [],
    ...partial
  }
}

describe('mcp-export', () => {
  it('空列表导出空 mcpServers', () => {
    const r = buildMcpExportPayload([])
    expect(r.mcpServers).toEqual({})
    expect(r.redactedCount).toBe(0)
  })

  it('stdio 条目形状：command/args，空 env 省略', () => {
    const r = buildMcpExportPayload([
      rec({ name: 'fs', transport: 'stdio', runtime: 'node', command: 'npx', args: ['-y', 'fs'] })
    ])
    expect(r.mcpServers.fs).toEqual({ command: 'npx', args: ['-y', 'fs'] })
  })

  it('http 条目形状：type/url，空 headers 省略', () => {
    const r = buildMcpExportPayload([
      rec({ name: 'remote', transport: 'http', url: 'https://example.com/mcp' })
    ])
    expect(r.mcpServers.remote!).toEqual({ type: 'http', url: 'https://example.com/mcp' })
  })

  it('http headers 非空时导出', () => {
    const r = buildMcpExportPayload([
      rec({
        name: 'remote',
        transport: 'http',
        url: 'https://example.com',
        headers: { 'X-Trace': 'abc' }
      })
    ])
    expect(r.mcpServers.remote!.headers).toEqual({ 'X-Trace': 'abc' })
  })

  it('敏感键（env 与 headers）统一脱敏并计数', () => {
    const r = buildMcpExportPayload([
      rec({
        name: 'fs',
        transport: 'stdio',
        command: 'node',
        env: {
          Authorization: 'Bearer secret-token',
          'api-key': 'k1',
          'X-API-KEY': 'k2',
          TOKEN: 't',
          CLIENT_SECRET: 's',
          PASSWORD: 'p',
          passwd: 'pw',
          CREDENTIAL: 'c',
          bearer: 'b',
          PATH: '/usr/bin',
          NODE_ENV: 'production'
        }
      }),
      rec({
        name: 'remote',
        transport: 'http',
        url: 'https://example.com',
        headers: { Authorization: 'Bearer x', 'X-Trace': 'ok' }
      })
    ])
    expect(r.redactedCount).toBe(10)
    const env = r.mcpServers.fs!.env!
    expect(env.Authorization).toBe(REDACTED_PLACEHOLDER)
    expect(env['api-key']).toBe(REDACTED_PLACEHOLDER)
    expect(env['X-API-KEY']).toBe(REDACTED_PLACEHOLDER)
    expect(env.TOKEN).toBe(REDACTED_PLACEHOLDER)
    expect(env.CLIENT_SECRET).toBe(REDACTED_PLACEHOLDER)
    expect(env.PASSWORD).toBe(REDACTED_PLACEHOLDER)
    // 非敏感键原样保留
    expect(env.PATH).toBe('/usr/bin')
    expect(env.NODE_ENV).toBe('production')
    expect(r.mcpServers.remote!.headers!.Authorization).toBe(REDACTED_PLACEHOLDER)
    expect(r.mcpServers.remote!.headers!['X-Trace']).toBe('ok')
  })

  it('值侧识别补位：键名不含敏感词但值是凭据（KEY_1 / X-Auth / GH_PAT 类）', () => {
    const r = buildMcpExportPayload([
      rec({
        name: 'fs',
        transport: 'stdio',
        command: 'node',
        env: {
          KEY_1: 'sk-proj-ABCDEFGHIJKLMNOP1234',
          GH_PAT: 'ghp_abcdefghijklmnopqrstuv',
          PLAIN_CFG: 'production'
        }
      }),
      rec({
        name: 'remote',
        transport: 'http',
        url: 'https://example.com',
        headers: { 'X-Auth': 'Bearer abcdef1234567890' }
      })
    ])
    expect(r.redactedCount).toBe(3)
    expect(r.mcpServers.fs!.env!.KEY_1).toBe(REDACTED_PLACEHOLDER)
    expect(r.mcpServers.fs!.env!.GH_PAT).toBe(REDACTED_PLACEHOLDER)
    expect(r.mcpServers.fs!.env!.PLAIN_CFG).toBe('production')
    expect(r.mcpServers.remote!.headers!['X-Auth']).toBe(REDACTED_PLACEHOLDER)
    // 清单标注「哪个服务的哪个键」被脱敏，供导入端提示补填
    expect(r.redactedEntries).toEqual(['fs>KEY_1', 'fs>GH_PAT', 'remote>X-Auth'])
  })

  it('redactSecrets:false 时原样导出', () => {
    const r = buildMcpExportPayload(
      [rec({ name: 'fs', transport: 'stdio', command: 'x', env: { API_KEY: 'real' } })],
      { redactSecrets: false }
    )
    expect(r.redactedCount).toBe(0)
    expect(r.mcpServers.fs!.env!.API_KEY).toBe('real')
  })

  it('不导出 id/createdAt/runtime', () => {
    const r = buildMcpExportPayload([
      rec({ name: 'fs', transport: 'stdio', command: 'node' })
    ])
    const entry = r.mcpServers.fs as Record<string, unknown>
    expect(entry.id).toBeUndefined()
    expect(entry.createdAt).toBeUndefined()
    expect(entry.runtime).toBeUndefined()
    // 配置本体仍导出
    expect(entry.command).toBe('node')
  })

  it('python 运行时的 pip 包写入扩展键；非 python 不写', () => {
    const r = buildMcpExportPayload([
      rec({
        name: 'py',
        transport: 'stdio',
        runtime: 'python',
        command: 'uvx',
        pythonPackages: ['mcp-server-fetch==0.1.0', 'httpx']
      }),
      rec({ name: 'node-srv', transport: 'stdio', runtime: 'node', command: 'npx' })
    ])
    expect(r.mcpServers.py![PYTHON_PACKAGES_KEY]).toEqual(['mcp-server-fetch==0.1.0', 'httpx'])
    expect((r.mcpServers['node-srv'] as Record<string, unknown>)[PYTHON_PACKAGES_KEY]).toBeUndefined()
  })

  it('python 包列表为空时省略扩展键', () => {
    const r = buildMcpExportPayload([
      rec({ name: 'py', transport: 'stdio', runtime: 'python', command: 'python' })
    ])
    expect((r.mcpServers.py as Record<string, unknown>)[PYTHON_PACKAGES_KEY]).toBeUndefined()
  })

  it('与 parseMcpServesJson round-trip：stdio/http/python 扩展键均还原', () => {
    const records: McpServerRecord[] = [
      rec({
        name: 'fs',
        transport: 'stdio',
        runtime: 'node',
        command: 'npx',
        args: ['-y', 'srv'],
        env: { PATH: '/bin' }
      }),
      rec({
        name: 'py',
        transport: 'stdio',
        runtime: 'python',
        command: 'uvx',
        pythonPackages: ['mcp-server-fetch']
      }),
      rec({
        name: 'remote',
        transport: 'http',
        url: 'https://example.com/mcp',
        headers: { 'X-Trace': 't' }
      })
    ]
    const payload = buildMcpExportPayload(records, { redactSecrets: false })
    const parsed = parseMcpServersJson(JSON.stringify(payload.mcpServers))
    expect(parsed.error).toBeUndefined()
    const byKey = Object.fromEntries(parsed.items.map((i) => [i.key, i.draft!]))

    expect(byKey.fs).toMatchObject({
      transport: 'stdio',
      runtime: 'node',
      command: 'npx',
      args: ['-y', 'srv'],
      env: { PATH: '/bin' }
    })
    expect(byKey.py).toMatchObject({
      transport: 'stdio',
      runtime: 'python',
      command: 'uvx',
      pythonPackages: ['mcp-server-fetch']
    })
    expect(byKey.remote).toMatchObject({
      transport: 'http',
      url: 'https://example.com/mcp',
      headers: { 'X-Trace': 't' }
    })
  })

  it('便携 Python：导出标准 python + 扩展键，导入还原 portable 绑定', () => {
    const records = [
      rec({
        name: 'py-portable',
        transport: 'stdio',
        runtime: 'python',
        command: 'portable',
        interpreterRef: 'portable',
        pythonPackages: ['mcp-server-fetch']
      })
    ]
    const payload = buildMcpExportPayload(records, { redactSecrets: false })
    expect(payload.mcpServers['py-portable']).toMatchObject({
      command: PORTABLE_EXPORT_COMMAND,
      [INTERPRETER_REF_KEY]: 'portable',
      [PYTHON_PACKAGES_KEY]: ['mcp-server-fetch']
    })

    const parsed = parseMcpServersJson(JSON.stringify(payload.mcpServers))
    expect(parsed.error).toBeUndefined()
    expect(parsed.items[0]!.draft).toMatchObject({
      transport: 'stdio',
      runtime: 'python',
      command: PORTABLE_EXPORT_COMMAND,
      interpreterRef: 'portable',
      pythonPackages: ['mcp-server-fetch']
    })
  })

  it('V4-Iter-609：name 或 env 键为 __proto__ 时不丢条目、不虚报脱敏计数', () => {
    const env = JSON.parse('{"__proto__":"sk-AbCdEfGhIjKlMn"}') as Record<string, string>
    const r = buildMcpExportPayload(
      [rec({ name: '__proto__', transport: 'stdio', command: 'npx', env })],
      { redactSecrets: true }
    )
    const json = JSON.parse(JSON.stringify(r.mcpServers)) as Record<string, any>
    expect(Object.prototype.hasOwnProperty.call(json, '__proto__')).toBe(true)
    expect(json['__proto__'].command).toBe('npx')
    expect(json['__proto__'].env['__proto__']).toBe(REDACTED_PLACEHOLDER)
    expect(r.redactedCount).toBe(1)
    expect(r.redactedEntries).toEqual(['__proto__>__proto__'])
  })
})
