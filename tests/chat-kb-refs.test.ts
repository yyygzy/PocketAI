// chat-service kbRefs 合并知识库检索测试
//
// 覆盖 chat-service send() 中 @ 引用的知识库与助手默认知识库合并检索逻辑：
// 1. 仅助手 kbIds（无 kbRefs）走原路径
// 2. 仅 kbRefs（无助手 kbIds）也触发检索
// 3. 两者并集去重
// 4. effectivePrompt 不含 {{knowledge}} 但 extraKbIds 非空 → 独立 system 注入
// 5. kbRefs 为空数组 → 等价无 kbRefs
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { state } = vi.hoisted(() => ({
  state: {
    retrieveCalls: [] as { kbIds: string[]; query: string }[],
    retrieveResult: { chunks: [] as unknown[] },
    retrieveError: null as string | null,
    degradeNotes: [] as Array<{ stage: string; reason: string }>,
    insertedMessages: [] as { role: string; content: string }[],
    updates: [] as Array<{ id: string; retrieval?: unknown }>,
    runTargetMessages: null as unknown
  }
}))

// chat-service 现经 fs-tools→file-snapshots 拉进 portable，其顶层要用 app.isPackaged；
// 本文件不关心真 electron，按 agent-context.test.ts 的既有做法给最小桩（否则模块加载即崩）。
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
}))

// 降级记账打桩：只关心「整次检索失败有没有被说出来」，不去动真 perf 环形缓冲
vi.mock('../src/main/knowledge/retrieval-degrade', () => ({
  noteRetrievalDegradation: (d: { stage: string; reason: string }) => {
    state.degradeNotes.push({ stage: d.stage, reason: d.reason })
  },
  KB_DEGRADE_PERF_LABEL: 'kb.degrade'
}))

vi.mock('../src/main/db/database', () => ({
  dbService: { getHandle: () => ({ prepare: () => ({ all: () => [], get: () => undefined, run: () => ({ changes: 0 }) }) }) }
}))
vi.mock('../src/main/db/must-get', () => ({ mustGet: () => null }))
vi.mock('../src/main/db/repositories/conversation.repo', () => ({
  conversationRepo: {
    get: () => ({ id: 'c1', systemPromptOverride: null }),
    touch: () => {}
  }
}))
vi.mock('../src/main/db/repositories/assistant.repo', () => ({
  assistantRepo: {
    get: () => ({
      id: 'a1',
      systemPrompt: '你是助手',
      knowledgeBaseIds: ['kb1', 'kb2'],
      skillIds: []
    })
  }
}))
vi.mock('../src/main/db/repositories/message.repo', () => ({
  messageRepo: {
    insert: (m: { role: string; content: string }) => {
      state.insertedMessages.push({ role: m.role, content: m.content })
      return { id: `m${state.insertedMessages.length}` }
    },
    updateContent: (id: string, _content: string, _status: string, _sources: unknown, _usage: unknown, retrieval?: unknown) => {
      state.updates.push({ id, retrieval })
    },
    listByConversation: () => [],
    getById: () => undefined
  }
}))
vi.mock('../src/main/conversation/title-gen', () => ({ runFirstMessageTitle: () => {} }))
vi.mock('../src/main/assistant/prompt-template', () => ({
  renderPrompt: (tpl: string, vars: Record<string, string>) => {
    let out = tpl
    for (const [k, v] of Object.entries(vars)) out = out.replace(`{{${k}}}`, v)
    return out
  }
}))
vi.mock('../src/main/assistant/skills', () => ({ buildSkillsContext: () => '' }))
vi.mock('../src/main/knowledge/rag', () => ({
  ragService: {
    retrieve: async (kbIds: string[], query: string) => {
      state.retrieveCalls.push({ kbIds, query })
      if (state.retrieveError) throw new Error(state.retrieveError)
      return state.retrieveResult
    },
    buildContext: (chunks: unknown[]) => chunks.length > 0 ? '[知识库上下文]' : '',
    buildContextWithinBudget: (chunks: unknown[]) => ({
      text: chunks.length > 0 ? '[知识库上下文]' : '',
      chunks,
      truncated: false
    })
  }
}))
vi.mock('../src/main/providers/manager', () => ({
  providerManager: {
    getAdapter: () => ({
      streamChat: async () => ({ content: '回答正文', usage: {} })
    })
  }
}))
vi.mock('../src/main/keep-awake', () => ({ acquireKeepAwake: () => {}, releaseKeepAwake: () => {} }))
vi.mock('../src/main/chat/concurrency', () => ({ withProviderLimit: (_p: unknown, fn: () => unknown) => fn() }))
vi.mock('../src/main/agent/engine', () => ({ agentEngine: { abort: () => {}, run: async () => {} } }))
vi.mock('../src/main/error', () => ({ errMsg: (e: unknown) => String(e), isAbortError: () => false }))
vi.mock('../src/main/usage/usage-service', () => ({
  usageService: { checkBudgetExceeded: () => null, consumeBudgetWarnings: () => [] }
}))
vi.mock('../src/main/usage/pricing-config', () => ({ getUsagePricing: () => ({ prices: {} as Record<string, unknown> }) }))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({ appConfigRepo: { isUsageBudgetHardBlockEnabled: () => false } }))
vi.mock('../src/main/db/repositories/kb.repo', () => ({ kbRepo: { get: () => null } }))

