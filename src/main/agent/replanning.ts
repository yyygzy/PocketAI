// 局部重规划（P1）：执行途中遇到连续工具失败或用户插入新要求时，
// 只请模型修订「剩余计划」，已完成步骤保留不动，并限制整轮重规划次数。
// 纯逻辑（触发判断、提示词、解析、合并、注入文本）集中在这里，便于单测。
import type { TodoClosureSnapshot } from '../tools/todo-write'
import {
  extractJsonObject,
  normalizePlan,
  MAX_PLAN_STEPS,
  type AgentPlan,
  type PlanStep
} from './planning'

/** 一轮对话最多触发几次局部重规划（防震荡、控成本） */
export const MAX_LOCAL_REPLANS = 2
/** 连续多少步工具全部失败后触发 */
export const LOCAL_REPLAN_FAILURE_THRESHOLD = 2
const MAX_RECENT_RESULTS = 6
const MAX_RESULT_CHARS = 300

export type LocalReplanTrigger = 'tool_failures' | 'user_interjection'

export interface RecentToolResult {
  name: string
  content: string
  isError: boolean
}

export interface LocalReplanPromptInput {
  userRequest: string
  assistantRole?: string
  plan: AgentPlan | null
  completedStepIds: ReadonlySet<string>
  trigger: LocalReplanTrigger
  triggerDetail: string
  recentToolResults: RecentToolResult[]
  tools: { id: string; description: string }[]
  workspaceDir?: string | null
}

export interface LocalReplanOutput {
  steps: PlanStep[]
  invalidatedAssumptions: string[]
  note: string
}

export type LocalReplanParseResult =
  | { kind: 'none' }
  | { kind: 'structured'; output: LocalReplanOutput }
  | { kind: 'legacy'; text: string }

function clip(text: string, max: number): string {
  const t = text.trim()
  return t.length <= max ? t : `${t.slice(0, max)}…`
}

function normTitle(text: string): string {
  return text.trim().replace(/\s+/g, '').toLowerCase()
}

/** 是否达到局部重规划触发条件（连续失败阈值 + 次数上限） */
export function shouldTriggerLocalReplan(input: {
  consecutiveFailedToolSteps: number
  localReplanCount: number
  maxLocalReplans?: number
}): boolean {
  return (
    input.consecutiveFailedToolSteps >= LOCAL_REPLAN_FAILURE_THRESHOLD &&
    input.localReplanCount < (input.maxLocalReplans ?? MAX_LOCAL_REPLANS)
  )
}

/** 从 todo 快照里找出已完成的计划步骤 id（按标题匹配） */
export function completedStepIdsFromTodo(
  plan: AgentPlan | null,
  todo: TodoClosureSnapshot | null
): Set<string> {
  const done = new Set<string>()
  if (!plan || !todo) return done
  const doneTitles = new Set(
    todo.items.filter((it) => it.status === 'completed').map((it) => normTitle(it.content))
  )
  if (doneTitles.size === 0) return done
  for (const step of plan.steps) {
    if (doneTitles.has(normTitle(step.title))) done.add(step.id)
  }
  return done
}

/** 局部重规划提示词（system 一段 + user 一段，调用方按需拼） */
export function buildLocalReplanSystemPrompt(): string {
  return [
    '你是任务执行过程中的局部重规划助手。主循环已经执行了一部分步骤，现在遇到新情况，需要只修订剩余计划。',
    '',
    '## 硬规则',
    '1. 已完成步骤不得重做、不得改写；只输出接下来还需要做的步骤（revisedSteps）。',
    '2. 只改受影响的部分：仍可执行的剩余步骤可以保留原 id 与标题，只调整被推翻或受阻的步骤。',
    '3. 若原计划的假设被工具结果或用户新要求否定，在 invalidatedAssumptions 里逐条列出被推翻的假设，并在新步骤中体现修正。',
    '4. 步骤 1-8 步，title 不超过 20 字；doneWhen 写清该步怎样算完成；deps 只能引用步骤 id；tools 只能从「可用工具」里选。',
    '5. 如果现有计划仍然可行、不需要调整，返回 {"replan": false}。',
    '6. 只输出一个 JSON 对象，不要 Markdown 围栏，也不要解释。',
    '',
    '输出格式：',
    '{',
    '  "replan": true,',
    '  "invalidatedAssumptions": ["..."],',
    '  "note": "一句话说明为什么这样调整",',
    '  "revisedSteps": [',
    '    { "id": "s1", "title": "...", "doneWhen": "...", "deps": [], "tools": ["工具id"] }',
    '  ]',
    '}'
  ].join('\n')
}

