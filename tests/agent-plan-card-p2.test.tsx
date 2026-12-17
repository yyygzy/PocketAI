// Agent 规划 P2 三项（jsdom）：
// 1) 失败可观测性：plan_notice 事件 → 一行轻量提示；
// 2) 计划步骤与 todo 关联：todo_write 的 stepId 归一化、快照保留，重规划卡片显示 todo 状态；
// 3) clarification 待确认卡片：plan 事件带结构化摘要 → 计划卡，「待确认」区默认可见。
// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { fireEvent } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { AgentMessageCard } from '../src/renderer/src/components/agent/AgentMessageCard'
import type { AgentMessage } from '../src/renderer/src/components/agent/agent-shared'
import { DELEGATE_TOOL_NAME } from '../src/shared/delegation-rules'
import { messagesReducer } from '../src/renderer/src/modules/chat/messages-reducer'
import { normalizeTodos, parseTodoClosureSnapshot } from '../src/main/tools/todo-write'
import { zh } from '../src/renderer/src/i18n/zh'
import type { AgentPlanSummary, AgentReplanNotice, AgentStepEvent } from '../src/shared/types'

const PLAN: AgentPlanSummary = {
  goal: '升级依赖并验证测试',
  constraints: ['不能改业务代码'],
  assumptions: ['当前目录是项目根'],
  successCriteria: ['测试全部通过'],
  clarification: '要升级到哪个大版本？',
  steps: [
    { id: '1', title: '查看依赖', doneWhen: '读到 package.json', tools: ['fs.read'] },
    { id: '2', title: '升级依赖', doneWhen: '安装成功', deps: ['1'] }
  ]
}

function event(overrides: Partial<AgentStepEvent> = {}): AgentStepEvent {
  return {
    requestId: 'r1',
    conversationId: 'c1',
    stepIndex: 0,
    type: 'plan',
    text: '**执行计划** 旧文本',
    ...overrides
  }
}

describe('plan 事件 → 计划卡片', () => {
  it('带结构化摘要的 plan 事件变成卡片：text 为空、plan 带上', () => {
    const cards = messagesReducer([], {
      type: 'step',
      event: event({ plan: PLAN }),
      unknownErrorText: '未知错误'
    })
    expect(cards).toHaveLength(1)
    expect(cards[0]!.plan).toEqual(PLAN)
    expect(cards[0]!.text).toBe('')
  })

  it('没有 plan 摘要的 plan 事件被忽略（不落成错误条）', () => {
    const cards = messagesReducer([], {
      type: 'step',
      event: event(),
      unknownErrorText: '未知错误'
    })
    expect(cards).toHaveLength(0)
  })

  it('默认折叠显示标题/目标/步数；展开后出现约束、假设、判据与步骤', () => {
    stubPocketai({})
    const cards = messagesReducer([], {
      type: 'step',
      event: event({ plan: PLAN }),
      unknownErrorText: '未知错误'
    })
    const r = mountWithProviders(<AgentMessageCard m={cards[0]!} />)
    expect(r.baseElement.querySelector('[data-testid="agent-plan-card"]')).toBeTruthy()
    const collapsed = r.baseElement.textContent ?? ''
    expect(collapsed).toContain(zh['agent.plan.title'])
    expect(collapsed).toContain('升级依赖并验证测试')
    expect(collapsed).toContain('2 步')
    expect(collapsed).not.toContain('查看依赖')

    fireEvent.click(r.getByText(zh['agent.plan.title']))
    const expanded = r.baseElement.textContent ?? ''
    expect(expanded).toContain(zh['agent.plan.constraints'])
    expect(expanded).toContain('不能改业务代码')
    expect(expanded).toContain(zh['agent.plan.assumptions'])
    expect(expanded).toContain('当前目录是项目根')
    expect(expanded).toContain(zh['agent.plan.successCriteria'])
    expect(expanded).toContain('测试全部通过')
    expect(expanded).toContain('查看依赖')
    expect(expanded).toContain('完成判据：读到 package.json')
    expect(expanded).toContain('升级依赖')
    r.unmount()
  })
})

