// V4-Iter-433（P0-4 v1 动态路由面）：chat:send 的 agentMode 真假必须实时分叉
//
// 为什么不再"看代码分支"：`chat-service.send` 里 agentMode=true 直接 return 委托 `AgentEngine.run`，
// false/省略则继续走 provider 适配器的普通对话路径。两条路对外的副作用完全不同（是否建 assistant
// 占位、是否发 CHAT_DONE），只读源码无法证明现在的行为。
//
// 这里复用 `tests/chat-service-prompt-override.test.ts` 的既有 mock 基础设施（轻量 vi.mock，
// 不引入新依赖、不另起 mock 框架），只额外记录两件事：AgentEngine.run 被谁调用、provider 适配器
// 的 streamChat 有没有被拉起。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = vi.hoisted(() => ({
  runCalls: [] as Array<Record<string, unknown>>,
  adapterCalls: 0,
  adapterTargets: [] as string[],
  adapterModels: [] as string[],
  strategy: 'cloudOnly' as string | null,
  providerList: [] as Array<{ id: string; type: string }>,
  // 路线④阶段2：预算相关可操控状态
  currency: 'CNY' as 'CNY' | 'USD',
  hardBlockEnabled: false,
  exceeded: null as { scope: 'daily' | 'monthly'; cost: number; limit: number } | null,
  budgetStatus: null as {
    hardBlock: boolean
    warn: boolean
    daily: number | null
    monthly: number | null
    todayCost: number
    monthCost: number
  } | null,
  insertRows: [] as Array<Record<string, unknown>>,
  updateContents: [] as Array<{ id: string; status: string }>,
  emitted: [] as string[],
  // 路线④阶段3：事件负载、适配器按序抛错、回落后的归属更新
  events: [] as Array<{ channel: string; data: unknown }>,
  errors: [] as Error[],
  partialBeforeError: false,
  providerUpdates: [] as Array<{ id: string; provider: string; model: string }>,
  // 路线④阶段4：设置页预算分流开关与阈值（缺省开、80%）
  routeDivertEnabled: true,
  routeDivertThreshold: 80,
  // 路线④阶段4补充：云端不可达回落本地开关（缺省开）
  offlineFallbackEnabled: true,
  // 路线④深化：隐私敏感内容自动分流本地开关（缺省关）
  privacyLocalEnabled: false,
  // 路线④深化：会话标题实际用的 provider/model（隐私分流后不得再拿手选云端去生成标题）
  titleCalls: [] as Array<Record<string, unknown>>,
  // 路线④深化：本地模型能力快照（缺省 null 时与真实空缓存一致）
  capabilities: null as null | {
    tools: boolean
    vision: boolean
    capabilitiesDeclared: boolean
    contextTokens: number
    fetchedAt: number
  }
}))

vi.mock('../src/main/agent/model-capability-cache', () => ({
  getModelCapabilitiesSync: () => state.capabilities
}))

// chat-service 现经 conversation-run.repo→database→portable 顶层读 app.isPackaged；
// 本文件不关心真 electron，按既有做法给最小桩（否则模块加载即崩）。
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
}))

