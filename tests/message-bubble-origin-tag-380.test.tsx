// @vitest-environment jsdom
// 气泡的本地/云端标签：只认服务商类型，不认 provider id 字符串。
// Ollama provider 的 id 是 UUID，旧判据 `id.includes('ollama')` 必然把本地标成云端。
import { describe, it, expect } from 'vitest'
import { screen } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { MessageBubble } from '../src/renderer/src/modules/chat/MessageBubble'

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
