// V4-Iter-548 渠道网关基础层加固回归：
// ① fetchWithTimeout 计时器留到读体 settle：响应头回来但 body 卡住时也能按超时打断（此前必挂死）；
// ② splitMessage 硬切不切开代理对（limit=1 也保底整对吃下）；
// ③ sanitizeIncoming 的 text / firstName / id 截断不切开代理对。
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import {
  fetchWithTimeout,
  splitMessage,
  sanitizeIncoming,
  MAX_INCOMING_TEXT_CHARS,
  MAX_INCOMING_NAME_CHARS,
  MAX_INCOMING_ID_CHARS
} from '../src/main/channels/gateway-base'

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

const fetchMock = vi.fn()
beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('fetchWithTimeout — 响应体读取同样受超时保护', () => {
  it('响应头立即返回、body 卡死 ⇒ 超时 abort 打断 res.json()，不再永久挂起', async () => {
    let seenSignal: AbortSignal | undefined
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      seenSignal = init.signal as AbortSignal
      return {
        ok: true,
        status: 200,
        json: () =>
          new Promise((_resolve, reject) => {
            seenSignal!.addEventListener('abort', () => reject(new Error('body-aborted')))
          })
      }
    })

    const res = await fetchWithTimeout('https://api.example.test/chat', {}, 25)
    expect(res.ok).toBe(true)
    await expect(res.json()).rejects.toThrow('body-aborted')
    expect(seenSignal!.aborted).toBe(true)
  })

  it('body 正常读完 ⇒ 计时器清掉，超时时间过后 signal 不会被误 abort', async () => {
    let seenSignal: AbortSignal | undefined
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      seenSignal = init.signal as AbortSignal
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    })

    const res = await fetchWithTimeout('https://api.example.test/chat', {}, 30)
    await expect(res.json()).resolves.toEqual({ ok: true })
    await new Promise((r) => setTimeout(r, 80))
    expect(seenSignal!.aborted).toBe(false)
  })

  it('响应头阶段就失败 ⇒ 直接 reject 且清计时器', async () => {
    let seenSignal: AbortSignal | undefined
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      seenSignal = init.signal as AbortSignal
      throw new Error('ECONNREFUSED')
    })
    await expect(fetchWithTimeout('https://api.example.test/chat', {}, 30)).rejects.toThrow(
      'ECONNREFUSED'
    )
    await new Promise((r) => setTimeout(r, 80))
    expect(seenSignal!.aborted).toBe(false)
  })
})

describe('splitMessage — 硬切不切开代理对', () => {
  it('emoji 落在 limit 边界时退一位，分片仍是完整字符且拼回原文', () => {
    const text = `${'a'.repeat(4)}${'😀'.repeat(10)}`
    const chunks = splitMessage(text, 5)
    expect(chunks.join('')).toBe(text)
    for (const c of chunks) {
      expect(LONE_SURROGATE.test(c), JSON.stringify(c)).toBe(false)
      expect(c.length).toBeLessThanOrEqual(5)
    }
  })

  it('limit=1 的最极端边界也不产出孤立代理项（整对吃下）', () => {
    const chunks = splitMessage('a😀b', 1)
    expect(chunks.join('')).toBe('a😀b')
    for (const c of chunks) expect(LONE_SURROGATE.test(c)).toBe(false)
    expect(chunks).toEqual(['a', '😀', 'b'])
  })

  it('既有行为不变：换行处优先切', () => {
    expect(splitMessage('aaaa\nbbbb', 5)).toEqual(['aaaa', 'bbbb'])
  })
})

describe('sanitizeIncoming — 各字段截断不切开代理对', () => {
  it('text 上限边界落 emoji 半对时退一位并照常附截断提示', () => {
    const long = `${'a'.repeat(MAX_INCOMING_TEXT_CHARS - 1)}😀tail`
    const r = sanitizeIncoming({ chatId: 'c', userId: 'u', text: long })
    expect(r).not.toBeNull()
    expect(r!.text).toBe(`${'a'.repeat(MAX_INCOMING_TEXT_CHARS - 1)}\n…（消息过长已截断）`)
    expect(LONE_SURROGATE.test(r!.text)).toBe(false)
  })

  it('firstName 上限边界同理', () => {
    const firstName = `${'名'.repeat(MAX_INCOMING_NAME_CHARS - 1)}😀`
    const r = sanitizeIncoming({ chatId: 'c', userId: 'u', text: 'hi', firstName })
    expect(r!.firstName).toBe('名'.repeat(MAX_INCOMING_NAME_CHARS - 1))
    expect(LONE_SURROGATE.test(r!.firstName)).toBe(false)
  })

  it('id 上限边界同理', () => {
    const chatId = `${'x'.repeat(MAX_INCOMING_ID_CHARS - 1)}😀`
    const r = sanitizeIncoming({ chatId, userId: 'u', text: 'hi' })
    expect(r!.chatId).toBe('x'.repeat(MAX_INCOMING_ID_CHARS - 1))
    expect(LONE_SURROGATE.test(r!.chatId)).toBe(false)
  })
})
