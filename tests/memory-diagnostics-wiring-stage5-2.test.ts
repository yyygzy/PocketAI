// 路线③增量：记忆诊断接入普通聊天链路。
// 钉住：普通聊天 system prompt 里确实带上记忆块；消息 retrieval 上带同轮审计快照。
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = vi.hoisted(() => ({
  messages: [] as Array<{ role: string; content: unknown }>,
  retrieval: null as Record<string, unknown> | null,
  conv: { id: 'c1', systemPromptOverride: '你是测试助手' } as Record<string, unknown>
}))

const audit = {
  candidateCount: 2,
  injectedCount: 1,
  coverageAtK: 0.5,
  injectedIds: ['m1'],
  droppedIds: ['m2'],
  missingSources: [{ id: 'm2', relevance: 0.9, updatedAt: 1 }]
}

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
}))
vi.mock('../src/main/db/database', () => ({
  dbService: {
    getHandle: () => ({
      prepare: () => ({ all: () => [], get: () => undefined, run: () => ({ changes: 0 }) })
    })
  }
}))
vi.mock('../src/main/db/must-get', () => ({ mustGet: () => ({}) }))
vi.mock('../src/main/db/repositories/message.repo', () => ({
  messageRepo: {
    insert: () => ({ id: 'm-new' }),
    listByConversation: () => [],
    getById: () => null,
    updateUserContent: () => {},
    updateContent: (
      _id: string,
      _content: string,
      _status: string,
      _sources?: unknown,
      _usage?: unknown,
      retrieval?: unknown
    ) => {
      state.retrieval = (retrieval ?? null) as Record<string, unknown> | null
    },
    updateProviderModel: () => {}
  }
}))
vi.mock('../src/main/db/repositories/conversation.repo', () => ({
  conversationRepo: { get: () => state.conv, touch: () => {}, setRunState: () => {} }
}))
vi.mock('../src/main/conversation/title-gen', () => ({ runFirstMessageTitle: () => {} }))
vi.mock('../src/main/assistant/prompt-template', () => ({ renderPrompt: (tpl: string) => tpl }))
vi.mock('../src/main/assistant/skills', () => ({ buildSkillsContext: () => '' }))
vi.mock('../src/main/assistant/memory', () => ({
  buildMemoryContextWithDiagnostics: (query: string) => ({
    text: `[记忆上下文] 用户偏好中文回答（${query}）`,
    injectedIds: audit.injectedIds,
    droppedIds: audit.droppedIds,
    truncated: true,
    audit
  })
}))
vi.mock('../src/main/knowledge/rag', () => ({
  ragService: {
    retrieve: async () => ({ query: '', chunks: [], kbIds: [] }),
    buildContext: () => '',
    buildContextWithinBudget: () => ({ text: '', chunks: [], truncated: false })
  }
}))
vi.mock('../src/main/knowledge/retrieval-degrade', () => ({ noteRetrievalDegradation: () => {} }))
vi.mock('../src/main/providers/manager', () => ({
  providerManager: {
    getAdapter: () => ({
      streamChat: async (
        messages: Array<{ role: string; content: unknown }>,
        _opts: unknown,
        hooks: { onDelta?: (d: string) => void }
      ) => {
        state.messages = messages
        hooks.onDelta?.('好的')
        return { content: '好的', usage: {} }
      }
    })
  }
}))
vi.mock('../src/main/keep-awake', () => ({ acquireKeepAwake: () => {}, releaseKeepAwake: () => {} }))
vi.mock('../src/main/chat/concurrency', () => ({ withProviderLimit: (_p: unknown, fn: () => unknown) => fn() }))
vi.mock('../src/main/agent/engine', () => ({
  agentEngine: { abort: () => {}, run: async () => {}, isKnownRun: () => false },
  planHistoryWindow: () => ({ windowed: [], early: [], noRoom: false, budgetTokens: 0 })
}))
vi.mock('../src/main/agent/model-window-prefs', () => ({ resolveContextWindow: () => null }))
vi.mock('../src/main/error', () => ({ errMsg: (e: unknown) => String(e), isAbortError: () => false }))
vi.mock('../src/main/usage/usage-service', () => ({ usageService: { checkBudgetExceeded: () => null } }))
vi.mock('../src/main/usage/pricing-config', () => ({ getUsagePricing: () => ({ prices: {} }) }))
vi.mock('../src/main/usage/budget-warn', () => ({ checkAndBroadcastBudgetWarnings: () => {} }))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: { isUsageBudgetHardBlockEnabled: () => false, getEffective: () => 'cloudOnly', get: () => null }
}))
vi.mock('../src/main/db/repositories/kb.repo', () => ({ kbRepo: { get: () => null } }))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })
}))
vi.mock('../src/main/steward/perf-probe', () => ({ recordChatStreamPerf: () => {}, logPerfDebug: () => {} }))

import { chatService } from '../src/main/chat/chat-service'

beforeEach(() => {
  state.messages = []
  state.retrieval = null
  state.conv = { id: 'c1', systemPromptOverride: '你是测试助手' }
})

describe('普通聊天接入记忆诊断', () => {
  it('记忆块进入动态 system，审计随消息 retrieval 落库', async () => {
    await chatService.send(
      {
        requestId: 'r1',
        conversationId: 'c1',
        assistantId: 'a1',
        content: '当前问题',
        targets: [{ providerId: 'p-win', model: 'm-win' }]
      },
      () => {}
    )

    const systemText = state.messages
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content))
      .join('\n')
    expect(systemText).toContain('[记忆上下文] 用户偏好中文回答（当前问题）')
    expect(state.retrieval).toMatchObject({ memory: audit })
  })
})
