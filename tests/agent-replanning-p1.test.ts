// 局部重规划 P1：触发阈值 / 提示词 / 解析 / 合并 / 注入文本
import { describe, it, expect } from 'vitest'
import {
  buildLocalReplanNotice,
  buildLocalReplanSystemPrompt,
  buildLocalReplanUserPrompt,
  completedStepIdsFromTodo,
  detectPlanTodoDrift,
  isUserCorrection,
  mergeLocalReplan,
  parseLocalReplanResult,
  renderLocalReplanInjection,
  shouldTriggerLocalReplan,
  todoStatusForStep,
  LOCAL_REPLAN_FAILURE_THRESHOLD,
  MAX_LOCAL_REPLANS,
  type LocalReplanOutput
} from '../src/main/agent/replanning'
import { MAX_PLAN_STEPS, type AgentPlan } from '../src/main/agent/planning'
import type { TodoClosureSnapshot } from '../src/main/tools/todo-write'

function makePlan(overrides?: Partial<AgentPlan>): AgentPlan {
  return {
    analysis: {
      goal: '升级依赖并验证测试',
      constraints: ['不能改业务代码'],
      assumptions: ['当前目录是项目根', '包管理器是 pnpm'],
      successCriteria: ['测试全部通过'],
      clarification: ''
    },
    steps: [
      { id: '1', title: '查看依赖', doneWhen: '读到 package.json', deps: [], tools: ['fs.read'] },
      { id: '2', title: '升级依赖', doneWhen: '安装成功', deps: ['1'], tools: ['shell.exec'] },
      { id: '3', title: '运行测试', doneWhen: '退出码为 0', deps: ['2'], tools: ['shell.exec'] }
    ],
    ...overrides
  }
}

function makeTodo(
  items: { content: string; status: 'pending' | 'in_progress' | 'completed'; stepId?: string }[]
): TodoClosureSnapshot {
  const completed = items.filter((i) => i.status === 'completed').length
  const inProgress = items.filter((i) => i.status === 'in_progress').length
  const pending = items.filter((i) => i.status === 'pending').length
  const remainingItems = items.filter((i) => i.status !== 'completed')
  return {
    ok: true,
    total: items.length,
    completed,
    inProgress,
    pending,
    allDone: remainingItems.length === 0,
    items,
    remainingItems
  }
}

describe('shouldTriggerLocalReplan', () => {
  it('连续失败达到阈值才触发', () => {
    expect(shouldTriggerLocalReplan({ consecutiveFailedToolSteps: 0, localReplanCount: 0 })).toBe(false)
    expect(
      shouldTriggerLocalReplan({ consecutiveFailedToolSteps: LOCAL_REPLAN_FAILURE_THRESHOLD - 1, localReplanCount: 0 })
    ).toBe(false)
    expect(
      shouldTriggerLocalReplan({ consecutiveFailedToolSteps: LOCAL_REPLAN_FAILURE_THRESHOLD, localReplanCount: 0 })
    ).toBe(true)
  })

  it('超过次数上限后不再触发', () => {
    expect(shouldTriggerLocalReplan({ consecutiveFailedToolSteps: 5, localReplanCount: MAX_LOCAL_REPLANS })).toBe(false)
    expect(shouldTriggerLocalReplan({ consecutiveFailedToolSteps: 5, localReplanCount: MAX_LOCAL_REPLANS - 1 })).toBe(true)
    expect(
      shouldTriggerLocalReplan({ consecutiveFailedToolSteps: 5, localReplanCount: 0, maxLocalReplans: 0 })
    ).toBe(false)
  })
})

