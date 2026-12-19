// 路线④阶段2：成本预算感知分流的引擎级集成用例。
//
// 真 SQLite + 真引擎循环 + 假适配器（记录每次调用落在哪个 provider）：
//  ① 预算硬停 + cloudOnly + 本地具备能力（toolsProven）⇒ 路由分流本地 Ollama，
//     主循环照常发 LLM（落到本地 provider），checkHardBudget 不拦，DONE 带 budgetDiverted/原因码/预估成本 0；
//  ② 预算硬停 + cloudOnly + 本地未证明 tools 能力 ⇒ 硬禁区不放行，仍按云端走，
//     原有预算闸门收尾停止（零 LLM 调用、固定收尾文案）。
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import fs from 'node:fs'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-budget-diversion-512'
  return { dir, db: dir + sep + 'app.db', data: dir + sep + 'data' }
})

// 本地能力探测结果可切换：默认证明支持 tools/vision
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
    contextTokens: 8192,
    fetchedAt: 1
  }),
  refreshModelCapabilities: async () => null,
  invalidateModelCapabilities: () => {},
  primeOllamaCapabilities: async () => {}
}))

// 假适配器：记录每次调用落在哪个 provider/model，并返回一段固定回答
const A = vi.hoisted(() => ({
  calls: [] as Array<{ providerId: string; model: string }>
}))
vi.mock('../src/main/providers/manager', () => ({
  providerManager: {
    getAdapter: (providerId: string) => ({
      streamChat: async (
        _messages: unknown,
        opts: { model?: string },
        hooks: { onDelta?: (d: string) => void }
      ) => {
        A.calls.push({ providerId, model: String(opts?.model ?? '') })
        hooks.onDelta?.('本地答上来的')
        return { content: '本地答上来的', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } }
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
import { usageService } from '../src/main/usage/usage-service'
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
    id: '',
    type: 'openai-compatible',
    name: 'p-cloud-512',
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKeys: [],
    models: ['m-cloud'],
    enabled: true,
    createdAt: Date.now()
  }).id
  ollamaProviderId = providerRepo.save({
    id: '',
    type: 'ollama',
    name: 'p-ollama-512',
    baseUrl: 'http://127.0.0.1:11434',
    apiKeys: [],
    models: ['qwen2.5:3b-instruct-q4_K_M'],
    enabled: true,
    createdAt: Date.now()
  }).id
  assistantId = assistantRepo.save({ name: 'a-budget-diversion-512', toolPermissions: ['*'] }).id
  appConfigRepo.set('model_strategy', 'cloudOnly')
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
  appConfigRepo.set('model_strategy', 'cloudOnly')
})

function stubBudgetHardStop(): void {
  vi.spyOn(usageService, 'getBudgetStatus').mockReturnValue({
    daily: 10,
    monthly: null,
    todayCost: 12,
    monthCost: 0,
    hardBlock: true,
    warn: true
  } as never)
  vi.spyOn(usageService, 'getHardBlockExceeded').mockReturnValue({
    scope: 'daily',
    cost: 12,
    limit: 10,
    currency: 'CNY',
    symbol: '¥'
  })
}

async function runOnce(): Promise<{
  convId: string
  errs: AgentErrorEvent[]
  doneEvts: AgentDoneEvent[]
}> {
  const requestId = 'rq-budget-diversion-' + Math.random().toString(36).slice(2)
  const conv = conversationRepo.create({ assistantId, title: 't', titleDefault: false })
  const payload = {
    requestId,
    conversationId: conv.id,
    content: '你好，介绍一下你自己',
    assistantId,
    targets: [{ providerId: cloudProviderId, model: 'm-cloud' }],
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

describe('Agent 预算硬停分流本地', () => {
  it('本地能力已证明 ⇒ 分流 Ollama 正常作答，checkHardBudget 不拦，DONE 带 budgetDiverted 与原因码', async () => {
    stubBudgetHardStop()

    const { convId, errs, doneEvts } = await runOnce()

    expect(errs, '分流后正常收尾，不发 AGENT_ERROR').toHaveLength(0)
    expect(A.calls.length, '主循环必须真的发起了本地 LLM 调用').toBeGreaterThan(0)
    expect(A.calls.every((c) => c.providerId === ollamaProviderId), '所有调用都必须落在本地 Ollama').toBe(true)
    expect(A.calls.every((c) => c.model !== 'm-cloud'), '绝不能把请求发给云端模型').toBe(true)

    const msgs = messageRepo.listByConversation(convId)
    const assistant = msgs.find((m) => m.role === 'assistant' && m.status === 'done')
    expect(assistant).toBeDefined()
    expect(assistant!.content).toContain('本地答上来的')
    expect(assistant!.content).not.toContain('今日预算上限')
    expect(assistant!.provider).toBe(ollamaProviderId)

    expect(doneEvts).toHaveLength(1)
    const meta = doneEvts[0]!.routeMeta!
    expect(meta).toMatchObject({
      providerId: ollamaProviderId,
      strategy: 'cloudOnly',
      local: true,
      reasonCode: 'budget_hard_stop_to_local',
      budgetDiverted: true
    })
    expect(meta.reason).toContain('云端预算硬停')
    expect(meta.estimatedCost).toMatchObject({ amount: 0, priced: false })
  }, 60_000)

  it('本地未证明 tools 能力 ⇒ 硬禁区不放行保持云端，原预算闸门零 LLM 收尾', async () => {
    stubBudgetHardStop()
    C.tools = false
    C.declared = false

    const { convId, errs, doneEvts } = await runOnce()

    expect(A.calls, '保持云端后由原预算闸门拦截，一次 LLM 都不发').toHaveLength(0)
    expect(errs).toHaveLength(0)

    const msgs = messageRepo.listByConversation(convId)
    const assistant = msgs.find((m) => m.role === 'assistant' && m.status === 'done')
    expect(assistant).toBeDefined()
    expect(assistant!.content).toContain('今日预算上限')
    expect(assistant!.content).toContain('本轮已停止继续调用模型')
    expect(assistant!.provider).toBe(cloudProviderId)

    const meta = doneEvts[0]!.routeMeta!
    expect(meta.providerId).toBe(cloudProviderId)
    expect(meta.reasonCode).toBe('cloud_only')
    expect(meta.budgetDiverted).toBeUndefined()
  }, 60_000)
})
