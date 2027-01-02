// @vitest-environment jsdom
// V4-Iter-625：输入区「+ → 模型策略」的失败面收口
//
// 修之前：打开浮层即读 model_strategy，读失败（{ok:false} 信封或桥层 reject）没有任何落点——
// 选中态停在默认 'cloudOnly'，界面把"读不到"演成"当前＝线上模型模式"；点选策略后
// `void setAppConfig(...)` 既不判信封也不接 reject，写失败静默且本地已切走。
import { describe, it, expect } from 'vitest'
import React from 'react'
import { act, fireEvent, screen } from '@testing-library/react'
import { agentToolsStub, mountWithProviders, pocketaiCalls, stubPocketai } from './helpers/renderer'
import { ComposerPlusMenu } from '../src/renderer/src/modules/chat/ComposerPlusMenu'
import type { AgentModelExtras } from '../src/renderer/src/modules/chat/useAgentModelExtras'
import type { ChatTarget, ProviderRecord } from '../src/shared/types'
import { zh } from '../src/renderer/src/i18n/zh'

const ZH = zh as unknown as Record<string, string>
const L = (k: string): string => ZH[k]!

const providers = [{ id: 'p1', name: '甲', enabled: true, models: ['qwen3-8b'] }] as unknown as ProviderRecord[]
const primary = { providerId: 'p1', model: 'qwen3-8b' } as ChatTarget

const extras: AgentModelExtras = {
  textProtocolForced: false,
  textProtocolUnread: null,
  retryTextProtocol: () => {},
  setTextProtocol: () => {},
  thinkingDisabled: false,
  thinkingUnread: null,
  retryThinking: () => {},
  setThinkingDisabled: () => {},
  contextWindowTokens: null,
  contextWindowUnread: null,
  setContextWindow: () => {},
  fallbackTarget: null,
  fallbackMissing: false,
  fallbackUnread: null,
  setFallback: () => {}
}

function mountMenu(): void {
  mountWithProviders(
    <ComposerPlusMenu
      open
      anchorRef={{ current: null } as React.RefObject<HTMLElement>}
      onClose={() => {}}
      onPickFile={() => {}}
      onCaptureScreenshot={() => {}}
      snippets={[]}
      snippetsUnread={false}
      onPickSnippet={() => {}}
      recentFiles={[]}
      onPickRecent={() => {}}
      skills={[]}
      kbs={[]}
      onLoadSkills={() => {}}
      onLoadKbs={() => {}}
      assistantSkillIds={[]}
      assistantKbIds={[]}
      onToggleSkill={() => {}}
      onToggleKb={() => {}}
      providers={providers}
      primary={primary}
      modelExtras={extras}
      agentMode={false}
      tools={agentToolsStub()}
    />
  )
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10))
  })
}

const openStrategy = async (): Promise<void> => {
  await act(async () => {
    fireEvent.click(screen.getByTestId('composer-plus-strategy'))
  })
  await flush()
}

describe('模型策略读失败：在策略页点名原因，不把默认值演成当前值', () => {
  it('信封失败（{ok:false}）⇒ 策略页显示"读不到＋默认值"说明', async () => {
    stubPocketai({ getAppConfig: () => ({ ok: false, error: '配置读不到' }) })
    mountMenu()
    await flush()
    await openStrategy()
    expect(screen.getByText(L('common.loadFailedDefaults').replace('{what}', L('composer.plus.strategy')).replace('{msg}', '配置读不到'))).toBeTruthy()
  })

  it('reject 面（桥层抛出）⇒ 同样点名原因', async () => {
    stubPocketai({ getAppConfig: () => Promise.reject(new Error('桥断了')) })
    mountMenu()
    await flush()
    await openStrategy()
    expect(screen.getByText(/桥断了/)).toBeTruthy()
  })
})

describe('模型策略写失败：不静默、不本地先切走；重试成功才切回', () => {
  it('信封失败 ⇒ toast 带原因且停在策略页，成功后回主视图并更新选中项', async () => {
    let calls = 0
    stubPocketai({
      getAppConfig: () => 'cloudOnly',
      setAppConfig: () => (++calls === 1 ? { ok: false, error: '写不进去' } : true)
    })
    mountMenu()
    await flush()
    await openStrategy()
    const localChip = screen.getByText(L('modelStrategy.mode.localOnly.title'))
    await act(async () => {
      fireEvent.click(localChip)
    })
    await flush()
    expect(screen.getByRole('status').textContent).toContain('写不进去')
    // 停在策略页（没切回主视图）：四颗策略按钮都还在
    expect(screen.getByText(L('modelStrategy.mode.cloudOnly.title'))).toBeTruthy()
    // 第二次成功：切回主视图，主行显示新策略
    await act(async () => {
      fireEvent.click(screen.getByText(L('modelStrategy.mode.localOnly.title')))
    })
    await flush()
    expect(screen.getByTestId('composer-plus-strategy').textContent).toContain(
      L('modelStrategy.mode.localOnly.title')
    )
    expect(pocketaiCalls().filter((c) => c.fn === 'setAppConfig').length).toBe(2)
  })

  it('reject 面 ⇒ 同样 toast 带原因', async () => {
    stubPocketai({
      getAppConfig: () => 'cloudOnly',
      setAppConfig: () => Promise.reject(new Error('写策略桥断了'))
    })
    mountMenu()
    await flush()
    await openStrategy()
    await act(async () => {
      fireEvent.click(screen.getByText(L('modelStrategy.mode.localOnly.title')))
    })
    await flush()
    expect(screen.getByRole('status').textContent).toContain('写策略桥断了')
  })
})
