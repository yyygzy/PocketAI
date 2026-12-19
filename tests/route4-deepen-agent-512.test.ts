// 路线④深化阶段D：Agent 模式「云端不可达 → 回落本地 Ollama」的引擎级集成用例。
//
// 真 SQLite + 真引擎循环 + 假适配器：云端 provider 首次调用必抛 ECONNREFUSED，本地 provider 正常作答。
//  ① cloudPrimary + 本地已证明 tools 能力 ⇒ 云端首次失败即回落本地、routeMeta 改写原因码且不置 fromFallback；
//  ② 本地未证明 tools 能力 ⇒ 预置候选为空，不回落（保持原报错链路）；
//  ③ 设置页关闭离线回落开关 ⇒ 即使本地具备能力也不回落；
//  ④ cloudOnly ⇒ 用户显式要求线上模型，不回落。
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import fs from 'node:fs'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-route4-deepen-agent-512'
  return { dir, db: dir + sep + 'app.db', data: dir + sep + 'data' }
})

// 本地能力探测结果可切换：默认证明支持 tools
const C = vi.hoisted(() => ({
  tools: true,
  vision: true,
  declared: true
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

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => process.cwd(), getAppPath: () => process.cwd() },
  BrowserWindow: class {
    static getAllWindows() {
      return []
    }
  },
  ipcMain: { handle: () => {}, on: () => {} }
}))

// 能力缓存桩：不真的出网探测 Ollama，按用例给「已证明 / 未证明」
vi.mock('../src/main/agent/model-capability-cache', () => ({
  getModelCapabilitiesSync: () => ({
    tools: C.tools,
    vision: C.vision,
    capabilitiesDeclared: C.declared,
    contextTokens: 32768,
    fetchedAt: 1
  }),
  refreshModelCapabilities: async () => null,
  invalidateModelCapabilities: () => {},
  primeOllamaCapabilities: async () => {}
}))

// 假适配器：云端一律 ECONNREFUSED，本地正常作答
const A = vi.hoisted(() => ({
  calls: [] as Array<{ providerId: string; model: string; maxTokens?: number; enableThinking?: unknown }>
}))
vi.mock('../src/main/providers/manager', () => ({
  providerManager: {
    getAdapter: (providerId: string) => ({
      streamChat: async (
        _messages: unknown,
        opts: { model?: string; maxTokens?: number; enableThinking?: unknown },
        hooks: { onDelta?: (d: string) => void }
      ) => {
        A.calls.push({
          providerId,
          model: String(opts?.model ?? ''),
          maxTokens: opts?.maxTokens,
          enableThinking: opts?.enableThinking
        })
        if (providerId.startsWith('cloud-')) {
          const err = new Error('connect ECONNREFUSED 127.0.0.1:1')
          ;(err as { code?: string }).code = 'ECONNREFUSED'
          throw err
        }
        hooks.onDelta?.('本地兜住了')
        return { content: '本地兜住了', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } }
      }
    }),
    isProviderReachable: async () => false
  }
}))

import { dbService } from '../src/main/db/database'
import { providerRepo } from '../src/main/db/repositories/provider.repo'
import { assistantRepo } from '../src/main/db/repositories/assistant.repo'
import { conversationRepo } from '../src/main/db/repositories/conversation.repo'
import { messageRepo } from '../src/main/db/repositories/message.repo'
import { appConfigRepo } from '../src/main/db/repositories/app-config.repo'
import { agentEngine } from '../src/main/agent/engine'
import {
  IPC,
  type AgentDoneEvent,
  type AgentErrorEvent,
  type SendMessagePayload
} from '../src/shared/types'

let cloudProviderId = ''
let ollamaProviderId = ''
let assistantId = ''

beforeAll(() => {
  fs.rmSync(P.dir, { recursive: true, force: true })
  fs.mkdirSync(P.data, { recursive: true })
  dbService.open()
  dbService.runMigrations()
  cloudProviderId = providerRepo.save({
    id: 'cloud-512-deepen',
    type: 'openai-compatible',
    name: 'p-cloud-512-deepen',
    // 用公网域名而不是 127.0.0.1：端点是否本地会参与输出预算判定（本地端点只按 4k）
    baseUrl: 'https://api.deepseek.com/v1',
    apiKeys: [],
    models: ['deepseek-r1'],
    enabled: true,
    createdAt: Date.now()
  }).id
  ollamaProviderId = providerRepo.save({
    id: 'local-512-deepen',
    type: 'ollama',
    name: 'p-ollama-512-deepen',
    baseUrl: 'http://127.0.0.1:11434',
    apiKeys: [],
    models: ['qwen2.5:3b-instruct-q4_K_M'],
    enabled: true,
    createdAt: Date.now()
  }).id
  assistantId = assistantRepo.save({ name: 'a-route4-deepen-512', toolPermissions: ['*'] }).id
  appConfigRepo.set('model_strategy', 'cloudPrimary')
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
  A.calls.length = 0
  C.tools = true
  C.vision = true
  C.declared = true
  appConfigRepo.set('model_strategy', 'cloudPrimary')
  appConfigRepo.set('route_offline_fallback_enabled', '1')
})

