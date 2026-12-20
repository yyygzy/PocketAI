// message.repo 行映射测试
//
// 覆盖 src/main/db/repositories/message.repo.ts 的 rowToRecord：
// DB 行 → MessageRecord 映射（content/status null 兜底、attachments/sources JSON
// 解析与非法 JSON 降级、snake_case → camelCase 透传）。
//
// 策略：mock dbService 的 prepare() 链（捕获 SQL/参数），rowToRecord 为纯函数。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { state } = vi.hoisted(() => ({
  state: {
    lastSql: '',
    lastParams: [] as unknown[],
    rows: [] as unknown[],
    runLog: [] as Array<{ sql: string; params: unknown[] }>,
    getRow: undefined as unknown,
    countRow: undefined as unknown,
    maxRow: undefined as unknown
  }
}))

vi.mock('../src/main/db/database', () => ({
  dbService: {
    getHandle: () => ({
      prepare: (sql: string) => {
        state.lastSql = sql
        return {
          all: (...params: unknown[]) => {
            state.lastParams = params
            return state.rows
          },
          run: (...params: unknown[]) => {
            state.lastSql = sql
            state.lastParams = params
            state.runLog.push({ sql, params })
            return { changes: 1 }
          },
          get: (...params: unknown[]) => {
            state.lastSql = sql
            state.lastParams = params
            if (sql.includes('SELECT conversation_id, pinned')) return state.getRow
            if (sql.includes('COUNT(*)')) return state.countRow
            if (sql.includes('COALESCE(MAX')) return state.maxRow
            return undefined
          }
        }
      },
      transaction: (fn: () => unknown) => () => fn()
    })
  }
}))

import { rowToRecord, messageRepo, MAX_MESSAGE_CONTENT_CHARS } from '../src/main/db/repositories/message.repo'
import { MAX_PINNED_MESSAGES_PER_CONVERSATION } from '../src/shared/types'

beforeEach(() => {
  state.lastSql = ''
  state.lastParams = []
  state.rows = []
  state.runLog = []
  state.getRow = undefined
  state.countRow = undefined
  state.maxRow = undefined
})

const baseRow = {
  id: 'm1',
  conversation_id: 'c1',
  role: 'user',
  content: '你好',
  provider: null,
  model: null,
  status: 'done',
  parent_id: null,
  created_at: 100,
  tool_calls: null,
  attachments: null,
  batch_id: null,
  sources: null,
  usage: null,
  reply_to_id: null,
  starred: 0,
  pinned: 0
}