vi.mock('../src/main/db/repositories/message.repo', () => ({
  messageRepo: {
    insert: (row: Record<string, unknown>) => {
      state.insertRows.push(row)
      return { id: row.role === 'user' ? 'm-user' : 'm-assistant' }
    },
    listByConversation: () => [{ id: 'm-user', role: 'user', content: '你好', createdAt: 1 }],
    updateContent: (id: string, _content: string, status: string) => {
      state.updateContents.push({ id, status })
    },
    updateProviderModel: (id: string, provider: string, model: string) => {
      state.providerUpdates.push({ id, provider, model })
    },
    updateUserContent: () => {}
  }
}))
vi.mock('../src/main/db/repositories/conversation.repo', () => ({
  conversationRepo: {
    get: () => ({ id: 'c1', systemPromptOverride: null }),
    touch: () => {},
    setRunState: () => {}
  }
}))
vi.mock('../src/main/db/repositories/assistant.repo', () => ({
  assistantRepo: {
    get: () => ({ id: 'a1', systemPrompt: '', knowledgeBaseIds: [], skillIds: [] })
  }
}))
vi.mock('../src/main/conversation/title-gen', () => ({
  runFirstMessageTitle: (args: Record<string, unknown>) => {
    state.titleCalls.push(args)
  }
}))
vi.mock('../src/main/assistant/prompt-template', () => ({ renderPrompt: (tpl: string) => tpl }))
vi.mock('../src/main/assistant/skills', () => ({ buildSkillsContext: () => '' }))
vi.mock('../src/main/knowledge/rag', () => ({
  ragService: { retrieve: async () => ({ chunks: [] }), buildContext: () => '' }
}))
vi.mock('../src/main/knowledge/retrieval-degrade', () => ({ noteRetrievalDegradation: () => {} }))
vi.mock('../src/shared/kb-sources', () => ({ chunksToSources: () => [] }))
vi.mock('../src/main/providers/manager', () => ({
  providerManager: {
    getAdapter: (providerId: string) => {
      state.adapterCalls += 1
      state.adapterTargets.push(providerId)
      return {
        streamChat: async (
          _messages: unknown,
          opts: { model?: string },
          hooks: { onDelta?: (d: string) => void }
        ) => {
          state.adapterModels.push(String(opts?.model ?? ''))
          if (state.errors.length > 0) {
            const err = state.errors.shift()!
            if (state.partialBeforeError) hooks.onDelta?.('半截')
            throw err
          }
          hooks.onDelta?.('普通回答')
          return { content: '普通回答', usage: {} }
        }
      }
    }
  }
}))
vi.mock('../src/main/keep-awake', () => ({ acquireKeepAwake: () => {}, releaseKeepAwake: () => {} }))
vi.mock('../src/main/chat/concurrency', () => ({
  withProviderLimit: (_p: unknown, fn: () => unknown) => fn()
}))
vi.mock('../src/main/agent/engine', () => ({
  agentEngine: {
    abort: () => {},
    run: async (payload: Record<string, unknown>) => {
      state.runCalls.push(payload)
    }
  }
}))
vi.mock('../src/main/error', () => ({ errMsg: (e: unknown) => String(e), isAbortError: () => false }))
vi.mock('../src/main/usage/usage-service', () => ({
  usageService: {
    checkBudgetExceeded: () => state.exceeded,
    getBudgetStatus: () => state.budgetStatus
  }
}))
vi.mock('../src/main/usage/pricing-config', () => ({
  getUsagePricing: () => ({ currency: state.currency, prices: {} as Record<string, unknown> })
}))
vi.mock('../src/main/usage/budget-warn', () => ({ checkAndBroadcastBudgetWarnings: () => {} }))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    isUsageBudgetHardBlockEnabled: () => state.hardBlockEnabled,
    getEffective: () => state.strategy,
    isRouteBudgetDivertEnabled: () => state.routeDivertEnabled,
    getRouteBudgetDivertThresholdPercent: () => state.routeDivertThreshold,
    isRouteOfflineFallbackEnabled: () => state.offlineFallbackEnabled,
    isRoutePrivacyLocalEnabled: () => state.privacyLocalEnabled
  }
}))
vi.mock('../src/main/db/repositories/provider.repo', () => ({
  providerRepo: {
    list: () => state.providerList,
    get: (id: string) => state.providerList.find((p) => p.id === id) ?? null
  }
}))
vi.mock('../src/main/steward/hardware', () => ({
  getHardwareInfo: () => ({
    os: { platform: 'win32', release: '10', arch: 'x64', hostname: 'BOX' },
    cpu: { model: 'X', cores: 8 },
    memory: { total: 16 * 1024 ** 3, free: 8 * 1024 ** 3 },
    gpus: [{ name: 'GTX 1050 Ti', memory: 4 * 1024 ** 3, cuda: true, mps: false }],
    disk: { type: 'SSD', freeSpace: 1024 ** 3, removable: false }
  })
}))
vi.mock('../src/main/steward/model-recommend', () => ({
  pickByHardware: () => ({ picks: [{ id: 'local-model' }], tier: 'entry' })
}))
vi.mock('../src/main/db/repositories/kb.repo', () => ({ kbRepo: { get: () => null } }))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })
}))
vi.mock('../src/main/steward/perf-probe', () => ({
  recordChatStreamPerf: () => {},
  logPerfDebug: () => {}
}))

