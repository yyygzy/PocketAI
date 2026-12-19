// @vitest-environment jsdom
// 气泡的本地/云端标签：只认服务商类型，不认 provider id 字符串。
// Ollama provider 的 id 是 UUID，旧判据 `id.includes('ollama')` 必然把本地标成云端。
import { describe, it, expect } from 'vitest'
import { screen } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { MessageBubble } from '../src/renderer/src/modules/chat/MessageBubble'
import type { RunbookRef } from '../src/shared/runbook'
import type { ChatRouteMeta } from '../src/shared/types'

const UUID_PROVIDER = '8b4486e6-c361-d52a-2c17-850Z' // 没有任何 ollama 子串

const renderBubble = (providerType: 'ollama' | 'openai-compatible' | null): void => {
  stubPocketai()
  mountWithProviders(
    <MessageBubble
      role="assistant"
      content="测试回答"
      messageId="m1"
      model="qwen2.5:1.5b"
      provider={UUID_PROVIDER}
      providerType={providerType}
    />
  )
}

describe('消息气泡来源标签', () => {
  it('providerType=ollama ⇒ UUID id 也显示「本地」，不许显示「云端」', () => {
    renderBubble('ollama')
    expect(screen.queryByText('🦙 本地')).not.toBeNull()
    expect(screen.queryByText('☁️ 云端')).toBeNull()
  })

  it('providerType=openai-compatible ⇒ 显示「云端」，且模型名仍是消息自己那条', () => {
    renderBubble('openai-compatible')
    expect(screen.queryByText('☁️ 云端')).not.toBeNull()
    expect(screen.queryByText('🦙 本地')).toBeNull()
    expect(screen.queryByText('qwen2.5:1.5b')).not.toBeNull()
  })

  it('服务商类型没读到 ⇒ 不猜，标签整个不出现', () => {
    renderBubble(null)
    expect(screen.queryByText('☁️ 云端')).toBeNull()
    expect(screen.queryByText('🦙 本地')).toBeNull()
  })
})

// 路线②阶段 4：本轮模板能力引用在 assistant 气泡上以灰色小字核验；普通问答不显示。
describe('消息气泡能力引用标签', () => {
  const renderWithRefs = (refs?: RunbookRef[], role: 'user' | 'assistant' = 'assistant'): void => {
    stubPocketai()
    mountWithProviders(
      <MessageBubble
        role={role}
        content="测试回答"
        messageId="m-cap"
        model="qwen2.5:1.5b"
        provider={UUID_PROVIDER}
        providerType="openai-compatible"
        capabilityRefs={refs}
      />
    )
  }

  it('带 refs ⇒ 显示"本轮能力"标签与引用名称', () => {
    renderWithRefs([
      { kind: 'tool_group', id: 'shell', label: 'Shell 能力组' },
      { kind: 'skill', id: 's1', label: 'PDF 技能' }
    ])
    const tag = screen.getByTestId('message-capability-refs')
    expect(tag.textContent).toContain('本轮能力')
    expect(tag.textContent).toContain('Shell 能力组')
    expect(tag.textContent).toContain('PDF 技能')
  })

  it('无 refs / 空 refs / 用户消息 ⇒ 都不显示标签（零回归）', () => {
    renderWithRefs(undefined)
    expect(screen.queryByTestId('message-capability-refs')).toBeNull()
  })
})