describe('rowToRecord — DB 行映射为 MessageRecord', () => {
  it('全 null 可选字段 → 默认值填充（content→""、status→done、attachments/sources→undefined）', () => {
    const rec = rowToRecord({ ...baseRow, content: null, status: null })
    expect(rec.id).toBe('m1')
    expect(rec.conversationId).toBe('c1')
    expect(rec.role).toBe('user')
    expect(rec.content).toBe('')
    expect(rec.status).toBe('done')
    expect(rec.toolCalls).toBeNull()
    expect(rec.attachments).toBeUndefined()
    expect(rec.sources).toBeUndefined()
    expect(rec.createdAt).toBe(100)
  })

  it('非空字段透传，snake_case → camelCase', () => {
    const rec = rowToRecord({
      ...baseRow,
      conversation_id: 'c2',
      provider: 'openai',
      model: 'gpt-4o',
      parent_id: 'p1',
      batch_id: 'b1',
      tool_calls: '[{"id":"tc1"}]'
    })
    expect(rec.conversationId).toBe('c2')
    expect(rec.provider).toBe('openai')
    expect(rec.model).toBe('gpt-4o')
    expect(rec.parentId).toBe('p1')
    expect(rec.batchId).toBe('b1')
    expect(rec.toolCalls).toBe('[{"id":"tc1"}]')
  })

  it('status 非 null → 原样保留（error/aborted/streaming）', () => {
    expect(rowToRecord({ ...baseRow, status: 'error' }).status).toBe('error')
    expect(rowToRecord({ ...baseRow, status: 'aborted' }).status).toBe('aborted')
    expect(rowToRecord({ ...baseRow, status: 'streaming' }).status).toBe('streaming')
  })

  it('attachments 合法 JSON → 解析为 ChatAttachment 数组', () => {
    const atts = [
      { type: 'text', name: 'a.txt', data: '内容', mimeType: 'text/plain', size: 6 },
      { type: 'image', name: 'p.png', data: 'data:image/png;base64,x', mimeType: 'image/png', size: 1 }
    ]
    const rec = rowToRecord({ ...baseRow, attachments: JSON.stringify(atts) })
    expect(rec.attachments).toHaveLength(2)
    expect(rec.attachments![0]!.name).toBe('a.txt')
    expect(rec.attachments![1]!.type).toBe('image')
  })

  it('attachments 非法 JSON → 降级为 undefined（不抛错）', () => {
    const rec = rowToRecord({ ...baseRow, attachments: '{not-json' })
    expect(rec.attachments).toBeUndefined()
  })

  it('sources 合法 JSON → 解析为来源数组', () => {
    const sources = [{ chunkId: 'ck1', docId: 'd1', docTitle: '文档', content: '片段' }]
    const rec = rowToRecord({ ...baseRow, sources: JSON.stringify(sources) })
    expect(rec.sources).toHaveLength(1)
    expect(rec.sources![0]!.docId).toBe('d1')
  })

  it('sources 非法 JSON → 降级为 undefined（不抛错）', () => {
    const rec = rowToRecord({ ...baseRow, sources: '[broken' })
    expect(rec.sources).toBeUndefined()
  })

  it('usage 合法 JSON → 解析为用量对象', () => {
    const rec = rowToRecord({ ...baseRow, usage: '{"promptTokens":10,"completionTokens":5,"totalTokens":15}' })
    expect(rec.usage?.totalTokens).toBe(15)
  })

  it('usage 非法 JSON → 降级为 undefined（不抛错）', () => {
    const rec = rowToRecord({ ...baseRow, usage: '{broken' })
    expect(rec.usage).toBeUndefined()
  })

  it('role 透传（assistant/tool 等角色字符串原样保留）', () => {
    expect(rowToRecord({ ...baseRow, role: 'assistant' }).role).toBe('assistant')
    expect(rowToRecord({ ...baseRow, role: 'tool' }).role).toBe('tool')
  })

  it('reply_to_id 映射为 replyToId（null→null，有值→原样）', () => {
    expect(rowToRecord({ ...baseRow, reply_to_id: null }).replyToId).toBeNull()
    expect(rowToRecord({ ...baseRow, reply_to_id: 'm-old' }).replyToId).toBe('m-old')
  })

  it('starred 映射为 boolean（0/缺列→false，1→true）', () => {
    expect(rowToRecord({ ...baseRow, starred: 0 }).starred).toBe(false)
    expect(rowToRecord({ ...baseRow, starred: 1 }).starred).toBe(true)
    // 旧库行缺列的 undefined 防御
    const legacy = { ...baseRow } as Record<string, unknown>
    delete legacy.starred
    expect(rowToRecord(legacy as unknown as Parameters<typeof rowToRecord>[0]).starred).toBe(false)
  })

  it('pinned 映射为 boolean（0→false，1→true，缺列→false）', () => {
    expect(rowToRecord({ ...baseRow, pinned: 0 }).pinned).toBe(false)
    expect(rowToRecord({ ...baseRow, pinned: 1 }).pinned).toBe(true)
    const legacy = { ...baseRow } as Record<string, unknown>
    delete legacy.pinned
    expect(rowToRecord(legacy as unknown as Parameters<typeof rowToRecord>[0]).pinned).toBe(false)
  })
})

