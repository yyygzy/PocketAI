// 路线③ 阶段3：知识库问答（ask-service）接入字符预算
// 超预算时 system 只注入预算内文本，done 事件里的 sources 只列实际注入分块。
import { describe, it, expect, vi, beforeEach } from 'vitest'

type Chunk = { chunkId: string; docId: string; kbId: string; seq: number; docTitle: string; content: string; score: number }

const state = vi.hoisted(() => ({
  chunks: [] as Chunk[],
  budgetInputs: [] as Chunk[][],
  streamMessages: [] as Array<Array<{ role: string; content: unknown }>>,
  // 路线④深化：隐私分流（数据不出机）可操控返回值
  divertTarget: null as null | { target: { providerId: string; model: string } },
  adapterIds: [] as string[],
  models: [] as string[],
  /** 可注入的流式异常与阻塞闸门（测非用户 abort 错误、用户停止） */
  streamError: null as Error | null,
  streamGate: null as Promise<void> | null,
  onStreamStart: null as null | (() => void)
}))

vi.mock('../src/main/knowledge/rag', () => ({
  ragService: {
    retrieve: async () => ({ query: 'q', chunks: state.chunks }),
    buildContextWithinBudget: (chunks: Chunk[]) => {
      state.budgetInputs.push(chunks)
      return {
        text: '[预算内注入 1 条]',
        chunks: chunks.slice(0, 1),
        truncated: true
      }
    }
  }
}))
vi.mock('../src/main/providers/manager', () => ({
  providerManager: {
    getAdapter: (providerId: string) => {
      state.adapterIds.push(providerId)
      return {
        streamChat: async (
          messages: Array<{ role: string; content: unknown }>,
          opts: { model?: string },
          hooks: { onDelta?: (d: string) => void }
        ) => {
          state.streamMessages.push(messages)
          state.models.push(String(opts?.model ?? ''))
          state.onStreamStart?.()
          if (state.streamGate) await state.streamGate
          if (state.streamError) throw state.streamError
          hooks.onDelta?.('回答')
          return { content: '回答', usage: {} }
        }
      }
    }
  }
}))
vi.mock('../src/main/agent/privacy-divert', () => ({
  resolvePrivacyLocalTarget: () => state.divertTarget
}))

import { kbAskService } from '../src/main/knowledge/ask-service'
import { IPC } from '../src/shared/types'

beforeEach(() => {
  state.chunks = [
    { chunkId: 'c1', docId: 'd1', kbId: 'kb1', seq: 0, docTitle: '文档1', content: '正文1', score: 0.9 },
    { chunkId: 'c2', docId: 'd2', kbId: 'kb1', seq: 1, docTitle: '文档2', content: '正文2', score: 0.8 },
    { chunkId: 'c3', docId: 'd3', kbId: 'kb1', seq: 2, docTitle: '文档3', content: '正文3', score: 0.7 }
  ]
  state.budgetInputs.length = 0
  state.streamMessages.length = 0
  state.divertTarget = null
  state.adapterIds.length = 0
  state.models.length = 0
  state.streamError = null
  state.streamGate = null
  state.onStreamStart = null
})

