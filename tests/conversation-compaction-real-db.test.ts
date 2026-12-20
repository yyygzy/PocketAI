// @vitest-environment node
// 上下文管理 P2 接线证据：手动压缩 / 取消压缩 / 清空对话（真 SQLite + 真引擎 + 本地 SSE 端点）
//
// 判据取的是**发给端点的主推理步载荷**：
//  · 压缩后：被摘要覆盖的早期消息不再出现在载荷里，摘要进动态 system 块；
//  · 取消压缩后：完整历史回来了，摘要块消失；
//  · 清空对话后：消息删光、摘要清掉，且不影响其他会话。
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-compaction-p2'
  return { dir, db: dir + sep + 'app.db', data: dir + sep + 'data' }
})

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

import { dbService, LATEST_SCHEMA_VERSION } from '../src/main/db/database'
import { providerRepo } from '../src/main/db/repositories/provider.repo'
import { assistantRepo } from '../src/main/db/repositories/assistant.repo'
import { conversationRepo } from '../src/main/db/repositories/conversation.repo'
import { messageRepo } from '../src/main/db/repositories/message.repo'
import { agentEngine } from '../src/main/agent/engine'
import {
  compactConversation,
  uncompactConversation,
  clearConversationMessages,
  clearOldToolResultsInConversation
} from '../src/main/chat/conversation-compaction'
import { IPC, type AgentDoneEvent, type SendMessagePayload } from '../src/shared/types'

const MODEL = 'compact-model'
let server: http.Server
let providerId = ''
let bodies: Record<string, unknown>[] = []

function sse(res: http.ServerResponse, text: string): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] }) + '\n\n')
  res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n')
  res.write('data: [DONE]\n\n')
  res.end()
}

function mainBody(): { role: string; content: unknown }[] {
  const found = bodies.find((b) => {
    const msgs = (b.messages ?? []) as { role: string }[]
    return msgs.some((m) => m.role === 'system')
  })
  expect(found, '端点没收到主推理步那一发').toBeTruthy()
  return (found!.messages ?? []) as { role: string; content: unknown }[]
}

function flatText(msgs: { role: string; content: unknown }[]): string {
  return msgs
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')))
    .join('\n')
}

beforeAll(async () => {
  fs.rmSync(P.dir, { recursive: true, force: true })
  fs.mkdirSync(P.data, { recursive: true })
  dbService.open()
  dbService.runMigrations()

  server = http.createServer((req, res) => {
    if (!req.url?.includes('/chat/completions')) {
      res.writeHead(404).end('{}')
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>
      bodies.push(body)
      const msgs = (body.messages ?? []) as { role: string }[]
      const isMain = msgs.some((m) => m.role === 'system')
      sse(res, isMain ? '收尾回答' : '压缩摘要正文')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  providerId = providerRepo.save({
    id: '',
    type: 'openai-compatible',
    name: '压缩探针',
    baseUrl,
    apiKeys: [],
    models: [MODEL],
    enabled: true,
    createdAt: Date.now()
  }).id
})

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()))
  try {
    dbService.close()
  } catch {
    /* 已关则忽略 */
  }
  fs.rmSync(P.dir, { recursive: true, force: true })
})

function seedConversation(
  turns: number,
  systemPrompt?: string
): { convId: string; assistantId: string; ids: string[] } {
  const asst = assistantRepo.save({
    name: `压缩助手-${Date.now()}-${Math.random()}`,
    toolPermissions: [],
    ...(systemPrompt !== undefined ? { systemPrompt } : {})
  })
  const convId = conversationRepo.create({ assistantId: asst.id, title: '压缩', titleDefault: false }).id
  const ids: string[] = []
  for (let i = 1; i <= turns; i++) {
    const mark = String(i).padStart(2, '0')
    ids.push(messageRepo.insert({ conversationId: convId, role: 'user', content: `老问${mark}` }).id)
    ids.push(messageRepo.insert({ conversationId: convId, role: 'assistant', content: `老答${mark}` }).id)
  }
  return { convId, assistantId: asst.id, ids }
}