import { chatService } from '../src/main/chat/chat-service'
import { IPC } from '../src/shared/types'

const basePayload = () => ({
  requestId: 'r1',
  conversationId: 'c1',
  assistantId: 'a1',
  content: '你好',
  targets: [{ providerId: 'p1', model: 'm1' }]
})

const emit = (channel: string, data?: unknown) => {
  state.emitted.push(channel)
  state.events.push({ channel, data })
}

beforeEach(() => {
  state.runCalls.length = 0
  state.adapterCalls = 0
  state.adapterTargets.length = 0
  state.adapterModels.length = 0
  state.strategy = 'cloudOnly'
  state.providerList = [{ id: 'ollama-id', type: 'ollama' }]
  state.currency = 'CNY'
  state.hardBlockEnabled = false
  state.exceeded = null
  state.budgetStatus = null
  state.insertRows.length = 0
  state.updateContents.length = 0
  state.emitted.length = 0
  state.events.length = 0
  state.errors.length = 0
  state.partialBeforeError = false
  state.providerUpdates.length = 0
  state.routeDivertEnabled = true
  state.routeDivertThreshold = 80
  state.offlineFallbackEnabled = true
  state.privacyLocalEnabled = false
  state.titleCalls.length = 0
})

describe('chat:send agentMode 动态路由', () => {
  it('agentMode:true ⇒ 真委托 AgentEngine.run，且不启动普通 provider 路径', async () => {
    const payload = basePayload()
    await chatService.send({ ...payload, agentMode: true }, emit)

    expect(state.runCalls, 'agentMode=true 必须进 AgentEngine').toHaveLength(1)
    expect(state.runCalls[0]).toMatchObject({ requestId: 'r1', conversationId: 'c1', agentMode: true })
    expect(state.adapterCalls, 'Agent 模式下不许再拉普通适配器').toBe(0)
    expect(state.insertRows, 'Agent 路径自己不建占位，交给引擎').toHaveLength(0)
    expect(state.emitted).not.toContain(IPC.CHAT_DONE_EVENT)
  })

  it('agentMode:false ⇒ 走普通对话路径，不进 AgentEngine', async () => {
    const payload = basePayload()
    await chatService.send({ ...payload, agentMode: false }, emit)

    expect(state.runCalls, '显式 false 不许进 AgentEngine').toHaveLength(0)
    expect(state.adapterCalls, '普通路径必须拉起适配器').toBe(1)
    expect(state.insertRows.map((r) => r.role)).toEqual(['user', 'assistant'])
    expect(state.updateContents).toContainEqual({ id: 'm-assistant', status: 'done' })
    expect(state.emitted).toContain(IPC.CHAT_DONE_EVENT)
  })

  it('省略 agentMode ⇒ 同样走普通对话路径（缺省不升级为 Agent）', async () => {
    await chatService.send(basePayload(), emit)

    expect(state.runCalls, '省略字段必须等价 false').toHaveLength(0)
    expect(state.adapterCalls).toBe(1)
    expect(state.updateContents).toContainEqual({ id: 'm-assistant', status: 'done' })
    expect(state.emitted).toContain(IPC.CHAT_DONE_EVENT)
  })
})

describe('chat:send 普通对话模型策略线路', () => {
  it('localOnly：手选云端时改走本地 provider，并按路由后模型落库', async () => {
    state.strategy = 'localOnly'
    await chatService.send(basePayload(), emit)

    expect(state.adapterTargets, 'localOnly 不得把手选云端发出去').toEqual(['ollama-id'])
    expect(state.adapterModels).toEqual(['local-model'])
    expect(state.insertRows.find((r) => r.role === 'assistant')).toMatchObject({
      provider: 'ollama-id',
      model: 'local-model'
    })
  })

  it('localOnly + 无 Ollama：硬失败，不落消息也不拉适配器', async () => {
    state.strategy = 'localOnly'
    state.providerList = []

    await expect(chatService.send(basePayload(), emit)).rejects.toThrow('LOCAL_MODEL_UNAVAILABLE')
    expect(state.adapterCalls).toBe(0)
    expect(state.insertRows).toHaveLength(0)
  })

  it('cloudPrimary：无关键词时保守走手选云端', async () => {
    state.strategy = 'cloudPrimary'
    await chatService.send({ ...basePayload(), content: '你好，最近怎么样' }, emit)

    expect(state.adapterTargets).toEqual(['p1'])
    expect(state.adapterModels).toEqual(['m1'])
  })
})

