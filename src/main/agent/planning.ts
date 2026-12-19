// 规划阶段（Plan-and-Execute）的提示词构造与结构化计划解析。
// 规划器不再只看最后一条用户消息：把主循环同款上下文（助手角色、可用工具、工作目录、知识库/记忆片段）
// 交给它，并要求先做问题分析（目标/约束/假设/成功判据/关键歧义）再输出结构化步骤。
// 解析失败或模型仍吐旧式纯文本时回退到纯文本计划，行为与旧版一致，不阻塞主流程。
import type { AgentPlanSummary, TodoItem, ToolSchema } from '../../shared/types'
import type { TodoClosureSnapshot } from '../tools/todo-write'

export const MAX_PLAN_STEPS = 12
const MAX_ANALYSIS_ITEMS = 8
const MAX_ITEM_CHARS = 200
const MAX_TOOLS_PER_STEP = 4
const MAX_PROMPT_TOOLS = 48
const MAX_TOOL_DESC_CHARS = 80

export interface PlanPromptInput {
  userRequest: string
  /** 助手自定义角色提示词（没有自定义角色时只传名称） */
  assistantRole?: string
  tools: Pick<ToolSchema, 'id' | 'description'>[]
  knowledgeContext?: string
  memoryContext?: string
  workspaceDir?: string | null
  /** 允许规划的最大步骤数（阶段 3：strong 档收紧）；省略走 MAX_PLAN_STEPS=12，零回归 */
  maxPlanSteps?: number
}

export interface PlanStep {
  id: string
  title: string
  /** 该步怎样算完成（可验证判据） */
  doneWhen: string
  /** 前置步骤 id */
  deps: string[]
  /** 该步可用的工具 id（已按本轮工具面过滤） */
  tools: string[]
}

export interface PlanAnalysis {
  goal: string
  constraints: string[]
  assumptions: string[]
  successCriteria: string[]
  /** 高风险歧义时最关键的一个问题；无歧义为空串 */
  clarification: string
}

export interface AgentPlan {
  analysis: PlanAnalysis
  steps: PlanStep[]
}

export type PlanParseResult =
  | { kind: 'none' }
  | { kind: 'structured'; plan: AgentPlan }
  | { kind: 'legacy'; text: string }

function clipText(text: string, maxChars: number): string {
  const t = text.trim()
  if (t.length <= maxChars) return t
  return `${t.slice(0, maxChars)}…`
}

function toStringArray(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const s = clipText(item, maxChars)
    if (s) out.push(s)
    if (out.length >= maxItems) break
  }
  return out
}

function formatTools(tools: Pick<ToolSchema, 'id' | 'description'>[]): string {
  if (tools.length === 0) return '（本轮无可用工具）'
  const lines = tools
    .slice(0, MAX_PROMPT_TOOLS)
    .map((t) => `- ${t.id}：${clipText(t.description || t.id, MAX_TOOL_DESC_CHARS)}`)
  if (tools.length > MAX_PROMPT_TOOLS) {
    lines.push(`- …另有 ${tools.length - MAX_PROMPT_TOOLS} 个工具未列出`)
  }
  return lines.join('\n')
}

