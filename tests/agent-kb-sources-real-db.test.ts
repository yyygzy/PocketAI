// Agent 的引用来源必须带 kbId/seq —— 真库 + 真引擎 + 真端点，只把检索打桩（V4-Iter-123 A2）
//
// 为什么要真引擎而不是只测那个映射函数：
// 缺陷恰恰不在映射本身，而在「Agent 那条路自己内联写了一份 map，漏了 kbId/seq」。
// 渲染层的跳转条件是 `s.kbId && s.seq !== undefined`（MessageBubble.tsx:358），
// 少任一个就压根不出现「跳转到原文」——所以只有把落库后的 message.sources 钉住才算守住了这件事。
// 两条路分别钉：① 首轮 {{knowledge}} 自动注入；② kb_search 工具命中后经 mergeSources 并入（SEC-29）。
//
// 检索用桩（真库要 embedding provider，代价与本轮命题无关），其余全真：
// SQLite 真开、消息真落库、引擎真跑 ReAct 循环、端点是本地 127.0.0.1 的真 SSE 服务。
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-kb-sources-e2e'
  return { dir, db: dir + sep + 'app.db', ext: dir + sep + 'ext' }
})

vi.mock('../src/main/portable', () => ({
  DATA_DIR: P.dir,
  DB_PATH: P.db,
  MCP_EXTENSIONS_DIR: P.ext,
  isPortable: () => false,
  portableDataDir: () => P.dir
}))

vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

/** 检索桩：每次 retrieve 依序吐出队列里的一批 chunk（首轮注入一次、每次 kb_search 一次） */
const R = vi.hoisted(() => ({
  queue: [] as unknown[][],
  calls: [] as string[][],
  throwOnRetrieve: false,
  /** 模拟字符预算：只注入前 N 条（null = 不截断） */
  budgetKeep: null as number | null
}))

vi.mock('../src/main/knowledge/rag', () => ({
  ragService: {
    retrieve: async (kbIds: string[]) => {
      R.calls.push(kbIds)
      // 整次检索失败（真库里常见：embedding 服务商被删/停用）——Agent 不许因此中断
      if (R.throwOnRetrieve) throw new Error('embedding 服务商不存在')
      return { query: 'q', chunks: R.queue.shift() ?? [] }
    },
    buildContext: (chunks: unknown[]) => (chunks.length > 0 ? `[知识上下文 ${chunks.length} 段]` : ''),
    buildContextWithinBudget: (chunks: unknown[]) => {
      const keep = R.budgetKeep === null ? chunks.length : Math.min(R.budgetKeep, chunks.length)
      const injected = chunks.slice(0, keep)
      return {
        text: injected.length > 0 ? `[知识上下文 ${injected.length} 段]` : '',
        chunks: injected,
        truncated: keep < chunks.length
      }
    }
  }
}))

import { dbService } from '../src/main/db/database'
import { providerRepo } from '../src/main/db/repositories/provider.repo'
import { assistantRepo } from '../src/main/db/repositories/assistant.repo'
import { conversationRepo } from '../src/main/db/repositories/conversation.repo'
import { messageRepo } from '../src/main/db/repositories/message.repo'
import { agentEngine } from '../src/main/agent/engine'
import { clearPerfEvents, getRecentPerf } from '../src/main/steward/perf-probe'
import { IPC, type AgentDoneEvent, type MessageSource } from '../src/shared/types'

const MODEL = 'fake-kb-model'

let bodies: Record<string, unknown>[] = []
let server: http.Server
let baseUrl = ''

/** 端点模式：'answer' 直接给终答；'callKbSearch' 先要一次 kb_search 再答 */
let endpointMode: 'answer' | 'callKbSearch' = 'answer'

function sseText(res: http.ServerResponse, text: string): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

/** 原生 function calling：要求模型调一次 kb_search（分两段 delta 发，与真实端点一致） */
function sseKbSearchCall(res: http.ServerResponse): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const part = (d: unknown) => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: d }] }) + '\n\n'
  res.write(part({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'kb_search', arguments: '' } }] }))
  res.write(part({ tool_calls: [{ index: 0, function: { arguments: '{"query":"退款政策"}' } }] }))
  res.write(part({ finish_reason: 'tool_calls' }))
  res.write('data: [DONE]\n\n')
  res.end()
}

