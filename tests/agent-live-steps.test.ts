// Agent 运行实时步骤条 liveSteps 归约纯函数测试
import { describe, expect, it } from 'vitest'
import { reduceLiveSteps, LIVE_STEPS_MAX, LIVE_STEP_PAYLOAD_MAX, type LiveStep } from '../src/renderer/src/components/agent/agent-shared'

const ev = (stepIndex: number, type: string, toolName?: string, args?: string, callId = 'tc1') => ({
  stepIndex,
  type,
  toolCall: toolName
    ? { id: callId, type: 'function' as const, function: { name: toolName, arguments: args ?? '{}' } }
    : undefined
})

describe('reduceLiveSteps', () => {
  it('白名单类型追加 chip；工具步携带工具名', () => {
    let steps: LiveStep[] = []
    steps = reduceLiveSteps(steps, ev(1, 'thought'))
    steps = reduceLiveSteps(steps, ev(1, 'tool_call', 'shell_exec'))
    steps = reduceLiveSteps(steps, ev(1, 'tool_result'))
    expect(steps).toEqual([
      { stepIndex: 1, type: 'thought', toolName: undefined, role: undefined, callId: undefined },
      { stepIndex: 1, type: 'tool_call', toolName: 'shell_exec', role: undefined, callId: 'tc1', deepSearch: false },
      { stepIndex: 1, type: 'tool_result', toolName: undefined, role: undefined, callId: undefined }
    ])
  })

  it('非白名单类型（user/todo/final）原样返回（引用不变）', () => {
    const prev: LiveStep[] = [{ stepIndex: 1, type: 'thought' }]
    for (const t of ['user', 'todo', 'final']) {
      expect(reduceLiveSteps(prev, ev(2, t))).toBe(prev)
    }
  })

  it('同 stepIndex 同类型覆盖（thought 占位→正式不重复）', () => {
    let steps: LiveStep[] = []
    steps = reduceLiveSteps(steps, ev(1, 'thought'))
    steps = reduceLiveSteps(steps, ev(1, 'thought'))
    expect(steps).toHaveLength(1)
    // 同 index 不同类型不覆盖
    steps = reduceLiveSteps(steps, ev(1, 'tool_call', 'x'))
    expect(steps).toHaveLength(2)
  })

  it('同一步里的两条**不同调用**各留一条 chip（145 的并行委派；按 callId 去重，不按"同步骤同类型"）', () => {
    let steps: LiveStep[] = []
    steps = reduceLiveSteps(steps, ev(2, 'tool_call', 'delegate_task', '{"role":"researcher","task":"a"}', 'call_a'))
    steps = reduceLiveSteps(steps, ev(2, 'tool_call', 'delegate_task', '{"role":"writer","task":"b"}', 'call_b'))
    expect(steps).toHaveLength(2)
    expect(steps.map((s) => s.role)).toEqual(['researcher', 'writer'])
    // 反向对照：同一个 callId 再来一次（重试/重复 emit）仍然只留一条
    steps = reduceLiveSteps(steps, ev(2, 'tool_call', 'delegate_task', '{"role":"writer","task":"b"}', 'call_b'))
    expect(steps).toHaveLength(2)
  })

  it('超出上限丢最旧', () => {
    let steps: LiveStep[] = []
    for (let i = 1; i <= LIVE_STEPS_MAX + 5; i++) {
      steps = reduceLiveSteps(steps, ev(i, 'thought'))
    }
    expect(steps).toHaveLength(LIVE_STEPS_MAX)
    expect(steps[0]!.stepIndex).toBe(6)
    expect(steps[steps.length - 1]!.stepIndex).toBe(LIVE_STEPS_MAX + 5)
  })

  it('web_search 参数 depth=deep → deepSearch=true；其它工具/畸形参数为 false', () => {
    const deep = reduceLiveSteps([], ev(1, 'tool_call', 'web_search', '{"query":"q","depth":"deep"}'))
    expect(deep[0]!.deepSearch).toBe(true)
    const quick = reduceLiveSteps([], ev(1, 'tool_call', 'web_search', '{"query":"q"}'))
    expect(quick[0]!.deepSearch).toBe(false)
    const broken = reduceLiveSteps([], ev(1, 'tool_call', 'web_search', '{not json'))
    expect(broken[0]!.deepSearch).toBe(false)
    const other = reduceLiveSteps([], ev(1, 'tool_call', 'shell_exec', '{"depth":"deep"}'))
    expect(other[0]!.deepSearch).toBe(false)
  })

  it('保留运行中载荷：思考/入参/结果/错误/重规划都进 chip，完整明细仍留给 trace', () => {
    let steps: LiveStep[] = []
    steps = reduceLiveSteps(steps, { stepIndex: 1, type: 'thought', text: '先看看文件' })
    steps = reduceLiveSteps(steps, {
      stepIndex: 2,
      type: 'tool_call',
      toolCall: { id: 'c1', type: 'function', function: { name: 'fs_read', arguments: '{"path":"a.txt"}' } }
    })
    steps = reduceLiveSteps(steps, {
      stepIndex: 3,
      type: 'tool_result',
      toolResult: { toolCallId: 'c1', name: 'fs_read', content: 'hello', isError: false }
    })
    steps = reduceLiveSteps(steps, { stepIndex: 4, type: 'error', error: 'boom' })
    steps = reduceLiveSteps(steps, {
      stepIndex: 5,
      type: 'replan',
      replan: { trigger: 'tool_failures', structured: false, completed: [], remaining: [], note: '换个路子' }
    })

    expect(steps.map((s) => s.text ?? s.args ?? s.result ?? s.error ?? s.replanNote)).toEqual([
      '先看看文件',
      '{"path":"a.txt"}',
      'hello',
      'boom',
      '换个路子'
    ])
    expect(steps[2]!.toolName).toBe('fs_read')
  })

  it('空对象不算载荷；超长载荷只留预览上限并带省略号', () => {
    const empty = reduceLiveSteps([], {
      stepIndex: 1,
      type: 'tool_call',
      toolCall: { id: 'c', type: 'function', function: { name: 'noop', arguments: '{}' } }
    })
    expect(empty[0]!.args).toBeUndefined()

    const long = 'x'.repeat(LIVE_STEP_PAYLOAD_MAX + 10)
    const capped = reduceLiveSteps([], { stepIndex: 2, type: 'thought', text: long })
    expect(capped[0]!.text).toHaveLength(LIVE_STEP_PAYLOAD_MAX + 1)
    expect(capped[0]!.text!.endsWith('…')).toBe(true)
  })
})