// 路线④阶段2：预算压力感知分流（普通对话与 agentMode 入口）
describe('chat:send 预算感知分流', () => {
  const hardStopStatus = {
    hardBlock: true,
    warn: true,
    daily: 10,
    monthly: null,
    todayCost: 12,
    monthCost: 0
  }

  it('cloudOnly + 预算硬停 + 本地可用 ⇒ 分流本地 Ollama，不抛 BUDGET_EXCEEDED、正常落库', async () => {
    state.hardBlockEnabled = true
    state.exceeded = { scope: 'daily', cost: 12, limit: 10 }
    state.budgetStatus = hardStopStatus

    await chatService.send(basePayload(), emit)

    expect(state.adapterTargets).toEqual(['ollama-id'])
    expect(state.adapterModels).toEqual(['local-model'])
    expect(state.insertRows.find((r) => r.role === 'assistant')).toMatchObject({
      provider: 'ollama-id',
      model: 'local-model'
    })
    expect(state.updateContents).toContainEqual({ id: 'm-assistant', status: 'done' })
    expect(state.emitted).toContain(IPC.CHAT_DONE_EVENT)
  })

  it('cloudOnly + 预算预警（未开硬停）⇒ 也分流本地 Ollama', async () => {
    state.budgetStatus = {
      hardBlock: false,
      warn: true,
      daily: null,
      monthly: 100,
      todayCost: 0,
      monthCost: 85
    }

    await chatService.send(basePayload(), emit)

    expect(state.adapterTargets).toEqual(['ollama-id'])
    expect(state.adapterModels).toEqual(['local-model'])
  })

  it('预算硬停 + 无 Ollama ⇒ 保持云端并按 BUDGET_EXCEEDED 拦截，不落消息不拉适配器', async () => {
    state.hardBlockEnabled = true
    state.exceeded = { scope: 'daily', cost: 12, limit: 10 }
    state.budgetStatus = hardStopStatus
    state.providerList = []

    await expect(chatService.send(basePayload(), emit)).rejects.toThrow('BUDGET_EXCEEDED:daily:10:CNY')
    expect(state.adapterCalls).toBe(0)
    expect(state.insertRows).toHaveLength(0)
  })

  it('localOnly + 硬停 + 本地可用 ⇒ 仍走本地且不被预算拦截', async () => {
    state.strategy = 'localOnly'
    state.hardBlockEnabled = true
    state.exceeded = { scope: 'daily', cost: 12, limit: 10 }
    state.budgetStatus = hardStopStatus

    await chatService.send(basePayload(), emit)

    expect(state.adapterTargets).toEqual(['ollama-id'])
    expect(state.adapterModels).toEqual(['local-model'])
  })

  it('agentMode:true + 硬停 ⇒ 不在 chat-service 预拦，交给引擎先路由再决定', async () => {
    state.hardBlockEnabled = true
    state.exceeded = { scope: 'daily', cost: 12, limit: 10 }
    state.budgetStatus = hardStopStatus

    await chatService.send({ ...basePayload(), agentMode: true }, emit)

    expect(state.runCalls).toHaveLength(1)
    expect(state.adapterCalls).toBe(0)
  })
})

