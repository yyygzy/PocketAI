// @vitest-environment node
// 上下文超长自动恢复（v78 第 3 批）
//
// 目标：云端 400（context_length_exceeded）可被识别，并按"整轮"裁掉最早一段重试；
// 只剩当前一轮时**不裁**——删掉用户的问题本身等于没回答。
import { describe, expect, it } from 'vitest'
import {
  isContextOverflowError,
  trimOldestConversationTurn,
  trimOldestTurnBefore,
  clearOldToolResults,
  compressSecondarySystemMessages,
  governLiveContext,
  recoverFromContextOverflow,
  estimateContextMessagesTokens,
  TOOL_CLEARED_PREFIX
} from '../src/main/agent/context-overflow'
import type { AdapterChatMessage } from '../src/main/providers/types'

describe('compressSecondarySystemMessages — 非首条 system 压缩', () => {
  it('201–212 字不压缩（加 12 字标记后反比原文更长），213 字起严格变短（V4-Iter-583）', () => {
    const msgs: AdapterChatMessage[] = [
      { role: 'system', content: 'main' },
      { role: 'system', content: 'x'.repeat(205) }
    ]
    expect(compressSecondarySystemMessages(msgs)).toEqual({ compressed: 0, savedTokens: 0 })
    expect(msgs[1]!.content).toBe('x'.repeat(205))

    const msgs2: AdapterChatMessage[] = [
      { role: 'system', content: 'main' },
      { role: 'system', content: 'x'.repeat(213) }
    ]
    expect(compressSecondarySystemMessages(msgs2).compressed).toBe(1)
    expect((msgs2[1]!.content as string).length).toBeLessThan(213)
  })
})

describe('isContextOverflowError — 各家文案', () => {
  it('OpenAI / DeepSeek / Qwen / vLLM 的典型报错都识别', () => {
    expect(
      isContextOverflowError(
        'HTTP 400: This model\'s maximum context length is 65536 tokens. However, you requested 70000 tokens'
      )
    ).toBe(true)
    expect(isContextOverflowError('bad request: context window exceeded')).toBe(true)
    expect(isContextOverflowError('prompt is too long: 130000 tokens > 128000 maximum')).toBe(true)
    expect(isContextOverflowError('too many tokens in request')).toBe(true)
  })

  it('不把普通语义误判成超长（如 finish_reason=length / 工具长度）', () => {
    expect(isContextOverflowError('finish_reason=length')).toBe(false)
    expect(isContextOverflowError('tool result length exceeds limit')).toBe(false)
    expect(isContextOverflowError('')).toBe(false)
  })
})

describe('trimOldestConversationTurn', () => {
  const sys: AdapterChatMessage = { role: 'system', content: '系统提示' }

  it('保留 system，删掉最早一整轮（含其中的 tool 消息）', () => {
    const msgs: AdapterChatMessage[] = [
      sys,
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{}' } }] },
      { role: 'tool', content: '结果', tool_call_id: 'c1', name: 'x' },
      { role: 'assistant', content: '第一答' },
      { role: 'user', content: '第二问' }
    ]
    expect(trimOldestConversationTurn(msgs)).toBe(true)
    expect(msgs[0]).toEqual(sys)
    expect(msgs.map((m) => m.content)).toEqual(['系统提示', '第二问'])
  })

  it('只剩当前一轮 → 不裁（返回 false，数组不变）', () => {
    const msgs: AdapterChatMessage[] = [sys, { role: 'user', content: '唯一的问题' }]
    expect(trimOldestConversationTurn(msgs)).toBe(false)
    expect(msgs).toHaveLength(2)
  })

  it('没有 user 消息 → 不裁', () => {
    const msgs: AdapterChatMessage[] = [sys, { role: 'assistant', content: '你好' }]
    expect(trimOldestConversationTurn(msgs)).toBe(false)
  })
})