// P0-2b：检索事实（是否检索过 / 命中几条 / 是否失败）没有新列可加，
// 复用 messages.sources 这一列 JSON 存 envelope `{ items, retrieval }`。
// 旧行是纯数组，必须照旧能读——这份用例就是"不迁移"的凭据。
describe('P0-2b：sources 列复用 envelope 存检索事实（无迁移）', () => {
  const source = { chunkId: 'c1', docId: 'd1', docTitle: '手册', content: '片段', score: 0.0342 }

  it('旧行仍是纯数组 → 来源照常解析，retrieval 不补（不把"不知道"当成"未启用"）', () => {
    const rec = rowToRecord({ ...baseRow, sources: JSON.stringify([source]) })
    expect(rec.sources).toEqual([source])
    expect(rec.retrieval).toBeUndefined()
  })

  it('envelope → 同时解出 sources 与检索事实（含 0 命中）', () => {
    const retrieval = { searched: true, hits: 0, kbCount: 2 }
    const rec = rowToRecord({ ...baseRow, sources: JSON.stringify({ items: [], retrieval }) })
    expect(rec.sources).toEqual([])
    expect(rec.retrieval).toEqual(retrieval)
  })

  it('envelope 但 retrieval 缺失 → 来源可读、事实为 null（不瞎猜）', () => {
    const rec = rowToRecord({ ...baseRow, sources: JSON.stringify({ items: [source] }) })
    expect(rec.sources).toEqual([source])
    expect(rec.retrieval).toBeNull()
  })

  it('updateContent 带 retrieval → 写 envelope（0 命中也要落库存事实）', () => {
    const retrieval = { searched: true, hits: 0, kbCount: 1 }
    messageRepo.updateContent('m1', '答案', 'done', undefined, undefined, retrieval)
    expect(JSON.parse(state.lastParams[2] as string)).toEqual({ items: [], retrieval })
  })

  it('updateContent 不带 retrieval → 维持旧纯数组形状（既有调用方不受影响）', () => {
    messageRepo.updateContent('m1', '答案', 'done', [source], undefined)
    expect(JSON.parse(state.lastParams[2] as string)).toEqual([source])
  })

  it('updateContent 不带 retrieval 且无来源 → null（同旧行为）', () => {
    messageRepo.updateContent('m1', '答案', 'done')
    expect(state.lastParams[2]).toBeNull()
  })
})

describe('消息正文落库上限（异常/恶意模型输出不能灌爆 app.db）', () => {
  it('insert 超长正文 → 落库与返回记录都截断并留标记', () => {
    const long = 'x'.repeat(MAX_MESSAGE_CONTENT_CHARS + 100)
    const rec = messageRepo.insert({ conversationId: 'c1', role: 'assistant', content: long })
    const written = state.lastParams[3] as string
    expect(written).toBe(rec.content)
    expect(written.length).toBeLessThan(MAX_MESSAGE_CONTENT_CHARS + 100)
    expect(written.startsWith('x'.repeat(MAX_MESSAGE_CONTENT_CHARS))).toBe(true)
    expect(written).toContain('已截断')
  })

  it('updateContent 超长正文 → 落库截断', () => {
    const long = 'y'.repeat(MAX_MESSAGE_CONTENT_CHARS + 100)
    messageRepo.updateContent('m1', long, 'done')
    const written = state.lastParams[0] as string
    expect(written.length).toBeLessThan(MAX_MESSAGE_CONTENT_CHARS + 100)
    expect(written.startsWith('y'.repeat(MAX_MESSAGE_CONTENT_CHARS))).toBe(true)
    expect(written).toContain('已截断')
  })

  it('未超限正文一字不动（既有行为不变）', () => {
    const text = '正常答案'.repeat(100)
    messageRepo.updateContent('m1', text, 'done')
    expect(state.lastParams[0]).toBe(text)
  })
})