describe('计划卡片实时进度', () => {
  it('todo 事件回填计划卡：头部进度、步骤状态与依赖/工具随 todo 更新', () => {
    stubPocketai({})
    const planCards = messagesReducer([], {
      type: 'step',
      event: event({ plan: PLAN }),
      unknownErrorText: '未知错误'
    })
    const cards = messagesReducer(planCards, {
      type: 'step',
      event: event({
        type: 'todo',
        stepIndex: 1,
        todos: [
          { content: '查看依赖', status: 'completed', stepId: '1' },
          { content: '升级依赖', status: 'in_progress', stepId: '2' }
        ]
      }),
      unknownErrorText: '未知错误'
    })
    expect(cards).toHaveLength(2)
    expect(cards[0]!.planTodos).toHaveLength(2)
    expect(cards[1]!.todos).toHaveLength(2)

    const r = mountWithProviders(<AgentMessageCard m={cards[0]!} />)
    expect(r.baseElement.querySelector('[data-testid="agent-plan-progress"]')!.textContent).toContain('1/2 已完成')
    fireEvent.click(r.getByText(zh['agent.plan.title']))
    const steps = r.baseElement.querySelectorAll('ol li')
    expect(steps[0]!.getAttribute('data-plan-step-status')).toBe('completed')
    expect(steps[0]!.textContent).toContain('fs.read')
    expect(steps[1]!.getAttribute('data-plan-step-status')).toBe('in_progress')
    expect(steps[1]!.textContent).toContain('依赖：1')
    r.unmount()
  })
})

describe('U-04③ 委派返回卡子会话入口', () => {
  const delegateText = '【子代理 researcher（独立会话 1234abcd）】调研完成'

  const delegatedCard: AgentMessage = {
    id: 'delegate-res',
    role: 'tool',
    text: delegateText,
    stepIndex: 2,
    toolResult: {
      toolCallId: 'call-1',
      content: delegateText,
      isError: false,
      name: DELEGATE_TOOL_NAME,
      arguments: ''
    } as unknown as AgentMessage['toolResult']
  }

  it('前缀唯一命中时渲染入口并回传解析后的会话 id', () => {
    stubPocketai({})
    const onOpen = vi.fn()
    const r = mountWithProviders(
      <AgentMessageCard
        m={delegatedCard}
        onOpenSubSession={onOpen}
        resolveSubSessions={(prefixes) => (prefixes.length === 1 ? [{ id: `conv-${prefixes[0]}` }] : [])}
      />
    )
    const btn = r.getByTestId('agent-msg-open-sub-delegate-res-0')
    expect(btn.textContent).toBe(zh['agent.openSubSession'])
    expect(btn.getAttribute('title')).toBe('conv-1234abcd')
    fireEvent.click(btn)
    expect(onOpen).toHaveBeenCalledWith('conv-1234abcd')
    r.unmount()
  })

  it('前缀解析不出唯一子会话时不渲染入口', () => {
    stubPocketai({})
    const r = mountWithProviders(
      <AgentMessageCard m={delegatedCard} onOpenSubSession={vi.fn()} resolveSubSessions={() => []} />
    )
    expect(r.queryByTestId('agent-msg-open-sub-delegate-res-0')).toBeNull()
    r.unmount()
  })
})

describe('clarification 待确认区', () => {
  it('clarification 非空时默认（不展开）就显示待确认问题与回复提示', () => {
    stubPocketai({})
    const cards = messagesReducer([], {
      type: 'step',
      event: event({ plan: PLAN }),
      unknownErrorText: '未知错误'
    })
    const r = mountWithProviders(<AgentMessageCard m={cards[0]!} />)
    const box = r.baseElement.querySelector('[data-testid="agent-plan-clarification"]')
    expect(box).toBeTruthy()
    const text = box!.textContent ?? ''
    expect(text).toContain(zh['agent.plan.clarification.title'])
    expect(text).toContain('要升级到哪个大版本？')
    expect(text).toContain(zh['agent.plan.clarification.hint'])
    r.unmount()
  })

  it('clarification 为空时没有待确认区', () => {
    stubPocketai({})
    const cards = messagesReducer([], {
      type: 'step',
      event: event({ plan: { ...PLAN, clarification: '' } }),
      unknownErrorText: '未知错误'
    })
    const r = mountWithProviders(<AgentMessageCard m={cards[0]!} />)
    expect(r.baseElement.querySelector('[data-testid="agent-plan-clarification"]')).toBeNull()
    r.unmount()
  })
})

