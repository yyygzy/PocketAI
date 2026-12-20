// P0-3：summarizeHistoryWithLLM 的跨目标复用与增量摘要集成测试。
// engine.ts 顶层依赖较重，沿用 agent-context.test.ts 的纯函数测试打桩方式。
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
}))
vi.mock('../src/main/db/database', () => ({ dbService: { getHandle: () => ({}) } }))
vi.mock('../src/main/db/must-get', () => ({ mustGet: () => null }))
vi.mock('../src/main/providers/manager', () => ({
  providerManager: { getAdapter: () => ({ streamChat: async () => ({ content: '' }) }) }
}))
vi.mock('../src/main/knowledge/rag', () => ({
  ragService: { retrieve: async () => ({ chunks: [] }), buildContext: () => '' }
}))
vi.mock('../src/main/tools/registry', () => ({
  toolRegistry: {
    filterByPermissions: () => [],
    formatForPrompt: () => '',
    classify: () => ({ decision: 'deny', reason: 'UNKNOWN_TOOL' }),
    execute: async () => ({ toolCallId: '', name: '', content: '', isError: true }),
    getSchema: () => undefined
  },
  badArgsError: () => ''
}))
vi.mock('../src/main/tools/fs-tools', () => ({
  getWorkspaceDir: () => '',
  resolveWorkspacePath: (p: string) => p
}))
vi.mock('../src/main/tools/shell-tools', () => ({ findDangerRanges: () => [] }))
vi.mock('../src/main/assistant/skills', () => ({ buildSkillsContext: () => '' }))
vi.mock('../src/main/conversation/title-gen', () => ({ runFirstMessageTitle: () => {} }))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({ appConfigRepo: {} }))
vi.mock('../src/main/usage/usage-service', () => ({
  usageService: { getHardBlockExceeded: () => false }
}))

import { summarizeHistoryWithLLM } from '../src/main/agent/engine'
import { clearHistorySummaryCache } from '../src/main/agent/summary-cache'

describe('P0-3 summarizeHistoryWithLLM 缓存', () => {
  beforeEach(() => clearHistorySummaryCache())

  it('同批多目标只调用一次摘要；early 追加时带旧摘要增量合并', async () => {
    const calls: string[] = []
    const adapter = {
      streamChat: async (msgs: Array<{ content: unknown }>) => {
        calls.push(String(msgs[0]!.content))
        return { content: calls.length === 1 ? '摘要A' : '摘要B' }
      }
    } as never
    const msg = (id: string, role: string, content: string) =>
      ({ id, role, content, status: 'done' }) as never
    const early = [msg('m1', 'user', '问题1'), msg('m2', 'assistant', '回答1')]
    const meta = (requestId: string) => ({
      conversationId: 'conv-cache-test',
      requestId,
      providerId: 'p1'
    })

    const r1 = await summarizeHistoryWithLLM(
      early,
      adapter,
      'modelA',
      new AbortController().signal,
      meta('r1')
    )
    expect(r1).toBe('摘要A')
    expect(calls).toHaveLength(1)

    // 另一个目标同批 early：命中缓存，不再调用摘要模型
    const r2 = await summarizeHistoryWithLLM(
      early,
      adapter,
      'modelB',
      new AbortController().signal,
      meta('r2')
    )
    expect(r2).toBe('摘要A')
    expect(calls).toHaveLength(1)

    // early 追加：增量摘要，prompt 带旧摘要与新增消息
    const r3 = await summarizeHistoryWithLLM(
      [...early, msg('m3', 'user', '问题3')],
      adapter,
      'modelA',
      new AbortController().signal,
      meta('r3')
    )
    expect(r3).toBe('摘要B')
    expect(calls).toHaveLength(2)
    expect(calls[1]).toContain('已有对话摘要')
    expect(calls[1]).toContain('摘要A')
    expect(calls[1]).toContain('问题3')
  })

  it('并发多目标同批 early：单飞共享一次 LLM 调用', async () => {
    let calls = 0
    const adapter = {
      streamChat: async () => {
        calls++
        await new Promise((r) => setTimeout(r, 10))
        return { content: '并发摘要' }
      }
    } as never
    const early = [
      { id: 'm1', role: 'user', content: '问题1', status: 'done' },
      { id: 'm2', role: 'assistant', content: '回答1', status: 'done' }
    ] as never
    const meta = (requestId: string) => ({
      conversationId: 'conv-cache-concurrent',
      requestId,
      providerId: 'p1'
    })
    const [a, b] = await Promise.all([
      summarizeHistoryWithLLM(early, adapter, 'modelA', new AbortController().signal, meta('ra')),
      summarizeHistoryWithLLM(early, adapter, 'modelB', new AbortController().signal, meta('rb'))
    ])
    expect(a).toBe('并发摘要')
    expect(b).toBe('并发摘要')
    expect(calls).toBe(1)
  })
})
