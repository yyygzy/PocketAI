// V4-Iter-563 加固回归：
// 1) 出站 targetId 收口：requireChatId 拒空串/空白/超长；Telegram 严格十进制整数
//    （旧实现 Number() 会把 ''→0、'1e3'→1000、'0x10'→16、'12.0'→12 静默发到别的会话）；
//    其余网关 sendText 空 targetId 在发起任何外部请求前就拒绝（飞书不再先换 token）。
// 2) 图片附件硬裁剪：data 为空的图片不再作为 image_url.url='' 发给上游，
//    降级为文本占位、计入 droppedImages、且不占保留名额。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const getChannelSecretsMock = vi.fn()

vi.mock('../src/main/channels/channel-config', () => ({
  getChannelSecrets: (...args: unknown[]) => getChannelSecretsMock(...args),
  getTgOffset: () => 0,
  setTgOffset: () => {}
}))

import { requireChatId, MAX_INCOMING_ID_CHARS } from '../src/main/channels/gateway-base'
import { telegramGateway } from '../src/main/channels/telegram-gateway'
import { feishuGateway } from '../src/main/channels/feishu-gateway'
import { slackGateway } from '../src/main/channels/slack-gateway'
import { discordGateway } from '../src/main/channels/discord-gateway'
import { dingtalkGateway } from '../src/main/channels/dingtalk-gateway'
import {
  capImageAttachments,
  buildImageParts,
  MAX_IMAGES_PER_TURN
} from '../src/main/chat/context-attachments'
import type { ChatAttachment } from '../src/shared/types'

const fetchMock = vi.fn()

function okJson(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  })
}

function img(name: string, data: unknown): ChatAttachment {
  return { type: 'image', name, mimeType: 'image/png', size: 1, data: data as string }
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  getChannelSecretsMock.mockReset().mockReturnValue({
    appId: 'app-id',
    primary: 'primary-token',
    secondary: 'app-secret',
    whitelist: []
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

// ---------- requireChatId ----------

describe('requireChatId 出站会话 ID 收口', () => {
  it('正常 ID 返回 trim 后结果', () => {
    expect(requireChatId(' c1 ')).toBe('c1')
    expect(requireChatId('-1001234567890')).toBe('-1001234567890')
  })

  it('空串 / 纯空白 / 非字符串 / 超长一律拒绝', () => {
    for (const bad of ['', '   ', '\t\n', null, undefined, 42, {}]) {
      expect(() => requireChatId(bad)).toThrow('无效 chatId')
    }
    expect(() => requireChatId('x'.repeat(MAX_INCOMING_ID_CHARS + 1))).toThrow('无效 chatId')
    expect(requireChatId('x'.repeat(MAX_INCOMING_ID_CHARS))).toBe('x'.repeat(MAX_INCOMING_ID_CHARS))
  })
})

// ---------- Telegram 严格 chatId ----------

describe('telegramGateway.sendText chatId 严格解析', () => {
  const badIds = ['', '   ', '1e3', '0x10', '12.0', '1.5', 'abc', '12a', 'Infinity', '99999999999999999999']

  for (const bad of badIds) {
    it(`拒绝非法 chatId ${JSON.stringify(bad)} 且不发起请求`, async () => {
      await expect(telegramGateway.sendText(bad, '你好')).rejects.toThrow('无效 chatId')
      expect(fetchMock).not.toHaveBeenCalled()
    })
  }

  it('合法十进制 ID（含群组负数）照常发送 sendMessage', async () => {
    fetchMock.mockResolvedValueOnce(okJson({ ok: true, result: {} }))
    await telegramGateway.sendText(' -1001234567890 ', '你好')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('/botprimary-token/sendMessage')
    const body = JSON.parse(String(init.body)) as { chat_id: number; text: string }
    expect(body.chat_id).toBe(-1001234567890)
    expect(body.text).toBe('你好')
  })
})

// ---------- 其余网关空 targetId 前置拒绝 ----------

describe('各网关 sendText 空 targetId 在出网前拒绝', () => {
  const gateways: Array<[string, { sendText: (id: string, text: string) => Promise<void> }]> = [
    ['feishu', feishuGateway],
    ['slack', slackGateway],
    ['discord', discordGateway],
    ['dingtalk', dingtalkGateway]
  ]

  for (const [name, gw] of gateways) {
    for (const bad of ['', '   ']) {
      it(`${name} 拒绝 ${JSON.stringify(bad)}：抛错且零外部请求（含飞书换 token）`, async () => {
        await expect(gw.sendText(bad, 'hi')).rejects.toThrow('无效 chatId')
        expect(fetchMock).not.toHaveBeenCalled()
      })
    }
  }

  it('slack 合法 ID 发送时使用 trim 后的 channel', async () => {
    fetchMock.mockResolvedValueOnce(okJson({ ok: true }))
    await slackGateway.sendText('  C123  ', 'hello')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const body = JSON.parse(String(init.body)) as { channel: string; text: string }
    expect(body.channel).toBe('C123')
    expect(body.text).toBe('hello')
  })
})

// ---------- 图片附件空 data 降级 ----------

describe('capImageAttachments 空 data 图片降级（不占名额）', () => {
  it('空串 / 非字符串 data 归入 droppedNames，后续合规图片仍保留', () => {
    const atts = [
      img('empty.png', ''),
      img('missing.png', undefined),
      img('p1.png', 'data:1'),
      img('p2.png', 'data:2'),
      img('p3.png', 'data:3'),
      img('p4.png', 'data:4')
    ]
    const { kept, droppedNames } = capImageAttachments(atts)
    expect(kept.map((a) => a.name)).toEqual(['p1.png', 'p2.png', 'p3.png', 'p4.png'])
    expect(kept).toHaveLength(MAX_IMAGES_PER_TURN)
    expect(droppedNames).toEqual(['empty.png', 'missing.png'])
  })

  it('全部为空 data：kept 为空，全部降级', () => {
    const { kept, droppedNames } = capImageAttachments([img('a.png', ''), img('b.png', '')])
    expect(kept).toEqual([])
    expect(droppedNames).toEqual(['a.png', 'b.png'])
  })

  it('buildImageParts：空 data 图片只留文本占位、不生成 image_url，并计入 droppedImages', () => {
    const stats = { droppedImages: 0 }
    const parts = buildImageParts('看这个', [img('empty.png', ''), img('ok.png', 'data:ok')], stats)
    expect(parts.filter((p) => p.type === 'image_url')).toEqual([
      { type: 'image_url', image_url: { url: 'data:ok' } }
    ])
    const first = parts[0]
    const text = first?.type === 'text' ? first.text : ''
    expect(text).toContain('看这个')
    expect(text).toContain('[图片: empty.png]')
    expect(text).not.toContain('[图片: ok.png]')
    expect(stats.droppedImages).toBe(1)
  })
})
