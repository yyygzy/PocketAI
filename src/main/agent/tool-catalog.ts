// U-07 第三步：工具目录模式（混合模式的「先菜单后详情」）。
//
// 要解决的问题：本地/小模型的 grouped 面把常驻四组的完整 schema 每轮都发
// （估算 3025+542），而一次纯聊天可能一个都用不上。目录模式把它换成：
//   · schema 只发「即时工具」（time/calculator）+ 关键词命中的组 + 本 run 已装载的组；
//   · 其余工具以「目录」（名字 + 一句话描述）进提示词，模型看目录调 tools_load 装载；
//   · 装载结果挂在本 run 的 loadedToolGroups 上，后续步骤的 tools 数组随之扩容。
// 关键词预判保留（确定性、零成本），tools_load 是关键词漏判时的模型自取通道。
//
// tools_load 是引擎内部工具：schema 由这里手工构造（不进 toolRegistry），调用在
// engine.runToolsStep 的分发循环里**先于 classify 截走**——它没有副作用、不需要
// 审批，也不该被「模型无中生有的工具名」那套闸门拦住。
import type { ToolSchema } from '../../shared/types'
import { PRUNABLE_GROUPS, TOOL_GROUP_OF, type ToolGroupId } from '../../shared/tool-groups'

export const TOOLS_LOAD_TOOL_ID = 'tools.load'
export const TOOLS_LOAD_TOOL_NAME = 'tools_load'

/** 给 LLM 看的元工具 schema；真实装载动作在 engine 分发循环里完成。
 *  U-07 尾巴：描述收紧——schema 每步重发，长说明在这里是纯开销（语义由目录段补齐） */
export function buildToolsLoadSchema(prunableGroups: readonly ToolGroupId[] = PRUNABLE_GROUPS): ToolSchema {
  return {
    id: TOOLS_LOAD_TOOL_ID,
    name: TOOLS_LOAD_TOOL_NAME,
    description:
      '装载工具组。仅当所需工具不在可用列表、却出现在「可装载目录」里时调用；装载后本对话内持续可用。',
    parameters: {
      type: 'object',
      properties: {
        groups: {
          type: 'array',
          description: '要装载的组名，见目录行末尾的 [组] 标签',
          items: { type: 'string', enum: [...prunableGroups] }
        }
      },
      required: ['groups']
    },
    source: 'builtin',
    permission: 'auto'
  }
}

/** 目录一行：`- 工具名：短描述 [组]`。描述取首句并截短，控制目录体积（U-07 尾巴：60→14） */
function catalogLine(tool: ToolSchema): string {
  const firstSentence = tool.description.split(/[。；;\n]/, 1)[0] ?? tool.description
  const desc = firstSentence.length > 14 ? `${firstSentence.slice(0, 14)}…` : firstSentence
  return `- ${tool.name}：${desc}`
}

/**
 * 构建目录段（进 system prompt）。只列**当前不可用**的工具——已在 schema 里的
 * 不重复列，避免模型把目录当成第二份可用清单。
 */
export function buildToolCatalog(heldBack: readonly ToolSchema[]): string {
  const builtinOnly = heldBack.filter((t) => t.source === 'builtin')
  if (builtinOnly.length === 0) return ''
  const lines = builtinOnly.map((t) => `${catalogLine(t)} [${TOOL_GROUP_OF[t.id] ?? '?'}]`)
  return [
    '## 可装载目录',
    '',
    '以下工具未装载、不可直接调用；需要时先调 tools_load 装载所在组。不要编造其结果。',
    '',
    ...lines
  ].join('\n')
}

/** 目录段的包裹标记：装载后引擎靠它定位并收缩/移除目录，不动提示词其余部分 */
export const TOOL_CATALOG_START = '<!-- tool-catalog-start -->'
export const TOOL_CATALOG_END = '<!-- tool-catalog-end -->'

/** 带标记的完整目录段；目录为空返回 ''（不产生空壳标记） */
export function renderCatalogBlock(heldBack: readonly ToolSchema[]): string {
  const body = buildToolCatalog(heldBack)
  return body ? `${TOOL_CATALOG_START}\n${body}\n${TOOL_CATALOG_END}` : ''
}

/**
 * 用当前 heldBack 清单回写提示词里的目录段：
 *   · 有标记 → 原地替换（目录空则整段摘除，含标记本身）；
 *   · 无标记 → 追加到末尾（首次注入走这条路；标记残缺时也追加，不做危险手术）。
 * 返回新提示词；入参原样返回当目录为空且无标记时（无谓的重排不做）。
 */
export function refreshCatalogInPrompt(prompt: string, heldBack: readonly ToolSchema[]): string {
  const block = renderCatalogBlock(heldBack)
  const startIdx = prompt.indexOf(TOOL_CATALOG_START)
  if (startIdx === -1) return block ? `${prompt}\n\n${block}` : prompt
  const endIdx = prompt.indexOf(TOOL_CATALOG_END, startIdx)
  if (endIdx === -1) return block ? `${prompt}\n\n${block}` : prompt
  const before = prompt.slice(0, startIdx).replace(/\n+$/, '')
  const after = prompt.slice(endIdx + TOOL_CATALOG_END.length).replace(/^\n+/, '')
  if (!block) return [before, after].filter(Boolean).join('\n\n')
  return [before, block, after].filter(Boolean).join('\n\n')
}

/**
 * 解析并校验 tools_load 的实参。引擎侧用它决定往 run 里加哪几组；
 * 只认 PRUNABLE_GROUPS 里的组名（重复去重），非法/空参数如实报错让模型重试。
 */
export function parseToolsLoadArgs(argsJson: string): { ok: true; groups: ToolGroupId[] } | { ok: false; error: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(argsJson)
  } catch {
    return { ok: false, error: 'arguments 不是合法 JSON' }
  }
  const raw = (parsed as { groups?: unknown } | null)?.groups
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: 'groups 必须是非空数组' }
  }
  const allowed = new Set<string>(PRUNABLE_GROUPS)
  const groups: ToolGroupId[] = []
  for (const g of raw) {
    const name = String(g)
    if (!allowed.has(name)) {
      return { ok: false, error: `未知工具组：${name}（可选：${PRUNABLE_GROUPS.join(', ')}）` }
    }
    if (!groups.includes(name as ToolGroupId)) groups.push(name as ToolGroupId)
  }
  return { ok: true, groups }
}

/**
 * 词表闭环漏判（U-07 后续）：tools_load 装载的组里，哪些不是本 run 关键词命中集里的。
 * 命中集为空不算漏判——full 面/空集兜底场景没有词表可谈，全记漏判只会污染口径。
 * 纯函数供测试直测；引擎在 handleToolsLoad 里拿结果落库。
 */
export function pickMissedGroups(
  freshGroups: ToolGroupId[],
  keywordGroups: ReadonlySet<ToolGroupId>
): ToolGroupId[] {
  if (keywordGroups.size === 0) return []
  return freshGroups.filter((g) => !keywordGroups.has(g))
}
