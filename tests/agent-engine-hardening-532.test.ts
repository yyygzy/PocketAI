// Agent 引擎 / 工具执行加固（V4-Iter-532）回归：
//  ① 首次触顶重规划若落在 tools 态 → 摘掉悬空 tool_calls 并切回 llm，不发非法消息序列、不重复执行工具；
//  ② 已中止信号下 executeWithTimeout 零派发工具，abort 监听先于工具启动注册；
//  ③ 串行委派遇父中止不再启动孤儿子 run；
//  ④ permission='deny' 的工具在 filterByPermissions / classify / execute 三处口径一致拒绝；
//  ⑤ 运行中切换工作目录 / shell 策略后帧缓存立即失效重建。
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest'
import fs from 'node:fs'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-agent-532'
  return { dir, db: dir + sep + 'app.db', data: dir + sep + 'data', picked: dir + sep + 'picked' }
})

const H = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
}))

const ADAPTER = vi.hoisted(() => ({ calls: [] as Array<{ messages: unknown[]; tools?: unknown }> }))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => {
      H.handlers.set(ch, fn)
    },
    on: () => {}
  },
  BrowserWindow: class {
    static getAllWindows() {
      return []
    }
    static fromWebContents() {
      return undefined
    }
  },
  dialog: {
    showOpenDialog: async () => ({ canceled: false, filePaths: [P.picked] }),
    showSaveDialog: async () => ({ canceled: true }),
    showErrorBox: () => {}
  },
  nativeImage: { createFromPath: () => ({}), createFromDataURL: () => ({}) },
  app: { isPackaged: false, getPath: () => P.data, getAppPath: () => P.data, quit: () => {} },
  shell: { openPath: async () => '' }
}))

vi.mock('../src/main/portable', () => ({
  DATA_DIR: P.data,
  DB_PATH: P.db,
  MCP_EXTENSIONS_DIR: P.data + '/mcp',
  isPortable: () => false,
  portableDataDir: () => P.data
}))

vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

vi.mock('../src/main/keep-awake', () => ({
  acquireKeepAwake: () => {},
  releaseKeepAwake: () => {}
}))

// 把主循环步数压到 2，让「最后一次 LLM 返回 tool_calls 时恰达 maxSteps」稳定复现
vi.mock('../src/shared/scaffolding-budget', () => ({
  resolveScaffoldingBudget: () => ({
    maxSteps: 2,
    replanExtraSteps: 2,
    maxPlanSteps: 2,
    maxLocalReplans: 1,
    skipPlanningByDefault: true
  }),
  buildScaffoldingObservation: () => ({})
}))

vi.mock('../src/main/providers/manager', () => ({
  providerManager: {
    getAdapter: () => ({
      streamChat: async (messages: unknown[], params: { tools?: unknown }) => {
        ADAPTER.calls.push({ messages, tools: params.tools })
        // 前两步都返回 tool_calls（参数互异避免重复调用签名去重）；之后直接收敛
        if (ADAPTER.calls.length <= 2) {
          return {
            content: '',
            toolCalls: [{
              id: 'tc-532-' + ADAPTER.calls.length,
              function: { name: 'no_such_tool_532', arguments: JSON.stringify({ n: ADAPTER.calls.length }) }
            }]
          }
        }
        return { content: '完成', toolCalls: [] }
      }
    })
  }
}))

import { dbService } from '../src/main/db/database'
import { providerRepo } from '../src/main/db/repositories/provider.repo'
import { assistantRepo } from '../src/main/db/repositories/assistant.repo'
import { conversationRepo } from '../src/main/db/repositories/conversation.repo'
import { agentEngine } from '../src/main/agent/engine'
import { toolRegistry } from '../src/main/tools/registry'
import { mcpManager } from '../src/main/mcp/manager'
import { registerAgentHandlers } from '../src/main/ipc/handlers/agent'
import { IPC, type SendMessagePayload } from '../src/shared/types'

let providerId = ''
let assistantId = ''

beforeAll(() => {
  fs.rmSync(P.dir, { recursive: true, force: true })
  fs.mkdirSync(P.data, { recursive: true })
  fs.mkdirSync(P.picked, { recursive: true })
  dbService.open()
  dbService.runMigrations()
  providerId = providerRepo.save({
    id: '',
    type: 'openai-compatible',
    name: 'p-532',
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKeys: [],
    models: ['m1'],
    enabled: true,
    createdAt: Date.now()
  }).id
  assistantId = assistantRepo.save({ name: 'a-532', toolPermissions: ['*'] }).id
  registerAgentHandlers()
})

afterAll(() => {
  try {
    dbService.close()
  } catch {
    /* ignore */
  }
  fs.rmSync(P.dir, { recursive: true, force: true })
})

afterEach(() => {
  vi.restoreAllMocks()
  ADAPTER.calls.length = 0
})

