// @vitest-environment node
// U-07 第三步：工具目录模式（混合模式的「先菜单后详情」）。
//
// 三个被钉住的语义：
//  1) 目录构建：只列**当前不可用**的内置工具（已在 schema 里的不重复列），带 [组] 标签；
//  2) tools_load 实参校验：只认 PRUNABLE_GROUPS 里的组名，非法/空如实报错；
//  3) selectToolSurface 目录模式：常驻四组让位给「即时工具」，其余按关键词命中 +
//     loadedGroups 装载；非目录模式（catalogMode 省略/false）行为与治理前逐字段一致。
// refreshCatalogInPrompt 的原地收缩/摘除/追加四条路径单独钉住——引擎靠它回写 system prompt。
import { describe, expect, it } from 'vitest'

import {
  TOOLS_LOAD_TOOL_ID,
  TOOLS_LOAD_TOOL_NAME,
  buildToolCatalog,
  buildToolsLoadSchema,
  parseToolsLoadArgs,
  pickMissedGroups,
  refreshCatalogInPrompt,
  TOOL_CATALOG_END,
  TOOL_CATALOG_START
} from '../src/main/agent/tool-catalog'
import { PRUNABLE_GROUPS, TOOL_GROUP_OF, selectToolSurface, type ToolGroupId } from '../src/shared/tool-groups'
import type { ToolSchema } from '../src/shared/types'

function builtin(id: string): ToolSchema {
  return {
    id,
    name: id.replace(/[^A-Za-z0-9_]/g, '_'),
    description: `${id} 的描述。第二句不该出现在目录里`,
    parameters: { type: 'object', properties: { q: { type: 'string', description: '查询' } } },
    source: 'builtin',
    permission: 'auto'
  }
}

function mcp(id: string): ToolSchema {
  return { ...builtin(id), source: 'mcp', mcpServerId: 'srv' }
}

describe('buildToolsLoadSchema — 元工具 schema', () => {
  it('名字与 id 固定，enum 覆盖全部可裁剪组', () => {
    const schema = buildToolsLoadSchema()
    expect(schema.id).toBe(TOOLS_LOAD_TOOL_ID)
    expect(schema.name).toBe(TOOLS_LOAD_TOOL_NAME)
    const items = (schema.parameters as { properties: { groups: { items: { enum: string[] } } } })
      .properties.groups.items.enum
    expect(new Set(items)).toEqual(new Set(PRUNABLE_GROUPS))
  })

  it('source=builtin 且 permission=auto（引擎内截走，不走审批）', () => {
    const schema = buildToolsLoadSchema()
    expect(schema.source).toBe('builtin')
    expect(schema.permission).toBe('auto')
  })
})

describe('parseToolsLoadArgs — 实参校验', () => {
  it('合法组名原样通过', () => {
    expect(parseToolsLoadArgs('{"groups":["net","file"]}')).toEqual({ ok: true, groups: ['net', 'file'] })
  })

  it('重复组名去重，顺序保留', () => {
    expect(parseToolsLoadArgs('{"groups":["file","file","net"]}')).toEqual({
      ok: true,
      groups: ['file', 'net']
    })
  })

  it('非 JSON / 空 groups / 未知组名 → 如实报错', () => {
    expect(parseToolsLoadArgs('not json').ok).toBe(false)
    expect(parseToolsLoadArgs('{"groups":[]}').ok).toBe(false)
    expect(parseToolsLoadArgs('{"groups":["shell"]}').ok).toBe(false)
    expect(parseToolsLoadArgs('{"groups":"net"}').ok).toBe(false)
    const bad = parseToolsLoadArgs('{"groups":["shell"]}')
    if (!bad.ok) expect(bad.error).toContain('shell')
  })
})

describe('pickMissedGroups — 词表闭环漏判判定', () => {
  it('命中集为空（full 面/兜底场景）→ 不算漏判', () => {
    expect(pickMissedGroups(['net', 'file'], new Set())).toEqual([])
  })

  it('只挑出关键词没命中的组，命中组不误报', () => {
    expect(pickMissedGroups(['net', 'file', 'skill'], new Set<ToolGroupId>(['file']))).toEqual(['net', 'skill'])
  })

  it('全部命中 → 空数组；重复装载组不影响判定', () => {
    expect(pickMissedGroups(['file', 'file'], new Set<ToolGroupId>(['file']))).toEqual([])
  })
})

describe('buildToolCatalog — 目录只列当前不可用的内置工具', () => {
  it('每个目录行带 [组] 标签，描述取首句并截短（U-07 尾巴：cap 14）', () => {
    const catalog = buildToolCatalog([builtin('web.search'), builtin('fs.read')])
    expect(catalog).toContain('## 可装载目录')
    expect(catalog).toContain('- web_search：web.search 的描述 [net]')
    expect(catalog).toContain('[file]')
    expect(catalog).not.toContain('第二句不该出现')
    // U-07 尾巴：长首句截到 14 字符 + 省略号
    const longOne = builtin('long.tool')
    longOne.description = '这是一个非常长的首句描述绝对超过十四个字的限制。第二句'
    const c2 = buildToolCatalog([longOne])
    expect(c2).toContain('这是一个非常长的首句描述绝对…')
    expect(c2).not.toContain('超过十四个字')
  })

  it('MCP 工具不进目录（它们只能逐条授权，不参与分组装载）', () => {
    expect(buildToolCatalog([mcp('mcp:srv:tool')])).toBe('')
  })

  it('空清单返回空串（不产生空壳目录段）', () => {
    expect(buildToolCatalog([])).toBe('')
  })
})

