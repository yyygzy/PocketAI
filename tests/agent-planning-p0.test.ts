// 规划阶段 P0：规划器上下文补全 / 结构化计划解析 / 问题分析规则 / 计划渲染
import { describe, it, expect } from 'vitest'
import {
  buildPlanClosureReminder,
  buildPlanSummary,
  buildPlanSystemPrompt,
  normalizeStepOrder,
  parsePlanResult,
  renderPlanInjection,
  renderPlanMarkdown,
  MAX_PLAN_STEPS
} from '../src/main/agent/planning'
import type { TodoClosureSnapshot } from '../src/main/tools/todo-write'

describe('buildPlanSystemPrompt', () => {
  const baseInput = {
    userRequest: '把项目依赖升级并跑通测试',
    assistantRole: '助手：小墨\n你是严谨的工程助手',
    tools: [
      { id: 'fs.read', description: '读取文件' },
      { id: 'shell.exec', description: '执行命令' }
    ],
    knowledgeContext: '项目使用 pnpm 管理依赖',
    memoryContext: '用户偏好 TypeScript 严格模式',
    workspaceDir: 'D:/proj/demo'
  }

  it('包含问题分析规则与结构化输出约定', () => {
    const prompt = buildPlanSystemPrompt(baseInput)
    expect(prompt).toContain('先做问题分析')
    expect(prompt).toContain('歧义处理')
    expect(prompt).toContain('成功判据必须可验证')
    expect(prompt).toContain('"needPlan": false')
    expect(prompt).toContain('"doneWhen"')
    expect(prompt).toContain('"deps"')
    expect(prompt).toContain('"clarification"')
    expect(prompt).toContain('只输出一个 JSON 对象')
  })

  it('把助手角色、工具面、工作目录、知识库与记忆交给规划器', () => {
    const prompt = buildPlanSystemPrompt(baseInput)
    expect(prompt).toContain('把项目依赖升级并跑通测试')
    expect(prompt).toContain('助手：小墨')
    expect(prompt).toContain('你是严谨的工程助手')
    expect(prompt).toContain('- fs.read：读取文件')
    expect(prompt).toContain('- shell.exec：执行命令')
    expect(prompt).toContain('只能使用上面列出的工具')
    expect(prompt).toContain('D:/proj/demo')
    expect(prompt).toContain('项目使用 pnpm 管理依赖')
    expect(prompt).toContain('用户偏好 TypeScript 严格模式')
  })

  it('可选上下文缺失时不出现空区块', () => {
    const prompt = buildPlanSystemPrompt({
      userRequest: '帮我整理这个目录',
      tools: [{ id: 'fs.list', description: '列目录' }]
    })
    expect(prompt).not.toContain('## 助手角色')
    expect(prompt).not.toContain('## 工作目录')
    expect(prompt).not.toContain('## 相关知识库片段')
    expect(prompt).not.toContain('## 相关记忆')
  })

  it('超长上下文被截断，不把整份资料塞给规划器', () => {
    const prompt = buildPlanSystemPrompt({
      ...baseInput,
      knowledgeContext: '库'.repeat(5000),
      memoryContext: '记'.repeat(5000)
    })
    expect(prompt.length).toBeLessThan(6000)
    expect(prompt).toContain('…')
  })
})