export function buildLocalReplanUserPrompt(input: LocalReplanPromptInput): string {
  const lines: string[] = []
  lines.push(`## 用户请求\n${clip(input.userRequest, 1200) || '（空）'}`)
  if (input.assistantRole) lines.push(`\n## 助手角色\n${clip(input.assistantRole, 800)}`)
  if (input.workspaceDir) lines.push(`\n## 工作目录\n${input.workspaceDir}`)

  lines.push('\n## 当前计划')
  if (input.plan && input.plan.steps.length > 0) {
    if (input.plan.analysis.goal) lines.push(`目标：${input.plan.analysis.goal}`)
    if (input.plan.analysis.assumptions.length > 0) {
      lines.push(`原假设：${input.plan.analysis.assumptions.join('；')}`)
    }
    for (const step of input.plan.steps) {
      const done = input.completedStepIds.has(step.id)
      const mark = done ? '[已完成]' : '[未完成]'
      const meta: string[] = []
      if (step.doneWhen) meta.push(`完成判据：${step.doneWhen}`)
      if (step.deps.length > 0) meta.push(`依赖：${step.deps.join(',')}`)
      if (step.tools.length > 0) meta.push(`工具：${step.tools.join(',')}`)
      lines.push(`- ${mark} (${step.id}) ${step.title}${meta.length > 0 ? `｜${meta.join('｜')}` : ''}`)
    }
  } else {
    lines.push('（尚无结构化计划；请根据已发生的情况给出接下来的剩余步骤）')
  }

  lines.push('\n## 触发原因')
  if (input.trigger === 'tool_failures') {
    lines.push(`工具执行连续失败：${clip(input.triggerDetail, 400)}`)
  } else {
    lines.push(`用户在运行中补充了要求：${clip(input.triggerDetail, 600)}`)
  }

  if (input.recentToolResults.length > 0) {
    lines.push('\n## 最近工具结果')
    const recent = input.recentToolResults.slice(-MAX_RECENT_RESULTS)
    for (const r of recent) {
      lines.push(`- ${r.name} ${r.isError ? '[ERROR]' : '[OK]'}：${clip(r.content, MAX_RESULT_CHARS)}`)
    }
  }

  if (input.tools.length > 0) {
    lines.push('\n## 可用工具')
    for (const tool of input.tools.slice(0, 48)) {
      lines.push(`- ${tool.id}：${clip(tool.description, 80)}`)
    }
  }

  lines.push('\n请按 system 规则只输出 JSON。')
  return lines.join('\n')
}

/** 解析局部重规划输出：JSON → 结构化剩余步骤；无需调整 → none；纯文本 → legacy 兜底 */
export function parseLocalReplanResult(
  raw: string,
  opts: { allowedToolIds?: ReadonlySet<string> } = {}
): LocalReplanParseResult {
  const text = (raw ?? '').replace(/^\uFEFF/, '').trim()
  if (!text) return { kind: 'none' }
  if (/^无需(重规划|调整)[。.!！]?$/.test(text)) return { kind: 'none' }

  const jsonText = extractJsonObject(text)
  if (jsonText) {
    let parsed: unknown
    let ok = true
    try {
      parsed = JSON.parse(jsonText)
    } catch {
      ok = false
    }
    if (ok && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>
      if (rec.replan === false || rec.needReplan === false) return { kind: 'none' }
      const rawSteps = rec.revisedSteps ?? rec.revised_steps ?? rec.steps
      const normalized = normalizePlan({ ...rec, steps: rawSteps }, opts.allowedToolIds)
      if (!normalized || normalized.steps.length === 0) return { kind: 'none' }
      const invRaw = rec.invalidatedAssumptions ?? rec.invalidated_assumptions
      const invalidatedAssumptions = Array.isArray(invRaw)
        ? invRaw.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => clip(v, 200)).slice(0, 8)
        : []
      const noteRaw = rec.note ?? rec.reason
      const note = typeof noteRaw === 'string' ? clip(noteRaw, 200) : ''
      return { kind: 'structured', output: { steps: normalized.steps, invalidatedAssumptions, note } }
    }
  }

  return { kind: 'legacy', text }
}