function chunk(id: string, kbId: string, seq: number): unknown {
  return {
    chunkId: id,
    docId: `doc-${id}`,
    kbId,
    seq,
    docTitle: `手册 ${id}`,
    content: `片段 ${id} 正文`,
    score: 0.5
  }
}

let assistantId = ''
let conversationId = ''

beforeAll(async () => {
  fs.rmSync(P.dir, { recursive: true, force: true })
  fs.mkdirSync(P.dir, { recursive: true })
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
      const msgs = (body.messages ?? []) as { role: string; content: unknown }[]
      const last = msgs[msgs.length - 1]
      const lastText = typeof last?.content === 'string' ? (last.content as string) : JSON.stringify(last?.content ?? '')
      // 工具结果回来后一律给终答（原生模式结果消息 role 是 'tool'）
      if (last?.role === 'tool' || lastText.includes('[工具结果]')) {
        sseText(res, '根据资料，7 天内可退款。')
        return
      }
      if (endpointMode === 'callKbSearch') {
        sseKbSearchCall(res)
        return
      }
      sseText(res, '根据资料，7 天内可退款。')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`

  const prov = providerRepo.save({
    id: '',
    type: 'openai-compatible',
    name: '引用来源探针',
    baseUrl,
    apiKeys: [],
    models: [MODEL],
    enabled: true,
    createdAt: Date.now()
  })
  providerRepo.updateModels(prov.id, [MODEL])
  // 模板含 {{knowledge}} 才会触发首轮检索；'*' 放行内置工具（kb_search 是内置）
  const asst = assistantRepo.save({
    name: 'kb 引用助手',
    toolPermissions: ['*'],
    systemPrompt: '你是助手。参考资料：{{knowledge}}',
    knowledgeBaseIds: ['kb-alpha', 'kb-beta'],
    skillIds: []
  })
  assistantId = asst.id
  ;(globalThis as { __providerId?: string }).__providerId = prov.id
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

const providerId = () => (globalThis as { __providerId?: string }).__providerId!

async function run(
  content: string,
  opts: { kbRefs?: string[]; assistantId?: string } = {}
): Promise<AgentDoneEvent | null> {
  bodies = []
  conversationId = conversationRepo.create({
    assistantId: opts.assistantId ?? assistantId,
    title: 'kb 引用',
    titleDefault: false
  }).id
  let done: AgentDoneEvent | null = null
  const emit = (channel: string, data: unknown) => {
    if (channel === IPC.AGENT_DONE_EVENT) done = data as AgentDoneEvent
    if (channel === IPC.AGENT_ERROR_EVENT) throw new Error(`Agent 运行报错: ${JSON.stringify(data)}`)
  }
  await agentEngine.run(
    {
      requestId: `req-${Date.now()}`,
      conversationId,
      assistantId: opts.assistantId ?? assistantId,
      content,
      agentMode: true,
      targets: [{ providerId: providerId(), model: MODEL }],
      ...(opts.kbRefs ? { kbRefs: opts.kbRefs } : {})
    } as never,
    emit
  )
  return done
}

/** 会话里最后一条 assistant 消息（终答）的引用来源 */
function finalSources(): MessageSource[] {
  const msgs = messageRepo.listByConversation(conversationId)
  const last = msgs.filter((m) => m.role === 'assistant').slice(-1)[0]
  return last?.sources ?? []
}

beforeEach(() => {
  R.queue = []
  R.calls = []
  R.throwOnRetrieve = false
  R.budgetKeep = null
  endpointMode = 'answer'
  clearPerfEvents()
})

describe('A2：Agent 引用来源带 kbId/seq（跳转原文的前提）', () => {
  it('首轮 {{knowledge}} 注入的命中：落库的 sources 每条都有 kbId 与 seq', async () => {
    R.queue = [[chunk('c1', 'kb-alpha', 0), chunk('c2', 'kb-beta', 7)]]
    const done = await run('退款政策是什么')
    expect(done).not.toBeNull()

    const stored = finalSources()
    expect(stored.map((s) => s.chunkId)).toEqual(['c1', 'c2'])
    // 逐字段钉住：曾经这里只有 chunkId/docId/docTitle/content 四个字段
    expect(stored[0]).toEqual({
      chunkId: 'c1',
      docId: 'doc-c1',
      docTitle: '手册 c1',
      content: '片段 c1 正文',
      kbId: 'kb-alpha',
      seq: 0,
      // §436：生产侧 chunksToSources 一直带检索分（kb-sources.ts:20），夹具 chunk() 给的是 0.5
      score: 0.5
    })
    expect(stored[1]?.kbId).toBe('kb-beta')
    expect(stored[1]?.seq).toBe(7)
    // DONE 事件（渲染层拿到的那份）同样带上，别只修落库不修上报
    expect(done!.sources?.map((s) => [s.kbId, s.seq])).toEqual([
      ['kb-alpha', 0],
      ['kb-beta', 7]
    ])
    // 检索用的是助手绑定的库
    expect(R.calls).toEqual([['kb-alpha', 'kb-beta']])
  })

  it('seq=0 不许被当成「没有 seq」丢掉（跳转条件是字段存在，不是真值）', async () => {
    R.queue = [[chunk('c0', 'kb-alpha', 0)]]
    await run('退款政策是什么')
    const stored = finalSources()
    expect(stored[0]?.seq).toBe(0)
    expect(stored[0]?.kbId).toBe('kb-alpha')
  })

  it('知识注入超字符预算：只注入预算内分块，sources 与注入分块对齐，hits 保留命中总数', async () => {
    R.budgetKeep = 1
    R.queue = [[chunk('c1', 'kb-alpha', 0), chunk('c2', 'kb-beta', 1), chunk('c3', 'kb-beta', 2)]]
    const done = await run('退款政策是什么')
    expect(done).not.toBeNull()
    // 注入的是预算内 1 条，但检索事实仍如实记录命中 3 条
    expect(done!.retrieval).toMatchObject({ searched: true, hits: 3, kbCount: 2 })
    expect(finalSources().map((s) => s.chunkId)).toEqual(['c1'])
    expect(done!.sources?.map((s) => s.chunkId)).toEqual(['c1'])
    const allMessages = bodies.flatMap((b) => ((b.messages ?? []) as Array<{ role: string; content: unknown }>))
    const injected = allMessages.some(
      (m) => m.role === 'system' && String(m.content).includes('[知识上下文 1 段]')
    )
    expect(injected).toBe(true)
  })

  it('kb_search 工具命中的片段：并入 sources 后同样带 kbId/seq（SEC-29 的跳转半边）', async () => {
    endpointMode = 'callKbSearch'
    // 队列第 1 批 = 首轮注入，第 2 批 = 模型主动 kb_search 命中的另一片段
    R.queue = [[chunk('c1', 'kb-alpha', 3)], [chunk('c9', 'kb-beta', 12)]]
    const done = await run('再查一下退款政策')
    expect(done).not.toBeNull()
    expect(done!.usedTools).toBe(true)

    const stored = finalSources()
    expect(stored.map((s) => s.chunkId)).toEqual(['c1', 'c9'])
    const hit = stored.find((s) => s.chunkId === 'c9')
    expect(hit?.kbId).toBe('kb-beta')
    expect(hit?.seq).toBe(12)
    // kb_search 的正文是给模型看的截断摘要，来源里记的应是它实际返回的内容（不是原文全量）
    expect(hit?.content).toContain('片段 c9 正文')
  })

  it('整次检索抛错 ⇒ Agent 照常跑完，但记一条 stage=retrieve 的降级（A3：不再静默空注入）', async () => {
    R.throwOnRetrieve = true
    const done = await run('退款政策是什么')
    expect(done).not.toBeNull()
    // 没注入任何资料，模型仍给出了终答（旧行为也是不阻断，只是当时什么痕迹都没有）
    expect(done!.fullContent).toContain('7 天内可退款')
    expect(finalSources()).toEqual([])
    const details = getRecentPerf()
      .filter((e) => e.label === 'kb.degrade')
      .map((e) => e.detail ?? '')
    expect(details).toHaveLength(1)
    expect(details[0]).toContain('stage=retrieve')
    expect(details[0]).toContain('Agent 侧知识库检索整次失败')
    expect(details[0]).toContain('embedding 服务商不存在')
  })
})

describe('缺口①②：kbRefs 在 Agent 模式生效 + kb_search 补记检索事实', () => {
  let asstNoKbId = ''
  let asstNoPlaceholderId = ''
  beforeAll(async () => {
    // 模板不含 {{knowledge}}：首轮注入路径天然不触发，用来隔离两条修复各自的判定
    asstNoKbId = assistantRepo.save({
      name: '无占位无库助手',
      toolPermissions: ['*'],
      systemPrompt: '你是助手。',
      knowledgeBaseIds: [],
      skillIds: []
    }).id
    asstNoPlaceholderId = assistantRepo.save({
      name: '无占位有库助手',
      toolPermissions: ['*'],
      systemPrompt: '你是助手。',
      knowledgeBaseIds: ['kb-alpha'],
      skillIds: []
    }).id
  })

  it('缺口①：kbRefs 并入助手绑定库一起去重检索', async () => {
    R.queue = [[chunk('c1', 'kb-alpha', 0)]]
    const done = await run('退款政策是什么', { kbRefs: ['kb-beta', 'kb-gamma'] })
    expect(done).not.toBeNull()
    // 一次检索，库列表 = 绑定 ∪ @引用（保序去重）
    expect(R.calls).toEqual([['kb-alpha', 'kb-beta', 'kb-gamma']])
    expect(done!.retrieval).toMatchObject({ searched: true, hits: 1, kbCount: 3 })
  })

  it('缺口①：kbRefs 触发但模板不含 {{knowledge}} → 检索结果走独立 system 消息注入', async () => {
    R.queue = [[chunk('c1', 'kb-x', 0)]]
    const done = await run('退款政策是什么', { kbRefs: ['kb-x'], assistantId: asstNoKbId })
    expect(done).not.toBeNull()
    expect(done!.retrieval).toMatchObject({ searched: true, hits: 1, kbCount: 1 })
    // 某条 system 消息带上了检索上下文（模板无占位，只能独立注入）
    const allMessages = bodies.flatMap((b) => ((b.messages ?? []) as Array<{ role: string; content: unknown }>))
    const injected = allMessages.some(
      (m) => m.role === 'system' && String(m.content).includes('[知识上下文 1 段]')
    )
    expect(injected).toBe(true)
  })

  it('缺口②：首轮未触发但 kb_search 命中 → 检索事实补记（徽标不再显示未启用）', async () => {
    endpointMode = 'callKbSearch'
    // 首轮不触发（模板无占位、无 kbRefs）⇒ 队列第 1 批就是 kb_search 的命中
    R.queue = [[chunk('c9', 'kb-beta', 12)]]
    const done = await run('再查一下退款政策', { assistantId: asstNoPlaceholderId })
    expect(done).not.toBeNull()
    expect(done!.usedTools).toBe(true)
    expect(done!.retrieval).toMatchObject({ searched: true, hits: 1, kbCount: 1, failed: false })
    // 引用来源照旧并入
    expect(finalSources().map((s) => s.chunkId)).toEqual(['c9'])
  })

  it('缺口②：kb_search 执行但 0 命中 → 记 searched=true / hits=0（徽标走「0 命中」而非「未启用」）', async () => {
    endpointMode = 'callKbSearch'
    R.queue = [[]]
    const done = await run('再查一下退款政策', { assistantId: asstNoPlaceholderId })
    expect(done).not.toBeNull()
    expect(done!.usedTools).toBe(true)
    expect(done!.retrieval).toMatchObject({ searched: true, hits: 0, kbCount: 1 })
    expect(finalSources()).toEqual([])
  })
})