/** 构造规划阶段的 system prompt：问题分析规则 + 结构化输出约定 + 本轮真实上下文 */
export function buildPlanSystemPrompt(input: PlanPromptInput): string {
  const sections: string[] = []
  const maxPlanSteps = input.maxPlanSteps ?? MAX_PLAN_STEPS

  sections.push(
    `你是任务规划助手。先做问题分析，再把用户请求拆成可执行、可验证的步骤。

## 问题分析规则
1. 先分析再列步骤：明确目标、约束、已知与未知、成功判据，不要只复述请求。
2. 歧义处理：低风险时在 assumptions 写明采用的理解并继续；高风险（删除或覆盖数据、不可逆操作、对外发送、需求自相矛盾、缺少关键对象）时在 clarification 提出一个最关键的问题，确认前只安排不受影响的前置步骤。
3. 成功判据必须可验证（能通过工具结果、文件或检查命令核对），不要写"完成得好"这类空话。
4. 步骤 3-${maxPlanSteps} 步，每步一个可验证结果，title 不超过 20 字；doneWhen 写清该步怎样算完成；有先后依赖写 deps（填步骤 id）；该步要用的工具写 tools（只能从「可用工具」里选 id，不要编造）。
5. 简单任务（问好、闲聊、一句话可答）返回 {"needPlan": false}，不要输出其他内容。
6. 只输出一个 JSON 对象，不要 Markdown 代码围栏，不要额外解释。

输出 JSON 结构：
{
  "needPlan": true,
  "goal": "一句话目标",
  "constraints": ["约束"],
  "assumptions": ["采用的理解或前提"],
  "successCriteria": ["可验证的完成判据"],
  "clarification": "高风险歧义时写一个最关键的问题，否则空字符串",
  "steps": [
    { "id": "1", "title": "不超过20字", "doneWhen": "可验证的完成判据", "deps": [], "tools": ["工具id"] }
  ]
}`
  )

  sections.push(`## 用户请求\n${clipText(input.userRequest, 2000)}`)

  if (input.assistantRole?.trim()) {
    sections.push(`## 助手角色\n${clipText(input.assistantRole, 800)}`)
  }

  sections.push(
    `## 可用工具\n${formatTools(input.tools)}\n只能使用上面列出的工具；未列出 = 不可用。`
  )

  if (input.workspaceDir) {
    sections.push(`## 工作目录\n${input.workspaceDir}`)
  }
  if (input.knowledgeContext?.trim()) {
    sections.push(
      `## 相关知识库片段（可能与本请求无关，仅作背景参考）\n${clipText(input.knowledgeContext, 1200)}`
    )
  }
  if (input.memoryContext?.trim()) {
    sections.push(
      `## 相关记忆（可能与本请求无关，仅作背景参考）\n${clipText(input.memoryContext, 600)}`
    )
  }

  return sections.join('\n\n')
}

export function extractJsonObject(raw: string): string | null {
  let text = raw.trim()
  const fence = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)
  if (fence) text = (fence[1] ?? '').trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) return text.slice(start, end + 1)
  return null
}

export function normalizePlan(
  rec: Record<string, unknown>,
  allowedToolIds?: ReadonlySet<string>,
  maxPlanSteps: number = MAX_PLAN_STEPS
): AgentPlan | null {
  const analysis: PlanAnalysis = {
    goal: typeof rec.goal === 'string' ? clipText(rec.goal, MAX_ITEM_CHARS) : '',
    constraints: toStringArray(rec.constraints, MAX_ANALYSIS_ITEMS, MAX_ITEM_CHARS),
    assumptions: toStringArray(rec.assumptions, MAX_ANALYSIS_ITEMS, MAX_ITEM_CHARS),
    successCriteria: toStringArray(rec.successCriteria, MAX_ANALYSIS_ITEMS, MAX_ITEM_CHARS),
    clarification:
      typeof rec.clarification === 'string' ? clipText(rec.clarification, MAX_ITEM_CHARS) : ''
  }

  const rawSteps = Array.isArray(rec.steps) ? rec.steps : []
  const usedIds = new Set<string>()
  const steps: PlanStep[] = []
  for (let i = 0; i < rawSteps.length && steps.length < maxPlanSteps; i++) {
    const item: unknown = rawSteps[i]
    const obj =
      item && typeof item === 'object' && !Array.isArray(item)
        ? (item as Record<string, unknown>)
        : typeof item === 'string'
          ? ({ title: item } as Record<string, unknown>)
          : null
    if (!obj) continue
    const title = typeof obj.title === 'string' ? clipText(obj.title, MAX_ITEM_CHARS) : ''
    if (!title) continue

    const rawId = typeof obj.id === 'string' ? obj.id.trim() : ''
    let id = rawId || String(steps.length + 1)
    if (usedIds.has(id)) id = `${id}_${steps.length + 1}`
    usedIds.add(id)

    const doneWhenRaw = typeof obj.doneWhen === 'string' ? obj.doneWhen : obj.done_when
    const doneWhen = typeof doneWhenRaw === 'string' ? clipText(doneWhenRaw, MAX_ITEM_CHARS) : ''
    const deps = toStringArray(obj.deps, MAX_PLAN_STEPS, 40)
    const tools = toStringArray(obj.tools, MAX_TOOLS_PER_STEP, 80)

    steps.push({ id, title, doneWhen, deps, tools })
  }

  // 工具只保留本轮真实可用的 id；依赖去重、断环并按依赖顺序稳定拓扑排序
  for (const step of steps) {
    const allowed = allowedToolIds
      ? step.tools.filter((t) => allowedToolIds.has(t))
      : step.tools
    step.tools = [...new Set(allowed)]
  }

  if (steps.length === 0 && !analysis.clarification) return null
  return { analysis, steps: normalizeStepOrder(steps) }
}