// 路线④阶段3：仅云端优先普通对话，云端明确网络不可达且本地能力满足时回落本地
describe('chat:send 云端不可达回落本地', () => {
  const complexPayload = () => ({ ...basePayload(), content: '帮我重构这个架构模块' })
  const netErr = (): Error =>
    Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:443' } })

  it('cloudPrimary + 云端明确不可达 + 本地可用 ⇒ 回落 Ollama 完成本轮，归属改本地并带 fallback 信息', async () => {
    state.strategy = 'cloudPrimary'
    state.errors = [netErr()]

    await chatService.send(complexPayload(), emit)

    expect(state.adapterTargets).toEqual(['p1', 'ollama-id'])
    expect(state.adapterModels).toEqual(['m1', 'local-model'])
    expect(state.providerUpdates).toEqual([{ id: 'm-assistant', provider: 'ollama-id', model: 'local-model' }])
    expect(state.updateContents).toContainEqual({ id: 'm-assistant', status: 'done' })
    expect(state.emitted).toContain(IPC.CHAT_DONE_EVENT)
    expect(state.emitted).not.toContain(IPC.CHAT_ERROR_EVENT)

    const done = state.events.find((e) => e.channel === IPC.CHAT_DONE_EVENT)!.data as {
      fallback?: { reasonCode: string; reason: string; providerId: string; model: string }
      routeMeta?: Record<string, unknown>
    }
    expect(done.fallback).toMatchObject({
      reasonCode: 'cloud_unreachable_to_local',
      providerId: 'ollama-id',
      model: 'local-model'
    })
    expect(done.fallback!.reason).toContain('云端不可达')
    // 路线④阶段4：回落成功也要回传路由快照，供气泡上屏"云端不可达已回落本地"
    expect(done.routeMeta).toMatchObject({
      providerId: 'ollama-id',
      model: 'local-model',
      strategy: 'cloudPrimary',
      local: true,
      reasonCode: 'cloud_unreachable_to_local',
      budgetDiverted: false
    })
  })

  it('cloudOnly + 网络不可达 ⇒ 不回落（仅云端优先才回落），照旧报错', async () => {
    state.strategy = 'cloudOnly'
    state.errors = [netErr()]

    await chatService.send(basePayload(), emit)

    expect(state.adapterTargets).toEqual(['p1'])
    expect(state.emitted).toContain(IPC.CHAT_ERROR_EVENT)
    expect(state.emitted).not.toContain(IPC.CHAT_DONE_EVENT)
    expect(state.updateContents).toContainEqual({ id: 'm-assistant', status: 'error' })
    expect(state.providerUpdates).toHaveLength(0)
  })

  it('cloudPrimary + HTTP 500（服务端可达但报错）⇒ 不算网络不可达，不回落', async () => {
    state.strategy = 'cloudPrimary'
    state.errors = [new Error('HTTP 500: Internal Server Error')]

    await chatService.send(complexPayload(), emit)

    expect(state.adapterTargets).toEqual(['p1'])
    expect(state.emitted).toContain(IPC.CHAT_ERROR_EVENT)
    expect(state.providerUpdates).toHaveLength(0)
  })

  it('cloudPrimary + 网络不可达 + 无 Ollama ⇒ 本地能力不满足，不回落', async () => {
    state.strategy = 'cloudPrimary'
    state.providerList = []
    state.errors = [netErr()]

    await chatService.send(complexPayload(), emit)

    expect(state.adapterTargets).toEqual(['p1'])
    expect(state.emitted).toContain(IPC.CHAT_ERROR_EVENT)
  })

  it('cloudPrimary + 已吐出部分内容后才不可达 ⇒ 不回落（避免重复/拼接），保留既有失败处理', async () => {
    state.strategy = 'cloudPrimary'
    state.errors = [netErr()]
    state.partialBeforeError = true

    await chatService.send(complexPayload(), emit)

    expect(state.adapterTargets).toEqual(['p1'])
    expect(state.emitted).toContain(IPC.CHAT_ERROR_EVENT)
    expect(state.updateContents).toContainEqual({ id: 'm-assistant', status: 'error' })
  })

  it('cloudPrimary + 回落本地也失败 ⇒ 报错里同时带云端原因与回落失败原因', async () => {
    state.strategy = 'cloudPrimary'
    state.errors = [netErr(), new Error('connect ECONNREFUSED 127.0.0.1:11434')]

    await chatService.send(complexPayload(), emit)

    expect(state.adapterTargets).toEqual(['p1', 'ollama-id'])
    expect(state.emitted).toContain(IPC.CHAT_ERROR_EVENT)
    expect(state.emitted).not.toContain(IPC.CHAT_DONE_EVENT)
    const errEvt = state.events.find((e) => e.channel === IPC.CHAT_ERROR_EVENT)!.data as { error: string }
    expect(errEvt.error).toContain('云端不可达')
    expect(errEvt.error).toContain('回落本地也失败')
    expect(state.providerUpdates).toHaveLength(0)
  })

  it('设置页关闭离线回落开关：cloudPrimary + 网络不可达也不回落，直接报错', async () => {
    state.strategy = 'cloudPrimary'
    state.offlineFallbackEnabled = false
    state.errors = [netErr()]

    await chatService.send(complexPayload(), emit)

    expect(state.adapterTargets).toEqual(['p1'])
    expect(state.emitted).toContain(IPC.CHAT_ERROR_EVENT)
    expect(state.emitted).not.toContain(IPC.CHAT_DONE_EVENT)
    expect(state.providerUpdates).toHaveLength(0)
    expect(state.updateContents).toContainEqual({ id: 'm-assistant', status: 'error' })
  })
})

