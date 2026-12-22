// 能力契约（产品路线② 阶段 1）：把助手模板从「固定步骤链」拆成目标 / 能力 / 边界 / 验收。
// 纯函数：不读库、不联网；只渲染本轮真实可用的能力，绝不把未授权的工具说成可用。
//
// 口径：契约描述「能用什么、不能做什么、做到什么算完成」，不写第 1/2/3 步。
// 步骤顺序交给模型按目标自行规划；弱模型仍由 scaffolding-tier 保留脚手架提示词。

export interface CapabilitySpec {
  /** 技能 id 或工具 id（与助手绑定 / 工具注册表里的 id 一致） */
  id: string
  /** 展示名，缺省用技能名或 id */
  name?: string
  /** 什么时候用这条能力（一句话，不写步骤序号） */
  use?: string
}

export interface AgentCapabilityManifest {
  goal: string
  capabilities: CapabilitySpec[]
  boundaries: string[]
  acceptance: string[]
}

const MAX_GOAL = 240
const MAX_ITEMS = 12
const MAX_ITEM = 160
const MAX_BLOCK = 2400

function trimText(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  const s = value.replace(/\s+/g, ' ').trim()
  if (!s) return ''
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

function trimList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => trimText(item, MAX_ITEM))
    .filter(Boolean)
    .slice(0, MAX_ITEMS)
}

/** 归一化外部 JSON：目标缺失或非对象一律不认；数组按上限截断，避免注入面膨胀。 */
export function normalizeCapabilityManifest(raw: unknown): AgentCapabilityManifest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const goal = trimText(r.goal, MAX_GOAL)
  if (!goal) return null

  const capabilities: CapabilitySpec[] = Array.isArray(r.capabilities)
    ? r.capabilities.slice(0, MAX_ITEMS).flatMap((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return []
        const c = item as Record<string, unknown>
        const id = trimText(c.id, 120)
        if (!id) return []
        const name = trimText(c.name, 80)
        const use = trimText(c.use, MAX_ITEM)
        return [{ id, ...(name ? { name } : {}), ...(use ? { use } : {}) }]
      })
    : []

  return {
    goal,
    capabilities,
    boundaries: trimList(r.boundaries),
    acceptance: trimList(r.acceptance)
  }
}

export interface RenderCapabilityOptions {
  manifest: AgentCapabilityManifest
  /** 本轮真实可用的技能 id（已启用且绑定） */
  availableSkillIds: ReadonlySet<string>
  /** 本轮实际生效的工具 id */
  availableToolIds: ReadonlySet<string>
  /** 技能 id → 展示名（来自技能记录） */
  skillNames?: Readonly<Record<string, string>>
}

/** 渲染成一段可直接拼进 system prompt 的能力契约；不产生任何步骤序号。 */
export function renderCapabilityContract(opts: RenderCapabilityOptions): string {
  const { manifest } = opts
  const lines: string[] = [
    '## 能力契约（按目标自主规划，不按固定步骤顺序执行）',
    `目标：${manifest.goal}`,
    '',
    '可用能力（只列本轮真实可用的；未列出 = 不可用）：'
  ]

  let count = 0
  for (const cap of manifest.capabilities) {
    if (count >= MAX_ITEMS) break
    const isSkill = opts.availableSkillIds.has(cap.id)
    // 内置助手未显式授权时生效集合是 ['*']（见 tool-permissions.ts）：
    // 这不是"一列工具名"，而是全部工具可用的意思，按此口径渲染。
    const isTool = opts.availableToolIds.has('*') || opts.availableToolIds.has(cap.id)
    if (!isSkill && !isTool) continue
    const name = cap.name ?? (isSkill ? opts.skillNames?.[cap.id] ?? cap.id : cap.id)
    const kind = isSkill ? '技能' : '工具'
    lines.push(`- ${name}（${kind}）${cap.use ? `：${cap.use}` : ''}`)
    count++
  }
  if (count === 0) lines.push('- 本轮没有可用能力；直接基于上下文回答。')

  if (manifest.boundaries.length) {
    lines.push('', '边界：')
    for (const b of manifest.boundaries) lines.push(`- ${b}`)
  }
  if (manifest.acceptance.length) {
    lines.push('', '验收：')
    for (const a of manifest.acceptance) lines.push(`- ${a}`)
  }

  const text = lines.join('\n')
  return text.length > MAX_BLOCK ? `${text.slice(0, MAX_BLOCK - 1)}…` : text
}
