// @vitest-environment jsdom
// V4-Iter-625：模型级配置的失败面收口（useAgentModelExtras）
//
// ① 读失败（reject 面）：getModelContextWindows / getFallbackTargets 的 catch 只进 console，
//    unread 仍是 null ⇒ 界面把"读不到"演成"未设/自动识别"（信封面已说读不到，两面不对称）。
// ② 写失败（reject 面）：四个写通道的 catch 只 reportIpcError ⇒ 用户点保存/开关，桥层抛错时
//    一声不吭（utils/ipc.ts 文件头：用户主动触发的操作不要用本工具吞错，应给 toast）。
import { describe, it, expect } from 'vitest'
import { act, renderHook, screen } from '@testing-library/react'
import { HookProviders, stubPocketai } from './helpers/renderer'
import { useAgentModelExtras } from '../src/renderer/src/modules/chat/useAgentModelExtras'
import type { ProviderRecord } from '../src/shared/types'

const providers = [{ id: 'p1', name: '甲', enabled: true, models: ['qwen3-8b'] }] as unknown as ProviderRecord[]

function baseStubs(over: Record<string, (...a: any[]) => unknown> = {}): Record<string, (...a: any[]) => unknown> {
  return {
    getAgentTextProtocol: () => [],
    getAgentThinkingDisabled: () => [],
    getModelContextWindows: () => ({}),
    getFallbackTargets: () => ({}),
    ...over
  }
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10))
  })
}

function mount(): ReturnType<typeof renderHook<ReturnType<typeof useAgentModelExtras>, unknown>> {
  return renderHook(() => useAgentModelExtras('p1', 'qwen3-8b', providers), { wrapper: HookProviders })
}

describe('读失败（reject 面）：两张表都留下 unread 原因，不演成"未设"', () => {
  it('窗口表与备用表 reject ⇒ unread 带原因', async () => {
    stubPocketai(
      baseStubs({
        getModelContextWindows: () => Promise.reject(new Error('窗口表桥断了')),
        getFallbackTargets: () => Promise.reject(new Error('备用表桥断了'))
      })
    )
    const { result } = mount()
    await flush()
    expect(result.current.contextWindowUnread).toBe('窗口表桥断了')
    expect(result.current.fallbackUnread).toBe('备用表桥断了')
    // 值仍是"没读到"：不伪造一张表
    expect(result.current.contextWindowTokens).toBeNull()
    expect(result.current.fallbackTarget).toBeNull()
  })
})

describe('写失败（reject 面）：四个写通道都要报出原因，不静默吞错', () => {
  it('setModelContextWindow reject ⇒ toast 带原因且表不变', async () => {
    stubPocketai(baseStubs({ setModelContextWindow: () => Promise.reject(new Error('写窗口桥断了')) }))
    const { result } = mount()
    await flush()
    await act(async () => {
      result.current.setContextWindow(32000)
    })
    await flush()
    expect(screen.getByRole('status').textContent).toContain('写窗口桥断了')
    expect(result.current.contextWindowTokens).toBeNull()
  })

  it('setFallbackTarget / setAgentTextProtocol / setAgentThinkingDisabled reject ⇒ 各报一次', async () => {
    stubPocketai(
      baseStubs({
        setFallbackTarget: () => Promise.reject(new Error('写备用桥断了')),
        setAgentTextProtocol: () => Promise.reject(new Error('写文本协议桥断了')),
        setAgentThinkingDisabled: () => Promise.reject(new Error('写思考开关桥断了'))
      })
    )
    const { result } = mount()
    await flush()
    await act(async () => {
      result.current.setFallback({ providerId: 'p1', model: 'qwen3-8b' })
      result.current.setTextProtocol(true)
      result.current.setThinkingDisabled(true)
    })
    await flush()
    const text = screen
      .getAllByRole('status')
      .map((n) => n.textContent ?? '')
      .join('|')
    expect(text).toContain('写备用桥断了')
    expect(text).toContain('写文本协议桥断了')
    expect(text).toContain('写思考开关桥断了')
  })
})
