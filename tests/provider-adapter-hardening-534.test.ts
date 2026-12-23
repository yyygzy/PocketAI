// V4-Iter-534：Provider / 模型适配链路加固回归
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })
}))
vi.mock('../src/main/net/provider-fetch', () => ({ providerFetch: vi.fn() }))
vi.mock('../src/main/net/safe-fetch', () => ({ safeFetchResponse: vi.fn() }))
vi.mock('../src/main/db/repositories/provider.repo', () => ({
  providerRepo: { get: vi.fn() }
}))

import { providerFetch } from '../src/main/net/provider-fetch'
import { safeFetchResponse } from '../src/main/net/safe-fetch'
import { providerRepo } from '../src/main/db/repositories/provider.repo'
import { OpenAICompatibleAdapter } from '../src/main/providers/openai-compatible'
import { AnthropicNativeAdapter } from '../src/main/providers/anthropic-native'
import { GeminiNativeAdapter } from '../src/main/providers/gemini-native'
import { readSSE } from '../src/main/providers/native-stream'
import { ProviderError } from '../src/main/providers/types'
import { providerManager } from '../src/main/providers/manager'

const fetchMock = vi.mocked(providerFetch)
const safeFetchMock = vi.mocked(safeFetchResponse)
const repoGetMock = vi.mocked(providerRepo.get)

function sseResponse(chunks: string[], failAfter?: string): Response {
  const enc = new TextEncoder()
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(enc.encode(c))
        if (failAfter) {
          // 延后一拍再 error，保证首个已排入的 chunk 先被 read 消费（同步 error 会丢弃队列）
          setTimeout(() => controller.error(new Error(failAfter)), 0)
        } else {
          controller.close()
        }
      }
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  )
}

beforeEach(() => {
  fetchMock.mockReset()
  safeFetchMock.mockReset()
  repoGetMock.mockReset()
})

describe('OpenAICompatibleAdapter — 流式与向量边界（V4-Iter-534）', () => {
  it('P0：onDelta 抛错必须透传，不能被当成「不完整 JSON 片段」吞掉', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        'data: {bad json\n\n',
        'data: {"choices":[{"delta":{"content":"A"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"B"}}]}\n\n'
      ])
    )
    const adapter = new OpenAICompatibleAdapter('https://api.example.com/v1', ['k'])
    const seen: string[] = []
    await expect(
      adapter.streamChat(
        [{ role: 'user', content: 'hi' }],
        { model: 'm' },
        {
          onDelta: (d) => {
            seen.push(d)
            if (d === 'A') throw new Error('UI 回调炸了')
          }
        }
      )
    ).rejects.toThrow('UI 回调炸了')
    expect(seen).toEqual(['A'])
  })

  it('P1：向量化响应条目数/向量内容/索引对齐必须校验，不给知识库塞 undefined', async () => {
    const adapter = new OpenAICompatibleAdapter('https://api.example.com/v1', ['k'])
    const badResponses = [
      '{"data":[{"index":0,"embedding":[0.1,0.2]}]}', // 数量不足
      '{"data":[{"index":0,"embedding":null},{"index":1,"embedding":[0.1]}]}', // 非数组
      '{"data":[{"index":0,"embedding":[]},{"index":1,"embedding":[0.1]}]}', // 空向量
      '{"data":[{"index":0,"embedding":[0.1,0.2]},{"index":0,"embedding":[0.3]}]}' // index 不连续
    ]
    for (const body of badResponses) {
      fetchMock.mockResolvedValueOnce(new Response(body, { status: 200 }))
      await expect(adapter.embed(['a', 'b'], 'm')).rejects.toThrow(ProviderError)
      fetchMock.mockResolvedValueOnce(new Response(body, { status: 200 }))
      await expect(adapter.embed(['a', 'b'], 'm')).rejects.toThrow(/向量化响应格式异常|无法对齐/)
    }
    // 正常按 index 排序还原顺序
    fetchMock.mockResolvedValueOnce(
      new Response(
        '{"data":[{"index":1,"embedding":[0.3,0.4]},{"index":0,"embedding":[0.1,0.2]}]}',
        { status: 200 }
      )
    )
    await expect(adapter.embed(['a', 'b'], 'm')).resolves.toEqual([
      [0.1, 0.2],
      [0.3, 0.4]
    ])
  })
})

describe('Anthropic / Gemini 原生流式 — 开流后不再轮换 Key（V4-Iter-534）', () => {
  it('P1：Anthropic 流中途断线不换 Key 重放已上屏增量', async () => {
    fetchMock.mockResolvedValue(
      sseResponse(
        [
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"半句"}}\n\n'
        ],
        'socket reset'
      )
    )
    const adapter = new AnthropicNativeAdapter('https://api.anthropic.com', ['k1', 'k2'])
    const seen: string[] = []
    await expect(
      adapter.streamChat(
        [{ role: 'user', content: 'hi' }],
        { model: 'claude' },
        { onDelta: (d) => seen.push(d) }
      )
    ).rejects.toThrow(/流式响应中断/)
    expect(seen).toEqual(['半句'])
    expect(fetchMock.mock.calls).toHaveLength(1)
  })

  it('P1：Gemini 流中途断线不换 Key 重放已上屏增量', async () => {
    fetchMock.mockResolvedValue(
      sseResponse(
        ['data: {"candidates":[{"content":{"parts":[{"text":"半句"}]}}]}\n\n'],
        'socket reset'
      )
    )
    const adapter = new GeminiNativeAdapter('https://generativelanguage.googleapis.com', ['k1', 'k2'])
    const seen: string[] = []
    await expect(
      adapter.streamChat(
        [{ role: 'user', content: 'hi' }],
        { model: 'gemini' },
        { onDelta: (d) => seen.push(d) }
      )
    ).rejects.toThrow(/流式响应中断/)
    expect(seen).toEqual(['半句'])
    expect(fetchMock.mock.calls).toHaveLength(1)
  })

  it('P2：Gemini 向量化空向量/非数值元素在边界拒绝', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('{"embedding":{"values":[]}}', { status: 200 })
    )
    const adapter = new GeminiNativeAdapter('https://generativelanguage.googleapis.com', ['k'])
    await expect(adapter.embed(['a'], 'text-embedding-004')).rejects.toThrow(/向量化响应格式异常/)
  })
})

describe('native-stream — 提前结束与 reader 释放（V4-Iter-534）', () => {
  it('P2：onEvent 返回 true 时取消 reader，不悬空底层连接', async () => {
    const cancel = vi.fn()
    const enc = new TextEncoder()
    const res = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'))
          controller.enqueue(enc.encode('event: later\ndata: {"type":"later"}\n\n'))
        },
        cancel
      })
    )
    const seen: string[] = []
    await readSSE(res, (data) => {
      seen.push(data)
      return true
    })
    expect(seen).toEqual(['{"type":"message_stop"}'])
    expect(cancel).toHaveBeenCalledTimes(1)
  })
})

describe('ProviderManager — 可达性探测连接释放（V4-Iter-534）', () => {
  it('P1：isProviderReachable 取消 Response body，避免句柄泄漏', async () => {
    const cancel = vi.fn()
    const enc = new TextEncoder()
    repoGetMock.mockReturnValue({
      id: 'loc',
      name: 'local',
      type: 'ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: '',
      enabled: true,
      models: []
    } as any)
    safeFetchMock.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(enc.encode('{"models":[]}'))
          },
          cancel
        }),
        { status: 200 }
      )
    )
    await expect(providerManager.isProviderReachable('loc')).resolves.toBe(true)
    expect(cancel).toHaveBeenCalledTimes(1)
  })
})
