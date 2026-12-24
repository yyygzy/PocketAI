// @vitest-environment node
// MCP 符号桥：真跑发现/参数构造，只桩 mcpManager 的进程调用。
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ToolSchema } from '../src/shared/types'

const state = vi.hoisted(() => ({
  ws: '',
  runtimes: [] as Array<{ id: string; status: string; tools: ToolSchema[] }>,
  calls: [] as Array<{ serverId: string; name: string; args: Record<string, unknown>; source: string }>,
  failNext: false
}))

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
}))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: (k: string) => (k === 'agent.workspace_dir' ? state.ws : null),
    set: () => {},
    delete: () => {}
  }
}))
vi.mock('../src/main/mcp/manager', () => ({
  mcpManager: {
    listRuntimes: () => state.runtimes,
    callTool: async (serverId: string, name: string, args: Record<string, unknown>, source: string) => {
      state.calls.push({ serverId, name, args, source })
      if (state.failNext) {
        state.failNext = false
        throw new Error('mcp down')
      }
      return { content: [{ type: 'text', text: 'ok' }] }
    }
  }
}))

import { getMcpSymbolTools } from '../src/main/tools/mcp-symbol-tools'

function schema(name: string, extra: Partial<ToolSchema> = {}): ToolSchema {
  return {
    id: `mcp:lsp:${name}`,
    name,
    description: name,
    parameters: { type: 'object', properties: {} },
    source: 'mcp',
    mcpServerId: 'lsp',
    permission: 'auto',
    ...extra
  }
}

beforeAll(() => {
  state.ws = mkdtempSync(path.join(tmpdir(), 'pocketai-mcp-symbol-'))
  writeFileSync(path.join(state.ws, 'main.py'), 'def hello():\n    pass\n', 'utf8')
})

beforeEach(() => {
  state.runtimes = []
  state.calls = []
  state.failNext = false
})

afterAll(() => {
  if (state.ws) rmSync(state.ws, { recursive: true, force: true })
})

describe('mcp.symbol 参数校验先于 Server 可用性探测', () => {
  const tool = () => getMcpSymbolTools()[0]!

  it('无 Server 时，非法 line/character 报具体参数错误，而非"没有已启动的 MCP Server"', async () => {
    state.runtimes = []
    for (const nc of [
      { line: 0, character: 1 },
      { line: -1, character: 5 },
      { line: 1, character: -5 },
      { line: 2.7, character: 3.9 }
    ]) {
      await expect(
        tool().execute({ operation: 'definition', query: 'x', file: 'src/a.ts', ...nc })
      ).rejects.toThrow('line 与 character 必须是 >= 1 的整数')
    }
  })

  it('无 Server 时，缺少 query 报具体参数错误，而非"没有已启动的 MCP Server"', async () => {
    state.runtimes = []
    for (const op of ['definition', 'references', 'implementation', 'hover']) {
      await expect(tool().execute({ operation: op })).rejects.toThrow(
        '非 workspaceSymbol 操作必须提供 query 或 file'
      )
    }
  })

  it('无 Server 时，maxResults 非法报具体参数错误，而非"没有已启动的 MCP Server"', async () => {
    state.runtimes = []
    for (const maxResults of [0, -5, Number.NaN]) {
      await expect(
        tool().execute({ operation: 'workspaceSymbol', query: 'x', maxResults })
      ).rejects.toThrow('maxResults 必须是正数')
    }
  })

  it('无效 toolName 时，非法参数仍先报参数错误，而非被"没有可用工具"掩盖', async () => {
    state.runtimes = [{ id: 'fake', status: 'running', tools: [schema('lsp_definition')] }]
    await expect(
      tool().execute({ operation: 'definition', query: 'x', maxResults: -5, toolName: 'some_tool' })
    ).rejects.toThrow('maxResults 必须是正数')
    await expect(
      tool().execute({ operation: 'definition', toolName: 'some_tool' })
    ).rejects.toThrow('非 workspaceSymbol 操作必须提供 query 或 file')
  })

  it('extra 中的 __proto__ 载荷被过滤，且不污染对象原型', async () => {
    state.runtimes = [{ id: 'fake', status: 'running', tools: [schema('lsp_definition')] }]
    const evil = JSON.parse('{"__proto__":{"polluted":true},"depth":3}')
    const raw = await tool().execute({ operation: 'definition', query: 'x', extra: evil })
    const args = (raw as { args?: Record<string, unknown> }).args ?? {}
    expect(args).not.toHaveProperty('polluted')
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(JSON.stringify(args)).not.toContain('polluted')
  })
})