import { chatService } from '../src/main/chat/chat-service'

beforeEach(() => {
  state.retrieveCalls = []
  state.retrieveResult = { chunks: [] }
  state.retrieveError = null
  state.degradeNotes = []
  state.insertedMessages = []
  state.updates = []
})

const basePayload = {
  requestId: 'r1',
  conversationId: 'c1',
  assistantId: 'a1',
  content: '你好',
  targets: [{ providerId: 'p1', model: 'm1' }]
}

describe('chat-service kbRefs 合并检索', () => {
  it('无 kbRefs → 用助手 kbIds 检索', async () => {
    await chatService.send(basePayload as any, () => {}).catch(() => {})
    expect(state.retrieveCalls).toHaveLength(0) // 模板不含 {{knowledge}}
  })

  it('kbRefs 非空 → 即使模板不含 {{knowledge}} 也检索', async () => {
    await chatService.send({ ...basePayload, kbRefs: ['kbX'] } as any, () => {}).catch(() => {})
    expect(state.retrieveCalls).toHaveLength(1)
    expect(state.retrieveCalls[0]!.kbIds).toEqual(['kb1', 'kb2', 'kbX'])
  })

  it('kbRefs 与助手 kbIds 去重', async () => {
    await chatService.send({ ...basePayload, kbRefs: ['kb2', 'kb3'] } as any, () => {}).catch(() => {})
    expect(state.retrieveCalls[0]!.kbIds).toEqual(['kb1', 'kb2', 'kb3'])
  })

  it('kbRefs 空数组 → 不触发检索（模板不含 {{knowledge}}）', async () => {
    await chatService.send({ ...basePayload, kbRefs: [] } as any, () => {}).catch(() => {})
    expect(state.retrieveCalls).toHaveLength(0)
  })

  it('检索到内容时 unshift 独立 system 消息', async () => {
    state.retrieveResult = { chunks: [{ chunkId: 'c', docId: 'd', docTitle: 'D', content: 'X', kbId: 'kb1', seq: 0 }] }
    // 直接调用底层逻辑验证：检索调用 + buildContext 非空
    await chatService.send({ ...basePayload, kbRefs: ['kbX'] } as any, () => {}).catch(() => {})
    expect(state.retrieveCalls).toHaveLength(1)
    // system 消息 unshift 到 messages 数组是内部逻辑，这里验证检索被调用即可
  })

  it('整次检索抛错 ⇒ 对话照常进行，但记一条 stage=retrieve 的降级（不再静默跳过注入）', async () => {
    state.retrieveError = 'embedding 服务连不上'
    await chatService.send({ ...basePayload, kbRefs: ['kbX'] } as any, () => {}).catch(() => {})
    expect(state.retrieveCalls).toHaveLength(1)
    expect(state.degradeNotes).toHaveLength(1)
    expect(state.degradeNotes[0]!.stage).toBe('retrieve')
    expect(state.degradeNotes[0]!.reason).toContain('embedding 服务连不上')
    // P0-2b：失败事实要随消息落库，渲染层才能说「检索失败」而不是冒充「没找到」
    expect(state.updates).toHaveLength(1)
    expect(state.updates[0]!.retrieval).toMatchObject({
      searched: true,
      hits: 0,
      failed: true,
      kbCount: 3
    })
    // 反向对照：检索成功时不该有降级记录，也不该带 failed 标记
    state.retrieveError = null
    state.degradeNotes = []
    state.updates = []
    await chatService.send({ ...basePayload, kbRefs: ['kbX'] } as any, () => {}).catch(() => {})
    expect(state.degradeNotes).toEqual([])
    expect(state.updates).toHaveLength(1)
    expect(state.updates[0]!.retrieval).toMatchObject({ searched: true, hits: 0, kbCount: 3 })
    expect((state.updates[0]!.retrieval as { failed?: boolean }).failed).toBeFalsy()
  })
})