/**
 * 合并局部重规划结果：保留已完成步骤（置前），把修订后的步骤接到后面。
 * 已完成步骤按 id 或标题去重，不再出现在剩余步骤里；依赖只保留仍存在的步骤 id。
 */
export function mergeLocalReplan(
  previous: AgentPlan | null,
  output: LocalReplanOutput,
  completedStepIds: ReadonlySet<string>
): AgentPlan | null {
  const kept: PlanStep[] = []
  if (previous) {
    for (const step of previous.steps) {
      if (completedStepIds.has(step.id)) kept.push({ ...step, deps: [...step.deps], tools: [...step.tools] })
    }
  }
  const keptTitles = new Set(kept.map((s) => normTitle(s.title)))
  const keptIds = new Set(kept.map((s) => s.id))
  const revised: PlanStep[] = []
  for (const raw of output.steps) {
    if (keptIds.has(raw.id) || keptTitles.has(normTitle(raw.title))) continue
    revised.push({ ...raw, deps: [...raw.deps], tools: [...raw.tools] })
  }
  if (kept.length === 0 && revised.length === 0) return null

  const all = [...kept, ...revised]
  if (all.length > MAX_PLAN_STEPS) all.length = MAX_PLAN_STEPS
  const ids = new Set(all.map((s) => s.id))
  for (const step of all) {
    step.deps = [...new Set(step.deps.filter((d) => ids.has(d) && d !== step.id))]
  }

  const prevAnalysis = previous?.analysis
  const invalidated = output.invalidatedAssumptions.map((a) => normTitle(a))
  const assumptions = (prevAnalysis?.assumptions ?? []).filter((a) => {
    const na = normTitle(a)
    return !invalidated.some((inv) => inv !== '' && (na === inv || na.includes(inv) || inv.includes(na)))
  })

  return {
    analysis: {
      goal: prevAnalysis?.goal ?? '',
      constraints: [...(prevAnalysis?.constraints ?? [])],
      assumptions,
      successCriteria: [...(prevAnalysis?.successCriteria ?? [])],
      clarification: prevAnalysis?.clarification ?? ''
    },
    steps: all
  }
}

/** 注入主循环上下文的局部重规划文本（用户消息形式，和步数触顶重规划一致） */
export function renderLocalReplanInjection(
  plan: AgentPlan,
  meta: {
    trigger: LocalReplanTrigger
    completedStepIds: ReadonlySet<string>
    invalidatedAssumptions: string[]
    note: string
  }
): string {
  const reason =
    meta.trigger === 'tool_failures' ? '工具连续失败' : '用户运行中补充了新要求'
  const lines: string[] = [`[局部重规划] 触发原因：${reason}`]
  const done = plan.steps.filter((s) => meta.completedStepIds.has(s.id))
  const remaining = plan.steps.filter((s) => !meta.completedStepIds.has(s.id))
  if (done.length > 0) {
    lines.push('已完成步骤（不要重做）：')
    for (const s of done) lines.push(`- (${s.id}) ${s.title}`)
  }
  lines.push('更新后的剩余步骤：')
  if (remaining.length === 0) lines.push('（无）')
  for (const s of remaining) {
    const metaParts: string[] = []
    if (s.doneWhen) metaParts.push(`完成判据：${s.doneWhen}`)
    if (s.deps.length > 0) metaParts.push(`依赖：${s.deps.join(',')}`)
    if (s.tools.length > 0) metaParts.push(`工具：${s.tools.join(',')}`)
    lines.push(`- (${s.id}) ${s.title}${metaParts.length > 0 ? `｜${metaParts.join('｜')}` : ''}`)
  }
  if (meta.invalidatedAssumptions.length > 0) {
    lines.push(`被推翻的假设：${meta.invalidatedAssumptions.join('；')}`)
  }
  if (meta.note) lines.push(`调整说明：${meta.note}`)
  lines.push('请按更新后的剩余步骤继续执行；已完成的步骤不要重做。')
  return lines.join('\n')
}
