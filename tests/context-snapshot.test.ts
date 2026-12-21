// @vitest-environment node
// 上下文可观测性（上下文管理 P2）纯函数：构成拆分、缓存观测、裁剪事实、附件估算
import { describe, it, expect } from 'vitest'
import type { AdapterChatMessage } from '../src/main/providers/types'
import {
  buildContextSnapshot,
  emptyContextTrimCounters,
  estimateAttachmentTokens,
  estimateHistoryAttachmentTokens,
  observeCacheFromUsage,
  toTrimObservation,
  withCacheObservation,
  type ContextSnapshotMeta
} from '../src/main/agent/context-snapshot'
import { IMAGE_ROUTE_TOKEN_ESTIMATE, estimateAdapterMessageTokens, estimateTokens } from '../src/main/agent/token-estimate'
import { MAX_IMAGES_PER_TURN } from '../src/main/chat/context-attachments'

function meta(overrides: Partial<ContextSnapshotMeta> = {}): ContextSnapshotMeta {
  return {
    systemTokens: 100,
    toolsTokens: 50,
    summaryTokens: 30,
    knowledgeTokens: 20,
    attachmentTokens: 0,
    windowSource: 'declared',
    windowTokens: 8192,
    budgetTokens: 4096,
    windowDroppedMessages: 0,
    ...overrides
  }
}

describe('上下文快照 · 构成拆分', () => {
  it('按类别拆开：system/tools/summary/knowledge 取组装已知值，历史与工具结果从最终 messages 量', () => {
    const messages: AdapterChatMessage[] = [
      { role: 'system', content: '主提示词（不计入历史）' },
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '我来查一下' },
      { role: 'tool', content: '工具返回正文', tool_call_id: 't1', name: 'web_search' }
    ]
    const snap = buildContextSnapshot(messages, meta())
    const historyExpected =
      estimateAdapterMessageTokens({ role: 'user', content: '你好' }) +
      estimateAdapterMessageTokens({ role: 'assistant', content: '我来查一下' })
    const toolExpected = estimateAdapterMessageTokens(messages[3]!)
    expect(snap.composition.history).toBe(historyExpected)
    expect(snap.composition.toolResults).toBe(toolExpected)
    expect(snap.composition.system).toBe(100)
    expect(snap.composition.tools).toBe(50)
    expect(snap.composition.summary).toBe(30)
    expect(snap.composition.knowledge).toBe(20)
    expect(snap.composition.attachments).toBe(0)
    expect(snap.composition.total).toBe(
      100 + 50 + historyExpected + 30 + 20 + 0 + toolExpected
    )
    expect(snap.windowSource).toBe('declared')
    expect(snap.windowTokens).toBe(8192)
    expect(snap.budgetTokens).toBe(4096)
  })

  it('文本协议下以 user 承载的工具结果（[工具结果] 前缀）也计入工具结果', () => {
    const messages: AdapterChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '问题' },
      { role: 'user', content: '[工具结果] web_search\n结果正文' }
    ]
    const snap = buildContextSnapshot(messages, meta())
    expect(snap.composition.toolResults).toBe(
      estimateAdapterMessageTokens(messages[2]!)
    )
    expect(snap.composition.history).toBe(
      estimateAdapterMessageTokens(messages[1]!)
    )
  })

  it('附件从历史正文里拆出，且不超过历史总量', () => {
    const messages: AdapterChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '请总结附件' }
    ]
    const historyTokens = estimateAdapterMessageTokens(messages[1]!)
    // 附件估算小于历史总量 ⇒ 历史 = 总量 - 附件
    const snapSmall = buildContextSnapshot(messages, meta({ attachmentTokens: 2 }))
    expect(snapSmall.composition.attachments).toBe(2)
    expect(snapSmall.composition.history).toBe(historyTokens - 2)
    // 附件估算大于历史总量 ⇒ 附件被历史总量封顶，历史归零
    const snapHuge = buildContextSnapshot(messages, meta({ attachmentTokens: historyTokens + 999 }))
    expect(snapHuge.composition.attachments).toBe(historyTokens)
    expect(snapHuge.composition.history).toBe(0)
  })
})