describe('P0-2 运行中上下文治理', () => {
  const sys: AdapterChatMessage = { role: 'system', content: '系统提示' }
  const call = (id: string): AdapterChatMessage => ({
    role: 'assistant',
    content: '',
    tool_calls: [{ id, type: 'function', function: { name: 'fs_read', arguments: '{}' } }]
  })
  const toolResult = (id: string, content: string): AdapterChatMessage => ({
    role: 'tool',
    content,
    tool_call_id: id,
    name: 'fs_read'
  })

  it('trimOldestTurnBefore 只裁当前轮之前，保留文本协议 role:user 工具结果', () => {
    const currentUser: AdapterChatMessage = { role: 'user', content: '当前问题' }
    const msgs: AdapterChatMessage[] = [
      sys,
      { role: 'user', content: '旧问题' },
      { role: 'assistant', content: '旧回答' },
      currentUser,
      { role: 'user', content: '[工具结果] fs_read\n旧结果占位' }
    ]
    expect(trimOldestTurnBefore(msgs, currentUser)).toBe(true)
    expect(msgs[0]).toEqual(sys)
    expect(msgs[1]).toEqual(currentUser)
    expect(msgs[2]!.content).toContain('[工具结果]')
    // 只剩当前轮后再裁返回 false
    expect(trimOldestTurnBefore(msgs, currentUser)).toBe(false)
  })

  it('clearOldToolResults 保留最近 N 条，旧结果换成 coldRef 占位且幂等', () => {
    const msgs: AdapterChatMessage[] = [
      sys,
      call('c1'),
      toolResult('c1', '甲'.repeat(400)),
      call('c2'),
      toolResult('c2', '乙'.repeat(400)),
      call('c3'),
      toolResult('c3', '丙'.repeat(400)),
      call('c4'),
      toolResult('c4', '丁'.repeat(400))
    ]
    const refs = new Map<string, string>([['c1', 'cold://c1.json']])
    const first = clearOldToolResults(msgs, 3, refs)
    expect(first.cleared).toBe(1)
    expect(first.savedTokens).toBeGreaterThan(0)
    expect(msgs[2]!.content).toContain(TOOL_CLEARED_PREFIX)
    expect(msgs[2]!.content).toContain('cold://c1.json')
    expect(msgs[4]!.content).toBe('乙'.repeat(400)) // 最近 3 条原文保留
    const second = clearOldToolResults(msgs, 3, refs)
    expect(second.cleared).toBe(0) // 已清理的不重复计数
  })

  it('clearOldToolResults 文本协议工具结果也走清理占位', () => {
    const msgs: AdapterChatMessage[] = [
      sys,
      { role: 'user', content: '[工具结果] fs_read\n旧结果正文' },
      { role: 'user', content: '[工具结果] fs_read\n新结果正文' }
    ]
    expect(clearOldToolResults(msgs, 1).cleared).toBe(1)
    expect(msgs[1]!.content).toContain('[工具结果已清理：fs_read]')
    expect(msgs[2]!.content).toContain('新结果正文')
  })

  it('低于水位不动作；超过水位先清旧工具，再裁旧轮，当前问题始终保留', () => {
    const currentUser: AdapterChatMessage = { role: 'user', content: '当前问题' }
    const msgs: AdapterChatMessage[] = [
      sys,
      { role: 'user', content: '旧问题' },
      { role: 'assistant', content: '旧回答' },
      currentUser,
      call('c1'),
      toolResult('c1', '甲'.repeat(400)),
      call('c2'),
      toolResult('c2', '乙'.repeat(400)),
      call('c3'),
      toolResult('c3', '丙'.repeat(400)),
      call('c4'),
      toolResult('c4', '丁'.repeat(400))
    ]
    const below = governLiveContext(msgs, {
      declaredWindow: 100_000,
      currentTurnUserMessage: currentUser
    })
    expect(below.triggered).toBe(false)
    expect(below.clearedToolResults).toBe(0)

    const res = governLiveContext(msgs, {
      declaredWindow: 1000,
      currentTurnUserMessage: currentUser,
      toolColdRefs: new Map([['c1', 'cold://c1.json']])
    })
    expect(res.triggered).toBe(true)
    expect(res.clearedToolResults).toBeGreaterThanOrEqual(1)
    expect(res.trimmedTurns).toBe(1)
    expect(msgs.some((m) => m.content === '当前问题')).toBe(true)
    expect(msgs.some((m) => m.content === '旧问题')).toBe(false)
    expect(res.tokensAfter).toBeLessThan(res.tokensBefore)
  })

  it('只剩当前轮仍超：清到只剩最近 1 条工具结果，再压缩非首条 system', () => {
    const currentUser: AdapterChatMessage = { role: 'user', content: '当前问题' }
    const knowledge: AdapterChatMessage = {
      role: 'system',
      content: `以下是与用户问题相关的知识库内容：\n${'知'.repeat(800)}`
    }
    const msgs: AdapterChatMessage[] = [
      sys,
      knowledge,
      currentUser,
      call('c1'),
      toolResult('c1', '甲'.repeat(400)),
      call('c2'),
      toolResult('c2', '乙'.repeat(400))
    ]
    const res = governLiveContext(msgs, {
      declaredWindow: 1000,
      currentTurnUserMessage: currentUser
    })
    expect(res.triggered).toBe(true)
    expect(res.clearedToolResults).toBe(1)
    expect(res.compressedSystems).toBe(1)
    expect(knowledge.content.length).toBeLessThan(1000)
    expect(knowledge.content).toContain('已按上下文预算压缩')
    expect(msgs[0]).toEqual(sys) // 首条主提示词不动
  })

  it('recoverFromContextOverflow：声明窗口按 85% 水位治理；未知窗口清旧工具并裁一轮', () => {
    const currentUser: AdapterChatMessage = { role: 'user', content: '当前问题' }
    const make = (): AdapterChatMessage[] => [
      sys,
      { role: 'user', content: '旧问题' },
      { role: 'assistant', content: '旧回答' },
      currentUser,
      call('c1'),
      toolResult('c1', '甲'.repeat(400)),
      call('c2'),
      toolResult('c2', '乙'.repeat(400))
    ]
    const msgsDeclared = make()
    const r1 = recoverFromContextOverflow(msgsDeclared, {
      declaredWindow: 600,
      currentTurnUserMessage: currentUser
    })
    expect(r1.changed).toBe(true)
    expect(r1.clearedToolResults).toBeGreaterThanOrEqual(1)

    const msgsUnknown = make()
    const r2 = recoverFromContextOverflow(msgsUnknown, {
      declaredWindow: null,
      currentTurnUserMessage: currentUser
    })
    expect(r2.changed).toBe(true)
    expect(r2.clearedToolResults).toBe(1)
    expect(r2.trimmedTurns).toBe(1)
    expect(msgsUnknown.some((m) => m.content === '当前问题')).toBe(true)
    expect(estimateContextMessagesTokens(msgsUnknown)).toBeLessThan(
      estimateContextMessagesTokens(make())
    )
  })
})