async function runOnce(): Promise<{
  convId: string
  errs: AgentErrorEvent[]
  doneEvts: AgentDoneEvent[]
}> {
  const requestId = 'rq-route4-deepen-' + Math.random().toString(36).slice(2)
  const conv = conversationRepo.create({ assistantId, title: 't', titleDefault: false })
  const payload = {
    requestId,
    conversationId: conv.id,
    content: '你好',
    assistantId,
    targets: [{ providerId: cloudProviderId, model: 'deepseek-r1' }],
    agentMode: true
  } as unknown as SendMessagePayload
  const errs: AgentErrorEvent[] = []
  const doneEvts: AgentDoneEvent[] = []
  const emit = (channel: string, data: unknown): void => {
    if (channel === IPC.AGENT_ERROR_EVENT) errs.push(data as AgentErrorEvent)
    else if (channel === IPC.AGENT_DONE_EVENT) doneEvts.push(data as AgentDoneEvent)
  }
  await agentEngine.run(payload, emit)
  return { convId: conv.id, errs, doneEvts }
}

describe('Agent 模式云端不可达回落本地', () => {
  it('本地已证明 tools 能力 ⇒ 云端首次不可达即回落本地，routeMeta 改写原因码且不置 fromFallback', async () => {
    const { convId, errs, doneEvts } = await runOnce()

    expect(errs.map((e) => e.error), '回落成功后正常收尾，不发 AGENT_ERROR').toEqual([])
    expect(A.calls[0], '首次调用必须落在云端').toMatchObject({ providerId: cloudProviderId, model: 'deepseek-r1' })
    // 思考型云模型的输出预算是 16k；切本地后必须按本地口径重算（本用例能力桩 window=8192 ⇒ 4096）
    expect(A.calls[0]!.maxTokens, '云端思考模型按 16k 输出预算发').toBe(16384)
    expect(A.calls[1]!.maxTokens, '本地回落必须收窄输出预算').toBe(4096)
    expect(
      A.calls.slice(1).every((c) => c.providerId === ollamaProviderId),
      '云端不可达后所有调用都必须落在本地 Ollama'
    ).toBe(true)

    const msgs = messageRepo.listByConversation(convId)
    const assistant = msgs.find((m) => m.role === 'assistant' && m.status === 'done')
    expect(assistant).toBeDefined()
    expect(assistant!.content).toContain('本地兜住了')
    expect(assistant!.provider, '占位消息归属需改成真正作答的本地模型').toBe(ollamaProviderId)
    expect(assistant!.model).toBe('qwen2.5:3b-instruct-q4_K_M')

    expect(doneEvts).toHaveLength(1)
    const meta = doneEvts[0]!.routeMeta!
    expect(meta.providerId).toBe(ollamaProviderId)
    expect(meta.strategy).toBe('cloudPrimary')
    expect(meta.local).toBe(true)
    expect(meta.reasonCode).toBe('cloud_unreachable_to_local')
    expect(meta.fromFallback, '离线回落不是模式 4 降级，不能置 fromFallback').toBe(false)
  }, 60_000)

  it('本地未证明 tools 能力 ⇒ 不预置回落候选，保持原报错链路', async () => {
    C.tools = false
    C.declared = false

    const { errs, doneEvts } = await runOnce()

    expect(
      A.calls.every((c) => c.providerId === cloudProviderId),
      '本地过硬门禁失败时绝不允许把 Agent 请求改投本地'
    ).toBe(true)
    expect(errs.length, '云端不可达且无回落候选 ⇒ 如实报错').toBeGreaterThan(0)
    expect(doneEvts).toHaveLength(0)
  }, 60_000)

  it('设置页关闭离线回落开关 ⇒ 即使本地具备能力也不回落', async () => {
    appConfigRepo.set('route_offline_fallback_enabled', '0')

    const { errs } = await runOnce()

    expect(A.calls.every((c) => c.providerId === cloudProviderId)).toBe(true)
    expect(errs.length).toBeGreaterThan(0)
  }, 60_000)

  it('cloudOnly ⇒ 用户显式要求线上模型，不回落本地', async () => {
    appConfigRepo.set('model_strategy', 'cloudOnly')

    const { errs } = await runOnce()

    expect(A.calls.every((c) => c.providerId === cloudProviderId)).toBe(true)
    expect(errs.length).toBeGreaterThan(0)
  }, 60_000)
})