describe('上下文快照 · 缓存观测', () => {
  it('cachedTokens>0 ⇒ 命中；=0 ⇒ 未命中；缺省 ⇒ 未知', () => {
    expect(observeCacheFromUsage({ promptTokens: 1000, cachedTokens: 640 })).toEqual({
      hit: true,
      cachedTokens: 640,
      promptTokens: 1000
    })
    expect(observeCacheFromUsage({ promptTokens: 1000, cachedTokens: 0 })).toEqual({
      hit: false,
      cachedTokens: 0,
      promptTokens: 1000
    })
    expect(observeCacheFromUsage({ promptTokens: 1000 })).toEqual({
      hit: null,
      cachedTokens: 0,
      promptTokens: 1000
    })
    expect(observeCacheFromUsage(undefined)).toEqual({ hit: null, cachedTokens: 0, promptTokens: 0 })
  })

  it('withCacheObservation 不改入参，只替换 cache 字段', () => {
    const base = buildContextSnapshot([{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }], meta())
    const next = withCacheObservation(base, { promptTokens: 500, cachedTokens: 120 })
    expect(next.cache).toEqual({ hit: true, cachedTokens: 120, promptTokens: 500 })
    expect(base.cache.hit).toBeNull()
    expect(next.composition).toEqual(base.composition)
  })
})

describe('上下文快照 · 裁剪事实', () => {
  it('窗口切掉早期消息 ⇒ trimmed=true 且记录条数', () => {
    const snap = buildContextSnapshot(
      [{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }],
      meta({ windowDroppedMessages: 6 })
    )
    expect(snap.trim).toEqual({
      trimmed: true,
      droppedImages: 0,
      windowDroppedMessages: 6,
      clearedToolResults: 0,
      trimmedTurns: 0,
      compressedSystems: 0,
      overflowRecovered: false
    })
  })

  it('图片硬裁剪 ⇒ trimmed=true 且记录降级张数（旧快照缺省按 0）', () => {
    const trim = toTrimObservation(
      { windowDroppedMessages: 0, droppedImages: 3 },
      emptyContextTrimCounters()
    )
    expect(trim).toEqual({
      trimmed: true,
      droppedImages: 3,
      windowDroppedMessages: 0,
      clearedToolResults: 0,
      trimmedTurns: 0,
      compressedSystems: 0,
      overflowRecovered: false
    })
    expect(toTrimObservation({ windowDroppedMessages: 0 }, emptyContextTrimCounters()).trimmed).toBe(false)
  })

  it('运行中治理计数与紧急恢复都算发生裁剪', () => {
    const counters = emptyContextTrimCounters()
    counters.clearedToolResults = 2
    counters.trimmedTurns = 1
    counters.compressedSystems = 3
    counters.overflowRecovered = true
    const trim = toTrimObservation({ windowDroppedMessages: 0 }, counters)
    expect(trim.trimmed).toBe(true)
    expect(trim.clearedToolResults).toBe(2)
    expect(trim.trimmedTurns).toBe(1)
    expect(trim.compressedSystems).toBe(3)
    expect(trim.overflowRecovered).toBe(true)
    // 全零 ⇒ 未裁剪
    expect(toTrimObservation({ windowDroppedMessages: 0 }, emptyContextTrimCounters()).trimmed).toBe(false)
  })
})

describe('附件估算', () => {
  it('文本附件按正文 + 文件名，图片按硬裁剪后的实际形态计，kb 不计', () => {
    const tokens = estimateAttachmentTokens([
      { type: 'text', name: 'a.txt', mimeType: 'text/plain', size: 4, data: 'abcd' },
      { type: 'image', name: 'p.png', mimeType: 'image/png', size: 10, data: 'data:image/png;base64,xx' },
      { type: 'kb', name: 'kb', mimeType: 'text/plain', size: 0, data: '', kbId: 'kb1' }
    ])
    expect(tokens).toBe(estimateTokens('abcd') + estimateTokens('a.txt') + IMAGE_ROUTE_TOKEN_ESTIMATE)
  })

  it('历史里只有最后一条带图 user 消息按整图估算，更早的图片按占位文本估算', () => {
    const records = [
      { role: 'user', attachments: [{ type: 'image' as const, name: 'old.png', mimeType: 'image/png', size: 1, data: 'x' }] },
      { role: 'user', attachments: [{ type: 'image' as const, name: 'new.png', mimeType: 'image/png', size: 1, data: 'y' }] }
    ]
    const tokens = estimateHistoryAttachmentTokens(records)
    expect(tokens).toBe(estimateTokens('[图片: old.png]') + IMAGE_ROUTE_TOKEN_ESTIMATE)
  })

  it('估算复用硬裁剪：超过每轮上限的图片按占位文本计，不再按 1024/张累加', () => {
    const over = Array.from({ length: MAX_IMAGES_PER_TURN + 2 }, (_, i) => ({
      type: 'image' as const, name: `p${i + 1}.png`, mimeType: 'image/png', size: 1, data: `data:${i}`
    }))
    const expected =
      MAX_IMAGES_PER_TURN * IMAGE_ROUTE_TOKEN_ESTIMATE +
      estimateTokens('[图片: p5.png]') + estimateTokens('[图片: p6.png]')
    expect(estimateAttachmentTokens(over)).toBe(expected)
    expect(estimateHistoryAttachmentTokens([{ role: 'user', attachments: over }])).toBe(expected)
  })
})