describe('mcp.symbol 注册与安全筛选', () => {
  it('恒定注册统一入口，不在注册期探测 MCP 运行时', () => {
    state.runtimes = [{ id: 'lsp', status: 'running', tools: [schema('files_read')] }]
    expect(getMcpSymbolTools()).toHaveLength(1)
  })

  it('发现 lsp_definition 后注册 confirm 工具', () => {
    state.runtimes = [{ id: 'lsp', status: 'running', tools: [schema('lsp_definition')] }]
    const tools = getMcpSymbolTools()
    expect(tools).toHaveLength(1)
    expect(tools[0]!.schema).toMatchObject({
      id: 'mcp.symbol',
      name: 'mcp_symbol',
      source: 'builtin',
      permission: 'confirm',
      timeoutMs: 60_000
    })
  })

  it('跳过 deny 与自述破坏性的工具', async () => {
    state.runtimes = [{
      id: 'lsp',
      status: 'running',
      tools: [
        schema('lsp_references', { permission: 'deny' }),
        schema('lsp_hover', { mcpAnnotations: { destructiveHint: true } })
      ]
    }]
    const tool = getMcpSymbolTools()[0]!
    await expect(tool.execute({ operation: 'references', query: 'hello' }))
      .rejects.toThrow('没有已启动的 MCP Server')
    expect(state.calls).toHaveLength(0)
  })
})

describe('mcp.symbol 调用', () => {
  it('按 operation 选中工具并传统一 payload', async () => {
    state.runtimes = [{
      id: 'lsp',
      status: 'running',
      tools: [schema('lsp_definition'), schema('lsp_references')]
    }]
    const tool = getMcpSymbolTools()[0]!
    const raw = await tool.execute({
      operation: 'definition',
      query: 'hello',
      language: 'python',
      maxResults: 200,
      extra: { depth: 3, operation: 'hacked' }
    })
    const out = JSON.parse(raw) as { ok: boolean; tool: string; result: string }
    expect(out.ok).toBe(true)
    expect(out.tool).toBe('lsp_definition')
    expect(state.calls).toHaveLength(1)
    expect(state.calls[0]).toMatchObject({
      serverId: 'lsp',
      name: 'lsp_definition',
      source: 'agent',
      args: {
        operation: 'definition',
        query: 'hello',
        language: 'python',
        maxResults: 100,
        depth: 3
      }
    })
    expect(state.calls[0]!.args.operation).toBe('definition')
  })

  it('file 参数转相对路径与 file:// URI，并做工作目录守卫', async () => {
    state.runtimes = [{ id: 'lsp', status: 'running', tools: [schema('lsp_references')] }]
    const tool = getMcpSymbolTools()[0]!
    const raw = await tool.execute({
      operation: 'references',
      file: 'main.py',
      line: 1,
      character: 5
    })
    const out = JSON.parse(raw) as { ok: boolean }
    expect(out.ok).toBe(true)
    const args = state.calls[0]!.args
    expect(args.file).toBe('main.py')
    expect(args.path).toBe('main.py')
    expect(String(args.uri)).toContain('main.py')
    expect(args.position).toEqual({ line: 1, character: 5 })

    await expect(tool.execute({
      operation: 'references',
      file: '../secret.py',
      line: 1,
      character: 1
    })).rejects.toThrow()
  })

  it('路径含 # / ? / 空格时 URI 按 file URL 编码，不让 # 截断成 fragment', async () => {
    mkdirSync(path.join(state.ws, 'C#'), { recursive: true })
    writeFileSync(path.join(state.ws, 'C#', 'a b.ts'), 'export const x = 1\n', 'utf8')
    state.runtimes = [{ id: 'lsp', status: 'running', tools: [schema('lsp_references')] }]
    const tool = getMcpSymbolTools()[0]!
    await tool.execute({ operation: 'references', file: 'C#/a b.ts' })
    const uri = String(state.calls[0]!.args.uri)
    expect(uri.startsWith('file:///')).toBe(true)
    expect(uri).toContain('C%23')
    expect(uri).toContain('a%20b.ts')
    expect(decodeURIComponent(new URL(uri).pathname)).toContain('C#/a b.ts')
  })

  it('MCP 失败 → 抛 MCP_TOOL_CALL_FAILED，不再吞成 ok=false', async () => {
    state.runtimes = [{ id: 'lsp', status: 'running', tools: [schema('lsp_workspace_symbols')] }]
    state.failNext = true
    const tool = getMcpSymbolTools()[0]!
    await expect(tool.execute({ operation: 'workspaceSymbol', query: 'hello' }))
      .rejects.toThrow(/\[MCP_TOOL_CALL_FAILED\].*mcp down/)
  })
})