describe('plan_notice 失败提示条', () => {
  it('规划失败与重规划失败各显示对应提示与细节', () => {
    stubPocketai({})
    for (const [stage, key] of [
      ['plan', 'agent.planNotice.planFailed'],
      ['replan', 'agent.planNotice.replanFailed']
    ] as const) {
      const cards = messagesReducer([], {
        type: 'step',
        event: event({
          type: 'plan_notice',
          planNotice: { stage, status: 'failed', reason: 'llm_error', detail: '连接被重置' }
        }),
        unknownErrorText: '未知错误'
      })
      expect(cards).toHaveLength(1)
      const r = mountWithProviders(<AgentMessageCard m={cards[0]!} />)
      const root = r.baseElement.querySelector('[data-testid="agent-plan-notice"]')
      expect(root?.getAttribute('data-plan-notice-stage')).toBe(stage)
      expect(root?.textContent).toContain(zh[key])
      expect(root?.textContent).toContain('连接被重置')
      r.unmount()
    }
  })
})

describe('重规划卡片里的 todo 状态', () => {
  it('展开后每个步骤带 todo 状态标签；无状态的不硬塞', () => {
    stubPocketai({})
    const notice: AgentReplanNotice = {
      trigger: 'tool_failures',
      detail: '连续 2 步工具失败',
      structured: true,
      completed: [{ id: '1', title: '查看依赖', todoStatus: 'completed' }],
      remaining: [
        { id: '2', title: '改用 npm 安装', doneWhen: '安装成功', todoStatus: 'in_progress' },
        { id: '3', title: '运行测试' }
      ]
    }
    const cards = messagesReducer([], {
      type: 'step',
      event: event({ type: 'replan', stepIndex: 3, replan: notice }),
      unknownErrorText: '未知错误'
    })
    const r = mountWithProviders(<AgentMessageCard m={cards[0]!} />)
    fireEvent.click(r.getByText(zh['agent.replan.title']))
    const text = r.baseElement.textContent ?? ''
    expect(text).toContain(`查看依赖（${zh['agent.replan.todoStatus.completed']}）`)
    expect(text).toContain(`改用 npm 安装（${zh['agent.replan.todoStatus.in_progress']}）`)
    expect(text).toContain('运行测试')
    expect(text).not.toContain(`运行测试（${zh['agent.replan.todoStatus.pending']}）`)
    r.unmount()
  })
})

describe('todo_write 的 stepId 关联', () => {
  it('normalizeTodos 保留 stepId（去空白、截断），非法值丢弃', () => {
    const todos = normalizeTodos([
      { content: '查看依赖', status: 'completed', stepId: ' 1 ' },
      { content: '升级依赖', status: 'in_progress', stepId: '' },
      { content: '运行测试', status: 'pending', stepId: 123 }
    ])
    expect(todos[0]!.stepId).toBe('1')
    expect(todos[1]!.stepId).toBeUndefined()
    expect(todos[2]!.stepId).toBeUndefined()
    expect(normalizeTodos([{ content: 'x', status: 'pending', stepId: 'a'.repeat(80) }])[0]!.stepId).toHaveLength(40)
  })

  it('快照解析保留 stepId，并在提醒文本里带出步骤 id', () => {
    const snapshot = parseTodoClosureSnapshot(
      JSON.stringify({
        ok: true,
        allDone: false,
        items: [{ content: '查看依赖', status: 'completed', stepId: '1' }],
        remainingItems: [{ content: '升级依赖', status: 'pending', stepId: '2' }]
      })
    )
    expect(snapshot?.items[0]!.stepId).toBe('1')
    expect(snapshot?.remainingItems[0]!.stepId).toBe('2')
  })
})