/** 标题归一化：忽略空白与大小写，用于计划步骤与 todo 条目的兜底匹配 */
export function normTitle(text: string): string {
  return text.trim().replace(/\s+/g, '').toLowerCase()
}

/** 从 todo 快照里找出某计划步骤的状态：优先模型回填的 stepId，其次按归一化标题匹配 */
export function todoStatusForStep(
  step: Pick<PlanStep, 'id' | 'title'>,
  todo: TodoClosureSnapshot | null
): TodoItem['status'] | undefined {
  if (!todo) return undefined
  const byId = todo.items.find((it) => it.stepId === step.id)
  if (byId) return byId.status
  const title = normTitle(step.title)
  return todo.items.find((it) => normTitle(it.content) === title)?.status
}

/** 从 todo 快照里找出已完成的计划步骤 id（优先 stepId 关联，缺省按标题匹配） */
export function completedStepIdsFromTodo(
  plan: AgentPlan | null,
  todo: TodoClosureSnapshot | null
): Set<string> {
  const done = new Set<string>()
  if (!plan || !todo) return done
  const doneStepIds = new Set(
    todo.items
      .filter((it) => it.status === 'completed' && typeof it.stepId === 'string' && it.stepId)
      .map((it) => it.stepId as string)
  )
  // 带 stepId 的条目只认 id，不再按标题误伤别的步骤
  const doneTitles = new Set(
    todo.items
      .filter((it) => it.status === 'completed' && !it.stepId)
      .map((it) => normTitle(it.content))
  )
  if (doneStepIds.size === 0 && doneTitles.size === 0) return done
  for (const step of plan.steps) {
    if (doneStepIds.has(step.id) || doneTitles.has(normTitle(step.title))) done.add(step.id)
  }
  return done
}

/** 在 pending 步骤里找一个环上的节点（DFS 三色法）；无环返回 null */
function findCycleNode(steps: PlanStep[]): PlanStep | null {
  const byId = new Map(steps.map((s) => [s.id, s]))
  const state = new Map<string, 1 | 2>()
  const dfs = (id: string): PlanStep | null => {
    state.set(id, 1)
    const step = byId.get(id)
    if (step) {
      for (const d of step.deps) {
        if (!byId.has(d)) continue
        const st = state.get(d)
        if (st === 1) return byId.get(d) ?? null
        if (!st) {
          const found = dfs(d)
          if (found) return found
        }
      }
    }
    state.set(id, 2)
    return null
  }
  for (const s of steps) {
    if (!state.has(s.id)) {
      const found = dfs(s.id)
      if (found) return found
    }
  }
  return null
}

/**
 * 依赖图规范化：只保留指向本计划内步骤的依赖、去掉自依赖，断掉环边，并按依赖顺序稳定拓扑排序。
 * 同等可执行时保持原顺序；成环时按原顺序解开环上的边（不丢步骤），保证每个步骤的依赖都排在它前面。
 */