describe('新增触发信号', () => {
  it('用户明确否定与计划偏离都能触发，且仍受次数上限约束', () => {
    expect(shouldTriggerLocalReplan({ localReplanCount: 0, userCorrection: true })).toBe(true)
    expect(shouldTriggerLocalReplan({ localReplanCount: 0, planDrift: true })).toBe(true)
    expect(shouldTriggerLocalReplan({ localReplanCount: MAX_LOCAL_REPLANS, userCorrection: true })).toBe(false)
    expect(shouldTriggerLocalReplan({ localReplanCount: MAX_LOCAL_REPLANS - 1, planDrift: true })).toBe(true)
  })

  it('isUserCorrection 只认明确纠偏措辞，普通补充不算否定', () => {
    expect(isUserCorrection('不对，应该先跑测试')).toBe(true)
    expect(isUserCorrection('别这样，改成 npm')).toBe(true)
    expect(isUserCorrection('顺便把临时文件也删掉')).toBe(false)
  })

  it('detectPlanTodoDrift 要计划/todo 双方存在且长期无进展', () => {
    expect(
      detectPlanTodoDrift(
        makePlan(),
        makeTodo([{ content: '查看依赖', status: 'pending' }, { content: '升级依赖', status: 'pending' }]),
        4
      )
    ).toBe(true)
    expect(
      detectPlanTodoDrift(
        makePlan(),
        makeTodo([{ content: '查看依赖', status: 'pending' }, { content: '升级依赖', status: 'pending' }]),
        3
      )
    ).toBe(false)
    expect(
      detectPlanTodoDrift(
        makePlan(),
        makeTodo([{ content: '查看依赖', status: 'completed', stepId: '1' }]),
        4
      )
    ).toBe(false)
    expect(detectPlanTodoDrift(null, makeTodo([{ content: '查看依赖', status: 'pending' }]), 4)).toBe(false)
  })
})

describe('completedStepIdsFromTodo', () => {
  it('按标题（忽略空白与大小写）匹配已完成步骤', () => {
    const plan = makePlan()
    const todo = makeTodo([
      { content: ' 查看依赖 ', status: 'completed' },
      { content: '升级依赖', status: 'in_progress' }
    ])
    const done = completedStepIdsFromTodo(plan, todo)
    expect([...done]).toEqual(['1'])
  })

  it('无计划或无 todo 时返回空集', () => {
    expect(completedStepIdsFromTodo(null, makeTodo([{ content: '查看依赖', status: 'completed' }])).size).toBe(0)
    expect(completedStepIdsFromTodo(makePlan(), null).size).toBe(0)
  })
})

describe('局部重规划提示词', () => {
  it('system 提示词包含保留已完成步骤、推翻假设与 JSON 输出约定', () => {
    const prompt = buildLocalReplanSystemPrompt()
    expect(prompt).toContain('已完成步骤不得重做')
    expect(prompt).toContain('invalidatedAssumptions')
    expect(prompt).toContain('"replan": false')
    expect(prompt).toContain('只输出一个 JSON 对象')
  })

  it('user 提示词带上计划完成标记、触发原因、工具结果与可用工具', () => {
    const plan = makePlan()
    const text = buildLocalReplanUserPrompt({
      userRequest: '把依赖升级并跑通测试',
      assistantRole: '助手：小墨',
      plan,
      completedStepIds: new Set(['1']),
      trigger: 'tool_failures',
      triggerDetail: '连续 2 步工具全部失败（最近：shell.exec）',
      recentToolResults: [{ name: 'shell.exec', content: 'pnpm: command not found', isError: true }],
      tools: [{ id: 'shell.exec', description: '执行命令' }],
      workspaceDir: 'D:/proj/demo'
    })
    expect(text).toContain('把依赖升级并跑通测试')
    expect(text).toContain('助手：小墨')
    expect(text).toContain('D:/proj/demo')
    expect(text).toContain('- [已完成] (1) 查看依赖')
    expect(text).toContain('- [未完成] (2) 升级依赖')
    expect(text).toContain('工具执行连续失败：连续 2 步工具全部失败')
    expect(text).toContain('- shell.exec [ERROR]：pnpm: command not found')
    expect(text).toContain('- shell.exec：执行命令')
  })

  it('用户插话触发时写明新要求，无计划时提示从当前情况给出剩余步骤', () => {
    const text = buildLocalReplanUserPrompt({
      userRequest: '整理目录',
      plan: null,
      completedStepIds: new Set(),
      trigger: 'user_interjection',
      triggerDetail: '顺便把临时文件也删掉',
      recentToolResults: [],
      tools: []
    })
    expect(text).toContain('用户在运行中补充了要求：顺便把临时文件也删掉')
    expect(text).toContain('尚无结构化计划')
  })
  it('步数触顶/用户否定/计划偏离各有独立触发原因文案', () => {
    const base = {
      userRequest: '继续任务',
      plan: makePlan(),
      completedStepIds: new Set<string>(),
      recentToolResults: [],
      tools: []
    }
    expect(
      buildLocalReplanUserPrompt({ ...base, trigger: 'step_budget', triggerDetail: '已达步数上限（10/10）' })
    ).toContain('已达步数上限：已达步数上限（10/10）')
    expect(
      buildLocalReplanUserPrompt({ ...base, trigger: 'user_correction', triggerDetail: '不对，改成 npm' })
    ).toContain('用户明确否定当前做法：不对，改成 npm')
    expect(
      buildLocalReplanUserPrompt({ ...base, trigger: 'plan_drift', triggerDetail: 'todo 长期无进展' })
    ).toContain('计划与 todo 长期偏离：todo 长期无进展')

    expect(
      renderLocalReplanInjection(makePlan(), {
        trigger: 'step_budget',
        completedStepIds: new Set(),
        invalidatedAssumptions: [],
        note: ''
      })
    ).toContain('触发原因：已达步数上限')
  })
})

