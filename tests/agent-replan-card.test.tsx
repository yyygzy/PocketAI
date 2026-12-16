// 局部重规划折叠卡片（P2）：replan 事件带结构化摘要时，渲染端画折叠卡片
// （触发原因 + 剩余步骤变化），不再把整段注入提示词铺在聊天区；旧事件仍按纯文本提示条展示。
// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { fireEvent } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { AgentMessageCard } from '../src/renderer/src/components/agent/AgentMessageCard'
import { messagesReducer } from '../src/renderer/src/modules/chat/messages-reducer'
import { zh } from '../src/renderer/src/i18n/zh'
import type { AgentReplanNotice, AgentStepEvent } from '../src/shared/types'

const NOTICE: AgentReplanNotice = {
  trigger: 'tool_failures',
  detail: '连续 2 步工具失败：shell_exec / shell_exec',
  structured: true,
  completed: [{ id: '1', title: '查看依赖', doneWhen: '读到 package.json' }],
  remaining: [{ id: '2', title: '改用 npm 安装', doneWhen: '安装成功' }],
  previousRemainingCount: 2,
  invalidatedAssumptions: ['包管理器是 pnpm'],
  note: '环境里没有 pnpm'
}

function event(overrides: Partial<AgentStepEvent> = {}): AgentStepEvent {
  return {
    requestId: 'r1',
    conversationId: 'c1',
    stepIndex: 3,
    type: 'replan',
    text: '[局部重规划] 一大段注入提示词',
    ...overrides
  }
}

describe('replan 事件 → 折叠卡片', () => {
  it('带结构化摘要的事件变成卡片：text 为空、replan 带上，不再铺整段文本', () => {
    const cards = messagesReducer([], {
      type: 'step',
      event: event({ replan: NOTICE }),
      unknownErrorText: '未知错误'
    })
    expect(cards).toHaveLength(1)
    expect(cards[0]!.replan).toEqual(NOTICE)
    expect(cards[0]!.text).toBe('')
  })

  it('默认折叠：只显示标题、触发原因与剩余步骤变化，明细不出现；展开后明细可见', () => {
    stubPocketai({})
    const cards = messagesReducer([], {
      type: 'step',
      event: event({ replan: NOTICE }),
      unknownErrorText: '未知错误'
    })
    const r = mountWithProviders(<AgentMessageCard m={cards[0]!} />)
    const root = r.baseElement.querySelector('[data-testid="agent-replan-card"]')
    expect(root).toBeTruthy()
    const text = r.baseElement.textContent ?? ''
    expect(text).toContain(zh['agent.replan.title'])
    expect(text).toContain(zh['agent.replan.trigger.toolFailures'])
    expect(text).toContain('剩余步骤：2 → 1')
    // 折叠时不显示注入文本、明细与步骤
    expect(text).not.toContain('一大段注入提示词')
    expect(text).not.toContain('改用 npm 安装')
    expect(text).not.toContain('包管理器是 pnpm')

    fireEvent.click(r.getByText(zh['agent.replan.title']))
    const expanded = r.baseElement.textContent ?? ''
    expect(expanded).toContain('连续 2 步工具失败')
    expect(expanded).toContain(zh['agent.replan.completed'])
    expect(expanded).toContain('查看依赖')
    expect(expanded).toContain(zh['agent.replan.remaining'])
    expect(expanded).toContain('改用 npm 安装')
    expect(expanded).toContain('完成判据：安装成功')
    expect(expanded).toContain('包管理器是 pnpm')
    expect(expanded).toContain('环境里没有 pnpm')
    expect(expanded).not.toContain('一大段注入提示词')
    r.unmount()
  })

  it('legacy 兜底摘要：标记为文本建议，展开只给调整说明，不出现步骤清单', () => {
    stubPocketai({})
    const notice: AgentReplanNotice = {
      trigger: 'user_interjection',
      detail: '先跑 lint',
      structured: false,
      completed: [],
      remaining: [],
      note: '建议先跑 lint 再继续升级'
    }
    const cards = messagesReducer([], {
      type: 'step',
      event: event({ replan: notice }),
      unknownErrorText: '未知错误'
    })
    const r = mountWithProviders(<AgentMessageCard m={cards[0]!} />)
    const collapsed = r.baseElement.textContent ?? ''
    expect(collapsed).toContain(zh['agent.replan.trigger.interjection'])
    expect(collapsed).toContain(zh['agent.replan.fallback'])
    fireEvent.click(r.getByText(zh['agent.replan.title']))
    const expanded = r.baseElement.textContent ?? ''
    expect(expanded).toContain('建议先跑 lint 再继续升级')
    expect(expanded).not.toContain(zh['agent.replan.remaining'])
    r.unmount()
  })

  it('没有结构化摘要的旧 replan 事件仍按 💡 纯文本提示条展示', () => {
    const cards = messagesReducer([], {
      type: 'step',
      event: event({ text: '已达步数上限，正在评估进度并重新规划（追加 5 步预算）…' }),
      unknownErrorText: '未知错误'
    })
    expect(cards).toHaveLength(1)
    expect(cards[0]!.replan).toBeUndefined()
    expect(cards[0]!.text).toContain('💡')
    expect(cards[0]!.text).toContain('已达步数上限')
  })
})
