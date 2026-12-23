// @vitest-environment node
// 会话/消息链路加固（V4-Iter-531）真库回归：
//  ① 搜索 LIKE 兜底正确转义 % / _ / \（搜「50%」不能再变成搜「50\%」）；
//  ② 删消息 / 批量删 / 截断若命中压缩摘要覆盖范围 → 摘要失效清理；
//  ③ 删会话（含子会话）级联清理子会话消息的附件 KB 文档；
//  ④ 会话不存在时 SET_SELECTED_MODEL 不静默成功；导入 streaming 状态归一为 done；
//  ⑤ chat-service：会话不存在 / 消息不归属当前会话被拒；resend 预算闸拦下时不改写用户消息正文；
//  ⑥ setup 阶段抛错时占位消息收尾成 error/aborted，不再永远显示生成中；
//  ⑦ 手动压缩在 LLM 摘要期间消息被清空 → 放弃写入摘要。
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-chat-session-531'
  return { dir, db: dir + sep + 'app.db', data: dir + sep + 'data' }
})

const H = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => {
      H.handlers.set(ch, fn)
    },
    on: () => {}
  },
  BrowserWindow: class {
    static getAllWindows() {
      return []
    }
    static fromWebContents() {
      return undefined
    }
  },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showSaveDialog: async () => ({ canceled: true }),
    showErrorBox: () => {}
  },
  nativeImage: { createFromPath: () => ({}), createFromDataURL: () => ({}) },
  app: { isPackaged: false, getPath: () => P.data, getAppPath: () => P.data, quit: () => {} },
  shell: { openPath: async () => '' }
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

vi.mock('../src/main/keep-awake', () => ({
  acquireKeepAwake: () => {},
  releaseKeepAwake: () => {}
}))

import { dbService } from '../src/main/db/database'
import { providerRepo } from '../src/main/db/repositories/provider.repo'
import { conversationRepo } from '../src/main/db/repositories/conversation.repo'
import { messageRepo } from '../src/main/db/repositories/message.repo'
import { kbRepo } from '../src/main/db/repositories/kb.repo'
import { kbDocRepo } from '../src/main/db/repositories/kb-doc.repo'
import { appConfigRepo } from '../src/main/db/repositories/app-config.repo'
import { usageService } from '../src/main/usage/usage-service'
import { chatService } from '../src/main/chat/chat-service'
import { compactConversation } from '../src/main/chat/conversation-compaction'
import { registerMessageHandlers } from '../src/main/ipc/handlers/messages'
import { registerConversationHandlers } from '../src/main/ipc/handlers/conversations'
import { IPC } from '../src/shared/types'

const MODEL = 'session-531-model'
let server: http.Server
let providerId = ''

// 压缩摘要端点：holdNext=true 时先扣住响应，等测试在摘要进行中改库后再放行
let holdNext = false
let heldRes: http.ServerResponse | null = null
let heldBody = ''

function writeSummarySse(res: http.ServerResponse, text: string): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] }) + '\n\n')
  res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n')
  res.write('data: [DONE]\n\n')
  res.end()
}

async function call<T = unknown>(channel: string, ...args: unknown[]): Promise<T> {
  const fn = H.handlers.get(channel)
  expect(fn, `通道 ${channel} 未注册`).toBeTruthy()
  return (await fn!({}, ...args)) as T
}

function insertConv(title = '测试会话', extra: { parentConversationId?: string } = {}): string {
  return conversationRepo.create({ title, titleDefault: false, ...extra }).id
}

function seedTurns(convId: string, turns: number): string[] {
  const ids: string[] = []
  for (let i = 1; i <= turns; i++) {
    const mark = String(i).padStart(2, '0')
    ids.push(messageRepo.insert({ conversationId: convId, role: 'user', content: `老问${mark}` }).id)
    ids.push(messageRepo.insert({ conversationId: convId, role: 'assistant', content: `老答${mark}` }).id)
  }
  return ids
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
      heldBody = Buffer.concat(chunks).toString('utf-8')
      if (holdNext) {
        holdNext = false
        heldRes = res
        return
      }
      writeSummarySse(res, '压缩摘要正文')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  providerId = providerRepo.save({
    id: '',
    type: 'openai-compatible',
    name: '会话加固探针',
    baseUrl,
    apiKeys: [],
    models: [MODEL],
    enabled: true,
    createdAt: Date.now()
  }).id

  registerMessageHandlers()
  registerConversationHandlers()
})

