// V4-Iter-570 加固回归：三处仓库 LIMIT 入参对 NaN/非有限数兜底，不再把 NaN 绑进 SQL 抛 datatype mismatch。
// 使用真实 better-sqlite3 内存库：若去掉兜底，NaN 绑定成 NULL 会直接抛
// `SQLite3 can only bind numbers, strings, bigints, buffers, and null` / `datatype mismatch`。
import { describe, it, expect, vi, beforeAll } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'

const realDb = new Database(':memory:')

vi.mock('../src/main/db/database', () => ({
  dbService: {
    getHandle: () => realDb
  }
}))

import { messageRepo } from '../src/main/db/repositories/message.repo'
import { agentTraceRepo } from '../src/main/db/repositories/agent-trace.repo'
import { kbAskSessionRepo } from '../src/main/db/repositories/kb-ask-session.repo'

beforeAll(() => {
  realDb.exec(`
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, conversation_id TEXT, role TEXT, content TEXT, status TEXT,
      created_at INTEGER, usage TEXT, attachments TEXT, sources TEXT, retrieval TEXT,
      context_snapshot TEXT, tool_calls TEXT, provider TEXT, model TEXT, parent_id TEXT,
      batch_id TEXT, reply_to_id TEXT, starred INTEGER, pinned INTEGER, pin_order INTEGER
    );
    CREATE TABLE agent_traces (
      id TEXT PRIMARY KEY, request_id TEXT, conversation_id TEXT, created_at INTEGER,
      duration_ms INTEGER, token_usage INTEGER, status TEXT, message_id TEXT,
      parent_request_id TEXT, change_set TEXT
    );
    CREATE TABLE knowledge_bases (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE kb_ask_sessions (
      id TEXT PRIMARY KEY, kb_id TEXT, title TEXT, messages_json TEXT,
      provider_id TEXT, model TEXT, created_at INTEGER, updated_at INTEGER
    );
    INSERT INTO messages (id, conversation_id, role, content, status, created_at)
    VALUES ('m1', 'c1', 'user', 'hi', 'done', 100), ('m2', 'c1', 'assistant', 'hello', 'done', 200);
    INSERT INTO agent_traces (id, request_id, conversation_id, created_at, duration_ms, token_usage, status)
    VALUES ('t1', 'r1', 'c1', 100, 10, 5, 'done');
    INSERT INTO knowledge_bases (id, name) VALUES ('kb1', '知识库一');
    INSERT INTO kb_ask_sessions (id, kb_id, title, messages_json, provider_id, model, created_at, updated_at)
    VALUES ('s1', 'kb1', 'RAG 是什么', '[]', 'p1', 'gpt-test', 100, 200);
  `)
})

describe('messageRepo.listByConversation limit 非有限数兜底', () => {
  it('limit=NaN / Infinity 回落 200 且正常返回最近消息（ASC 契约不变）', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const rows = messageRepo.listByConversation('c1', { limit: bad })
      expect(rows.map((r) => r.id)).toEqual(['m1', 'm2'])
    }
  })

  it('有限值夹逼保持原口径：2.9→2、0→1、9999→1000', () => {
    expect(messageRepo.listByConversation('c1', { limit: 2.9 }).map((r) => r.id)).toEqual(['m1', 'm2'])
    expect(messageRepo.listByConversation('c1', { limit: 0 }).map((r) => r.id)).toEqual(['m2'])
    expect(messageRepo.listByConversation('c1', { limit: 9999 }).map((r) => r.id)).toEqual(['m1', 'm2'])
  })

  it('beforeTs 分支同样对 NaN 兜底', () => {
    expect(messageRepo.listByConversation('c1', { limit: Number.NaN, beforeTs: 200 }).map((r) => r.id)).toEqual(['m1'])
  })
})

describe('agentTraceRepo.listRuns limit 非有限数兜底', () => {
  it('limit=NaN / Infinity 回落默认 50 且正常返回 run 索引', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const runs = agentTraceRepo.listRuns('c1', bad)
      expect(runs).toHaveLength(1)
      expect(runs[0]!.requestId).toBe('r1')
      expect(runs[0]!.stepCount).toBe(1)
    }
  })

  it('有限值夹逼保持原口径：0→1、999→200', () => {
    expect(agentTraceRepo.listRuns('c1', 0)).toHaveLength(1)
    expect(agentTraceRepo.listRuns('c1', 999)).toHaveLength(1)
  })
})

describe('kbAskSessionRepo 漫游限量 clampRoamLimit', () => {
  it('listAll 与 searchAll 对 NaN/Infinity/负数/小数均不抛错且返回会话', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5, 0.5, 99999]) {
      expect(kbAskSessionRepo.listAll(bad).map((s) => s.id)).toEqual(['s1'])
      expect(kbAskSessionRepo.searchAll('RAG', bad).map((s) => s.id)).toEqual(['s1'])
    }
  })

  it('有限整数保持原口径：1 正常返回，空关键词 searchAll 也走夹逼', () => {
    expect(kbAskSessionRepo.listAll(1)).toHaveLength(1)
    expect(kbAskSessionRepo.searchAll('', Number.NaN)).toHaveLength(1)
  })
})
