// v93：会话的「用户手选目标」与「本轮实际使用模型」分家。
// 真库验证迁移列、老会话回退与读写分离；下拉优先级用源码顺序闸门钉住。
// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'node:fs'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-conv-selected-model-493'
  return { dir, data: dir + sep + 'data', db: dir + sep + 'data' + sep + 'app.db' }
})

vi.mock('../src/main/portable', () => ({ DATA_DIR: P.data, DB_PATH: P.db }))
vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => P.dir, getPath: () => P.dir }
}))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

import { dbService, LATEST_SCHEMA_VERSION } from '../src/main/db/database'
import { conversationRepo } from '../src/main/db/repositories/conversation.repo'

function colsOf(): Array<{ name: string; notnull: number }> {
  return dbService.getHandle().prepare('PRAGMA table_info(conversations)').all() as Array<{
    name: string
    notnull: number
  }>
}

beforeAll(() => {
  fs.rmSync(P.dir, { recursive: true, force: true })
  fs.mkdirSync(P.data, { recursive: true })
  dbService.open()
  dbService.runMigrations()
})

afterAll(() => {
  try {
    dbService.close()
  } catch { /* 关不掉不掩盖结论 */ }
  try {
    fs.rmSync(P.dir, { recursive: true, force: true })
  } catch { /* scratch 残留由 CI 临时目录承担 */ }
})

describe('① 迁移 v93：列与老会话口径', () => {
  it('conversations 有可空的 selected_model_label 列', () => {
    const col = colsOf().find((c) => c.name === 'selected_model_label')
    expect(col, `现数列：${colsOf().map((c) => c.name).join(', ')}`).toBeTruthy()
    expect(col!.notnull).toBe(0) // 老会话读 null，才有「回退到 modelLabel」的明确语义
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(93)
  })

  it('迁移前的老会话读回 selectedModelLabel=null，而不是被误填成实际模型', () => {
    const db = dbService.getHandle()
    const now = Date.now()
    db.prepare(
      `INSERT INTO conversations (id, title, model, created_at, updated_at) VALUES ('legacy-493', '老会话', 'p-actual:m-3b', ?, ?)`
    ).run(now, now)
    const legacy = conversationRepo.get('legacy-493')!
    expect(legacy.modelLabel).toBe('p-actual:m-3b')
    expect(legacy.selectedModelLabel).toBeNull()
  })
})

describe('② 写入与读回（真 repo）', () => {
  it('create 可还原导入包里的手选目标，且与 modelLabel 各存各的', () => {
    const c = conversationRepo.create({
      title: '导入会话',
      modelLabel: 'p-actual:m-3b',
      selectedModelLabel: 'p-local:m-1.5b'
    })
    const got = conversationRepo.get(c.id)!
    expect(got.modelLabel).toBe('p-actual:m-3b')
    expect(got.selectedModelLabel).toBe('p-local:m-1.5b')
  })

  it('setRunState 同时写两列也不动 updated_at / 归档（选模型不改列表排序）', () => {
    const c = conversationRepo.create({ title: '写入测试' })
    const before = conversationRepo.get(c.id)!
    conversationRepo.setRunState(c.id, {
      modelLabel: 'p-actual:m-3b',
      selectedModelLabel: 'p-local:m-1.5b'
    })
    const after = conversationRepo.get(c.id)!
    expect(after.modelLabel).toBe('p-actual:m-3b')
    expect(after.selectedModelLabel).toBe('p-local:m-1.5b')
    expect(after.updatedAt).toBe(before.updatedAt)
  })

  it('setRunState 传 null 可清空手选目标，回退到实际模型', () => {
    const c = conversationRepo.create({
      title: '清空测试',
      modelLabel: 'p-actual:m-3b',
      selectedModelLabel: 'p-local:m-1.5b'
    })
    conversationRepo.setRunState(c.id, { selectedModelLabel: null })
    const got = conversationRepo.get(c.id)!
    expect(got.selectedModelLabel).toBeNull()
    expect(got.modelLabel).toBe('p-actual:m-3b')
  })
})

describe('③ 下拉恢复优先级', () => {
  it('restoreLastModel 先读 conv.selectedModelLabel，再回退 conv.modelLabel', () => {
    const src = fs.readFileSync('src/renderer/src/modules/chat/ChatModule.tsx', 'utf8')
    const start = src.indexOf('const restoreLastModel')
    expect(start, '找不到 restoreLastModel').toBeGreaterThan(-1)
    const body = src.slice(start, start + 4000)
    const selected = body.indexOf('if (conv.selectedModelLabel)')
    const actual = body.indexOf('if (conv.modelLabel)')
    expect(selected, '下拉必须优先读手选目标').toBeGreaterThan(-1)
    expect(actual).toBeGreaterThan(-1)
    expect(selected).toBeLessThan(actual)
  })

  it('handleTargetsChange 在当前会话存在时立即调 setConversationSelectedModel（选了即存）', () => {
    const src = fs.readFileSync('src/renderer/src/modules/chat/ChatModule.tsx', 'utf8')
    const start = src.indexOf('const handleTargetsChange')
    expect(start, '找不到 handleTargetsChange').toBeGreaterThan(-1)
    const body = src.slice(start, start + 900)
    expect(body).toContain('if (currentConvId)')
    expect(body, '手选必须选了即存，不许等到发送').toContain('setConversationSelectedModel(currentConvId')
  })
})

describe('④ 选了即存通道', () => {
  it('IPC handler 接受 label|null 并写入 selectedModelLabel', () => {
    const src = fs.readFileSync('src/main/ipc/handlers/conversations.ts', 'utf8')
    const start = src.indexOf('safeHandle(IPC.CONVERSATION_SET_SELECTED_MODEL')
    expect(start, '找不到手选目标 handler').toBeGreaterThan(-1)
    const body = src.slice(start, start + 420)
    expect(body).toContain('selectedModelLabel: label')
    expect(body).toContain('z.string().max(200).nullable()')
  })

  it('preload 暴露 setConversationSelectedModel 给渲染层', () => {
    const src = fs.readFileSync('src/preload/api/conversation.ts', 'utf8')
    expect(src).toContain('setConversationSelectedModel: (convId: string, label: string | null)')
    expect(src).toContain('IPC.CONVERSATION_SET_SELECTED_MODEL')
  })
})