describe('Agent 引擎 / 工具执行加固（V4-Iter-532）', () => {
  it('重规划落在 tools 态：摘掉悬空 tool_calls，不发 user 夹在 assistant.tool_calls 与 tool 之间的非法序列', async () => {
    const conv = conversationRepo.create({ assistantId, title: 't', titleDefault: false })
    const payload = {
      requestId: 'rq-532-replan-' + Math.random().toString(36).slice(2),
      conversationId: conv.id,
      content: '开始',
      assistantId,
      targets: [{ providerId, model: 'm1' }],
      agentMode: true
    } as unknown as SendMessagePayload
    const emit = (): void => {}
    await agentEngine.run(payload, emit)

    expect(ADAPTER.calls.length).toBeGreaterThanOrEqual(3)
    // 每一帧里，assistant 带 tool_calls 后必须先收到 tool 结果，不能被 user 消息截断
    for (const call of ADAPTER.calls) {
      const msgs = call.messages as Array<{ role?: string; tool_calls?: unknown }>
      for (let i = 0; i < msgs.length; i++) {
        if (msgs[i]!.role !== 'assistant' || !msgs[i]!.tool_calls) continue
        for (let j = i + 1; j < msgs.length; j++) {
          if (msgs[j]!.role === 'assistant' || msgs[j]!.role === 'tool') break
          expect(msgs[j]!.role, 'assistant.tool_calls 后不得夹入 user 消息').not.toBe('user')
        }
      }
    }
  })

  it('已中止信号下 executeWithTimeout 零派发工具', async () => {
    const exec = vi.spyOn(toolRegistry, 'execute')
    const controller = new AbortController()
    controller.abort()
    const res = await (
      agentEngine as unknown as {
        executeWithTimeout: (
          tc: unknown, allowed: Set<string>, signal: AbortSignal
        ) => Promise<{ isError: boolean; content: string }>
      }
    ).executeWithTimeout(
      { id: 'tc-abort', function: { name: 'calculator', arguments: '{"expression":"1+1"}' } },
      new Set(['*']),
      controller.signal
    )
    expect(exec).not.toHaveBeenCalled()
    expect(res.isError).toBe(true)
    expect(res.content).toContain('已中止')
  })

  it('父级已中止时 runPreparedDelegation 直接拒绝，不启动子 run', async () => {
    const controller = new AbortController()
    controller.abort()
    const ctx = { master: controller, budget: { children: 0 } }
    const prepared = {
      tc: { id: 'tc-deleg', function: { name: 'delegate_task', arguments: '{}' } },
      role: 'coder',
      plan: { childConversationId: 'c-child', payload: { requestId: 'rq-child' } }
    }
    const res = await (
      agentEngine as unknown as {
        runPreparedDelegation: (ctx: unknown, prepared: unknown) => Promise<{ isError: boolean; content: string }>
      }
    ).runPreparedDelegation(ctx, prepared)
    expect(res.isError).toBe(true)
    expect(res.content).toContain('已中止')
  })

  it('permission=deny 的工具在 filterByPermissions / classify / execute 三处一致拒绝', async () => {
    const denySchema = {
      id: 'mcp:deny-srv:forbidden',
      name: 'forbidden',
      description: '基线禁止的工具',
      parameters: { type: 'object' as const, properties: {} },
      permission: 'deny' as const,
      source: 'mcp' as const,
      remoteName: 'forbidden',
      serverId: 'deny-srv'
    }
    vi.spyOn(mcpManager, 'listRuntimes').mockReturnValue([
      { status: 'running', tools: [denySchema] }
    ] as unknown as ReturnType<typeof mcpManager.listRuntimes>)
    const callTool = vi.spyOn(mcpManager, 'callTool')
    toolRegistry.invalidate()

    const allowed = new Set(['*', denySchema.id])
    expect(toolRegistry.filterByPermissions(['*', denySchema.id]).map((t) => t.id)).not.toContain(denySchema.id)
    expect(toolRegistry.classify('forbidden', '{}', allowed)).toMatchObject({ decision: 'deny', reason: 'TOOL_DENIED' })
    const res = await toolRegistry.execute('forbidden', '{}', allowed)
    expect(res.isError).toBe(true)
    expect(res.content).toContain('已被策略禁止')
    expect(callTool).not.toHaveBeenCalled()
    toolRegistry.invalidate()
  })

  it('运行中切换工作目录 / shell 策略后帧缓存立即失效', async () => {
    const inv = vi.spyOn(toolRegistry, 'invalidate')
    toolRegistry.beginFrame()
    void toolRegistry.listAll() // 填充帧缓存
    await (H.handlers.get(IPC.AGENT_PICK_WORKSPACE_DIR)!({} as never))
    expect(inv).toHaveBeenCalledTimes(1)
    await (H.handlers.get(IPC.AGENT_SET_SHELL_CONFIG)!({} as never, { enabled: false }))
    expect(inv).toHaveBeenCalledTimes(2)
    toolRegistry.endFrame()
  })
})
