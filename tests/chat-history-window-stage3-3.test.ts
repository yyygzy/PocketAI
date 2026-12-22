// 路线③ 阶段3：普通聊天上下文预算管理 + 知识注入预算接入
// 覆盖：未声明窗口保持旧口径（全量激活历史、不摘要）；声明窗口按 planHistoryWindow 裁剪并注入摘要；
// 摘要适配器缺失时退化为规则摘要；多目标各自按自己的窗口裁剪；知识注入超预算时 sources 只列实际注入分块。
import { describe, it, expect, vi, beforeEach } from 'vitest'

type Msg = { id: string; role: string; content: string; status: string; createdAt: number }
type PlanResult = { windowed: Msg[]; early: Msg[]; noRoom: boolean; budgetTokens: number }
type RagChunk = { chunkId: string; docId: string; kbId: string; seq: number; docTitle: string; content: string; score: number }

const state = vi.hoisted(() => ({
  rows: [] as Msg[],
  streamLog: [] as Array<{ model: string; messages: Array<{ role: string; content: unknown }> }>,
  adapterCalls: [] as string[],
  summaryAdapterMissing: false,
  windowMap: {} as Record<string, { tokens: number } | null>,
  windowCalls: [] as Array<{ providerId: string; model: string; isRemote: boolean }>,
  planCalls: [] as Array<Record<string, unknown>>,
  summarizeCalls: [] as Array<Record<string, unknown>>,
  ruleSummaryCalls: 0,
  summarizeResult: '早期摘要正文',
  planOverride: null as null | PlanResult,
  ragChunks: [] as RagChunk[],
  ragBudgetCalls: [] as number[],
  ragBudget: null as null | ((chunks: RagChunk[]) => { text: string; chunks: RagChunk[]; truncated: boolean }),
  updateCalls: [] as Array<{ id: string; status: string; sources?: unknown; retrieval?: unknown; contextSnapshot?: unknown }>,
  doneEvents: [] as Array<Record<string, unknown>>,
  conv: { id: 'c1', systemPromptOverride: '你是测试助手' } as Record<string, unknown>
}))

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
}))

