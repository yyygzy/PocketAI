// todo_write 内置工具：LLM 在多步任务中维护一份完整任务清单（每次调用提交全量列表）。
// 事件流：emit AgentStepEvent(type='todo', todos) → 渲染端步骤化 checklist 卡片实时更新。
// 清单为运行级临时状态（不持久化 DB），工具本身无副作用，permission=auto。
import { IPC } from '../../shared/types'
import type { TodoItem } from '../../shared/types'
import type { BuiltinTool, ToolExecuteContext } from './builtin'

const MAX_TODOS = 50
const TODO_STATUSES = ['pending', 'in_progress', 'completed'] as const
const STATUSES = new Set<string>(TODO_STATUSES)

/** 解析并规范化 LLM 提交的 todos：非法条目丢弃、非法 status 归一为 pending */
export function normalizeTodos(raw: unknown): TodoItem[] {
  if (!Array.isArray(raw)) throw new Error('todos 必须是数组，每项为 { content, status }')
  const out: TodoItem[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const { content, status, stepId } = item as { content?: unknown; status?: unknown; stepId?: unknown }
    if (typeof content !== 'string' || !content.trim()) continue
    const normalized: TodoItem = {
      content: content.trim().slice(0, 500),
      status: typeof status === 'string' && STATUSES.has(status) ? (status as TodoItem['status']) : 'pending'
    }
    if (typeof stepId === 'string' && stepId.trim()) normalized.stepId = stepId.trim().slice(0, 40)
    out.push(normalized)
  }
  return out
}

export interface TodoClosureItem {
  content: string
  status: TodoItem['status']
  /** 对应执行计划的步骤 id（模型回填；缺省时按标题匹配） */
  stepId?: string
}

export interface TodoClosureSnapshot {
  ok: true
  total: number
  completed: number
  inProgress: number
  pending: number
  allDone: boolean
  items: TodoClosureItem[]
  remainingItems: TodoClosureItem[]
}

