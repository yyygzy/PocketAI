// 路线④深化：非对话 LLM 调用（知识库问答/翻译）的隐私分流入口
//
// 这里只验证这一层的「接线」：开关读取、扫描文本拼接、异常不外溢。
// 「敏感内容 + 本地门禁 ⇒ 给哪个本地目标」由 pickPrivacyLocalTarget 的用例覆盖（model-router-decision-snapshot）。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const s = vi.hoisted(() => ({
  enabled: false,
  throwOnRead: false,
  calls: [] as Array<Record<string, unknown>>,
  result: null as null | {
    target: { providerId: string; model: string }
    tier: string
    reasonCode: 'privacy_sensitive_to_local'
    reason: string
  }
}))

vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    isRoutePrivacyLocalEnabled: () => {
      if (s.throwOnRead) throw new Error('config unreadable')
      return s.enabled
    }
  }
}))
vi.mock('../src/main/agent/model-router', () => ({
  pickPrivacyLocalTarget: (ctx: Record<string, unknown>) => {
    s.calls.push(ctx)
    return s.result
  }
}))
vi.mock('../src/main/agent/model-capability-cache', () => ({
  getModelCapabilitiesSync: () => undefined
}))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })
}))

import { resolvePrivacyLocalTarget } from '../src/main/agent/privacy-divert'

beforeEach(() => {
  s.enabled = false
  s.throwOnRead = false
  s.calls.length = 0
  s.result = null
})

describe('resolvePrivacyLocalTarget', () => {
  it('开关关闭 ⇒ 不分流、不进入本地门禁判定', () => {
    expect(resolvePrivacyLocalTarget({ userInput: '身份证号 110105199003071234' })).toBeNull()
    expect(s.calls).toHaveLength(0)
  })

  it('开关开启 ⇒ 把 userInput + extraText 拼进扫描文本并带上估算 tokens', () => {
    s.enabled = true
    s.result = {
      target: { providerId: 'ollama-1', model: 'qwen-local' },
      tier: 'entry',
      reasonCode: 'privacy_sensitive_to_local',
      reason: '隐私命中'
    }

    const r = resolvePrivacyLocalTarget({
      userInput: '帮我看看',
      extraText: '知识库正文里出现了手机号 13800138000'
    })

    expect(r).toBe(s.result)
    expect(s.calls).toHaveLength(1)
    const ctx = s.calls[0]!
    expect(ctx.privacyLocalEnabled).toBe(true)
    expect(ctx.userInput).toBe('帮我看看')
    expect(String(ctx.privacyScanText)).toContain('13800138000')
    expect(ctx.hasAttachments).toBe(false)
    expect(ctx.agentMode).toBe(false)
    expect(Number(ctx.estTokens)).toBeGreaterThan(0)
  })

  it('配置读取异常 ⇒ 按不分流处理（不改变既有行为）', () => {
    s.enabled = true
    s.throwOnRead = true
    expect(resolvePrivacyLocalTarget({ userInput: '身份证号 110105199003071234' })).toBeNull()
    expect(s.calls).toHaveLength(0)
  })
})