vi.mock('../src/main/db/repositories/message.repo', () => ({
  messageRepo: {
    insert: (row: Record<string, unknown>) => {
      const id = `m-new-${state.rows.length + 1}`
      state.rows.push({
        id,
        role: String(row.role),
        content: String(row.content ?? ''),
        status: String(row.status ?? 'done'),
        createdAt: state.rows.length + 1000
      })
      return { id }
    },
    listByConversation: () => state.rows.slice(),
    updateContent: (
      id: string,
      _content: string,
      status: string,
      sources?: unknown,
      _usage?: unknown,
      retrieval?: unknown,
      contextSnapshot?: unknown
    ) => {
      state.updateCalls.push({ id, status, sources, retrieval, contextSnapshot })
    },
    updateUserContent: () => {}
  }
}))
vi.mock('../src/main/db/repositories/conversation.repo', () => ({
  conversationRepo: {
    get: () => state.conv,
    touch: () => {},
    setRunState: () => {}
  }
}))
vi.mock('../src/main/db/repositories/assistant.repo', () => ({
  assistantRepo: {
    get: () => ({ id: 'a1', systemPrompt: '', knowledgeBaseIds: [], skillIds: [] })
  }
}))
vi.mock('../src/main/conversation/title-gen', () => ({ runFirstMessageTitle: () => {} }))
vi.mock('../src/main/assistant/prompt-template', () => ({ renderPrompt: (tpl: string) => tpl }))
vi.mock('../src/main/assistant/skills', () => ({ buildSkillsContext: () => '' }))
vi.mock('../src/main/knowledge/rag', () => ({
  ragService: {
    retrieve: async (kbIds: string[], query: string) => {
      state.ragBudgetCalls.push(-1)
      return { query, chunks: state.ragChunks, kbIds }
    },
    buildContext: (chunks: RagChunk[]) => (chunks.length > 0 ? `[知识上下文 ${chunks.length} 段]` : ''),
    buildContextWithinBudget: (chunks: RagChunk[]) => {
      state.ragBudgetCalls.push(chunks.length)
      if (state.ragBudget) return state.ragBudget(chunks)
      return {
        text: chunks.length > 0 ? `[知识上下文 ${chunks.length} 段]` : '',
        chunks,
        truncated: false
      }
    }
  }
}))
vi.mock('../src/main/knowledge/retrieval-degrade', () => ({ noteRetrievalDegradation: () => {} }))
vi.mock('../src/main/providers/manager', () => ({
  providerManager: {
    getAdapter: (providerId: string) => {
      state.adapterCalls.push(providerId)
      if (state.summaryAdapterMissing && state.adapterCalls.length === 1) return null
      return {
        streamChat: async (
          messages: Array<{ role: string; content: unknown }>,
          opts: { model?: string },
          hooks: { onDelta?: (d: string) => void }
        ) => {
          state.streamLog.push({ model: String(opts?.model ?? ''), messages })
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
  agentEngine: { abort: () => {}, run: async () => {}, isKnownRun: () => false },
  planHistoryWindow: (args: Record<string, unknown>) => {
    state.planCalls.push(args)
    if (state.planOverride) return state.planOverride
    const all = args.allHistory as Msg[]
    const keep = Math.min(3, all.length)
    return {
      windowed: all.slice(-keep),
      early: all.slice(0, all.length - keep),
      noRoom: false,
      budgetTokens: 1000
    }
  },
  summarizeHistoryWithLLM: async (early: Msg[], _adapter: unknown, model: string) => {
    state.summarizeCalls.push({ early, model })
    return state.summarizeResult
  },
  buildHistorySummary: (early: Msg[]) => {
    state.ruleSummaryCalls += 1
    return `规则摘要(${early.length})`
  }
}))
vi.mock('../src/main/agent/model-window-prefs', () => ({
  resolveContextWindow: (providerId: string, model: string, isRemote: boolean) => {
    state.windowCalls.push({ providerId, model, isRemote })
    return state.windowMap[`${providerId}:${model}`] ?? null
  }
}))
vi.mock('../src/main/error', () => ({ errMsg: (e: unknown) => String(e), isAbortError: () => false }))
vi.mock('../src/main/usage/usage-service', () => ({ usageService: { checkBudgetExceeded: () => null } }))
vi.mock('../src/main/usage/pricing-config', () => ({
  getUsagePricing: () => ({ prices: {} as Record<string, unknown> })
}))
vi.mock('../src/main/usage/budget-warn', () => ({ checkAndBroadcastBudgetWarnings: () => {} }))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    isUsageBudgetHardBlockEnabled: () => false,
    getEffective: () => 'cloudOnly',
    get: () => null
  }
}))
vi.mock('../src/main/db/repositories/provider.repo', () => ({
  providerRepo: {
    list: () => [{ id: 'p-win', type: 'openai-compatible' }],
    get: (id: string) => ({ id, type: 'openai-compatible' })
  }
}))
vi.mock('../src/main/steward/hardware', () => ({
  getHardwareInfo: () => ({
    os: { platform: 'win32', release: '10', arch: 'x64', hostname: 'BOX' },
    cpu: { model: 'X', cores: 8 },
    memory: { total: 16 * 1024 ** 3, free: 8 * 1024 ** 3 },
    gpus: [],
    disk: { type: 'SSD', freeSpace: 1024 ** 3, removable: false }
  })
}))
vi.mock('../src/main/steward/model-recommend', () => ({
  pickByHardware: () => ({ picks: [], tier: 'entry' })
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

function seedTurns(turns: number): void {
  state.rows = []
  for (let i = 1; i <= turns; i++) {
    state.rows.push({ id: `m-u-${i}`, role: 'user', content: `用户问题${i}`, status: 'done', createdAt: i * 2 - 1 })
    state.rows.push({ id: `m-a-${i}`, role: 'assistant', content: `助手回答${i}`, status: 'done', createdAt: i * 2 })
  }
}

const emit = (channel: string, payload: unknown): void => {
  if (channel === IPC.CHAT_DONE_EVENT) state.doneEvents.push(payload as Record<string, unknown>)
}

const basePayload = (overrides: Record<string, unknown> = {}) => ({
  requestId: 'r1',
  conversationId: 'c1',
  assistantId: 'a1',
  content: '当前问题',
  targets: [{ providerId: 'p-win', model: 'm-win' }],
  ...overrides
})

beforeEach(() => {
  state.streamLog.length = 0
  state.adapterCalls.length = 0
  state.summaryAdapterMissing = false
  state.windowMap = {}
  state.windowCalls.length = 0
  state.planCalls.length = 0
  state.summarizeCalls.length = 0
  state.ruleSummaryCalls = 0
  state.summarizeResult = '早期摘要正文'
  state.planOverride = null
  state.ragChunks = []
  state.ragBudgetCalls.length = 0
  state.ragBudget = null
  state.updateCalls.length = 0
  state.doneEvents.length = 0
  state.conv = { id: 'c1', systemPromptOverride: '你是测试助手' }
  seedTurns(3)
})

describe('普通聊天历史窗口与摘要', () => {
  it('未声明上下文窗口：不裁剪、不摘要，带全部激活历史（旧口径）', async () => {
    await chatService.send(basePayload(), emit)

    expect(state.planCalls).toHaveLength(0)
    expect(state.summarizeCalls).toHaveLength(0)
    expect(state.streamLog).toHaveLength(1)
    const messages = state.streamLog[0]!.messages
    expect(messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
      'assistant',
      'user'
    ])
    expect(messages.map((m) => String(m.content))).toContain('用户问题1')
    expect(messages.map((m) => String(m.content))).toContain('当前问题')
  })

  it('声明窗口：按 planHistoryWindow 裁剪，早期对话摘要拼进 system，只带 windowed 历史', async () => {
    state.windowMap['p-win:m-win'] = { tokens: 8000 }
    await chatService.send(basePayload(), emit)

    expect(state.planCalls).toHaveLength(1)
    const planArgs = state.planCalls[0]!
    expect(planArgs.declaredTokens).toBe(8000)
    expect((planArgs.allHistory as Msg[]).map((m) => m.id)).toEqual([
      'm-u-1',
      'm-a-1',
      'm-u-2',
      'm-a-2',
      'm-u-3',
      'm-a-3',
      'm-new-7'
    ])
    expect(state.summarizeCalls).toHaveLength(1)
    expect((state.summarizeCalls[0]!.early as Msg[]).map((m) => m.id)).toEqual([
      'm-u-1',
      'm-a-1',
      'm-u-2',
      'm-a-2'
    ])

    const messages = state.streamLog[0]!.messages
    // P0-3：稳定 system 在首位，摘要放进其后的动态 system 块，不破坏缓存前缀
    expect(messages.map((m) => m.role)).toEqual(['system', 'system', 'user', 'assistant', 'user'])
    expect(String(messages[0]!.content)).toContain('你是测试助手')
    expect(String(messages[0]!.content)).not.toContain('## 对话摘要')
    const allSystem = messages
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content))
      .join('\n')
    expect(allSystem).toContain('## 对话摘要（早期对话的精简记忆）')
    expect(allSystem).toContain('早期摘要正文')
    expect(messages.map((m) => String(m.content))).not.toContain('用户问题1')
    expect(messages.map((m) => String(m.content))).toContain('用户问题3')
    expect(messages.map((m) => String(m.content))).toContain('当前问题')
  })

  it('早期为空：调用窗口规划但不调用摘要，system 不含摘要段', async () => {
    state.windowMap['p-win:m-win'] = { tokens: 8000 }
    state.planOverride = {
      windowed: seedTurnsAndGet(),
      early: [],
      noRoom: false,
      budgetTokens: 1000
    }
    await chatService.send(basePayload(), emit)

    expect(state.planCalls).toHaveLength(1)
    expect(state.summarizeCalls).toHaveLength(0)
    const system = String(state.streamLog[0]!.messages[0]!.content)
    expect(system).toContain('你是测试助手')
    expect(system).not.toContain('## 对话摘要')
  })

  it('摘要适配器缺失：退化为规则摘要，不调用 LLM 摘要', async () => {
    state.windowMap['p-win:m-win'] = { tokens: 8000 }
    state.summaryAdapterMissing = true
    await chatService.send(basePayload(), emit)

    expect(state.ruleSummaryCalls).toBe(1)
    expect(state.summarizeCalls).toHaveLength(0)
    const system = state.streamLog[0]!.messages
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content))
      .join('\n')
    expect(system).toContain('规则摘要(4)')
  })

  it('手动压缩（P2）：被摘要覆盖的早期消息不进上下文，摘要进动态 system 块（未声明窗口也生效）', async () => {
    state.conv = {
      id: 'c1',
      systemPromptOverride: '你是测试助手',
      contextSummary: '手动摘要正文',
      contextSummaryCoveredIds: ['m-u-1', 'm-a-1']
    }
    await chatService.send(basePayload(), emit)

    expect(state.planCalls).toHaveLength(0)
    expect(state.summarizeCalls).toHaveLength(0)
    const messages = state.streamLog[0]!.messages
    expect(messages.map((m) => m.role)).toEqual([
      'system',
      'system',
      'user',
      'assistant',
      'user',
      'assistant',
      'user'
    ])
    const allSystem = messages
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content))
      .join('\n')
    expect(allSystem).toContain('## 对话摘要（手动压缩）')
    expect(allSystem).toContain('手动摘要正文')
    expect(messages.map((m) => String(m.content))).not.toContain('用户问题1')
    expect(messages.map((m) => String(m.content))).toContain('用户问题2')
    expect(messages.map((m) => String(m.content))).toContain('用户问题3')
    expect(messages.map((m) => String(m.content))).toContain('当前问题')
  })

  it('P2 可观测：普通聊天落库带上下文快照（摘要/历史/系统与窗口口径）', async () => {
    state.conv = {
      id: 'c1',
      systemPromptOverride: '你是测试助手',
      contextSummary: '手动摘要正文',
      contextSummaryCoveredIds: ['m-u-1', 'm-a-1']
    }
    await chatService.send(basePayload(), emit)

    const updated = state.updateCalls.find((c) => c.status === 'done')!
    const snap = updated.contextSnapshot as {
      composition: { summary: number; history: number; system: number; total: number }
      cache: { hit: boolean | null }
      windowSource: string
    }
    expect(snap).toBeTruthy()
    expect(snap.composition.summary).toBeGreaterThan(0)
    expect(snap.composition.history).toBeGreaterThan(0)
    expect(snap.composition.system).toBeGreaterThan(0)
    expect(snap.composition.total).toBeGreaterThanOrEqual(
      snap.composition.system + snap.composition.history + snap.composition.summary
    )
    // usage={} 没有 cachedTokens ⇒ 缓存状态未知，而不是未命中
    expect(snap.cache.hit).toBeNull()
    expect(snap.windowSource).toBe('default')
  })

  it('多目标：各自按自己是否声明窗口组装消息', async () => {
    state.windowMap['p-win:m-win'] = { tokens: 8000 }
    await chatService.send(
      basePayload({
        targets: [
          { providerId: 'p-win', model: 'm-win' },
          { providerId: 'p-plain', model: 'm-plain' }
        ]
      }),
      emit
    )

    expect(state.planCalls).toHaveLength(1)
    const winLog = state.streamLog.find((l) => l.model === 'm-win')!
    const plainLog = state.streamLog.find((l) => l.model === 'm-plain')!
    expect(winLog.messages).toHaveLength(5)
    const winSystem = winLog.messages
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content))
      .join('\n')
    expect(winSystem).toContain('早期摘要正文')
    expect(String(winLog.messages[0]!.content)).not.toContain('对话摘要')
    expect(plainLog.messages).toHaveLength(8)
    expect(
      plainLog.messages
        .filter((m) => m.role === 'system')
        .map((m) => String(m.content))
        .join('\n')
    ).not.toContain('对话摘要')
  })
})