describe('parseLocalReplanResult', () => {
  const allowedToolIds = new Set(['fs.read', 'shell.exec', 'fs.delete'])

  it('replan=false、无需调整与空串都返回 none', () => {
    expect(parseLocalReplanResult('{"replan": false}').kind).toBe('none')
    expect(parseLocalReplanResult('{"needReplan":false}').kind).toBe('none')
    expect(parseLocalReplanResult('无需调整').kind).toBe('none')
    expect(parseLocalReplanResult('无需重规划。').kind).toBe('none')
    expect(parseLocalReplanResult('   ').kind).toBe('none')
  })

  it('解析 revisedSteps 并过滤不存在工具与依赖', () => {
    const raw = JSON.stringify({
      replan: true,
      invalidatedAssumptions: ['包管理器是 pnpm', 123, ' '],
      note: '环境里没有 pnpm，改用 npm',
      revisedSteps: [
        { id: '2', title: '改用 npm 安装', doneWhen: '安装成功', deps: ['1'], tools: ['shell.exec', '不存在工具'] },
        { id: '3', title: '运行测试', doneWhen: '退出码为 0', deps: ['2', '99'], tools: ['shell.exec'] }
      ]
    })
    const parsed = parseLocalReplanResult(raw, { allowedToolIds })
    expect(parsed.kind).toBe('structured')
    if (parsed.kind !== 'structured') return
    expect(parsed.output.note).toBe('环境里没有 pnpm，改用 npm')
    expect(parsed.output.invalidatedAssumptions).toEqual(['包管理器是 pnpm'])
    expect(parsed.output.steps).toHaveLength(2)
    expect(parsed.output.steps[0]!.tools).toEqual(['shell.exec'])
    expect(parsed.output.steps[1]!.deps).toEqual(['2'])
  })

  it('没有可用修订步骤时视为无需调整', () => {
    expect(parseLocalReplanResult('{"replan":true,"revisedSteps":[]}').kind).toBe('none')
    expect(parseLocalReplanResult('{"replan":true,"revisedSteps":[{"tools":["fs.read"]}]}').kind).toBe('none')
  })

  it('非 JSON 纯文本回退为 legacy', () => {
    const parsed = parseLocalReplanResult('先改用 npm，再重新跑测试')
    expect(parsed).toEqual({ kind: 'legacy', text: '先改用 npm，再重新跑测试' })
  })
})