// 路线④阶段4：路由原因上屏（仅异常/分流原因显示，常规路由不打扰）
describe('消息气泡路由原因提示', () => {
  const meta = (reasonCode: ChatRouteMeta['reasonCode'], local = true): ChatRouteMeta => ({
    providerId: local ? UUID_PROVIDER : 'p1',
    model: local ? 'qwen2.5:1.5b' : 'gpt-4o-mini',
    strategy: 'cloudOnly',
    local,
    reasonCode
  })

  const renderWithMeta = (routeMeta?: ChatRouteMeta, role: 'user' | 'assistant' = 'assistant'): void => {
    stubPocketai()
    mountWithProviders(
      <MessageBubble
        role={role}
        content="测试回答"
        messageId="m-route"
        model="qwen2.5:1.5b"
        provider={UUID_PROVIDER}
        providerType="ollama"
        routeMeta={routeMeta}
      />
    )
  }

  it('预算预警分流 ⇒ 显示路由原因文案', () => {
    renderWithMeta(meta('budget_warn_to_local'))
    const el = screen.getByTestId('message-route-reason')
    expect(el.textContent).toContain('预算接近上限')
  })

  it('云端不可达回落 ⇒ 显示对应路由原因文案', () => {
    renderWithMeta(meta('cloud_unreachable_to_local'))
    expect(screen.getByTestId('message-route-reason').textContent).toContain('云端不可达')
  })

  it('隐私敏感内容分流本地 ⇒ 显示对应路由原因文案', () => {
    renderWithMeta(meta('privacy_sensitive_to_local'))
    expect(screen.getByTestId('message-route-reason').textContent).toContain('隐私敏感内容')
  })

  it('常规路由（cloud_only）⇒ 不显示路由原因提示', () => {
    renderWithMeta(meta('cloud_only', false))
    expect(screen.queryByTestId('message-route-reason')).toBeNull()
  })

  it('无 routeMeta 或用户消息 ⇒ 不显示', () => {
    renderWithMeta(undefined)
    expect(screen.queryByTestId('message-route-reason')).toBeNull()
  })

  it('用户消息即使带 routeMeta ⇒ 也不显示', () => {
    renderWithMeta(meta('budget_warn_to_local'), 'user')
    expect(screen.queryByTestId('message-route-reason')).toBeNull()
  })

  it('路由决策快照 ⇒ 悬停模型行展示策略/实际模型/预估成本/预算分流', () => {
    stubPocketai()
    mountWithProviders(
      <MessageBubble
        role="assistant"
        content="测试回答"
        messageId="m-route-detail"
        model="gpt-4o-mini"
        provider="p1"
        providerType="openai-compatible"
        routeMeta={{
          providerId: 'p1',
          model: 'gpt-4o-mini',
          strategy: 'cloudPrimary',
          local: false,
          reasonCode: 'cloud_primary_complex_task',
          estimatedCost: {
            currency: 'CNY',
            inputTokens: 1200,
            outputTokens: 400,
            amount: 0.0123,
            priced: true
          },
          budgetDiverted: true
        }}
      />
    )
    const el = screen.getByTestId('message-route-meta')
    expect(el.getAttribute('title')).toContain('路由策略：线主本从模式')
    expect(el.getAttribute('title')).toContain('模型：p1/gpt-4o-mini')
    expect(el.getAttribute('title')).toContain('预估成本：¥0.0123')
    expect(el.getAttribute('title')).toContain('已触发预算分流')
  })

  it('本地路由决策快照 ⇒ 成本显示本地不计费，未配单价云端显示未配置单价', () => {
    stubPocketai()
    mountWithProviders(
      <MessageBubble
        role="assistant"
        content="测试回答"
        messageId="m-route-detail-local"
        model="qwen2.5:1.5b"
        provider={UUID_PROVIDER}
        providerType="ollama"
        routeMeta={{
          providerId: UUID_PROVIDER,
          model: 'qwen2.5:1.5b',
          strategy: 'cloudPrimary',
          local: true,
          reasonCode: 'privacy_sensitive_to_local',
          estimatedCost: { currency: 'CNY', inputTokens: 100, outputTokens: 50, amount: 0, priced: false }
        }}
      />
    )
    const localTitle = screen.getByTestId('message-route-meta').getAttribute('title') ?? ''
    expect(localTitle).toContain('预估成本：本地不计费')
    expect(localTitle).toContain('未触发预算分流')

    mountWithProviders(
      <MessageBubble
        role="assistant"
        content="测试回答"
        messageId="m-route-detail-unpriced"
        model="gpt-4o-mini"
        provider="p1"
        providerType="openai-compatible"
        routeMeta={{
          providerId: 'p1',
          model: 'gpt-4o-mini',
          strategy: 'cloudOnly',
          local: false,
          reasonCode: 'cloud_only',
          estimatedCost: { currency: 'USD', inputTokens: 100, outputTokens: 50, amount: 0, priced: false }
        }}
      />
    )
    const cloudTitle = screen.getAllByTestId('message-route-meta').at(-1)?.getAttribute('title') ?? ''
    expect(cloudTitle).toContain('路由策略：纯云端模式')
    expect(cloudTitle).toContain('预估成本：未配置单价')
  })

  it('无 routeMeta ⇒ 不渲染路由决策快照 tooltip', () => {
    renderWithMeta(undefined)
    expect(screen.queryByTestId('message-route-meta')).toBeNull()
  })

  it('模式 4 本地缺失降级 ⇒ 已有 fromFallback 提示，不再重复显示路由原因', () => {
    stubPocketai()
    mountWithProviders(
      <MessageBubble
        role="assistant"
        content="测试回答"
        messageId="m-route"
        model="gpt-4o-mini"
        provider="p1"
        fromFallback
        routeMeta={{
          providerId: 'p1',
          model: 'gpt-4o-mini',
          strategy: 'localPrimary',
          local: false,
          fromFallback: true,
          reasonCode: 'local_primary_ollama_missing_fallback'
        }}
      />
    )
    expect(screen.queryByTestId('message-route-reason')).toBeNull()
    expect(screen.getByText(/本地 Ollama 未响应/)).toBeTruthy()
  })
})
