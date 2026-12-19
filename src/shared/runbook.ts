// 流程模板（runbook）：把一次成功 Agent run 的骨架存成可复用模板。
//
// 与「助手配置导出」不是同一件东西：
//  · 助手导出的是**身份与配置**（系统提示词、模型、技能/知识库绑定）；
//  · 流程模板导出的是**一次运行的流程形状**（工具序列 + 提示词摘要 + 参数名占位 + 引用清单）。
//
// 安全口径（与 SEC-3 一致）：模板**不携带任何工具授权**。
// 导出的 JSON 里没有 `toolPermissions`；导入时即使文件里带了也一律丢弃，
// 由用户在模板面板里逐条重勾。参数只留**键名**，值不进模板（那里可能有密钥/本机路径）。

/**
 * 引用种类：技能 / 知识库 / MCP Server / 绝对路径 / 工具 / 工具组。
 * 产品路线②（编排从流程退到能力）：tool / tool_group 让模板能表达"用哪组能力"，
 * 而不只是"当初按什么顺序点了哪些工具"。旧四种保持不变，老模板逐字可读。
 */
export type RunbookRefKind = 'skill' | 'knowledge_base' | 'mcp' | 'path' | 'tool' | 'tool_group'

export interface RunbookRef {
  kind: RunbookRefKind
  /** skill / kb / mcp 的库 id；kind='path' 时是绝对路径；kind='tool'/'tool_group' 时是注册表 id */
  id: string
  /** 展示名（导入到别的机器后 id 失效，也要能说清缺的是什么） */
  label: string
}

export interface RunbookStep {
  /** 模型侧工具名（一次工具步并行多个时已按调用顺序拆开） */
  toolName: string
  /** 授权用的工具 id（`kb.search` / `mcp:<server>:<tool>`）；生成时解析不到为 null */
  toolId: string | null
  /** 原调用里的参数**键名**（值一律不进模板） */
  argKeys: string[]
}

/** 本地模板记录（库里一行）；toolPermissions 只在本机有效，导出时剔除 */
export interface RunbookRecord {
  id: string
  name: string
  promptSummary: string
  steps: RunbookStep[]
  refs: RunbookRef[]
  toolPermissions: string[]
  createdAt: number
  updatedAt: number
}

export const RUNBOOK_EXPORT_VERSION = 1

/** 提示词摘要上限：模板不是对话存档，留一句"当初要做什么"就够 */
export const RUNBOOK_SUMMARY_MAX = 500
export const RUNBOOK_NAME_MAX = 100
export const RUNBOOK_STEPS_MAX = 40
export const RUNBOOK_ARG_KEYS_MAX = 20
export const RUNBOOK_REFS_MAX = 50
/** 一次导入最多接受多少条模板（防畸形文件把库撑爆） */
export const RUNBOOK_IMPORT_MAX = 200

const REF_KINDS: ReadonlyArray<RunbookRef['kind']> = ['skill', 'knowledge_base', 'mcp', 'path', 'tool', 'tool_group']

const asStr = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '')
const asTrimmed = (v: unknown, max: number): string => asStr(v, max).trim()

/** 绝对路径判据（渲染端与主进程共用，不 import node:path） */
export function isAbsolutePathLike(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\') || p.startsWith('/')
}

/**
 * 从 trace 的 `tool_args` 单行里取参数**键名**。
 * 写库格式见 engine.capRedactedToolCallArgs：`<toolName> <json>`，值是脱敏后的原文。
 * 这里只回答"它当时传了哪几个参数"，不保留任何值。
 */
function argKeysOfLine(line: string): string[] {
  const sp = line.indexOf(' ')
  if (sp < 0) return []
  const json = line.slice(sp + 1).trim()
  if (!json.startsWith('{')) return []
  try {
    const parsed = JSON.parse(json) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
    return Object.keys(parsed as Record<string, unknown>).slice(0, RUNBOOK_ARG_KEYS_MAX)
  } catch {
    return []
  }
}

/** 只认工具步：一次工具步可能并行调了多个工具（`toolName` 是逗号分隔），按调用顺序拆开 */
export interface RunbookTraceLike {
  stepType: string
  toolName?: string
  toolArgs?: string
}