describe('parsePlanResult', () => {
  const allowedToolIds = new Set(['fs.read', 'shell.exec', 'todo_write'])

  it('解析结构化计划并保留分析字段', () => {
    const raw = JSON.stringify({
      needPlan: true,
      goal: '升级依赖并验证测试',
      constraints: ['不能改动 lockfile 以外的配置'],
      assumptions: ['当前目录就是项目根'],
      successCriteria: ['依赖升级完成且测试全部通过'],
      clarification: '',
      steps: [
        { id: '1', title: '查看依赖清单', doneWhen: '读到 package.json', deps: [], tools: ['fs.read'] },
        {
          id: '2',
          title: '升级依赖',
          doneWhen: '安装成功无报错',
          deps: ['1'],
          tools: ['shell.exec', '不存在工具']
        },
        { id: '3', title: '运行测试', doneWhen: '测试命令退出码为 0', deps: ['2', '99'], tools: ['shell.exec'] }
      ]
    })
    const parsed = parsePlanResult(raw, { allowedToolIds })
    expect(parsed.kind).toBe('structured')
    if (parsed.kind !== 'structured') return
    const { analysis, steps } = parsed.plan
    expect(analysis.goal).toBe('升级依赖并验证测试')
    expect(analysis.constraints).toEqual(['不能改动 lockfile 以外的配置'])
    expect(analysis.assumptions).toEqual(['当前目录就是项目根'])
    expect(analysis.successCriteria).toEqual(['依赖升级完成且测试全部通过'])
    expect(analysis.clarification).toBe('')
    expect(steps).toHaveLength(3)
    expect(steps[1]!.tools).toEqual(['shell.exec']) // 不存在的工具被过滤
    expect(steps[2]!.deps).toEqual(['2']) // 指向不存在步骤的依赖被过滤
  })

  it('容忍 Markdown 代码围栏与前后说明文字', () => {
    const raw = '```json\n{"needPlan":true,"goal":"整理","steps":[{"title":"列目录","tools":["fs.read"]}]}\n```'
    const parsed = parsePlanResult(raw, { allowedToolIds })
    expect(parsed.kind).toBe('structured')
    if (parsed.kind !== 'structured') return
    expect(parsed.plan.steps[0]).toMatchObject({ id: '1', title: '列目录', tools: ['fs.read'] })
  })

  it('needPlan=false 与"无需计划"都视为不规划', () => {
    expect(parsePlanResult('{"needPlan":false}').kind).toBe('none')
    expect(parsePlanResult('无需计划').kind).toBe('none')
    expect(parsePlanResult('无需计划。').kind).toBe('none')
    expect(parsePlanResult('   ').kind).toBe('none')
  })

  it('步骤数超上限被截断，重复 id 自动去重', () => {
    const steps = Array.from({ length: 20 }, (_, i) => ({ id: '1', title: `步骤 ${i + 1}` }))
    const parsed = parsePlanResult(JSON.stringify({ needPlan: true, steps }))
    expect(parsed.kind).toBe('structured')
    if (parsed.kind !== 'structured') return
    expect(parsed.plan.steps).toHaveLength(MAX_PLAN_STEPS)
    const ids = parsed.plan.steps.map((s) => s.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('只有澄清问题、没有步骤时仍保留结构化计划', () => {
    const raw = JSON.stringify({
      needPlan: true,
      goal: '清理旧数据',
      clarification: '要清理哪个目录？删除后不可恢复',
      steps: []
    })
    const parsed = parsePlanResult(raw)
    expect(parsed.kind).toBe('structured')
    if (parsed.kind !== 'structured') return
    expect(parsed.plan.steps).toHaveLength(0)
    expect(parsed.plan.analysis.clarification).toContain('删除后不可恢复')
  })

  it('非 JSON 的旧式纯文本计划回退为 legacy', () => {
    const parsed = parsePlanResult('1. 读取配置\n2. 修改参数\n3. 验证结果')
    expect(parsed).toEqual({ kind: 'legacy', text: '1. 读取配置\n2. 修改参数\n3. 验证结果' })
  })

  it('损坏的 JSON 不当作结构化计划', () => {
    const parsed = parsePlanResult('{"needPlan": true, "steps": [}')
    expect(parsed.kind).toBe('legacy')
  })
})

describe('计划渲染', () => {
  const plan = {
    analysis: {
      goal: '升级依赖并验证测试',
      constraints: ['不能改业务代码'],
      assumptions: ['当前目录是项目根'],
      successCriteria: ['测试全部通过'],
      clarification: '要升级到哪个大版本？'
    },
    steps: [
      { id: '1', title: '查看依赖', doneWhen: '读到 package.json', deps: [], tools: ['fs.read'] },
      { id: '2', title: '升级依赖', doneWhen: '安装无报错', deps: ['1'], tools: ['shell.exec'] }
    ]
  }

  it('注入文本包含分析、澄清优先提示、步骤判据与 todo_write 引导', () => {
    const text = renderPlanInjection(plan)
    expect(text).toContain('## 执行计划（规划阶段产出）')
    expect(text).toContain('目标：升级依赖并验证测试')
    expect(text).toContain('- 不能改业务代码')
    expect(text).toContain('假设')
    expect(text).toContain('- 当前目录是项目根')
    expect(text).toContain('- 测试全部通过')
    expect(text).toContain('关键歧义（先处理）：要升级到哪个大版本？')
    expect(text).toContain('先向用户提出这个问题')
    expect(text).toContain('1. 查看依赖（工具 fs.read）')
    expect(text).toContain('完成判据：读到 package.json')
    expect(text).toContain('2. 升级依赖（依赖 1；工具 shell.exec）')
    expect(text).toContain('todo_write')
  })

  it('只有澄清问题时要求先提问、不进入执行要求', () => {
    const text = renderPlanInjection({
      analysis: {
        goal: '清理旧数据',
        constraints: [],
        assumptions: [],
        successCriteria: [],
        clarification: '要清理哪个目录？'
      },
      steps: []
    })
    expect(text).toContain('先向用户提出上面的问题')
    expect(text).not.toContain('按步骤顺序推进')
    expect(text).not.toContain('todo_write')
  })

  it('前端展示的 Markdown 含目标、澄清与步骤', () => {
    const md = renderPlanMarkdown(plan)
    expect(md).toContain('**执行计划**')
    expect(md).toContain('**目标**：升级依赖并验证测试')
    expect(md).toContain('**成功判据**：测试全部通过')
    expect(md).toContain('> 待确认：要升级到哪个大版本？')
    expect(md).toContain('1. **查看依赖**（工具 fs.read） — 完成判据：读到 package.json')
    expect(md).toContain('2. **升级依赖**（依赖 1；工具 shell.exec）')
  })
})

describe('buildPlanSummary（计划卡片用结构化摘要）', () => {
  it('带出目标/约束/假设/成功判据/待确认与步骤明细', () => {
    const summary = buildPlanSummary({
      analysis: {
        goal: '升级依赖并验证测试',
        constraints: ['不能改业务代码'],
        assumptions: ['当前目录是项目根'],
        successCriteria: ['测试全部通过'],
        clarification: '要升级到哪个大版本？'
      },
      steps: [
        { id: '1', title: '查看依赖', doneWhen: '读到 package.json', deps: [], tools: ['fs.read'] },
        { id: '2', title: '升级依赖', doneWhen: '', deps: ['1'], tools: [] }
      ]
    })
    expect(summary.goal).toBe('升级依赖并验证测试')
    expect(summary.constraints).toEqual(['不能改业务代码'])
    expect(summary.assumptions).toEqual(['当前目录是项目根'])
    expect(summary.successCriteria).toEqual(['测试全部通过'])
    expect(summary.clarification).toBe('要升级到哪个大版本？')
    expect(summary.steps).toEqual([
      { id: '1', title: '查看依赖', doneWhen: '读到 package.json', tools: ['fs.read'] },
      { id: '2', title: '升级依赖', deps: ['1'] }
    ])
  })

  it('空字段不写入（渲染端据此不画空区块）', () => {
    const summary = buildPlanSummary({
      analysis: { goal: '', constraints: [], assumptions: [], successCriteria: [], clarification: '' },
      steps: []
    })
    expect(summary).toEqual({ steps: [] })
  })
})

describe('normalizeStepOrder（断环 + 拓扑排序）', () => {
  it('按依赖顺序重排，无依赖的步骤保持原顺序', () => {
    const ordered = normalizeStepOrder([
      { id: '2', title: '第二步', doneWhen: '', deps: ['1'], tools: [] },
      { id: '3', title: '第三步', doneWhen: '', deps: ['2'], tools: [] },
      { id: '1', title: '第一步', doneWhen: '', deps: [], tools: [] }
    ])
    expect(ordered.map((s) => s.id)).toEqual(['1', '2', '3'])
    const stable = normalizeStepOrder([
      { id: 'b', title: 'B', doneWhen: '', deps: [], tools: [] },
      { id: 'a', title: 'A', doneWhen: '', deps: [], tools: [] }
    ])
    expect(stable.map((s) => s.id)).toEqual(['b', 'a'])
  })

  it('依赖成环时断环，每个步骤的依赖都排在它前面', () => {
    const ordered = normalizeStepOrder([
      { id: 'a', title: 'A', doneWhen: '', deps: ['b'], tools: [] },
      { id: 'b', title: 'B', doneWhen: '', deps: ['a'], tools: [] },
      { id: 'c', title: 'C', doneWhen: '', deps: ['a'], tools: [] }
    ])
    expect(ordered.map((s) => s.id)).toEqual(['a', 'b', 'c'])
    expect(ordered[0]!.deps).toEqual([])
    expect(ordered[1]!.deps).toEqual(['a'])
    expect(ordered[2]!.deps).toEqual(['a'])
  })

  it('parsePlanResult 产出的计划已断环并按依赖排序', () => {
    const ordered = parsePlanResult(
      JSON.stringify({
        needPlan: true,
        steps: [
          { id: '3', title: '运行测试', deps: ['2'] },
          { id: '2', title: '升级依赖', deps: ['1'] },
          { id: '1', title: '查看依赖', deps: [] }
        ]
      })
    )
    expect(ordered.kind).toBe('structured')
    if (ordered.kind !== 'structured') return
    expect(ordered.plan.steps.map((s) => s.id)).toEqual(['1', '2', '3'])

    const cyclic = parsePlanResult(
      JSON.stringify({
        needPlan: true,
        steps: [
          { id: 'a', title: 'A', deps: ['b'] },
          { id: 'b', title: 'B', deps: ['a'] }
        ]
      })
    )
    expect(cyclic.kind).toBe('structured')
    if (cyclic.kind !== 'structured') return
    expect(cyclic.plan.steps.map((s) => s.id)).toEqual(['a', 'b'])
    expect(cyclic.plan.steps[0]!.deps).toEqual([])
    expect(cyclic.plan.steps[1]!.deps).toEqual(['a'])
  })
})

function todoSnapshot(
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

describe('buildPlanClosureReminder（计划收尾检查）', () => {
  const plan = {
    analysis: {
      goal: '升级依赖并验证测试',
      constraints: [],
      assumptions: [],
      successCriteria: ['测试全部通过'],
      clarification: ''
    },
    steps: [
      { id: '1', title: '查看依赖', doneWhen: '读到 package.json', deps: [], tools: [] },
      { id: '2', title: '升级依赖', doneWhen: '安装成功', deps: ['1'], tools: [] }
    ]
  }

  it('无计划 / 已提醒 / 无步骤时返回 null', () => {
    expect(buildPlanClosureReminder(null, null, false)).toBeNull()
    expect(buildPlanClosureReminder(plan, null, true)).toBeNull()
    expect(buildPlanClosureReminder({ ...plan, steps: [] }, null, false)).toBeNull()
  })

  it('列出未完成步骤、完成判据与成功判据，并要求回写 todo 或如实说明', () => {
    const todo = todoSnapshot([{ content: '看依赖', status: 'completed', stepId: '1' }])
    const text = buildPlanClosureReminder(plan, todo, false)!
    expect(text).toContain('仍有 1 步未标记完成')
    expect(text).toContain('- (2) 升级依赖｜完成判据：安装成功')
    expect(text).not.toContain('(1) 查看依赖')
    expect(text).toContain('成功判据')
    expect(text).toContain('- 测试全部通过')
    expect(text).toContain('todo_write')
    expect(text).toContain('stepId')
    expect(text).toContain('如实说明')
  })

  it('todo 已通过 stepId 或标题把计划步骤全部标为 completed 时返回 null', () => {
    const byId = todoSnapshot([
      { content: '看依赖', status: 'completed', stepId: '1' },
      { content: '装依赖', status: 'completed', stepId: '2' }
    ])
    expect(buildPlanClosureReminder(plan, byId, false)).toBeNull()
    const byTitle = todoSnapshot([
      { content: ' 查看依赖 ', status: 'completed' },
      { content: '升级依赖', status: 'completed' }
    ])
    expect(buildPlanClosureReminder(plan, byTitle, false)).toBeNull()
  })

  it('todo 全部完成但没关联到计划步骤时仍提醒（不能静默跳过计划步骤）', () => {
    const todo = todoSnapshot([{ content: '别的任务', status: 'completed' }])
    const text = buildPlanClosureReminder(plan, todo, false)!
    expect(text).toContain('仍有 2 步未标记完成')
  })
})