// 路线④深化：隐私敏感内容自动分流本地（数据不出机）
describe('chat:send 隐私敏感内容自动分流', () => {
  const sensitivePayload = () => ({ ...basePayload(), content: '我的手机号是13800138000，帮我核对一下' })

  it('cloudPrimary + 开关开启 + 敏感内容 ⇒ 分流本地，且标题模型也用本地目标（不把首条敏感内容再发云端）', async () => {
    state.strategy = 'cloudPrimary'
    state.privacyLocalEnabled = true

    await chatService.send(sensitivePayload(), emit)

    expect(state.adapterTargets, '敏感内容不得发往云端').toEqual(['ollama-id'])
    expect(state.adapterModels).toEqual(['local-model'])
    expect(state.insertRows.find((r) => r.role === 'assistant')).toMatchObject({
      provider: 'ollama-id',
      model: 'local-model'
    })
    expect(state.titleCalls[0], '标题模型必须跟路由后的实际目标').toMatchObject({
      providerId: 'ollama-id',
      model: 'local-model'
    })
    const done = state.events.find((e) => e.channel === IPC.CHAT_DONE_EVENT)!.data as {
      routeMeta?: Record<string, unknown>
    }
    expect(done.routeMeta).toMatchObject({
      providerId: 'ollama-id',
      strategy: 'cloudPrimary',
      local: true,
      reasonCode: 'privacy_sensitive_to_local'
    })
  })

  it('开关缺省关闭 ⇒ 敏感内容维持既有云端路由（不惊扰现有行为）', async () => {
    state.strategy = 'cloudPrimary'

    await chatService.send(sensitivePayload(), emit)

    expect(state.adapterTargets).toEqual(['p1'])
    expect(state.titleCalls[0]).toMatchObject({ providerId: 'p1', model: 'm1' })
  })

  it('cloudOnly + 开关开启 ⇒ 不越权改道，仍是用户显式要求的云端', async () => {
    state.strategy = 'cloudOnly'
    state.privacyLocalEnabled = true

    await chatService.send(sensitivePayload(), emit)

    expect(state.adapterTargets).toEqual(['p1'])
  })

  it('文本附件正文里的敏感内容也纳入隐私分流', async () => {
    state.strategy = 'cloudPrimary'
    state.privacyLocalEnabled = true

    await chatService.send(
      {
        ...basePayload(),
        content: '帮我看看这个文件',
        attachments: [
          {
            type: 'text',
            name: '客户信息.txt',
            mimeType: 'text/plain',
            size: 40,
            data: '客户身份证号 110105199003071234'
          }
        ]
      },
      emit
    )

    expect(state.adapterTargets, '文本附件里的敏感内容同样不得发往云端').toEqual(['ollama-id'])
  })

  it('图片附件不参与隐私扫描，也不会被当成文本附件放行本地', async () => {
    state.strategy = 'cloudPrimary'
    state.privacyLocalEnabled = true

    await chatService.send(
      {
        ...basePayload(),
        content: '帮我看看这张截图',
        attachments: [
          {
            type: 'image',
            name: 'shot.png',
            mimeType: 'image/png',
            size: 10,
            data: 'data:image/png;base64,iVBORw0KGgo='
          }
        ]
      },
      emit
    )

    expect(state.adapterTargets, '图片轮次本地未证明 vision ⇒ 保持云端').toEqual(['p1'])
  })

  it('隐私开启 + 图片附件 + 本地已证明 vision ⇒ 图片按整图判定走本地', async () => {
    state.strategy = 'cloudPrimary'
    state.privacyLocalEnabled = true
    state.capabilities = {
      tools: true,
      vision: true,
      capabilitiesDeclared: true,
      contextTokens: 8192,
      fetchedAt: 1
    }

    try {
      await chatService.send(
        {
          ...basePayload(),
          content: '帮我看看这张截图',
          attachments: [
            {
              type: 'image',
              name: 'id-card.png',
              mimeType: 'image/png',
              size: 10,
              data: 'data:image/png;base64,iVBORw0KGgo='
            }
          ]
        },
        emit
      )
    } finally {
      state.capabilities = null
    }

    expect(state.adapterTargets, '图片无法做内容级判定 ⇒ 隐私开启时不出机').toEqual(['ollama-id'])
  })
})

