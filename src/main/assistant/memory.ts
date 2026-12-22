// 用户记忆上下文构建：注入 SystemPrompt，让 LLM 感知用户偏好与事实
// 上限控制：条目数 + 单条长度 + 总字符，防止撑爆 token 窗口
// §379：三档数字住在 shared（与设置页那句披露同源），这里不再各写一份
import { userMemoryRepo } from '../db/repositories/user-memory.repo'
import {
  MEMORY_INJECT_MAX_ITEMS,
  MEMORY_INJECT_MAX_ITEM_CHARS,
  MEMORY_INJECT_MAX_TOTAL_CHARS
} from '../../shared/schemas/memory'
import {
  auditMemoryRecall,
  dedupeMemories,
  rankMemories,
  type MemoryRecallAudit
} from './memory-policy'

export interface MemoryContextDiagnostics {
  text: string
  injectedIds: string[]
  droppedIds: string[]
  /** 候选里有行没进窗口：可能是条数上限、单条为空或总字数预算竞争 */
  truncated: boolean
  audit: MemoryRecallAudit
}

/**
 * 构建注入用记忆上下文，并附带可观测诊断（路线③：记忆召回质量）。
 * 与 buildMemoryContext 共用同一条去重/排序/预算路径；原函数返回 .text，行为零回归。
 */
export function buildMemoryContextWithDiagnostics(query?: string): MemoryContextDiagnostics {
  const memories = userMemoryRepo.list()
  const ranked = !!(query && query.trim())
  const candidates = ranked
    ? rankMemories(dedupeMemories(memories), query!, Date.now())
    : memories

  const injectedIds: string[] = []
  const droppedIds: string[] = []
  const lines: string[] = []
  let total = 0

  for (const m of candidates.slice(0, MEMORY_INJECT_MAX_ITEMS)) {
    const item = m.content.replace(/\s+/g, ' ').trim().slice(0, MEMORY_INJECT_MAX_ITEM_CHARS)
    if (!item) continue
    const line = `- ${item}`
    // §379：改前是 `break`＝一条长记忆把后面**塞得下的**短记忆整批挤掉（现量：10 条 200 字 + 8 条 20 字
    // ⇒ break 注入 9 条、逐条试放注入 17 条）。列表按 updated_at DESC，被挤掉的正是"较旧但仍相关"那批。
    // 这里保持单条 continue 形状：memory-injection-honesty-gate-379 会读这颗判断的 then 支。
    if (total + line.length > MEMORY_INJECT_MAX_TOTAL_CHARS) continue
    lines.push(line)
    injectedIds.push(m.id)
    total += line.length
  }
  // 统一的"没进窗口"清单：空内容、条数上限外、总字数竞争被裁都在这里，循环内不再加副作用。
  for (const m of candidates) {
    if (!injectedIds.includes(m.id)) droppedIds.push(m.id)
  }

  const text =
    lines.length === 0
      ? ''
      : `## 用户记忆\n以下是关于该用户的长期记忆（偏好、事实、约定），回复时请参考并保持一致：\n${lines.join('\n')}`

  return {
    text,
    injectedIds,
    droppedIds,
    truncated: droppedIds.length > 0,
    audit: auditMemoryRecall(candidates, ranked ? query! : '', injectedIds)
  }
}

/**
 * 构建注入用的记忆上下文。
 * 不传 query（旧调用点/无上下文）：保持 repo 顺序（updated_at DESC）与既有预算语义，行为不变；
 * 传 query（Agent 本轮用户输入）：先去重，再按「相关度 + 时间衰减」排序，旧且无关的排后、
 * 在预算竞争时被裁（该忘的忘），但不删除任何记忆数据。
 */
export function buildMemoryContext(query?: string): string {
  return buildMemoryContextWithDiagnostics(query).text
}