export function normalizeStepOrder(steps: PlanStep[]): PlanStep[] {
  const pending = [...steps]
  const ids = new Set(pending.map((s) => s.id))
  for (const s of pending) {
    s.deps = [...new Set(s.deps.filter((d) => ids.has(d) && d !== s.id))]
  }
  const emitted = new Set<string>()
  const ordered: PlanStep[] = []
  while (pending.length > 0) {
    const idx = pending.findIndex((s) => s.deps.every((d) => emitted.has(d)))
    if (idx >= 0) {
      const step = pending.splice(idx, 1)[0]!
      ordered.push(step)
      emitted.add(step.id)
      continue
    }
    // 剩余步骤成环：找一个环上节点，去掉它指向未排出步骤的依赖边（断环），下一轮即可排出
    const target = findCycleNode(pending) ?? pending[0]!
    const pendingIds = new Set(pending.map((s) => s.id))
    target.deps = target.deps.filter((d) => emitted.has(d) || !pendingIds.has(d))
  }
  return ordered
}

/**
 * final 前的一次性计划收尾提醒：对照 todo 状态找出仍未完成的计划步骤，要求模型回写 todo 或如实说明。
 * 无结构化计划 / 已提醒过 / 计划步骤全部完成时返回 null。
 */
export function buildPlanClosureReminder(
  plan: AgentPlan | null,
  todo: TodoClosureSnapshot | null,
  reminded: boolean
): string | null {
  if (!plan || reminded || plan.steps.length === 0) return null
  const done = completedStepIdsFromTodo(plan, todo)
  const remaining = plan.steps.filter((s) => !done.has(s.id))
  if (remaining.length === 0) return null
  const lines = remaining
    .map((s) => `- (${s.id}) ${s.title}${s.doneWhen ? `｜完成判据：${s.doneWhen}` : ''}`)
    .join('\n')
  const criteria =
    plan.analysis.successCriteria.length > 0
      ? `\n成功判据：\n${plan.analysis.successCriteria.map((c) => `- ${c}`).join('\n')}`
      : ''
  return (
    `收尾检查：执行计划仍有 ${remaining.length} 步未标记完成：\n${lines}${criteria}\n` +
    '请先对照完成判据核对：若这些步骤实际已完成，必须调用 todo_write 建立/更新清单，把对应项标为 completed 并填上对应步骤的 stepId；' +
    '若确实未完成或无法完成，不要声称全部完成，并在最终回答中如实说明未完成项、原因与剩余风险。'
  )
}

/** 解析规划输出：JSON → 结构化计划；"无需计划"/空 → none；非 JSON 纯文本 → legacy 回退 */
export function parsePlanResult(
  raw: string,
  opts: { allowedToolIds?: ReadonlySet<string>; maxPlanSteps?: number } = {}
): PlanParseResult {
  const text = (raw ?? '').replace(/^\uFEFF/, '').trim()
  if (!text) return { kind: 'none' }
  if (/^无需计划[。.!！]?$/.test(text)) return { kind: 'none' }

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
      if (rec.needPlan === false) return { kind: 'none' }
      const plan = normalizePlan(rec, opts.allowedToolIds, opts.maxPlanSteps)
      return plan ? { kind: 'structured', plan } : { kind: 'none' }
    }
  }

  return { kind: 'legacy', text }
}

