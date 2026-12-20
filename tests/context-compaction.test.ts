// 手动压缩上下文（P2）纯函数：轮次切分、覆盖过滤、摘要有效性判定
import { describe, it, expect } from 'vitest'
import {
  CONVERSATION_COMPACT_KEEP_TURNS,
  applyConversationCompaction,
  planConversationCompaction,
  readConversationCompaction
} from '../src/main/agent/context-compaction'
import type { MessageRecord } from '../src/shared/types'

function msg(id: string, role: 'user' | 'assistant' | 'tool', content = id): MessageRecord {
  return {
    id,
    conversationId: 'c1',
    role,
    content,
    provider: null,
    model: null,
    status: 'done',
    parentId: null,
    createdAt: 0
  }
}

/** 构造 n 轮对话（每轮 user + assistant），id 形如 u1/a1 */
function turns(n: number): MessageRecord[] {
  const out: MessageRecord[] = []
  for (let i = 1; i <= n; i++) {
    out.push(msg(`u${i}`, 'user'))
    out.push(msg(`a${i}`, 'assistant'))
  }
  return out
}

describe('planConversationCompaction', () => {
  it('按 user 轮次切分：保留最近 2 轮原文，更早的进摘要', () => {
    const plan = planConversationCompaction(turns(4))
    expect(plan).not.toBeNull()
    expect(plan!.early.map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2'])
    expect(plan!.kept.map((m) => m.id)).toEqual(['u3', 'a3', 'u4', 'a4'])
  })

  it('不足 keepTurns + 1 轮时没有可压缩内容（返回 null）', () => {
    expect(planConversationCompaction(turns(2))).toBeNull()
    expect(planConversationCompaction([])).toBeNull()
    expect(planConversationCompaction(turns(CONVERSATION_COMPACT_KEEP_TURNS))).toBeNull()
  })

  it('切点落在 user 消息上：不会把工具消息与当前轮问题切散', () => {
    const list: MessageRecord[] = [
      msg('u1', 'user'),
      msg('a1', 'assistant'),
      msg('t1', 'tool'),
      msg('u2', 'user'),
      msg('a2', 'assistant'),
      msg('u3', 'user'),
      msg('a3', 'assistant')
    ]
    const plan = planConversationCompaction(list, 2)
    expect(plan!.early.map((m) => m.id)).toEqual(['u1', 'a1', 't1'])
    expect(plan!.kept[0]!.id).toBe('u2')
    expect(plan!.kept[0]!.role).toBe('user')
  })
})

describe('applyConversationCompaction', () => {
  it('过滤被摘要覆盖的消息并返回摘要', () => {
    const list = turns(4)
    const res = applyConversationCompaction(list, {
      summary: '早期摘要',
      coveredIds: ['u1', 'a1', 'u2', 'a2']
    })
    expect(res.summary).toBe('早期摘要')
    expect(res.messages.map((m) => m.id)).toEqual(['u3', 'a3', 'u4', 'a4'])
  })

  it('没有压缩信息时原样返回、不注入摘要', () => {
    const list = turns(2)
    const res = applyConversationCompaction(list, null)
    expect(res.summary).toBeNull()
    expect(res.messages).toBe(list)
  })

  it('被覆盖的消息全被删掉后摘要失效：保留原列表且不再注入摘要', () => {
    const list = turns(4).slice(4) // 只剩 u3/a3/u4/a4
    const res = applyConversationCompaction(list, {
      summary: '早期摘要',
      coveredIds: ['u1', 'a1', 'u2', 'a2']
    })
    expect(res.summary).toBeNull()
    expect(res.messages).toBe(list)
  })
})

describe('readConversationCompaction', () => {
  it('摘要与覆盖列表齐全才算有效', () => {
    expect(readConversationCompaction(null)).toBeNull()
    expect(readConversationCompaction({ contextSummary: '  ', contextSummaryCoveredIds: ['m1'] })).toBeNull()
    expect(readConversationCompaction({ contextSummary: '摘要', contextSummaryCoveredIds: null })).toBeNull()
    expect(readConversationCompaction({ contextSummary: '摘要', contextSummaryCoveredIds: [] })).toBeNull()
    expect(
      readConversationCompaction({ contextSummary: ' 摘要 ', contextSummaryCoveredIds: ['m1'] })
    ).toEqual({ summary: '摘要', coveredIds: ['m1'] })
  })
})