describe('mergeLocalReplan', () => {
  const output: LocalReplanOutput = {
    steps: [
      { id: '2', title: '改用 npm 安装', doneWhen: '安装成功', deps: ['1'], tools: ['shell.exec'] },
      { id: '3', title: '运行测试', doneWhen: '退出码为 0', deps: ['2'], tools: ['shell.exec'] }
    ],
    invalidatedAssumptions: ['包管理器是 pnpm'],
    note: '改用 npm'
  }

  it('保留已完成步骤置前、剔除被推翻的假设并过滤依赖', () => {
    const merged = mergeLocalReplan(makePlan(), output, new Set(['1']))
    expect(merged).not.toBeNull()
    if (!merged) return
    expect(merged.steps.map((s) => s.id)).toEqual(['1', '2', '3'])
    expect(merged.steps[0]!.title).toBe('查看依赖')
    expect(merged.analysis.assumptions).toEqual(['当前目录是项目根'])
    expect(merged.analysis.goal).toBe('升级依赖并验证测试')
  })

  it('修订步骤与已完成步骤按 id 或标题去重', () => {
    const merged = mergeLocalReplan(
      makePlan(),
      {
        steps: [
          { id: '1', title: '别的标题', doneWhen: '', deps: [], tools: [] },
          { id: 'x', title: '查看依赖', doneWhen: '', deps: [], tools: [] },
          { id: '2', title: '新步骤', doneWhen: '', deps: ['1', '2'], tools: [] }
        ],
        invalidatedAssumptions: [],
        note: ''
      },
      new Set(['1'])
    )
    expect(merged?.steps.map((s) => s.title)).toEqual(['查看依赖', '新步骤'])
    // 自依赖被过滤，指向已完成步骤的依赖保留
    expect(merged?.steps[1]!.deps).toEqual(['1'])
  })

  it('总步数不超过 MAX_PLAN_STEPS', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({
      id: `n${i}`,
      title: `新步骤 ${i}`,
      doneWhen: '',
      deps: [],
      tools: []
    }))
    const merged = mergeLocalReplan(makePlan(), { steps: many, invalidatedAssumptions: [], note: '' }, new Set(['1']))
    expect(merged?.steps).toHaveLength(MAX_PLAN_STEPS)
    expect(merged?.steps[0]!.id).toBe('1')
  })

  it('原计划为空时直接使用修订步骤', () => {
    const merged = mergeLocalReplan(null, output, new Set())
    expect(merged?.steps.map((s) => s.id)).toEqual(['2', '3'])
    expect(merged?.analysis.goal).toBe('')
  })

  it('既无保留步骤也无修订步骤时返回 null', () => {
    expect(mergeLocalReplan(null, { steps: [], invalidatedAssumptions: [], note: '' }, new Set())).toBeNull()
  })

  it('修订步骤依赖成环时断环并按依赖重排', () => {
    const merged = mergeLocalReplan(
      null,
      {
        steps: [
          { id: '2', title: '第二步', doneWhen: '', deps: ['3'], tools: [] },
          { id: '3', title: '第三步', doneWhen: '', deps: ['2'], tools: [] }
        ],
        invalidatedAssumptions: [],
        note: ''
      },
      new Set()
    )
    expect(merged?.steps.map((s) => s.id)).toEqual(['2', '3'])
    expect(merged?.steps[0]!.deps).toEqual([])
    expect(merged?.steps[1]!.deps).toEqual(['2'])
  })
})

describe('renderLocalReplanInjection', () => {
  it('区分已完成与剩余步骤，并带出触发原因、被推翻假设与调整说明', () => {
    const merged = mergeLocalReplan(makePlan(), {
      steps: [{ id: '2', title: '改用 npm 安装', doneWhen: '安装成功', deps: ['1'], tools: ['shell.exec'] }],
      invalidatedAssumptions: ['包管理器是 pnpm'],
      note: '环境里没有 pnpm'
    }, new Set(['1']))!
    const text = renderLocalReplanInjection(merged, {
      trigger: 'tool_failures',
      completedStepIds: new Set(['1']),
      invalidatedAssumptions: ['包管理器是 pnpm'],
      note: '环境里没有 pnpm'
    })
    expect(text).toContain('[局部重规划] 触发原因：工具连续失败')
    expect(text).toContain('已完成步骤（不要重做）：')
    expect(text).toContain('- (1) 查看依赖')
    expect(text).toContain('更新后的剩余步骤：')
    expect(text).toContain('- (2) 改用 npm 安装｜完成判据：安装成功｜依赖：1｜工具：shell.exec')
    expect(text).toContain('被推翻的假设：包管理器是 pnpm')
    expect(text).toContain('调整说明：环境里没有 pnpm')
    expect(text).toContain('已完成的步骤不要重做')
  })

  it('用户插话触发时写明原因，无剩余步骤时给出（无）', () => {
    const text = renderLocalReplanInjection(makePlan(), {
      trigger: 'user_interjection',
      completedStepIds: new Set(['1', '2', '3']),
      invalidatedAssumptions: [],
      note: ''
    })
    expect(text).toContain('触发原因：用户运行中补充了新要求')
    expect(text).toContain('更新后的剩余步骤：\n（无）')
  })
})

