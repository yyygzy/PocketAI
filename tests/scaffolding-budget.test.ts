// @vitest-environment node
// 产品提升路线 ①（阶段 3）：步骤预算与规划随能力档位伸缩的契约。
//
// 钉住四件事：
//  1) resolveScaffoldingBudget 按档映射：strong 收紧（步数/重规划/规划步数全降 + 默认不规划），
//     standard 逐字等于改造前硬编码常量（零回归基线），small 四项上限都高于 standard（拐杖加厚），
//     未知/不传走 standard；
//  2) 反退化硬规则：standard 的四个数字必须精确等于 10/5/12/2，
//     small 必须四项都严格大于 standard 且 skipPlanningByDefault=false——
//     任何人改动默认值都必须显式改这里，防止"顺手收紧"破坏小模型拐杖；
//  3) 规划/重规划的步骤上限可选参数：默认不传仍是 12，传 8 时按新上限截断与改提示词。
// （shouldSkipPlanning 的 tier 用例在 tests/agent-context.test.ts——那里已 mock 掉 engine 的重依赖链）
import { describe, expect, it } from 'vitest'
import { resolveScaffoldingBudget, buildScaffoldingObservation } from '../src/shared/scaffolding-budget'
import {
  DEFAULT_AGENT_PROMPT,
  COMPACT_AGENT_PROMPT
} from '../src/main/agent/default-agent-prompt'
import {
  MAX_PLAN_STEPS,
  buildPlanSystemPrompt,
  normalizePlan,
  parsePlanResult,
  type AgentPlan
} from '../src/main/agent/planning'
import {
  MAX_LOCAL_REPLANS,
  mergeLocalReplan,
  parseLocalReplanResult
} from '../src/main/agent/replanning'

// 改造前 engine/planning/replanning 的硬编码现值。钉死它们即可保证零回归。
const LEGACY = {
  maxSteps: 10,
  replanExtraSteps: 5,
  maxPlanSteps: MAX_PLAN_STEPS,
  maxLocalReplans: MAX_LOCAL_REPLANS
} as const

describe('resolveScaffoldingBudget — 档位驱动的预算伸缩', () => {
  it('strong 档：步数/重规划/规划步数收紧，默认跳过前置规划', () => {
    const b = resolveScaffoldingBudget('strong')
    expect(b.maxSteps).toBeLessThan(LEGACY.maxSteps)
    expect(b.replanExtraSteps).toBeLessThan(LEGACY.replanExtraSteps)
    expect(b.maxPlanSteps).toBeLessThan(LEGACY.maxPlanSteps)
    expect(b.maxLocalReplans).toBeLessThan(LEGACY.maxLocalReplans)
    expect(b.skipPlanningByDefault).toBe(true)
  })

  it('standard 档：逐字等于改造前现值（零回归基线）', () => {
    const b = resolveScaffoldingBudget('standard')
    expect(b.maxSteps).toBe(LEGACY.maxSteps)
    expect(b.replanExtraSteps).toBe(LEGACY.replanExtraSteps)
    expect(b.maxPlanSteps).toBe(LEGACY.maxPlanSteps)
    expect(b.maxLocalReplans).toBe(LEGACY.maxLocalReplans)
    expect(b.skipPlanningByDefault).toBe(false)
  })

  it('small 档：四项预算都高于 standard，保留前置规划（小模型拐杖加厚）', () => {
    const b = resolveScaffoldingBudget('small')
    expect(b.maxSteps).toBeGreaterThan(LEGACY.maxSteps)
    expect(b.replanExtraSteps).toBeGreaterThan(LEGACY.replanExtraSteps)
    expect(b.maxPlanSteps).toBeGreaterThan(LEGACY.maxPlanSteps)
    expect(b.maxLocalReplans).toBeGreaterThan(LEGACY.maxLocalReplans)
    expect(b.skipPlanningByDefault).toBe(false)
    // 钉死具体值，防止"顺手调走"把小模型拐杖削回去
    expect(b.maxSteps).toBe(12)
    expect(b.replanExtraSteps).toBe(6)
    expect(b.maxPlanSteps).toBe(14)
    expect(b.maxLocalReplans).toBe(3)
  })

  it('未传 / 未知档位一律走 standard 现值（遗漏接线零回归）', () => {
    expect(resolveScaffoldingBudget()).toEqual(resolveScaffoldingBudget('standard'))
    expect(resolveScaffoldingBudget(null)).toEqual(resolveScaffoldingBudget('standard'))
    expect(resolveScaffoldingBudget('unknown' as Parameters<typeof resolveScaffoldingBudget>[0])).toEqual(
      resolveScaffoldingBudget('standard')
    )
  })

  it('返回冻结共享常量：同档引用相等，误改字段不污染其它 run', () => {
    const a = resolveScaffoldingBudget('strong')
    const b = resolveScaffoldingBudget('strong')
    expect(a).toBe(b)
    expect(Object.isFrozen(a)).toBe(true)
    // 冻结对象在非严格模式静默失败 / 严格模式抛错，两种都接受；关键是不污染下次取值
    try {
      ;(a as { maxSteps: number }).maxSteps = 999
    } catch {
      /* 严格模式抛 TypeError，符合预期 */
    }
    expect(resolveScaffoldingBudget('strong').maxSteps).toBe(8)
  })
})