afterAll(async () => {
  if (heldRes) {
    try {
      writeSummarySse(heldRes, '迟到的摘要')
    } catch {
      /* 已关则忽略 */
    }
  }
  await new Promise<void>((r) => server.close(() => r()))
  try {
    dbService.close()
  } catch {
    /* 已关则忽略 */
  }
  fs.rmSync(P.dir, { recursive: true, force: true })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('消息检索 LIKE 兜底转义', () => {
  let convId = ''
  let idPercent = ''
  let idPlain = ''
  let idUnderscore = ''
  let idPlainX = ''
  let idBackslash = ''
  let idNoBackslash = ''

  beforeAll(() => {
    convId = insertConv('搜索转义')
    idPercent = messageRepo.insert({ conversationId: convId, role: 'user', content: '全场折扣 50% 起' }).id
    idPlain = messageRepo.insert({ conversationId: convId, role: 'user', content: '全场折扣 50X 起' }).id
    idUnderscore = messageRepo.insert({ conversationId: convId, role: 'user', content: '文件 a_b.txt' }).id
    idPlainX = messageRepo.insert({ conversationId: convId, role: 'user', content: '文件 axb.txt' }).id
    idBackslash = messageRepo.insert({ conversationId: convId, role: 'user', content: '路径 C:\\tmp\\file' }).id
    idNoBackslash = messageRepo.insert({ conversationId: convId, role: 'user', content: '路径 C:tmp file' }).id
  })

  it('短查询 0% 只命中含字面 % 的消息，不把 % 当通配符', async () => {
    const rows = await call<Array<{ messageId: string }>>(IPC.MESSAGE_SEARCH, '0%')
    const ids = rows.map((r) => r.messageId)
    expect(ids).toContain(idPercent)
    expect(ids).not.toContain(idPlain)
  })

  it('短查询 a_ 只命中含字面 _ 的消息，不把 _ 当单字符通配', async () => {
    const rows = await call<Array<{ messageId: string }>>(IPC.MESSAGE_SEARCH, 'a_')
    const ids = rows.map((r) => r.messageId)
    expect(ids).toContain(idUnderscore)
    expect(ids).not.toContain(idPlainX)
  })

  it('短查询 \\t 按字面反斜杠匹配，反斜杠自身被正确转义', async () => {
    const rows = await call<Array<{ messageId: string }>>(IPC.MESSAGE_SEARCH, '\\t')
    const ids = rows.map((r) => r.messageId)
    expect(ids).toContain(idBackslash)
    expect(ids).not.toContain(idNoBackslash)
  })
})

describe('删消息 / 截断清理失效的压缩摘要', () => {
  it('删掉不在覆盖范围内的消息保留摘要；删掉覆盖范围内的消息清掉摘要', async () => {
    const convId = insertConv('摘要清理-单删')
    const ids = seedTurns(convId, 2)
    const covered = [ids[0]!, ids[1]!]
    conversationRepo.setContextSummary(convId, '早前摘要', covered)

    await call(IPC.MESSAGE_DELETE, ids[3]!)
    expect(conversationRepo.get(convId)?.contextSummary).toBe('早前摘要')

    await call(IPC.MESSAGE_DELETE, ids[0]!)
    const after = conversationRepo.get(convId)
    expect(after?.contextSummary ?? null).toBeNull()
    expect(after?.contextSummaryCoveredIds ?? []).toEqual([])
  })

  it('批量删命中覆盖范围同样清摘要', async () => {
    const convId = insertConv('摘要清理-批删')
    const ids = seedTurns(convId, 2)
    conversationRepo.setContextSummary(convId, '批删前摘要', [ids[0]!, ids[1]!])
    await call(IPC.MESSAGE_DELETE_BATCH, [ids[1]!, ids[1]!])
    expect(conversationRepo.get(convId)?.contextSummary ?? null).toBeNull()
  })

  it('截断起点不在覆盖范围内保留摘要；起点落在覆盖范围内清摘要', async () => {
    const convKeep = insertConv('摘要清理-截断保留')
    const keepIds = seedTurns(convKeep, 2)
    conversationRepo.setContextSummary(convKeep, '保留摘要', [keepIds[0]!, keepIds[1]!])
    await call(IPC.MESSAGE_TRUNCATE_FROM, keepIds[3]!)
    expect(conversationRepo.get(convKeep)?.contextSummary).toBe('保留摘要')

    const convClear = insertConv('摘要清理-截断清理')
    const clearIds = seedTurns(convClear, 2)
    conversationRepo.setContextSummary(convClear, '待清摘要', [clearIds[0]!, clearIds[1]!])
    await call(IPC.MESSAGE_TRUNCATE_FROM, clearIds[1]!)
    expect(conversationRepo.get(convClear)?.contextSummary ?? null).toBeNull()
  })
})

describe('会话管理加固', () => {
  it('删父会话级联清理子会话消息的附件 KB 文档', async () => {
    const parentId = insertConv('父会话')
    const childId = insertConv('子会话', { parentConversationId: parentId })
    const childMsg = messageRepo.insert({ conversationId: childId, role: 'user', content: '子会话附件' })
    const kb = kbRepo.save({ name: '附件测试库' })
    const source = `msg_${childMsg.id}`
    kbDocRepo.insert({ kbId: kb.id, source, sourceType: 'txt', title: 'a.txt' })
    expect(kbDocRepo.listIdsBySource(source).length).toBe(1)

    const res = await call<{ ok: boolean }>(IPC.CONVERSATION_DELETE, parentId)
    expect(res.ok).toBe(true)
    expect(conversationRepo.get(childId)).toBeNull()
    expect(kbDocRepo.listIdsBySource(source).length).toBe(0)
  })

  it('会话不存在时 SET_SELECTED_MODEL 返回失败而非静默成功', async () => {
    const res = await call<{ ok: boolean }>(IPC.CONVERSATION_SET_SELECTED_MODEL, 'no-such-conv', 'p:m')
    expect(res.ok).toBe(false)
  })

  it('导入流式中的消息状态归一为 done', async () => {
    const payload = {
      version: 1,
      exportedAt: Date.now(),
      conversation: {
        id: 'exported-conv',
        assistantId: null,
        title: '导出会话',
        modelLabel: null,
        status: 'idle',
        createdAt: Date.now(),
        updatedAt: Date.now()
      },
      messages: [
        {
          id: 'old-m1',
          conversationId: 'exported-conv',
          role: 'assistant',
          content: '半截回复',
          status: 'streaming',
          createdAt: Date.now()
        }
      ]
    }
    const res = await call<{ ok: boolean; conversationId?: string }>(IPC.CONVERSATION_IMPORT, payload)
    expect(res.ok).toBe(true)
    const imported = messageRepo.listByConversation(res.conversationId!)
    expect(imported.length).toBe(1)
    expect(imported[0]!.status).toBe('done')
  })
})

describe('chat-service 归属与闸门', () => {
  it('send 到不存在的会话抛 CHAT_CONV_NOT_FOUND', async () => {
    await expect(
      chatService.send(
        {
          requestId: 'req-531-noconv',
          conversationId: 'no-such-conv',
          assistantId: null,
          content: '你好',
          targets: [{ providerId, model: MODEL }]
        } as never,
        () => {}
      )
    ).rejects.toThrow(/CHAT_CONV_NOT_FOUND/)
  })

  it('regenerate 跨会话消息被拒，且不落占位', async () => {
    const convA = insertConv('regen-A')
    const u1 = messageRepo.insert({ conversationId: convA, role: 'user', content: '问题' })
    const a1 = messageRepo.insert({ conversationId: convA, role: 'assistant', content: '回答', parentId: u1.id })
    const convB = insertConv('regen-B')
    await expect(
      chatService.regenerate(
        {
          requestId: 'req-531-regen',
          conversationId: convB,
          messageId: a1.id,
          assistantId: null,
          targets: [{ providerId, model: MODEL }]
        } as never,
        () => {}
      )
    ).rejects.toThrow(/CHAT_MSG_NOT_ASSISTANT/)
    expect(messageRepo.listByConversation(convB).length).toBe(0)
  })

  it('resend 跨会话消息被拒，且不改写别的会话的用户消息', async () => {
    const convA = insertConv('resend-A')
    const u1 = messageRepo.insert({ conversationId: convA, role: 'user', content: '原始内容' })
    const convB = insertConv('resend-B')
    await expect(
      chatService.resend(
        {
          requestId: 'req-531-resend-cross',
          conversationId: convB,
          messageId: u1.id,
          content: '篡改内容',
          assistantId: null,
          targets: [{ providerId, model: MODEL }]
        } as never,
        () => {}
      )
    ).rejects.toThrow(/CHAT_MSG_NOT_USER/)
    expect(messageRepo.getById(u1.id)?.content).toBe('原始内容')
  })

  it('resend 被预算闸拦下时用户消息正文保持原样', async () => {
    const convId = insertConv('resend-budget')
    const u1 = messageRepo.insert({ conversationId: convId, role: 'user', content: '原始内容' })
    vi.spyOn(appConfigRepo, 'isUsageBudgetHardBlockEnabled').mockReturnValue(true)
    vi.spyOn(usageService, 'checkBudgetExceeded').mockReturnValue({
      scope: 'daily',
      limit: 1,
      spent: 2
    } as never)

    await expect(
      chatService.resend(
        {
          requestId: 'req-531-resend-budget',
          conversationId: convId,
          messageId: u1.id,
          content: '预算拦下前的新内容',
          assistantId: null,
          targets: [{ providerId, model: MODEL }]
        } as never,
        () => {}
      )
    ).rejects.toThrow(/BUDGET_EXCEEDED/)
    expect(messageRepo.getById(u1.id)?.content).toBe('原始内容')
  })

  it('setup 阶段抛错：占位消息收尾为 error，不再停留在 streaming', async () => {
    const convId = insertConv('setup-fail')
    const orig = messageRepo.listByConversation.bind(messageRepo)
    let calls = 0
    vi.spyOn(messageRepo, 'listByConversation').mockImplementation(((...args: Parameters<typeof messageRepo.listByConversation>) => {
      calls++
      if (calls === 2) throw new Error('注入：历史读取失败')
      return orig(...args)
    }) as typeof messageRepo.listByConversation)

    await expect(
      chatService.send(
        {
          requestId: 'req-531-setup-fail',
          conversationId: convId,
          assistantId: null,
          content: '你好',
          targets: [{ providerId, model: MODEL }]
        } as never,
        () => {}
      )
    ).rejects.toThrow(/注入：历史读取失败/)

    const msgs = orig(convId)
    const placeholder = msgs.find((m) => m.role === 'assistant')
    expect(placeholder).toBeTruthy()
    expect(placeholder!.status).toBe('error')
    expect(placeholder!.content).toContain('请求失败')
  })

  it('setup 阶段已被用户中止：占位收尾为 aborted 而非 error', async () => {
    const convId = insertConv('setup-abort')
    const orig = messageRepo.listByConversation.bind(messageRepo)
    let calls = 0
    vi.spyOn(messageRepo, 'listByConversation').mockImplementation(((...args: Parameters<typeof messageRepo.listByConversation>) => {
      calls++
      if (calls === 2) throw new Error('注入：中止时历史读取失败')
      return orig(...args)
    }) as typeof messageRepo.listByConversation)

    chatService.abort('req-531-setup-abort')
    await expect(
      chatService.send(
        {
          requestId: 'req-531-setup-abort',
          conversationId: convId,
          assistantId: null,
          content: '你好',
          targets: [{ providerId, model: MODEL }]
        } as never,
        () => {}
      )
    ).rejects.toThrow()

    const msgs = orig(convId)
    const placeholder = msgs.find((m) => m.role === 'assistant')
    expect(placeholder).toBeTruthy()
    expect(placeholder!.status).toBe('aborted')
  })
})

describe('手动压缩落库前复核', () => {
  it('LLM 摘要期间消息被清空：放弃写入摘要并返回 compressed:false', async () => {
    const convId = insertConv('压缩竞态')
    const ids = seedTurns(convId, 10)

    holdNext = true
    const p = compactConversation({ conversationId: convId, providerId, model: MODEL })
    // 等摘要请求打到端点并被扣住
    for (let i = 0; i < 80 && !heldRes; i++) await new Promise((r) => setTimeout(r, 25))
    expect(heldRes, '摘要请求未到达端点').toBeTruthy()

    // 摘要进行中清空消息（等价于用户在等待期间清空/删掉被覆盖消息）
    messageRepo.deleteBatch(ids)
    const res = heldRes!
    heldRes = null
    writeSummarySse(res, '迟到的摘要')
    expect(heldBody.length).toBeGreaterThan(0)

    const result = await p
    expect(result.ok).toBe(true)
    expect(result.compressed).toBe(false)
    expect(conversationRepo.get(convId)?.contextSummary ?? null).toBeNull()
  })
})