describe('buildLocalReplanNotice', () => {
  it('结构化结果：保留已完成步骤、给出剩余步骤变化与假设/说明', () => {
    const previous = makePlan()
    const completedStepIds = new Set(['1'])
    const merged = mergeLocalReplan(previous, {
      steps: [{ id: '2', title: '改用 npm 安装', doneWhen: '安装成功', deps: ['1'], tools: ['shell.exec'] }],
      invalidatedAssumptions: ['包管理器是 pnpm'],
      note: '环境里没有 pnpm'
    }, completedStepIds)!
    const notice = buildLocalReplanNotice({
      trigger: 'tool_failures',
      detail: '连续 2 步工具失败：shell_exec / shell_exec',
      previousPlan: previous,
      nextPlan: merged,
      completedStepIds,
      note: '环境里没有 pnpm',
      invalidatedAssumptions: ['包管理器是 pnpm']
    })
    expect(notice.trigger).toBe('tool_failures')
    expect(notice.structured).toBe(true)
    expect(notice.detail).toContain('连续 2 步工具失败')
    expect(notice.previousRemainingCount).toBe(2)
    expect(notice.completed).toEqual([{ id: '1', title: '查看依赖', doneWhen: '读到 package.json' }])
    expect(notice.remaining.map((s) => s.id)).toEqual(['2'])
    expect(notice.remaining[0]!.title).toBe('改用 npm 安装')
    expect(notice.invalidatedAssumptions).toEqual(['包管理器是 pnpm'])
    expect(notice.note).toBe('环境里没有 pnpm')
  })

  it('无原计划时不给 previousRemainingCount；空 detail 不写入', () => {
    const notice = buildLocalReplanNotice({
      trigger: 'user_interjection',
      detail: '   ',
      previousPlan: null,
      nextPlan: makePlan(),
      completedStepIds: new Set()
    })
    expect(notice.previousRemainingCount).toBeUndefined()
    expect(notice.detail).toBeUndefined()
    expect(notice.completed).toEqual([])
    expect(notice.remaining).toHaveLength(3)
  })

  it('legacy 兜底：structured=false，仅带 note 原文，不列步骤', () => {
    const notice = buildLocalReplanNotice({
      trigger: 'user_interjection',
      detail: '先跑 lint',
      previousPlan: makePlan(),
      nextPlan: null,
      completedStepIds: new Set(['1']),
      legacyText: '建议先跑 lint 再继续升级'
    })
    expect(notice.structured).toBe(false)
    expect(notice.completed).toEqual([])
    expect(notice.remaining).toEqual([])
    expect(notice.previousRemainingCount).toBe(2)
    expect(notice.note).toBe('建议先跑 lint 再继续升级')
  })

  it('步骤摘要附上 todo 状态：优先 stepId 关联，缺省按标题匹配', () => {
    const previous = makePlan()
    const completedStepIds = new Set(['1'])
    const merged = mergeLocalReplan(
      previous,
      {
        steps: [
          { id: '2', title: '改用 npm 安装', doneWhen: '安装成功', deps: ['1'], tools: ['shell.exec'] },
          { id: '3', title: '运行测试', doneWhen: '退出码为 0', deps: ['2'], tools: ['shell.exec'] }
        ],
        invalidatedAssumptions: [],
        note: ''
      },
      completedStepIds
    )!
    const notice = buildLocalReplanNotice({
      trigger: 'tool_failures',
      detail: '连续 2 步工具失败',
      previousPlan: previous,
      nextPlan: merged,
      completedStepIds,
      todo: makeTodo([
        { content: '随便写的标题', status: 'completed', stepId: '1' },
        { content: '改用 npm 安装', status: 'in_progress' },
        { content: '还没开始的项', status: 'pending' }
      ])
    })
    expect(notice.completed[0]!.todoStatus).toBe('completed')
    expect(notice.remaining.find((s) => s.id === '2')!.todoStatus).toBe('in_progress')
    // 步骤 3 在 todo 里没有对应项：不硬塞状态
    expect(notice.remaining.find((s) => s.id === '3')!.todoStatus).toBeUndefined()
  })
})

describe('todo 与计划步骤的关联匹配', () => {
  it('stepId 优先：标题不同也能认出来', () => {
    const done = completedStepIdsFromTodo(
      makePlan(),
      makeTodo([{ content: '完全不同的写法', status: 'completed', stepId: '2' }])
    )
    expect([...done]).toEqual(['2'])
  })

  it('带 stepId 的条目只按 id 认，不再按标题误伤别的步骤', () => {
    const done = completedStepIdsFromTodo(
      makePlan(),
      makeTodo([{ content: '查看依赖', status: 'completed', stepId: '2' }])
    )
    expect([...done]).toEqual(['2'])
  })

  it('无 stepId 时退回标题匹配；todoStatusForStep 同样先看 stepId', () => {
    const plan = makePlan()
    const todo = makeTodo([{ content: ' 升级依赖 ', status: 'in_progress' }])
    expect(completedStepIdsFromTodo(plan, todo).size).toBe(0)
    expect(todoStatusForStep(plan.steps[1]!, todo)).toBe('in_progress')
    expect(todoStatusForStep(plan.steps[0]!, todo)).toBeUndefined()
    expect(todoStatusForStep(plan.steps[0]!, null)).toBeUndefined()
  })
})