async function runEngine(convId: string, assistantId: string): Promise<void> {
  bodies = []
  let done: AgentDoneEvent | null = null
  const emit = (channel: string, data: unknown): void => {
    if (channel === IPC.AGENT_DONE_EVENT) done = data as AgentDoneEvent
  }
  await agentEngine.run(
    {
      requestId: `req-compact-${Date.now()}`,
      conversationId: convId,
      assistantId,
      content: '最新一问',
      agentMode: true,
      targets: [{ providerId, model: MODEL }]
    } as unknown as SendMessagePayload,
    emit
  )
  expect(done, '这一轮没跑完').not.toBeNull()
}

describe('① 迁移 v101：摘要三列', () => {
  it('conversations 带 context_summary / covered_ids / updated_at，且迁移可重入', () => {
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(101)
    const cols = () =>
      (dbService.getHandle().prepare('PRAGMA table_info(conversations)').all() as Array<{ name: string }>).map(
        (c) => c.name
      )
    expect(cols()).toEqual(
      expect.arrayContaining(['context_summary', 'context_summary_covered_ids', 'context_summary_updated_at'])
    )
    // 重入：删掉 v101 行再跑一遍迁移，PRAGMA 守卫跳过重复 ALTER
    dbService.getHandle().prepare('DELETE FROM schema_migrations WHERE version = 101').run()
    expect(() => dbService.runMigrations()).not.toThrow()
    expect(cols()).toEqual(
      expect.arrayContaining(['context_summary', 'context_summary_covered_ids', 'context_summary_updated_at'])
    )
  })
})

describe('② 压缩 → 上下文只带最近两轮 + 摘要', () => {
  it('compactConversation 落库摘要与覆盖 id；引擎主请求不再带早期消息、摘要进动态 system 块', async () => {
    const { convId, assistantId, ids } = seedConversation(4)
    const res = await compactConversation({ conversationId: convId, providerId, model: MODEL })
    expect(res).toMatchObject({ ok: true, compressed: true, covered: 4, total: 8 })

    const conv = conversationRepo.get(convId)!
    expect(conv.contextSummary).toBe('压缩摘要正文')
    expect(conv.contextSummaryCoveredIds).toEqual(ids.slice(0, 4))
    expect(conv.contextSummaryUpdatedAt).toBeGreaterThan(0)

    await runEngine(convId, assistantId)
    const messages = mainBody()
    const text = flatText(messages)
    expect(text).toContain('压缩摘要正文')
    expect(text).toContain('## 对话摘要（手动压缩）')
    expect(text).not.toContain('老问01')
    expect(text).not.toContain('老答01')
    expect(text).toContain('老问03')
    expect(text).toContain('老答04')
    expect(text).toContain('最新一问')
  })

  it('对话不足三轮：不产生摘要（compressed=false）', async () => {
    const { convId } = seedConversation(2)
    const res = await compactConversation({ conversationId: convId, providerId, model: MODEL })
    expect(res).toMatchObject({ ok: true, compressed: false, covered: 0 })
    expect(conversationRepo.get(convId)!.contextSummary).toBeNull()
  })

  it('取消压缩：摘要清掉，完整历史重新进上下文', async () => {
    const { convId, assistantId } = seedConversation(4)
    await compactConversation({ conversationId: convId, providerId, model: MODEL })
    expect(uncompactConversation(convId)).toEqual({ ok: true })
    const conv = conversationRepo.get(convId)!
    expect(conv.contextSummary).toBeNull()
    expect(conv.contextSummaryCoveredIds).toBeNull()

    await runEngine(convId, assistantId)
    const text = flatText(mainBody())
    expect(text).toContain('老问01')
    expect(text).toContain('老答01')
    expect(text).not.toContain('## 对话摘要（手动压缩）')
  })
})

describe('④ P0-3 缓存布局：日期时间移出稳定 system 前缀', () => {
  it('稳定 system 不含具体日期时间，动态 system 块带当前日期时间', async () => {
    const { convId, assistantId } = seedConversation(
      1,
      '你是测试助手。\n当前日期：{{date}}（{{weekday}}）\n当前时间：{{time}}'
    )
    await runEngine(convId, assistantId)
    const systems = mainBody()
      .filter((m) => m.role === 'system')
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
    expect(systems.length).toBeGreaterThanOrEqual(2)
    expect(systems[0]).not.toMatch(/\d{4}-\d{2}-\d{2}/)
    expect(systems[0]).not.toMatch(/\d{2}:\d{2}/)
    const dynamic = systems.slice(1).join('\n')
    expect(dynamic).toMatch(/当前日期：\d{4}-\d{2}-\d{2}（周[日一二三四五六]）/)
    expect(dynamic).toMatch(/当前时间：\d{2}:\d{2}/)
  })
})