describe('mcp.symbol 多候选不静默选择', () => {
  const twoServers = () => {
    state.runtimes = [
      { id: 'lsp-py', status: 'running', tools: [schema('lsp_definition', { id: 'mcp:lsp-py:lsp_definition', mcpServerId: 'lsp-py' })] },
      { id: 'lsp-rs', status: 'running', tools: [schema('lsp_definition', { id: 'mcp:lsp-rs:lsp_definition', mcpServerId: 'lsp-rs' })] }
    ]
  }

  it('两个 Server 都能做 definition 且未指定 → 报 MCP_SYMBOL_AMBIGUOUS 并列出候选，不发起调用', async () => {
    twoServers()
    const tool = getMcpSymbolTools()[0]!
    await expect(tool.execute({ operation: 'definition', query: 'hello' }))
      .rejects.toThrow(/\[MCP_SYMBOL_AMBIGUOUS\].*serverId=lsp-py.*serverId=lsp-rs/)
    expect(state.calls).toHaveLength(0)
  })

  it('指定 serverId 后只走该 Server', async () => {
    twoServers()
    const tool = getMcpSymbolTools()[0]!
    const out = JSON.parse(await tool.execute({ operation: 'definition', query: 'hello', serverId: 'lsp-rs' })) as {
      ok: boolean
      serverId: string
    }
    expect(out).toMatchObject({ ok: true, serverId: 'lsp-rs' })
    expect(state.calls).toHaveLength(1)
    expect(state.calls[0]).toMatchObject({ serverId: 'lsp-rs', name: 'lsp_definition' })
  })

  it('toolName 同名仍跨 Server 歧义 → 报错而非取第一个', async () => {
    twoServers()
    const tool = getMcpSymbolTools()[0]!
    await expect(tool.execute({ operation: 'definition', query: 'hello', toolName: 'lsp_definition' }))
      .rejects.toThrow(/\[MCP_SYMBOL_AMBIGUOUS\]/)
    expect(state.calls).toHaveLength(0)
  })

  it('单候选行为不变：自动选中唯一可用工具', async () => {
    state.runtimes = [{ id: 'lsp', status: 'running', tools: [schema('lsp_definition')] }]
    const tool = getMcpSymbolTools()[0]!
    const out = JSON.parse(await tool.execute({ operation: 'definition', query: 'hello' })) as { ok: boolean }
    expect(out.ok).toBe(true)
    expect(state.calls).toHaveLength(1)
  })
})