/** 注入 system prompt 的结构化计划文本 */
export function renderPlanInjection(plan: AgentPlan): string {
  const { analysis, steps } = plan
  const lines: string[] = ['', '', '## 执行计划（规划阶段产出）']
  if (analysis.goal) lines.push(`目标：${analysis.goal}`)
  if (analysis.constraints.length > 0) {
    lines.push('约束：')
    for (const c of analysis.constraints) lines.push(`- ${c}`)
  }
  if (analysis.assumptions.length > 0) {
    lines.push('假设（按此理解执行，若被工具结果否定再调整）：')
    for (const a of analysis.assumptions) lines.push(`- ${a}`)
  }
  if (analysis.successCriteria.length > 0) {
    lines.push('成功判据：')
    for (const s of analysis.successCriteria) lines.push(`- ${s}`)
  }
  if (analysis.clarification) {
    lines.push(
      `关键歧义（先处理）：${analysis.clarification}`,
      '在依赖该答案的步骤或任何不可逆操作之前，先向用户提出这个问题；确认前只做不受影响的前置步骤。'
    )
  }
  if (steps.length > 0) {
    lines.push('', '步骤：')
    steps.forEach((s, i) => {
      const tags: string[] = []
      if (s.deps.length > 0) tags.push(`依赖 ${s.deps.join('、')}`)
      if (s.tools.length > 0) tags.push(`工具 ${s.tools.join('、')}`)
      lines.push(`${i + 1}. ${s.title}${tags.length > 0 ? `（${tags.join('；')}）` : ''}`)
      if (s.doneWhen) lines.push(`   完成判据：${s.doneWhen}`)
    })
  }
  if (steps.length > 0) {
    lines.push(
      '',
      '执行要求：按步骤顺序推进，有依赖的步骤等前置步骤完成后再做；每步先调用工具拿到证据，再对照「完成判据」确认完成；若关键假设被推翻或步骤无法执行，说明原因并调整剩余计划，不要假装完成。任务超过 3 步时，先用 todo_write 建立与步骤标题一致的清单，并在每一项填上对应步骤的 stepId，随进度回写状态。全部步骤完成后给出最终回答。'
    )
  } else if (analysis.clarification) {
    lines.push('', '执行要求：先向用户提出上面的问题，得到答复前不要执行不可逆操作。')
  }
  return lines.join('\n')
}

/** 计划摘要（渲染端计划卡用）：只保留展示所需字段，空值不写入 */
export function buildPlanSummary(plan: AgentPlan): AgentPlanSummary {
  const { analysis, steps } = plan
  const summary: AgentPlanSummary = { steps: [] }
  if (analysis.goal) summary.goal = analysis.goal
  if (analysis.constraints.length > 0) summary.constraints = [...analysis.constraints]
  if (analysis.assumptions.length > 0) summary.assumptions = [...analysis.assumptions]
  if (analysis.successCriteria.length > 0) summary.successCriteria = [...analysis.successCriteria]
  if (analysis.clarification) summary.clarification = analysis.clarification
  for (const s of steps) {
    const brief: AgentPlanSummary['steps'][number] = { id: s.id, title: s.title }
    if (s.doneWhen) brief.doneWhen = s.doneWhen
    if (s.deps.length > 0) brief.deps = [...s.deps]
    if (s.tools.length > 0) brief.tools = [...s.tools]
    summary.steps.push(brief)
  }
  return summary
}

/** 推给前端展示的计划摘要（Markdown） */
export function renderPlanMarkdown(plan: AgentPlan): string {
  const { analysis, steps } = plan
  const lines: string[] = ['**执行计划**']
  if (analysis.goal) lines.push(`**目标**：${analysis.goal}`)
  if (analysis.constraints.length > 0) lines.push(`**约束**：${analysis.constraints.join('；')}`)
  if (analysis.assumptions.length > 0) lines.push(`**假设**：${analysis.assumptions.join('；')}`)
  if (analysis.successCriteria.length > 0) {
    lines.push(`**成功判据**：${analysis.successCriteria.join('；')}`)
  }
  if (analysis.clarification) lines.push(`> 待确认：${analysis.clarification}`)
  if (steps.length > 0) {
    lines.push('', '**步骤**')
    steps.forEach((s, i) => {
      const tags: string[] = []
      if (s.deps.length > 0) tags.push(`依赖 ${s.deps.join('、')}`)
      if (s.tools.length > 0) tags.push(`工具 ${s.tools.join('、')}`)
      const suffix = tags.length > 0 ? `（${tags.join('；')}）` : ''
      const done = s.doneWhen ? ` — 完成判据：${s.doneWhen}` : ''
      lines.push(`${i + 1}. **${s.title}**${suffix}${done}`)
    })
  }
  return lines.join('\n')
}