export function extractRunbookSteps(
  traces: ReadonlyArray<RunbookTraceLike>,
  resolveToolId?: (toolName: string) => string | null
): RunbookStep[] {
  const out: RunbookStep[] = []
  for (const trace of traces) {
    if (out.length >= RUNBOOK_STEPS_MAX) break
    if (trace.stepType !== 'tools') continue
    const names = (trace.toolName ?? '')
      .split(',')
      .map((n) => n.trim())
      .filter(Boolean)
    if (names.length === 0) continue
    const lines = (trace.toolArgs ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0)
    names.forEach((name, i) => {
      if (out.length >= RUNBOOK_STEPS_MAX) return
      const line = lines[i] ?? ''
      out.push({
        toolName: name.slice(0, 200),
        toolId: resolveToolId ? (resolveToolId(name) ?? null) : null,
        argKeys: line ? argKeysOfLine(line) : []
      })
    })
  }
  return out
}

/** 提示词摘要：压平空白后截断，避免把整段粘贴内容搬进模板 */
export function summarizePrompt(text: string | null | undefined, max = RUNBOOK_SUMMARY_MAX): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/** 步骤里去重后的工具（授权勾选项的来源；同一工具只出现一次） */
export function uniqueRunbookTools(steps: ReadonlyArray<RunbookStep>): Array<{ toolName: string; toolId: string }> {
  const seen = new Set<string>()
  const out: Array<{ toolName: string; toolId: string }> = []
  for (const s of steps) {
    const id = s.toolId ?? s.toolName
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ toolName: s.toolName, toolId: id })
  }
  return out
}

/**
 * 路线②阶段 2：把一次运行用到的工具（来自 trace 的 steps）抽成**能力引用集合**。
 * 与有序 steps 的区别：这里表达"用了哪些能力"，去重、不记录顺序语义、可跨机比对缺什么。
 *
 * 依赖由调用方注入，本文件保持纯数据层：
 *  · groupOf：工具 id → 工具组 id（主进程传 TOOL_GROUP_OF）；不传则不产出 tool_group 引用；
 *  · skipTool：返回 true 的工具不产出 tool 引用（如 MCP 工具已由 mcp 引用表达，避免重复）；
 *  · labelOf：工具 id → 展示名；不传则用工具名兜底。
 *
 * 去重按 `kind:id`，稳定按 steps 里首次出现的顺序（不额外排序），上限 RUNBOOK_REFS_MAX。
 */
export interface CapabilityExtractOptions {
  groupOf?: (toolId: string) => string | null
  skipTool?: (tool: { toolName: string; toolId: string }) => boolean
  labelOf?: (tool: { toolName: string; toolId: string }) => string
}

export function extractCapabilityRefs(
  steps: ReadonlyArray<RunbookStep>,
  options: CapabilityExtractOptions = {}
): RunbookRef[] {
  const refs: RunbookRef[] = []
  const seen = new Set<string>()
  const push = (ref: RunbookRef): void => {
    const key = `${ref.kind}:${ref.id}`
    if (seen.has(key) || refs.length >= RUNBOOK_REFS_MAX) return
    seen.add(key)
    refs.push(ref)
  }
  for (const tool of uniqueRunbookTools(steps)) {
    if (options.skipTool?.(tool)) continue
    const label = options.labelOf?.(tool) ?? tool.toolName
    push({ kind: 'tool', id: tool.toolId, label })
    const group = options.groupOf?.(tool.toolId)
    if (group) push({ kind: 'tool_group', id: group, label: group })
  }
  return refs
}

// ---------- 导出 ----------

export interface RunbookExportItem {
  name: string
  promptSummary: string
  steps: RunbookStep[]
  refs: RunbookRef[]
}

export interface RunbookExportPayload {
  version: number
  /** 与资源管理器里的「助手配置导出」区分：这里只描述流程 */
  kind: 'pocketai.runbooks'
  runbooks: RunbookExportItem[]
}

/**
 * 导出载荷：字段白名单。
 * `id` / `createdAt` / `updatedAt` / `toolPermissions` 一律不写——
 * 授权是「这台机器上的这个人」的决定，不随文件走（SEC-3）。
 */