// 路线④阶段4：设置页预算分流开关/阈值接入 + DONE 事件回传路由快照
describe('chat:send 预算分流配置与路由快照回传', () => {
  const doneMeta = () => {
    const done = state.events.find((e) => e.channel === IPC.CHAT_DONE_EVENT)!.data as {
      routeMeta?: Record<string, unknown>
    }
    return done.routeMeta
  }

  it('cloudOnly 常规轮次：DONE 带 routeMeta（reasonCode=cloud_only，本地 false）', async () => {
    state.strategy = 'cloudOnly'
    await chatService.send(basePayload(), emit)

    expect(doneMeta()).toMatchObject({
      providerId: 'p1',
      model: 'm1',
      strategy: 'cloudOnly',
      local: false,
      reasonCode: 'cloud_only'
    })
    expect(doneMeta()!.budgetDiverted).toBeFalsy()
  })

  it('默认开关开启 + 硬停：预算分流并回传 budget_hard_stop_to_local 快照', async () => {
    state.hardBlockEnabled = true
    state.exceeded = { scope: 'daily', cost: 12, limit: 10 }
    state.budgetStatus = {
      hardBlock: true,
      warn: true,
      daily: 10,
      monthly: null,
      todayCost: 12,
      monthCost: 0
    }

    await chatService.send(basePayload(), emit)

    expect(state.adapterTargets).toEqual(['ollama-id'])
    expect(doneMeta()).toMatchObject({
      providerId: 'ollama-id',
      model: 'local-model',
      strategy: 'cloudOnly',
      local: true,
      reasonCode: 'budget_hard_stop_to_local',
      budgetDiverted: true
    })
  })

  it('设置页关闭预算分流开关：不再分流，硬停仍按 BUDGET_EXCEEDED 拦截', async () => {
    state.routeDivertEnabled = false
    state.hardBlockEnabled = true
    state.exceeded = { scope: 'daily', cost: 12, limit: 10 }
    state.budgetStatus = {
      hardBlock: true,
      warn: true,
      daily: 10,
      monthly: null,
      todayCost: 12,
      monthCost: 0
    }

    await expect(chatService.send(basePayload(), emit)).rejects.toThrow('BUDGET_EXCEEDED:daily:10:CNY')
    expect(state.adapterCalls).toBe(0)
    expect(state.insertRows).toHaveLength(0)
  })

  it('阈值 50%：月花费 60/100 达到阈值 ⇒ 预警分流本地', async () => {
    state.routeDivertThreshold = 50
    state.budgetStatus = {
      hardBlock: false,
      warn: true,
      daily: null,
      monthly: 100,
      todayCost: 0,
      monthCost: 60
    }

    await chatService.send(basePayload(), emit)

    expect(state.adapterTargets).toEqual(['ollama-id'])
    expect(doneMeta()).toMatchObject({
      providerId: 'ollama-id',
      model: 'local-model',
      reasonCode: 'budget_warn_to_local',
      budgetDiverted: true
    })
  })

  it('阈值 80%：同一状态（60/100）未达阈值 ⇒ 保持云端，不误分流', async () => {
    state.routeDivertThreshold = 80
    state.budgetStatus = {
      hardBlock: false,
      warn: true,
      daily: null,
      monthly: 100,
      todayCost: 0,
      monthCost: 60
    }

    await chatService.send(basePayload(), emit)

    expect(state.adapterTargets).toEqual(['p1'])
    expect(doneMeta()).toMatchObject({
      providerId: 'p1',
      model: 'm1',
      local: false,
      reasonCode: 'cloud_only'
    })
    expect(doneMeta()!.budgetDiverted).toBeFalsy()
  })
})
