// context-attachments 聊天上下文附件收口层测试
//
// 覆盖 src/main/chat/context-attachments.ts 三个纯函数：
// - appendTextAttachments：文本附件拼接为「--- name ---」分隔区块
// - buildImageParts：text 在前 + image_url parts
// - injectAttachments：注入最后一条 user 消息（字符串/parts 内容、混合附件、无 user 不动）
import { describe, it, expect } from 'vitest'
import {
  appendTextAttachments,
  buildImageParts,
  injectAttachments,
  capImageAttachments,
  MAX_IMAGES_PER_TURN,
  MAX_IMAGE_DATA_CHARS
} from '../src/main/chat/context-attachments'
import type { ChatAttachment } from '../src/shared/types'

function att(type: 'text' | 'image', name: string, data: string): ChatAttachment {
  return { type, name, mimeType: type === 'image' ? 'image/png' : 'text/plain', size: 1, data }
}

// ---------- appendTextAttachments ----------

describe('appendTextAttachments 文本附件拼接', () => {
  it('空数组：原文返回', () => {
    expect(appendTextAttachments('你好', [])).toBe('你好')
  })

  it('单个附件：追加「--- name ---」区块', () => {
    expect(appendTextAttachments('你好', [att('text', 'a.txt', '内容A')]))
      .toBe('你好\n\n--- a.txt ---\n内容A')
  })

  it('多个附件：按顺序各占一个区块', () => {
    const out = appendTextAttachments('问', [
      att('text', 'a.txt', '内容A'),
      att('text', 'b.md', '内容B')
    ])
    expect(out).toBe('问\n\n--- a.txt ---\n内容A\n\n--- b.md ---\n内容B')
  })

  it('原文为空串：仅附件区块', () => {
    expect(appendTextAttachments('', [att('text', 'n.txt', 'X')]))
      .toBe('\n\n--- n.txt ---\nX')
  })
})

// ---------- capImageAttachments 图片硬裁剪 ----------

describe('capImageAttachments 图片数量/尺寸硬裁剪（P0-1）', () => {
  it('超过每轮上限的图片降级为占位，不修改入参', () => {
    const atts = Array.from({ length: MAX_IMAGES_PER_TURN + 2 }, (_, i) =>
      att('image', `p${i + 1}`, `data:${i + 1}`)
    )
    const { kept, droppedNames } = capImageAttachments(atts)
    expect(kept).toHaveLength(MAX_IMAGES_PER_TURN)
    expect(kept.map((a) => a.name)).toEqual(['p1', 'p2', 'p3', 'p4'])
    expect(droppedNames).toEqual(['p5', 'p6'])
    expect(atts).toHaveLength(MAX_IMAGES_PER_TURN + 2)
  })

  it('单张 data 超限即降级，且不占用保留名额', () => {
    const huge = 'x'.repeat(MAX_IMAGE_DATA_CHARS + 1)
    const atts = [
      att('image', 'huge.png', huge),
      att('image', 'small1.png', 'data:1'),
      att('image', 'small2.png', 'data:2')
    ]
    const { kept, droppedNames } = capImageAttachments(atts)
    expect(kept.map((a) => a.name)).toEqual(['small1.png', 'small2.png'])
    expect(droppedNames).toEqual(['huge.png'])
  })

  it('阈值恰好相等时保留', () => {
    const atts = [att('image', 'exact.png', 'x'.repeat(MAX_IMAGE_DATA_CHARS))]
    expect(capImageAttachments(atts).kept).toHaveLength(1)
  })

  it('支持自定义上限（测试/未来调参），上限为 0 时全部降级', () => {
    const atts = [att('image', 'a.png', 'data:1'), att('image', 'b.png', 'data:2')]
    expect(capImageAttachments(atts, { maxImages: 1 }).kept.map((a) => a.name)).toEqual(['a.png'])
    expect(capImageAttachments(atts, { maxImages: 0 }).droppedNames).toEqual(['a.png', 'b.png'])
    expect(capImageAttachments(atts, { maxDataChars: 5 }).droppedNames).toEqual(['a.png', 'b.png'])
  })
})

// ---------- buildImageParts ----------