describe('deleteBatch — 批量删除', () => {
  it('空数组 → 返回 0 且不执行 SQL', () => {
    const result = messageRepo.deleteBatch([])
    expect(result).toBe(0)
  })

  it('去重：重复 id 只保留一个占位符', () => {
    messageRepo.deleteBatch(['m1', 'm1', 'm2'])
    expect(state.lastSql).toContain('DELETE FROM messages')
    expect(state.lastSql).toContain('IN (')
    expect(state.lastParams).toEqual(['m1', 'm2'])
  })

  it('上限截断：>500 条由 IPC schema 保证（repo 层不截断）', () => {
    // 注释：deleteBatch 本身不截断，上限 500 由 IPC schema (z.array().max(500)) 保证
    // 这里验证 600 条 id 能正常传入（不抛错），占位符与 id 数量一致
    const ids = Array.from({ length: 600 }, (_, i) => `m${i}`)
    messageRepo.deleteBatch(ids)
    const qCount = (state.lastSql.match(/\?/g) ?? []).length
    expect(qCount).toBe(600)
  })

  it('正常批量：3 条不同 id → SQL 与参数正确', () => {
    messageRepo.deleteBatch(['m1', 'm2', 'm3'])
    expect(state.lastSql).toContain('DELETE FROM messages')
    expect(state.lastParams).toEqual(['m1', 'm2', 'm3'])
  })

  it('单条 id → 等价于单条删除', () => {
    messageRepo.deleteBatch(['m1'])
    expect(state.lastSql).toContain('DELETE FROM messages')
    expect(state.lastParams).toEqual(['m1'])
  })
})

describe('setStarred — 收藏标记写入', () => {
  it('starred=true → UPDATE starred=1', () => {
    messageRepo.setStarred('m1', true)
    expect(state.lastSql).toContain('UPDATE messages SET starred=?')
    expect(state.lastParams).toEqual([1, 'm1'])
  })

  it('starred=false → UPDATE starred=0', () => {
    messageRepo.setStarred('m2', false)
    expect(state.lastParams).toEqual([0, 'm2'])
  })
})

describe('setPinned — 置顶标记写入（上限 + pin_order 追加）', () => {
  it('pinned=true → 校验存在/未置顶/未达上限后写 pinned=1, pin_order=max+1', () => {
    state.getRow = { conversation_id: 'c1', pinned: 0 }
    state.countRow = { c: 2 }
    state.maxRow = { m: 2 }
    messageRepo.setPinned('m1', true)
    expect(state.lastSql).toContain('UPDATE messages SET pinned=1, pin_order=? WHERE id=?')
    expect(state.lastParams).toEqual([3, 'm1'])
  })

  it('pinned=false → UPDATE pinned=0, pin_order=0', () => {
    state.getRow = { conversation_id: 'c1', pinned: 1 }
    messageRepo.setPinned('m2', false)
    expect(state.lastSql).toContain('UPDATE messages SET pinned=0, pin_order=0 WHERE id=?')
    expect(state.lastParams).toEqual(['m2'])
  })

  it('已置顶再置顶幂等：不占新 pin_order、不触发上限检查', () => {
    state.getRow = { conversation_id: 'c1', pinned: 1 }
    state.countRow = { c: MAX_PINNED_MESSAGES_PER_CONVERSATION }
    messageRepo.setPinned('m1', true)
    expect(state.lastSql).not.toContain('UPDATE messages')
    expect(state.runLog).toHaveLength(0)
  })

  it('同会话置顶已达上限 → 抛错且不写库', () => {
    state.getRow = { conversation_id: 'c1', pinned: 0 }
    state.countRow = { c: MAX_PINNED_MESSAGES_PER_CONVERSATION }
    expect(() => messageRepo.setPinned('m1', true)).toThrow(
      `置顶消息已达上限（${MAX_PINNED_MESSAGES_PER_CONVERSATION} 条）`
    )
    expect(state.runLog).toHaveLength(0)
  })

  it('消息不存在 → 抛错（不再静默成功）', () => {
    state.getRow = undefined
    expect(() => messageRepo.setPinned('missing', true)).toThrow('消息不存在')
    expect(state.runLog).toHaveLength(0)
  })
})