describe('⑤ 上下文快照：随最终回答落库', () => {
  it('引擎跑完后最终 assistant 消息带 contextSnapshot（构成合计>0、窗口口径、裁剪事实）', async () => {
    const { convId, assistantId } = seedConversation(2)
    await runEngine(convId, assistantId)
    const withSnapshot = messageRepo
      .listByConversation(convId)
      .filter((m) => m.role === 'assistant' && m.contextSnapshot)
    expect(withSnapshot).toHaveLength(1)
    const snap = withSnapshot[0]!.contextSnapshot!
    expect(snap.composition.total).toBeGreaterThan(0)
    expect(snap.composition.system).toBeGreaterThan(0)
    expect(snap.composition.history).toBeGreaterThan(0)
    expect(snap.composition.total).toBe(
      snap.composition.system +
        snap.composition.tools +
        snap.composition.history +
        snap.composition.summary +
        snap.composition.knowledge +
        snap.composition.attachments +
        snap.composition.toolResults
    )
    // 测试 SSE 端点没有回报 usage ⇒ 缓存状态是未知（null），不是「未命中」
    expect(snap.cache.hit).toBeNull()
    expect(snap.windowSource).toBe('declared')
    expect(snap.windowTokens).toBeGreaterThan(0)
    expect(snap.trim.windowDroppedMessages).toBe(0)
    expect(snap.trim.trimmed).toBe(false)
  })
})

describe('⑥ 手动清除旧工具结果', () => {
  it('保留最近 N 条原文，更早的替换为占位落库，幂等且保留调用元数据', () => {
    const { convId } = seedConversation(1)
    const ids: string[] = []
    for (let i = 1; i <= 5; i++) {
      ids.push(
        messageRepo.insert({
          conversationId: convId,
          role: 'tool',
          content: JSON.stringify({
            toolCallId: `call-${i}`,
            name: `tool_${i}`,
            arguments: JSON.stringify({ i }),
            content: `结果正文-${i}`
          })
        }).id
      )
    }
    const first = clearOldToolResultsInConversation(convId, 2)
    expect(first).toEqual({ ok: true, cleared: 3, total: 5 })

    const after = new Map(messageRepo.listByConversation(convId).map((m) => [m.id, m]))
    for (let i = 0; i < 3; i++) {
      const tr = JSON.parse(after.get(ids[i]!)!.content)
      expect(tr.toolCallId).toBe(`call-${i + 1}`)
      expect(tr.name).toBe(`tool_${i + 1}`)
      expect(tr.arguments).toBe(JSON.stringify({ i: i + 1 }))
      expect(tr.content.startsWith('[旧工具结果已清理')).toBe(true)
      expect(tr.content).not.toContain(`结果正文-${i + 1}`)
    }
    for (let i = 3; i < 5; i++) {
      const tr = JSON.parse(after.get(ids[i]!)!.content)
      expect(tr.content).toBe(`结果正文-${i + 1}`)
    }

    // 再次调用：已清理的不重复计数
    expect(clearOldToolResultsInConversation(convId, 2)).toEqual({ ok: true, cleared: 0, total: 5 })
  })
})

describe('③ 清空对话', () => {
  it('删光本会话消息并清掉摘要，其他会话不受影响', async () => {
    const a = seedConversation(3)
    const b = seedConversation(2)
    await compactConversation({ conversationId: a.convId, providerId, model: MODEL })
    expect(conversationRepo.get(a.convId)!.contextSummary).toBeTruthy()

    const cleared = clearConversationMessages(a.convId)
    expect(cleared).toEqual({ ok: true, deleted: 6 })
    expect(messageRepo.listByConversation(a.convId)).toEqual([])
    expect(conversationRepo.get(a.convId)!.contextSummary).toBeNull()
    expect(conversationRepo.get(a.convId)!.contextSummaryCoveredIds).toBeNull()
    expect(conversationRepo.get(a.convId)).toBeTruthy()
    expect(messageRepo.listByConversation(b.convId)).toHaveLength(4)
  })
})