export function buildRunbookExportPayload(records: ReadonlyArray<RunbookRecord>): RunbookExportPayload {
  return {
    version: RUNBOOK_EXPORT_VERSION,
    kind: 'pocketai.runbooks',
    runbooks: records.map((r) => ({
      name: r.name,
      promptSummary: r.promptSummary,
      steps: r.steps.map((s) => ({
        toolName: s.toolName,
        toolId: s.toolId ?? null,
        argKeys: [...s.argKeys]
      })),
      refs: r.refs.map((ref) => ({ kind: ref.kind, id: ref.id, label: ref.label }))
    }))
  }
}

// ---------- 导入 ----------

export interface RunbookImportDraft {
  name: string
  promptSummary: string
  steps: RunbookStep[]
  refs: RunbookRef[]
  /** 恒为空：导入不携带授权 */
  toolPermissions: string[]
}

export interface RunbookImportResolved {
  draft: RunbookImportDraft
  /** 文件里声明过、但被丢弃的工具授权条数（用于如实告诉用户"要重勾"） */
  droppedTools: number
  /** 无法识别的引用条数（坏数据只丢这一条，不整单失败） */
  droppedRefs: number
}

function parseSteps(raw: unknown): { steps: RunbookStep[]; dropped: number } {
  if (!Array.isArray(raw)) return { steps: [], dropped: 0 }
  const steps: RunbookStep[] = []
  let dropped = 0
  for (const item of raw.slice(0, RUNBOOK_STEPS_MAX)) {
    if (!item || typeof item !== 'object') {
      dropped++
      continue
    }
    const o = item as Record<string, unknown>
    const toolName = asTrimmed(o.toolName, 200)
    if (!toolName) {
      dropped++
      continue
    }
    const toolId = typeof o.toolId === 'string' && o.toolId.trim() ? asTrimmed(o.toolId, 200) : null
    const argKeys = Array.isArray(o.argKeys)
      ? o.argKeys.filter((k): k is string => typeof k === 'string').map((k) => k.slice(0, 100)).slice(0, RUNBOOK_ARG_KEYS_MAX)
      : []
    steps.push({ toolName, toolId, argKeys })
  }
  return { steps, dropped }
}

function parseRefs(raw: unknown): { refs: RunbookRef[]; dropped: number } {
  if (!Array.isArray(raw)) return { refs: [], dropped: 0 }
  const refs: RunbookRef[] = []
  let dropped = 0
  for (const item of raw.slice(0, RUNBOOK_REFS_MAX)) {
    if (!item || typeof item !== 'object') {
      dropped++
      continue
    }
    const o = item as Record<string, unknown>
    const kind = asTrimmed(o.kind, 40) as RunbookRef['kind']
    const id = asTrimmed(o.id, 500)
    if (!id || !REF_KINDS.includes(kind)) {
      dropped++
      continue
    }
    refs.push({ kind, id, label: asTrimmed(o.label, 300) || id })
  }
  return { refs, dropped }
}

/**
 * 解析单条导入项。缺 name 返回 null（调用方计 skipped）。
 * 关键行为：文件里若带 `toolPermissions`，只计数、不采纳（SEC-3）。
 */
export function resolveRunbookImportItem(raw: unknown): RunbookImportResolved | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const name = asTrimmed(o.name, RUNBOOK_NAME_MAX)
  if (!name) return null
  const parsedSteps = parseSteps(o.steps)
  const parsedRefs = parseRefs(o.refs)
  const declaredTools = Array.isArray(o.toolPermissions)
    ? o.toolPermissions.filter((t): t is string => typeof t === 'string')
    : []
  return {
    draft: {
      name,
      promptSummary: summarizePrompt(asStr(o.promptSummary, RUNBOOK_SUMMARY_MAX)),
      steps: parsedSteps.steps,
      refs: parsedRefs.refs,
      toolPermissions: []
    },
    droppedTools: declaredTools.length,
    droppedRefs: parsedRefs.dropped
  }
}

// ---------- 启动前校验 ----------