/** 从 todo_write 工具结果中提取本轮最新清单状态；失败/格式不符时返回 null。 */
export function parseTodoClosureSnapshot(content: string): TodoClosureSnapshot | null {
  let obj: unknown
  try {
    obj = JSON.parse(content)
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object') return null
  const raw = obj as Record<string, unknown>
  if (raw.ok !== true || typeof raw.allDone !== 'boolean') return null
  if (!Array.isArray(raw.items) || !Array.isArray(raw.remainingItems)) return null
  const isStatus = (v: unknown): v is TodoClosureItem['status'] =>
    v === 'pending' || v === 'in_progress' || v === 'completed'
  const asItem = (v: unknown): TodoClosureItem | null => {
    if (!v || typeof v !== 'object') return null
    const item = v as Record<string, unknown>
    if (typeof item.content !== 'string' || !isStatus(item.status)) return null
    const out: TodoClosureItem = { content: item.content, status: item.status }
    if (typeof item.stepId === 'string' && item.stepId.trim()) out.stepId = item.stepId.trim().slice(0, 40)
    return out
  }
  const items = raw.items.map(asItem).filter((x): x is TodoClosureItem => x !== null)
  const remainingItems = raw.remainingItems.map(asItem).filter((x): x is TodoClosureItem => x !== null)
  return {
    ok: true,
    total: typeof raw.total === 'number' ? raw.total : items.length,
    completed:
      typeof raw.completed === 'number' ? raw.completed : items.filter((i) => i.status === 'completed').length,
    inProgress:
      typeof raw.inProgress === 'number'
        ? raw.inProgress
        : items.filter((i) => i.status === 'in_progress').length,
    pending:
      typeof raw.pending === 'number' ? raw.pending : items.filter((i) => i.status === 'pending').length,
    allDone: raw.allDone === true,
    items,
    remainingItems
  }
}

/** final 前的一次性收尾提醒：不自动 completed，要求模型回写或如实说明未完成。 */
export function buildTodoClosureReminder(
  closure: TodoClosureSnapshot | null,
  reminded: boolean
): string | null {
  if (!closure || reminded || closure.allDone || closure.remainingItems.length === 0) return null
  const shown = closure.remainingItems.slice(0, 20)
  const lines = shown
    .map((item) => `- [${item.status}] ${item.content}${item.stepId ? `（步骤 ${item.stepId}）` : ''}`)
    .join('\n')
  const more =
    closure.remainingItems.length > shown.length
      ? `\n- ……另有 ${closure.remainingItems.length - shown.length} 项未展示`
      : ''
  return (
    `收尾检查：当前 todo 仍有 ${closure.remainingItems.length} 项未完成：\n${lines}${more}\n` +
    '请先判断这些工作是否真的完成：若已完成，必须调用 todo_write 把对应项改为 completed；' +
    '若未完成，不要声称完成，并在最终回答中说明原因。status 只能使用 pending/in_progress/completed。'
  )
}

export const todoWriteTool: BuiltinTool = {
  schema: {
    id: 'todo.write',
    name: 'todo_write',
    description:
      '维护任务清单（步骤化待办），用于向用户展示多步任务的执行进度。每次调用提交「完整列表」覆盖上一版。参数：todos (数组，每项 { content: string, status: "pending" | "in_progress" | "completed", stepId?: string })。' +
        '建议在复杂任务开始时建立清单，每完成一步就更新对应项状态；若当前有执行计划，请把每项对应的计划步骤 id 填进 stepId；最终回答前必须把已完成项回写为 completed，不能留下 done/finished 等非法状态。',
    parameters: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          description: '完整任务列表，每项 { content, status, stepId? }；status 取 pending/in_progress/completed',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string', description: '任务内容（一句话）' },
              status: {
                type: 'string',
                enum: [...TODO_STATUSES],
                description: '状态：pending / in_progress / completed（必须是这三个值之一）'
              },
              stepId: {
                type: 'string',
                description: '对应执行计划的步骤 id（如 "1"；无计划或无法对应时可省略）'
              }
            },
            required: ['content', 'status'],
            additionalProperties: false
          }
        }
      },
      required: ['todos'],
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 3_000 // 纯内存操作 + 本地事件
  },
  async execute(args, ctx?: ToolExecuteContext) {
    // status 非法时直接报错，不再静默归一为 pending——否则「已完成」会被界面显示成未完成。
    // 缺省 status 仍允许，交给 normalizeTodos 兜底为 pending（兼容旧调用）。
    if (Array.isArray(args?.todos)) {
      for (const raw of args.todos) {
        if (!raw || typeof raw !== 'object') continue
        const status = (raw as { status?: unknown }).status
        if (status !== undefined && (typeof status !== 'string' || !STATUSES.has(status))) {
          throw new Error(`todo status 非法：${String(status)}；只能是 pending/in_progress/completed`)
        }
      }
    }
    const todos = normalizeTodos(args?.todos)
    if (todos.length === 0) throw new Error('todos 不能为空（每项需含非空 content）')
    if (todos.length > MAX_TODOS) throw new Error(`任务数量超过上限 ${MAX_TODOS}`)

    if (ctx?.agent) {
      const { requestId, conversationId, emit, stepIndex } = ctx.agent
      emit(IPC.AGENT_STEP_EVENT, {
        requestId,
        conversationId,
        stepIndex: stepIndex ?? 0,
        type: 'todo',
        todos
      })
    }

    const completed = todos.filter((t) => t.status === 'completed').length
    const inProgress = todos.filter((t) => t.status === 'in_progress').length
    const pending = todos.length - completed - inProgress
    const remainingItems = todos
      .filter((t) => t.status !== 'completed')
      .map((t) => (t.stepId ? { content: t.content, status: t.status, stepId: t.stepId } : { content: t.content, status: t.status }))
    return JSON.stringify({
      ok: true,
      total: todos.length,
      completed,
      inProgress,
      pending,
      allDone: remainingItems.length === 0,
      remainingItems,
      items: todos
    })
  }
}