describe('知识注入字符预算接入', () => {
  it('超预算时只注入预算内分块，sources 与实际注入分块对齐，retrieval.hits 保留命中总数', async () => {
    const chunks: RagChunk[] = [
      { chunkId: 'c1', docId: 'd1', kbId: 'kb1', seq: 0, docTitle: '文档1', content: '正文1', score: 0.9 },
      { chunkId: 'c2', docId: 'd2', kbId: 'kb1', seq: 1, docTitle: '文档2', content: '正文2', score: 0.8 },
      { chunkId: 'c3', docId: 'd3', kbId: 'kb1', seq: 2, docTitle: '文档3', content: '正文3', score: 0.7 }
    ]
    state.ragChunks = chunks
    state.ragBudget = (all) => ({
      text: '[预算内仅注入第1条]',
      chunks: all.slice(0, 1),
      truncated: true
    })

    await chatService.send(basePayload({ kbRefs: ['kb1'] }), emit)

    expect(state.ragBudgetCalls).toContain(3)
    const allSystem = state.streamLog[0]!.messages
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content))
      .join('\n')
    expect(allSystem).toContain('[预算内仅注入第1条]')
    const updated = state.updateCalls.find((c) => c.status === 'done')!
    expect((updated.sources as Array<{ chunkId: string }>).map((s) => s.chunkId)).toEqual(['c1'])
    expect(updated.retrieval).toMatchObject({ searched: true, hits: 3, kbCount: 1 })
    const done = state.doneEvents[0]!
    expect((done.sources as Array<{ chunkId: string }>).map((s) => s.chunkId)).toEqual(['c1'])
  })
})

/** 构造「全部激活历史 + 当前用户消息」作为窗口内列表（早期为空用例） */
function seedTurnsAndGet(): Msg[] {
  state.rows.push({
    id: `m-new-${state.rows.length + 1}`,
    role: 'user',
    content: '当前问题',
    status: 'done',
    createdAt: 1000
  })
  return state.rows.slice()
}