export interface RunbookRefLookup {
  skillIds: ReadonlySet<string>
  knowledgeBaseIds: ReadonlySet<string>
  mcpServerIds: ReadonlySet<string>
  /** 绝对路径是否存在（主进程传 fs.existsSync；渲染端不调用本函数） */
  pathExists: (path: string) => boolean
  /**
   * 路线②：本机可用的工具 id / 工具组 id。
   * 可选——老调用方不传时，tool / tool_group 引用一律视为可解析（零回归）；
   * 传了才按集合判缺失（阶段 2/3 生成这类引用后由上层提供）。
   */
  toolIds?: ReadonlySet<string>
  toolGroupIds?: ReadonlySet<string>
}

/** 列出当前机器上找不到的引用（空数组＝全部可解析） */
export function missingRunbookRefs(
  refs: ReadonlyArray<RunbookRef>,
  lookup: RunbookRefLookup
): RunbookRef[] {
  const missing: RunbookRef[] = []
  for (const ref of refs) {
    let ok = false
    switch (ref.kind) {
      case 'skill':
        ok = lookup.skillIds.has(ref.id)
        break
      case 'knowledge_base':
        ok = lookup.knowledgeBaseIds.has(ref.id)
        break
      case 'mcp':
        ok = lookup.mcpServerIds.has(ref.id)
        break
      case 'path':
        ok = isAbsolutePathLike(ref.id) && lookup.pathExists(ref.id)
        break
      case 'tool':
        ok = !lookup.toolIds || lookup.toolIds.has(ref.id)
        break
      case 'tool_group':
        ok = !lookup.toolGroupIds || lookup.toolGroupIds.has(ref.id)
        break
      default:
        ok = false
    }
    if (!ok) missing.push(ref)
  }
  return missing
}

/**
 * 模板用到的某个工具在「这台机器 + 这一轮」的状态。
 * 三种状态各有分工，不能相互替代：
 *  · available=false ⇒ 本机注册表里没有（换了机器、MCP Server 没启动），勾了也跑不到；
 *  · confirmed      ⇒ 用户已在面板里勾过（模板记录里的 toolPermissions）；
 *  · granted        ⇒ 当前这一轮的授权面里有它（与 run 启动同一口径解析，见 TOOL_POLICY_SNAPSHOT）。
 */
export interface RunbookToolStatus {
  toolName: string
  /** 解析后的授权 id（注册表按 name 能对上时用注册表的 id） */
  toolId: string
  available: boolean
  confirmed: boolean
  granted: boolean
}

/** 注册表里的一条工具（渲染端从 TOOL_POLICY_SNAPSHOT 取，不复制规则） */
export interface RunbookKnownTool {
  id: string
  name: string
}

/**
 * 把模板的工具序列摊成逐项状态（同一工具只留一项）。
 * 解析顺序与生成时一致：先认模板里的 toolId，再按模型侧工具名回注册表找。
 */
export function describeRunbookTools(
  runbook: Pick<RunbookRecord, 'steps' | 'toolPermissions'>,
  known: ReadonlyArray<RunbookKnownTool>,
  grantedIds: ReadonlySet<string>
): RunbookToolStatus[] {
  const knownIds = new Set(known.map((k) => k.id))
  const byName = new Map(known.map((k) => [k.name, k.id]))
  const confirmed = new Set(runbook.toolPermissions)
  return uniqueRunbookTools(runbook.steps).map((tool) => {
    const foundByName = byName.get(tool.toolName)
    const resolvedId = knownIds.has(tool.toolId) ? tool.toolId : (foundByName ?? tool.toolId)
    const available = knownIds.has(tool.toolId) || foundByName !== undefined
    return {
      toolName: tool.toolName,
      toolId: resolvedId,
      available,
      confirmed: confirmed.has(tool.toolId) || confirmed.has(resolvedId),
      granted: grantedIds.has(resolvedId)
    }
  })
}

export interface RunbookStartCheckInput {
  missingRefs: ReadonlyArray<RunbookRef>
  /** 本机注册表里的工具（内置 + 已启动 MCP） */
  known: ReadonlyArray<RunbookKnownTool>
  /** 当前这一轮的授权面；MCP 的 `'*'` 语义已由注册表判好，这里只做集合判定 */
  grantedIds: ReadonlySet<string>
}