describe('refreshCatalogInPrompt — 目录段回写', () => {
  const block = (ids: string[]): string =>
    refreshCatalogInPrompt('头部', ids.map(builtin))

  it('无标记 → 目录追加到末尾', () => {
    const out = block(['web.search'])
    expect(out.startsWith('头部')).toBe(true)
    expect(out).toContain(TOOL_CATALOG_START)
    expect(out).toContain(TOOL_CATALOG_END)
    expect(out).toContain('web_search')
  })

  it('有标记 → 原地替换，标记外内容零扰动', () => {
    const first = block(['web.search'])
    const second = refreshCatalogInPrompt(first, [builtin('fs.read')])
    expect(second).not.toContain('web_search')
    expect(second).toContain('fs_read')
    expect(second.indexOf(TOOL_CATALOG_START)).toBeLessThan(second.indexOf('fs_read'))
    // 头部保持原样（目录段之前的文本不被重排）
    expect(second.startsWith(first.slice(0, first.indexOf(TOOL_CATALOG_START)))).toBe(true)
  })

  it('清单清空 → 整段连同标记一起摘除', () => {
    const first = block(['web.search'])
    const second = refreshCatalogInPrompt(first, [])
    expect(second).not.toContain(TOOL_CATALOG_START)
    expect(second).not.toContain(TOOL_CATALOG_END)
    expect(second).toContain('头部')
  })

  it('标记残缺（只有起点）→ 不做手术，追加新段', () => {
    const broken = `头部\n${TOOL_CATALOG_START}\n残段`
    const out = refreshCatalogInPrompt(broken, [builtin('web.search')])
    expect(out).toContain('残段')
    expect(out).toContain('web_search')
  })
})

describe('selectToolSurface — 目录模式语义', () => {
  const surface = [
    builtin('time.now'),
    builtin('calculator'),
    builtin('js.eval'),
    builtin('web.search'),
    builtin('fs.read'),
    builtin('reminder.set'),
    builtin('skill.load'),
    builtin('agent.delegate'),
    mcp('mcp:srv:tool')
  ]

  it('目录模式纯聊天：只留即时工具，其余全部进 heldBackList（含非即时的 core 与 MCP? 不——MCP 不裁）', () => {
    const r = selectToolSurface({ tools: surface, permissions: ['*'], message: '你好', mode: 'grouped', catalogMode: true })
    const keptIds = r.tools.map((t) => t.id)
    expect(keptIds).toEqual(expect.arrayContaining(['time.now', 'calculator', 'mcp:srv:tool']))
    expect(keptIds).not.toContain('web.search')
    expect(keptIds).not.toContain('js.eval')
    expect(r.heldBackList.map((t) => t.id)).toEqual(
      expect.arrayContaining(['js.eval', 'web.search', 'fs.read', 'reminder.set', 'skill.load', 'agent.delegate'])
    )
    expect(r.heldBackList.some((t) => t.source === 'mcp')).toBe(false)
    expect(r.heldBackTools).toBe(r.heldBackList.length)
  })

  it('目录模式 + 关键词命中 → 命中组整组保留，不再 held back', () => {
    const r = selectToolSurface({ tools: surface, permissions: ['*'], message: '帮我读取文件', mode: 'grouped', catalogMode: true })
    const keptIds = r.tools.map((t) => t.id)
    expect(keptIds).toContain('fs.read')
    expect(r.heldBackList.map((t) => t.id)).not.toContain('fs.read')
    expect(r.groups).toContain('file')
  })

  it('目录模式 + loadedGroups → 已装载组保留（关键词漏判的模型自取通道）', () => {
    const r = selectToolSurface({
      tools: surface,
      permissions: ['*'],
      message: '你好',
      mode: 'grouped',
      catalogMode: true,
      loadedGroups: new Set(['net'])
    })
    expect(r.tools.map((t) => t.id)).toContain('web.search')
    expect(r.heldBackList.map((t) => t.id)).not.toContain('web.search')
  })

  it('非目录模式：skill/delegate 仍常驻（行为与治理前一致，不回退）', () => {
    const r = selectToolSurface({ tools: surface, permissions: ['*'], message: '你好', mode: 'grouped' })
    const keptIds = r.tools.map((t) => t.id)
    expect(keptIds).toEqual(expect.arrayContaining(['skill.load', 'agent.delegate', 'js.eval']))
    expect(keptIds).not.toContain('web.search')
    // heldBackList 在常规分组模式同样会填（引擎侧不消费）；常驻的 skill/delegate 不在其中
    const heldIds = r.heldBackList.map((t) => t.id)
    expect(heldIds).toContain('web.search')
    expect(heldIds).not.toContain('skill.load')
    expect(heldIds).not.toContain('agent.delegate')
  })

  it('目录模式 fail-open：未登记分组的内置 id 原样保留', () => {
    const r = selectToolSurface({
      tools: [builtin('brand.new.tool')],
      permissions: ['*'],
      message: '你好',
      mode: 'grouped',
      catalogMode: true
    })
    expect(r.tools.map((t) => t.id)).toContain('brand.new.tool')
    expect(r.heldBackList).toHaveLength(0)
  })
})

describe('TOOL_GROUP_OF — 目录标签可用性', () => {
  it('PRUNABLE_GROUPS 的每个组在词表里有键（回写目录段靠它标注）', () => {
    for (const g of PRUNABLE_GROUPS) {
      expect(Object.values(TOOL_GROUP_OF)).toContain(g)
    }
  })
})