describe('buildScaffoldingObservation — 阶段 4 可观测快照护栏', () => {
  it('字段形状：tier 透传、promptChars 精确等于模板长度、budget 与档位一致', () => {
    const text = '一段脚手架模板'.repeat(7)
    const strong = buildScaffoldingObservation('strong', text)
    expect(strong.tier).toBe('strong')
    expect(strong.promptChars).toBe(text.length)
    expect(strong.budget).toEqual(resolveScaffoldingBudget('strong'))
    expect(Object.isFrozen(strong.budget)).toBe(true)
  })

  it('strong 快照确实精简：COMPACT 模板比 standard 的 DEFAULT 短，且预算收紧', () => {
    const strong = buildScaffoldingObservation('strong', COMPACT_AGENT_PROMPT)
    const standard = buildScaffoldingObservation('standard', DEFAULT_AGENT_PROMPT)
    expect(strong.promptChars).toBeLessThan(standard.promptChars)
    expect(strong.budget.maxSteps).toBeLessThan(standard.budget.maxSteps)
    expect(strong.budget.skipPlanningByDefault).toBe(true)
    expect(standard.budget.skipPlanningByDefault).toBe(false)
  })

  it('standard / small 快照的预算不缩水（拐杖在观测口径上同样可见）', () => {
    const standard = buildScaffoldingObservation('standard', DEFAULT_AGENT_PROMPT)
    const small = buildScaffoldingObservation('small', DEFAULT_AGENT_PROMPT)
    expect(standard.tier).toBe('standard')
    expect(standard.budget.maxSteps).toBe(LEGACY.maxSteps)
    expect(standard.budget.maxPlanSteps).toBe(LEGACY.maxPlanSteps)
    expect(standard.budget.skipPlanningByDefault).toBe(false)
    expect(small.tier).toBe('small')
    expect(small.budget.maxSteps).toBe(12)
    expect(small.budget.maxPlanSteps).toBe(14)
    expect(small.budget.maxSteps).toBeGreaterThan(standard.budget.maxSteps)
    expect(small.budget.maxPlanSteps).toBeGreaterThan(standard.budget.maxPlanSteps)
    expect(small.budget.skipPlanningByDefault).toBe(false)
  })

  it('相同入参恒得等价快照（纯函数，无跨 run 状态）', () => {
    const a = buildScaffoldingObservation('strong', COMPACT_AGENT_PROMPT)
    const b = buildScaffoldingObservation('strong', COMPACT_AGENT_PROMPT)
    expect(a).toEqual(b)
  })
})

describe('规划步骤上限随档伸缩（可选参数，默认 12）', () => {
  const toolIds = new Set(['read_file'])
  const twelveSteps = {
    kind: 'structured',
    steps: Array.from({ length: 20 }, (_, i) => ({
      id: `s${i + 1}`,
      title: `步骤 ${i + 1}`,
      doneWhen: `完成 ${i + 1}`,
      tools: ['read_file']
    }))
  }

  it('normalizePlan 不传上限仍截到 12；传 8 截到 8', () => {
    const raw: Record<string, unknown> = {
      steps: twelveSteps.steps.map((s) => ({ ...s }))
    }
    expect(normalizePlan(raw, toolIds)?.steps).toHaveLength(MAX_PLAN_STEPS)
    expect(normalizePlan(raw, toolIds, 8)?.steps).toHaveLength(8)
  })

  it('parsePlanResult 透传 maxPlanSteps', () => {
    const raw = JSON.stringify(twelveSteps)
    const full = parsePlanResult(raw, { allowedToolIds: toolIds })
    const strong = parsePlanResult(raw, { allowedToolIds: toolIds, maxPlanSteps: 8 })
    expect(full.kind).toBe('structured')
    expect(strong.kind).toBe('structured')
    if (full.kind === 'structured' && strong.kind === 'structured') {
      expect(full.plan.steps).toHaveLength(MAX_PLAN_STEPS)
      expect(strong.plan.steps).toHaveLength(8)
    }
  })

  it('buildPlanSystemPrompt 提示词步骤区间随上限变化，默认仍是 3-12', () => {
    const base = { userRequest: 'x', tools: [{ id: 'read_file', description: '读文件' }] }
    expect(buildPlanSystemPrompt(base)).toContain(`步骤 3-${MAX_PLAN_STEPS} 步`)
    expect(buildPlanSystemPrompt({ ...base, maxPlanSteps: 8 })).toContain('步骤 3-8 步')
  })
})

describe('局部重规划合并步骤上限随档伸缩（可选参数）', () => {
  const makeSteps = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `s${i + 1}`,
      title: `步骤 ${i + 1}`,
      doneWhen: `完成 ${i + 1}`,
      deps: [],
      tools: []
    }))
  const prevPlan: AgentPlan = {
    analysis: {
      goal: 'g',
      constraints: [],
      assumptions: [],
      successCriteria: [],
      clarification: ''
    },
    steps: makeSteps(10)
  }

  it('mergeLocalReplan 不传上限仍截到 MAX_PLAN_STEPS；传 8 截到 8', () => {
    const output = {
      steps: makeSteps(20),
      invalidatedAssumptions: [],
      note: 'r'
    }
    expect(mergeLocalReplan(prevPlan, output, new Set())?.steps).toHaveLength(MAX_PLAN_STEPS)
    expect(mergeLocalReplan(prevPlan, output, new Set(), 8)?.steps).toHaveLength(8)
  })

  it('parseLocalReplanResult 透传 maxPlanSteps', () => {
    const raw = JSON.stringify({
      revisedSteps: makeSteps(20),
      note: 'r'
    })
    const full = parseLocalReplanResult(raw)
    const strong = parseLocalReplanResult(raw, { maxPlanSteps: 8 })
    expect(full.kind).toBe('structured')
    expect(strong.kind).toBe('structured')
    if (full.kind === 'structured' && strong.kind === 'structured') {
      expect(full.output.steps).toHaveLength(MAX_PLAN_STEPS)
      expect(strong.output.steps).toHaveLength(8)
    }
  })
})
