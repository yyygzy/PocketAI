// @vitest-environment node
// P0-3：窗口摘要持久化（迁移 v102）+ 跨重启复用 + 增量更新 + 并发单飞
// 真 SQLite；adapter 用内存桩，避免依赖真实模型端点。
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'node:fs'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-summary-persist-p03'
  return { dir, db: dir + sep + 'app.db', data: dir + sep + 'data' }
})

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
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

import { dbService, LATEST_SCHEMA_VERSION } from '../src/main/db/database'
import { summarizeHistoryWithLLM } from '../src/main/agent/engine'
import { clearHistorySummaryCache, getCachedHistorySummary } from '../src/main/agent/summary-cache'
import { historySummaryRepo } from '../src/main/db/repositories/history-summary.repo'
import { conversationRepo } from '../src/main/db/repositories/conversation.repo'
import { assistantRepo } from '../src/main/db/repositories/assistant.repo'

type Msg = { id: string; role: string; content: string; status: string }

const msg = (id: string, role: string, content: string): Msg => ({ id, role, content, status: 'done' })
const keysOf = (msgs: Msg[]): string[] => msgs.map((m) => `${m.id}:${m.content.length}:${m.status}`)

let assistantId = ''

beforeAll(() => {
  fs.rmSync(P.dir, { recursive: true, force: true })
  fs.mkdirSync(P.data, { recursive: true })
  dbService.open()
  dbService.runMigrations()
  assistantId = assistantRepo.save({ name: '摘要持久化助手', toolPermissions: [] }).id
})

afterAll(() => {
  try {
    dbService.close()
  } catch {
    /* 已关则忽略 */
  }
  fs.rmSync(P.dir, { recursive: true, force: true })
})

beforeEach(() => clearHistorySummaryCache())

function newConversation(): string {
  return conversationRepo.create({ assistantId, title: '摘要', titleDefault: false }).id
}

function fakeAdapter(handler: (prompt: string) => Promise<string>): {
  adapter: never
  calls: string[]
} {
  const calls: string[] = []
  const adapter = {
    streamChat: async (msgs: Array<{ content: unknown }>) => {
      const prompt = String(msgs[0]!.content)
      calls.push(prompt)
      return { content: await handler(prompt) }
    }
  } as never
  return { adapter, calls }
}

describe('① 迁移 v102：history_summaries 表', () => {
  it('表存在且迁移可重入', () => {
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(102)
    const exists = (): boolean =>
      !!dbService
        .getHandle()
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='history_summaries'")
        .get()
    expect(exists()).toBe(true)
    dbService.getHandle().prepare('DELETE FROM schema_migrations WHERE version = 102').run()
    expect(() => dbService.runMigrations()).not.toThrow()
    expect(exists()).toBe(true)
  })
})

describe('② 摘要持久化：重启（清空内存）后仍命中，不再调 LLM', () => {
  it('首次调 LLM 并落库；清内存后同批 early 直接读库命中；追加消息走增量并更新落库', async () => {
    const convId = newConversation()
    const early = [msg('m1', 'user', '问题1'), msg('m2', 'assistant', '回答1')]
    const { adapter, calls } = fakeAdapter(async () => '持久化摘要A')
    const meta = (requestId: string) => ({ conversationId: convId, requestId, providerId: 'p1' })

    const r1 = await summarizeHistoryWithLLM(
      early as never,
      adapter,
      'modelA',
      new AbortController().signal,
      meta('r1')
    )
    expect(r1).toBe('持久化摘要A')
    expect(calls).toHaveLength(1)
    const rec = historySummaryRepo.get(convId)!
    expect(rec.summary).toBe('持久化摘要A')
    expect(rec.coveredKeys).toEqual(keysOf(early))

    // 模拟进程重启：内存缓存清空，落库记录仍在
    clearHistorySummaryCache()
    expect(getCachedHistorySummary(convId, keysOf(early))).toBeNull()

    const r2 = await summarizeHistoryWithLLM(
      early as never,
      adapter,
      'modelB',
      new AbortController().signal,
      meta('r2')
    )
    expect(r2).toBe('持久化摘要A')
    expect(calls).toHaveLength(1) // 读库命中，没有再调 LLM
    // 命中后回填内存
    expect(getCachedHistorySummary(convId, keysOf(early))?.kind).toBe('exact')

    // early 追加：持久化前缀命中 → 增量合并，只总结新增部分
    const extended = [...early, msg('m3', 'user', '问题3')]
    const { adapter: adapterB, calls: callsB } = fakeAdapter(async () => '持久化摘要B')
    const r3 = await summarizeHistoryWithLLM(
      extended as never,
      adapterB,
      'modelA',
      new AbortController().signal,
      meta('r3')
    )
    expect(r3).toBe('持久化摘要B')
    expect(callsB).toHaveLength(1)
    expect(callsB[0]).toContain('已有对话摘要')
    expect(callsB[0]).toContain('持久化摘要A')
    expect(callsB[0]).toContain('问题3')
    const rec2 = historySummaryRepo.get(convId)!
    expect(rec2.summary).toBe('持久化摘要B')
    expect(rec2.coveredKeys).toEqual(keysOf(extended))
  })

  it('会话删除时一并清掉摘要行', async () => {
    const convId = newConversation()
    const early = [msg('m1', 'user', '问题'), msg('m2', 'assistant', '回答')]
    const { adapter } = fakeAdapter(async () => '待删除摘要')
    await summarizeHistoryWithLLM(early as never, adapter, 'modelA', new AbortController().signal, {
      conversationId: convId,
      requestId: 'rd',
      providerId: 'p1'
    })
    expect(historySummaryRepo.get(convId)).not.toBeNull()
    conversationRepo.delete(convId)
    expect(historySummaryRepo.get(convId)).toBeNull()
  })
})

describe('③ 并发多目标单飞', () => {
  it('两个目标同时摘要同一批 early：只调一次 LLM，两者拿到同一份摘要', async () => {
    const convId = newConversation()
    const early = [msg('m1', 'user', '问题'), msg('m2', 'assistant', '回答')]
    let count = 0
    const adapter = {
      streamChat: async () => {
        count++
        await new Promise((r) => setTimeout(r, 15))
        return { content: '并发摘要' }
      }
    } as never
    const meta = (requestId: string) => ({ conversationId: convId, requestId, providerId: 'p1' })
    const [a, b] = await Promise.all([
      summarizeHistoryWithLLM(early as never, adapter, 'modelA', new AbortController().signal, meta('ra')),
      summarizeHistoryWithLLM(early as never, adapter, 'modelB', new AbortController().signal, meta('rb'))
    ])
    expect(a).toBe('并发摘要')
    expect(b).toBe('并发摘要')
    expect(count).toBe(1)
    expect(historySummaryRepo.get(convId)!.summary).toBe('并发摘要')
  })
})