export interface RunbookStartCheck {
  missingRefs: RunbookRef[]
  tools: RunbookToolStatus[]
  /** 本机没有的工具：套用后这一轮不会获得它们 */
  missingTools: RunbookToolStatus[]
  /** 已勾选、但当前这一轮的授权面里没有的工具 */
  unauthorizedTools: RunbookToolStatus[]
  /** 模板有工具步骤，但一条授权都没确认 */
  unconfirmed: boolean
  blocked: boolean
}

/**
 * 启动（套用）前的唯一闸门。
 * 拦三种情况：缺引用、一条授权都没确认、确认的工具这一轮拿不到授权。
 * 第三种必须拦：模板的授权只在本机有效，用户勾了但运行侧不认，等于让 Agent
 * 带着一份「看起来授权了」的清单跑一条它跑不动的序列——与 run 启动口径不一致。
 */
export function evaluateRunbookStart(
  runbook: Pick<RunbookRecord, 'steps' | 'toolPermissions'>,
  input: RunbookStartCheckInput
): RunbookStartCheck {
  const tools = describeRunbookTools(runbook, input.known, input.grantedIds)
  const missingTools = tools.filter((t) => !t.available)
  const unauthorizedTools = tools.filter((t) => t.available && t.confirmed && !t.granted)
  const unconfirmed = runbook.steps.length > 0 && runbook.toolPermissions.length === 0
  return {
    missingRefs: [...input.missingRefs],
    tools,
    missingTools,
    unauthorizedTools,
    unconfirmed,
    blocked: input.missingRefs.length > 0 || unconfirmed || unauthorizedTools.length > 0
  }
}

// ---------- 能力消费（路线②阶段 3） ----------

/** 把模板的能力引用翻译成给模型看的软提示；硬授权仍走 grant，本提示不授予任何权限。 */
export interface CapabilityHint {
  /** 注入到 system 的提示文本；refs 为空时为空串（调用方据此跳过注入，零回归） */
  text: string
  /** 去重后的工具组 id，供上层做工具面参考与可观测 */
  toolGroupIds: string[]
}

const CAPABILITY_KIND_LABEL: Record<RunbookRefKind, string> = {
  skill: '技能',
  knowledge_base: '知识库',
  mcp: 'MCP 服务',
  path: '路径',
  tool: '工具',
  tool_group: '能力组'
}

/**
 * 路线②阶段 3：把 RunbookRef[] 渲染成"此模板关联哪些能力"的软提示。
 * 只读 refs、不读 steps —— 外壳只提供上下文与目标，不重放任何步骤序列，路径交给模型自己规划。
 * 稳定按 refs 原顺序分组归类；空 refs 返回空文本 + 空数组（零回归锚点）。
 */
export function buildCapabilityHint(refs: ReadonlyArray<RunbookRef>): CapabilityHint {
  if (refs.length === 0) return { text: '', toolGroupIds: [] }
  const grouped = new Map<RunbookRefKind, string[]>()
  const toolGroupIds: string[] = []
  const seenGroups = new Set<string>()
  for (const ref of refs) {
    const bucket = grouped.get(ref.kind) ?? []
    const label = ref.label.trim() || ref.id
    if (!bucket.includes(label)) bucket.push(label)
    grouped.set(ref.kind, bucket)
    if (ref.kind === 'tool_group' && !seenGroups.has(ref.id)) {
      seenGroups.add(ref.id)
      toolGroupIds.push(ref.id)
    }
  }
  const lines: string[] = []
  for (const [kind, labels] of grouped) {
    lines.push(`- ${CAPABILITY_KIND_LABEL[kind]}：${labels.join('、')}`)
  }
  const text = [
    '本轮来自一个已保存的流程模板。以下是它关联的能力，仅供参考：',
    ...lines,
    '请按当前任务自主决定使用哪些工具与执行顺序，不必照搬模板的历史步骤；未被本轮授权的能力不可用。'
  ].join('\n')
  return { text, toolGroupIds }
}