describe('ask-service 知识注入字符预算', () => {
  it('超预算时只注入预算内上下文，sources 与实际注入分块对齐', async () => {
    const events: Array<{ channel: string; payload: unknown }> = []
    let resolveDone!: (v: { channel: string; payload: unknown }) => void
    const finished = new Promise<{ channel: string; payload: unknown }>((r) => {
      resolveDone = r
    })
    const sender = {
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => {
        events.push({ channel, payload })
        if (channel === IPC.KB_ASK_DONE_EVENT || channel === IPC.KB_ASK_ERROR_EVENT) {
          resolveDone({ channel, payload })
        }
      }
    }

    kbAskService.ask(sender as never, {
      kbIds: ['kb1'],
      providerId: 'p1',
      model: 'm1',
      question: '问题',
      history: []
    })

    const result = await finished
    expect(result.channel).toBe(IPC.KB_ASK_DONE_EVENT)
    // 预算函数拿到完整命中列表
    expect(state.budgetInputs).toHaveLength(1)
    expect(state.budgetInputs[0]!.map((c) => c.chunkId)).toEqual(['c1', 'c2', 'c3'])
    // 注入到模型的 system 是预算内文本
    const sys = state.streamMessages[0]!.find((m) => m.role === 'system')!
    expect(sys.content).toBe('[预算内注入 1 条]')
    // done 事件里的 sources 只列实际注入的 c1
    const done = result.payload as { fullContent: string; sources: Array<{ chunkId: string }> }
    expect(done.fullContent).toBe('回答')
    expect(done.sources.map((s) => s.chunkId)).toEqual(['c1'])
  })

  it('路线④深化：隐私分流命中 ⇒ 本轮改走本地 provider/model', async () => {
    state.divertTarget = { target: { providerId: 'ollama-local', model: 'qwen2.5:3b-instruct-q4_K_M' } }
    const events: Array<{ channel: string; payload: unknown }> = []
    let resolveDone!: (v: { channel: string; payload: unknown }) => void
    const finished = new Promise<{ channel: string; payload: unknown }>((r) => {
      resolveDone = r
    })
    const sender = {
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => {
        events.push({ channel, payload })
        if (channel === IPC.KB_ASK_DONE_EVENT || channel === IPC.KB_ASK_ERROR_EVENT) {
          resolveDone({ channel, payload })
        }
      }
    }

    kbAskService.ask(sender as never, {
      kbIds: ['kb1'],
      providerId: 'p1',
      model: 'm1',
      question: '我的身份证号是110105199003071234',
      history: []
    })

    const result = await finished
    expect(result.channel).toBe(IPC.KB_ASK_DONE_EVENT)
    expect(state.adapterIds, '敏感问题不得再发往用户选的云端').toEqual(['ollama-local'])
    expect(state.models).toEqual(['qwen2.5:3b-instruct-q4_K_M'])
  })

  it('非用户停止但错误文案含 abort（如网关 aborted）⇒ 走 error 事件，不吞错误', async () => {
    state.streamError = new Error('request was aborted by upstream')
    let resolveDone!: (v: { channel: string; payload: unknown }) => void
    const finished = new Promise<{ channel: string; payload: unknown }>((r) => {
      resolveDone = r
    })
    const sender = {
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => {
        if (channel === IPC.KB_ASK_DONE_EVENT || channel === IPC.KB_ASK_ERROR_EVENT) {
          resolveDone({ channel, payload })
        }
      }
    }

    kbAskService.ask(sender as never, {
      kbIds: ['kb1'],
      providerId: 'p1',
      model: 'm1',
      question: '问题',
      history: []
    })

    const result = await finished
    expect(result.channel).toBe(IPC.KB_ASK_ERROR_EVENT)
    expect((result.payload as { error: string }).error).toContain('request was aborted by upstream')
  })

  it('用户主动停止（controller.abort）⇒ done 收尾并保留已检索的 sources', async () => {
    let release!: () => void
    state.streamGate = new Promise<void>((r) => {
      release = r
    })
    state.streamError = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
    let streamStarted!: () => void
    const started = new Promise<void>((r) => {
      streamStarted = r
    })
    state.onStreamStart = streamStarted
    let resolveDone!: (v: { channel: string; payload: unknown }) => void
    const finished = new Promise<{ channel: string; payload: unknown }>((r) => {
      resolveDone = r
    })
    const sender = {
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => {
        if (channel === IPC.KB_ASK_DONE_EVENT || channel === IPC.KB_ASK_ERROR_EVENT) {
          resolveDone({ channel, payload })
        }
      }
    }

    const { requestId } = kbAskService.ask(sender as never, {
      kbIds: ['kb1'],
      providerId: 'p1',
      model: 'm1',
      question: '问题',
      history: []
    })
    await started
    kbAskService.abort(requestId)
    release()

    const result = await finished
    expect(result.channel).toBe(IPC.KB_ASK_DONE_EVENT)
    const done = result.payload as { fullContent: string; sources: Array<{ chunkId: string }> }
    expect(done.sources.map((s) => s.chunkId)).toEqual(['c1'])
  })
})