describe('buildImageParts 多模态 parts 构建', () => {
  it('无图片：仅 text part', () => {
    expect(buildImageParts('看', [])).toEqual([{ type: 'text', text: '看' }])
  })

  it('多张图片：text 在前 + image_url 按顺序', () => {
    const parts = buildImageParts('看', [att('image', 'p1', 'data:1'), att('image', 'p2', 'data:2')])
    expect(parts).toEqual([
      { type: 'text', text: '看' },
      { type: 'image_url', image_url: { url: 'data:1' } },
      { type: 'image_url', image_url: { url: 'data:2' } }
    ])
  })

  it('超限图片：仅保留前 4 张原图，其余写入文本占位并累计计数', () => {
    const atts = Array.from({ length: 6 }, (_, i) => att('image', `p${i + 1}`, `data:${i + 1}`))
    const stats = { droppedImages: 0 }
    const parts = buildImageParts('看', atts, stats)
    expect(parts.filter((p) => p.type === 'image_url')).toHaveLength(MAX_IMAGES_PER_TURN)
    const first = parts[0]
    const text = first?.type === 'text' ? first.text : ''
    expect(text).toContain('[图片: p5]')
    expect(text).toContain('[图片: p6]')
    expect(stats.droppedImages).toBe(2)
  })

  it('未超限时不追加占位文字，计数保持 0', () => {
    const stats = { droppedImages: 0 }
    const parts = buildImageParts('看', [att('image', 'p1', 'data:1')], stats)
    expect(parts[0]).toEqual({ type: 'text', text: '看' })
    expect(stats.droppedImages).toBe(0)
  })
})

// ---------- injectAttachments ----------

describe('injectAttachments 注入最后一条 user 消息', () => {
  it('无附件 / 空数组：消息原样不动', () => {
    const msgs = [{ role: 'user' as const, content: '原话' }]
    injectAttachments(msgs, undefined)
    injectAttachments(msgs, [])
    expect(msgs[0]!.content).toBe('原话')
  })

  it('最后一条 user 为字符串内容：仅文本附件时 content 仍为字符串', () => {
    const msgs = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: '原话' }
    ]
    injectAttachments(msgs, [att('text', 'a.txt', '内容A')])
    expect(msgs[1]!.content).toBe('原话\n\n--- a.txt ---\n内容A')
  })

  it('user 内容已是 parts 数组：不再重建，原 parts 原样保留（避免用户写在附件旁的问题被空串覆盖）', () => {
    const original = [{ type: 'text' as const, text: '原话' }]
    const msgs = [{ role: 'user' as const, content: original }]
    injectAttachments(msgs, [att('text', 'a.txt', 'X')])
    expect(msgs[0]!.content).toEqual([{ type: 'text', text: '原话' }])
  })

  it('文本 + 图片混合：content 重建为 parts（text 含附件区块 + image_url）', () => {
    const msgs = [{ role: 'user' as const, content: '看这个' }]
    injectAttachments(msgs, [att('text', 'a.txt', 'X'), att('image', 'p1', 'data:1')])
    expect(msgs[0]!.content).toEqual([
      { type: 'text', text: '看这个\n\n--- a.txt ---\nX' },
      { type: 'image_url', image_url: { url: 'data:1' } }
    ])
  })

  it('user 之前有 assistant 消息：注入的是最后一条 user 而非末尾消息', () => {
    const msgs = [
      { role: 'user' as const, content: '第一问' },
      { role: 'assistant' as const, content: '答' }
    ]
    injectAttachments(msgs, [att('text', 'a.txt', 'X')])
    expect(msgs[0]!.content).toBe('第一问\n\n--- a.txt ---\nX')
    expect(msgs[1]!.content).toBe('答')
  })

  it('无 user 消息：整个数组不动', () => {
    const msgs = [
      { role: 'system' as const, content: 'sys' },
      { role: 'assistant' as const, content: 'hi' }
    ]
    injectAttachments(msgs, [att('text', 'a.txt', 'X')])
    expect(msgs).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'assistant', content: 'hi' }
    ])
  })

  it('注入时把超限图片数回传到 stats（供快照可观测）', () => {
    const msgs = [{ role: 'user' as const, content: '看' }]
    const atts = Array.from({ length: MAX_IMAGES_PER_TURN + 1 }, (_, i) =>
      att('image', `p${i + 1}`, `data:${i + 1}`)
    )
    const imageCapStats = { droppedImages: 0 }
    injectAttachments(msgs, atts, { imageCapStats })
    expect(imageCapStats.droppedImages).toBe(1)
    const content = msgs[0]!.content
    const parts = Array.isArray(content) ? content : []
    expect(parts).toHaveLength(MAX_IMAGES_PER_TURN + 1)
    expect(parts.filter((p) => p.type === 'image_url')).toHaveLength(MAX_IMAGES_PER_TURN)
  })
})
