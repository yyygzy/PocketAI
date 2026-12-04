// verify-checklist B29 残余尾巴（2026-12-04）：删助手后「星标/备注/草稿原样」此前只有
// "写语句集合恰好三条" 的间接推断，没有一条用例真去读这些字段。这里用真库 + 真 repo：
// 建助手下的会话，写消息星标、会话备注、未发送草稿，调 assistantRepo.delete，再逐项读回。
// 「用量视图落到自由会话」已由 tests/usage-service.test.ts:656 覆盖（哨兵行金额对平），不重复。
// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'node:fs'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-assistant-delete-fields'
  return { dir, data: dir + sep + 'data', db: dir + sep + 'data' + sep + 'app.db' }
})

vi.mock('../src/main/portable', () => ({ DATA_DIR: P.data, DB_PATH: P.db }))
vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => P.dir, getPath: () => P.dir }
}))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

import { dbService } from '../src/main/db/database'
import { assistantRepo } from '../src/main/db/repositories/assistant.repo'
import { conversationRepo } from '../src/main/db/repositories/conversation.repo'
import { messageRepo } from '../src/main/db/repositories/message.repo'

const AID = 'a-delete-fields'
const CID = 'c-delete-fields'
const MID = 'm-delete-fields'

beforeAll(() => {
  fs.rmSync(P.dir, { recursive: true, force: true })
  fs.mkdirSync(P.data, { recursive: true })
  dbService.open()
  dbService.runMigrations()
  const h = dbService.getHandle()
  h.prepare(
    `INSERT INTO assistants (id, name, is_builtin, created_at)
     VALUES (?, ?, 0, ?)`
  ).run(AID, '待删助手', 1)
  h.prepare(
    `INSERT INTO conversations (id, title, assistant_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(CID, '原会话', AID, 1, 1)
  h.prepare(
    `INSERT INTO messages (id, conversation_id, role, content, status, created_at)
     VALUES (?, ?, 'user', ?, 'done', ?)`
  ).run(MID, CID, '重要的一条', 1)
})

afterAll(() => {
  try { dbService.close() } catch { /* 关不掉不掩盖结论 */ }
  try { fs.rmSync(P.dir, { recursive: true, force: true }) } catch { /* 临时目录 */ }
})

describe('B29 — 删助手只解绑，会话的星标/备注/草稿原样', () => {
  it('删之前先写入三项，读回确认测试前置成立', () => {
    messageRepo.setStarred(MID, true)
    conversationRepo.setNote(CID, '这条要留着')
    conversationRepo.setDraft(CID, '未发送草稿')
    expect((dbService.getHandle()
      .prepare('SELECT starred FROM messages WHERE id=?').get(MID) as any).starred).toBe(1)
    expect(conversationRepo.get(CID)?.note).toBe('这条要留着')
    expect(conversationRepo.getDraft(CID)).toBe('未发送草稿')
  })

  it('删助手后：星标、备注、草稿逐项原样，会话标题/正文也在，且已回自由会话', () => {
    assistantRepo.delete(AID)
    const h = dbService.getHandle()
    expect((h.prepare('SELECT starred FROM messages WHERE id=?').get(MID) as any).starred).toBe(1)
    expect(conversationRepo.get(CID)?.note).toBe('这条要留着')
    expect(conversationRepo.getDraft(CID)).toBe('未发送草稿')
    const row = h.prepare('SELECT title, assistant_id FROM conversations WHERE id=?').get(CID) as any
    expect(row.title).toBe('原会话')
    expect(row.assistant_id).toBeNull()
    expect((h.prepare('SELECT content FROM messages WHERE id=?').get(MID) as any).content).toBe('重要的一条')
  })
})