describe('listPinned — 置顶列表独立查询', () => {
  it('按会话过滤 pinned=1 且按 pin_order/created_at/rowid 排序', () => {
    state.rows = [
      { ...baseRow, id: 'p1', pinned: 1, pin_order: 1 },
      { ...baseRow, id: 'p2', pinned: 1, pin_order: 2 }
    ]
    const list = messageRepo.listPinned('c1')
    expect(state.lastSql).toContain('conversation_id=? AND pinned=1')
    expect(state.lastSql).toContain('ORDER BY pin_order ASC, created_at ASC, rowid ASC')
    expect(state.lastParams).toEqual(['c1'])
    expect(list.map((m) => m.id)).toEqual(['p1', 'p2'])
    expect(list.every((m) => m.pinned)).toBe(true)
  })
})

describe('reorderPinned — 置顶拖拽排序', () => {
  it('id 集合与当前置顶一致 → 事务内按顺序重写 1..n', () => {
    state.rows = [
      { ...baseRow, id: 'p1', pinned: 1, pin_order: 1 },
      { ...baseRow, id: 'p2', pinned: 1, pin_order: 2 }
    ]
    messageRepo.reorderPinned('c1', ['p2', 'p1'])
    expect(state.runLog).toHaveLength(2)
    expect(state.runLog[0]!.sql).toContain(
      'UPDATE messages SET pin_order=? WHERE id=? AND conversation_id=? AND pinned=1'
    )
    expect(state.runLog[0]!.params).toEqual([1, 'p2', 'c1'])
    expect(state.runLog[1]!.params).toEqual([2, 'p1', 'c1'])
  })

  it('含重复 id → 抛错且不写库', () => {
    state.rows = [
      { ...baseRow, id: 'p1', pinned: 1, pin_order: 1 },
      { ...baseRow, id: 'p2', pinned: 1, pin_order: 2 }
    ]
    expect(() => messageRepo.reorderPinned('c1', ['p1', 'p1'])).toThrow('置顶排序参数含重复消息')
    expect(state.runLog).toHaveLength(0)
  })

  it('缺项/多项/跨会话 id → 抛错且不写库', () => {
    state.rows = [{ ...baseRow, id: 'p1', pinned: 1, pin_order: 1 }]
    expect(() => messageRepo.reorderPinned('c1', ['p1', 'other'])).toThrow('置顶列表已变化，请刷新后重试')
    expect(() => messageRepo.reorderPinned('c1', [])).toThrow('置顶列表已变化，请刷新后重试')
    expect(state.runLog).toHaveLength(0)
  })
})

describe('listStarred — 收藏列表查询', () => {
  const starredRow = {
    id: 'm9',
    conversation_id: 'c9',
    conversation_title: '讨论收藏',
    role: 'assistant',
    content: '回答内容',
    created_at: 999
  }

  it('SQL 含 JOIN 会话标题 + starred 过滤 + 时间倒序 + limit 参数', () => {
    state.rows = [starredRow]
    const items = messageRepo.listStarred(50)
    expect(state.lastSql).toContain('LEFT JOIN conversations')
    expect(state.lastSql).toContain('m.starred = 1')
    expect(state.lastSql).toContain('ORDER BY m.created_at DESC')
    expect(state.lastParams).toEqual([50])
    expect(items).toHaveLength(1)
    expect(items[0]!.id).toBe('m9')
    expect(items[0]!.conversationTitle).toBe('讨论收藏')
    expect(items[0]!.role).toBe('assistant')
  })

  it('会话已删除（JOIN 不到）→ conversationTitle 兜底空串；content null → 空串', () => {
    state.rows = [{ ...starredRow, id: 'm10', conversation_title: null, content: null }]
    const items = messageRepo.listStarred()
    expect(items[0]!.conversationTitle).toBe('')
    expect(items[0]!.content).toBe('')
    // 默认 limit 200
    expect(state.lastParams).toEqual([200])
  })
})
