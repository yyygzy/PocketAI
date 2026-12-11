// @vitest-environment node
// 工具面分组与「运行级按需暴露」（V4 工具面治理，候选 A）
//
// 两条主线：
//  1) **覆盖**：`TOOL_GROUP_OF` 必须覆盖运行时 `listBuiltin()` 的每一枚工具——漏一个就等于
//     它被分到"不存在的组"，而 fail-open 会让它照旧保留、只是分组表失真；
//     `TOOL_GROUP_OF` 里也不许留已经删掉的 id（否则改错一行没人发现）。
//  2) **选择**：只裁 `'*'`、显式逐条授权不裁、MCP 不裁、未知 id 不裁、组数封顶、结果确定。
//
// 环境：registry 的 import 链会拉到 portable（顶层读 app.isPackaged）与几个仓库，
// 按 `tool-policy-same-source-417.test.ts` 的既有写法桩掉；shell 配置单独桩成"已开启"，
// 这样 listBuiltin 才能真的把全部内置工具（含新增的 pdf/code/archive 系列）注册出来。
import { describe, expect, it, vi } from 'vitest'

const WS = 'C:\\tmp\\pocketai-tool-groups-test'

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
}))
vi.mock('../src/main/tools/shell-config', () => ({
  getShellConfig: () => ({ enabled: true, policy: 'confirm' })
}))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: (k: string) => (k === 'agent.workspace_dir' ? WS : null),
    set: () => {},
    delete: () => {}
  }
}))
vi.mock('../src/main/db/repositories/mcp-server.repo', () => ({
  mcpServerRepo: { list: () => [], get: () => undefined }
}))
vi.mock('../src/main/db/repositories/skill.repo', () => ({
  skillRepo: { list: () => [], listEnabledByIds: () => [], get: () => undefined }
}))
vi.mock('../src/main/mcp/manager', () => ({
  mcpManager: {
    listRuntimes: () => [{
      id: 'lsp',
      status: 'running',
      tools: [{
        id: 'mcp:lsp:lsp_definition',
        name: 'lsp_definition',
        description: '跳定义',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
        source: 'mcp',
        mcpServerId: 'lsp',
        permission: 'auto'
      }]
    }],
    callTool: async () => ({ isError: false })
  }
}))

import { toolRegistry } from '../src/main/tools/registry'
import {
  ALWAYS_ON_GROUPS,
  MAX_EXPOSED_GROUPS,
  PRUNABLE_GROUPS,
  TOOL_GROUP_OF,
  pickToolGroups,
  detectModelParamsB,
  markKbSearchUnavailable,
  markSkillLoadUnavailable,
  markToolUnavailable,
  resolveToolSurfaceMode,
  resolveToolSurfacePlan,
  scoreToolGroups,
  selectToolSurface
} from '../src/shared/tool-groups'
import type { ToolSchema } from '../src/shared/types'

function builtin(id: string): ToolSchema {
  return {
    id,
    name: id.replace(/[^A-Za-z0-9_]/g, '_'),
    description: `${id} 的描述`,
    parameters: { type: 'object', properties: { q: { type: 'string', description: '查询' } } },
    source: 'builtin',
    permission: 'auto'
  }
}

function mcp(id: string): ToolSchema {
  return {
    ...builtin(id),
    source: 'mcp',
    mcpServerId: 'srv'
  }
}

describe('kb_search 未绑定知识库时的工具面标记', () => {
  it('kbIds 为空时只标记 kb.search，不改工具数量/顺序', () => {
    const tools = [builtin('time.now'), builtin('kb.search'), builtin('fs.list')]
    const out = markKbSearchUnavailable(tools, [])
    expect(out.map((t) => t.id)).toEqual(['time.now', 'kb.search', 'fs.list'])
    expect(out[1]!.description).toContain('当前助手未绑定知识库')
    expect(out[1]!.description).toContain('不要调用')
    expect(out[0]).toBe(tools[0])
    expect(out[2]).toBe(tools[2])
  })

  it('已绑定知识库时原样返回，不污染 schema 描述', () => {
    const tools = [builtin('kb.search')]
    expect(markKbSearchUnavailable(tools, ['kb1'])).toBe(tools)
  })
})

describe('其他工具不可用标记', () => {
  it('skillIds 为空时只标记 skill.load，不改工具数量/顺序', () => {
    const tools = [builtin('time.now'), builtin('skill.load'), builtin('fs.list')]
    const out = markSkillLoadUnavailable(tools, [])
    expect(out.map((t) => t.id)).toEqual(['time.now', 'skill.load', 'fs.list'])
    expect(out[1]!.description).toContain('当前助手未绑定技能')
    expect(out[1]!.description).toContain('不要调用')
    expect(out[0]).toBe(tools[0])
    expect(out[2]).toBe(tools[2])
  })

  it('有绑定技能时原样返回', () => {
    const tools = [builtin('skill.load')]
    expect(markSkillLoadUnavailable(tools, ['s1'])).toBe(tools)
  })

  it('通用标记可用于环境类工具', () => {
    const tools = [builtin('mcp.symbol'), builtin('run_tests')]
    const out = markToolUnavailable(markToolUnavailable(tools, 'mcp.symbol', '当前没有 MCP Server'), 'run_tests', '未安装 vitest')
    expect(out[0]!.description).toContain('当前没有 MCP Server')
    expect(out[1]!.description).toContain('未安装 vitest')
  })
})

describe('分组表覆盖运行时工具面', () => {
  it('listBuiltin() 的每一枚工具都在 TOOL_GROUP_OF 里', () => {
    const ids = toolRegistry.listBuiltin().map((t) => t.id)
    // 先钉住"这个环境确实把 46 枚都注册出来了"（含 fs.apply_patch、run_tests、code.symbol、mcp.symbol；
    // v77+v79 共 13 枚免 Key 公共 API 工具；阶段 5 多一枚默认 deny 的 skill.run_script；
    // v80 多一枚 format.convert；v81 多一枚 image.process；v82 起 pdf.merge / pdf.split /
    // code.format / archive.create / archive.extract 五枚），否则覆盖断言会空转
    expect(ids).toHaveLength(46)
    const missing = ids.filter((id) => !TOOL_GROUP_OF[id])
    expect(missing).toEqual([])
  })

  it('TOOL_GROUP_OF 里没有已经不存在的 id', () => {
    const live = new Set(toolRegistry.listBuiltin().map((t) => t.id))
    const stale = Object.keys(TOOL_GROUP_OF).filter((id) => !live.has(id))
    expect(stale).toEqual([])
  })

  it('可裁剪组与常驻组的交集只有目录模式搬走的那两组，且组名全覆盖', () => {
    // U-07 目录模式：skill/delegate 从常驻 schema 搬进「可装载目录」（消息提及时关键词
    // 装载、漏判由 tools_load 兜底）；非目录模式它们仍按 ALWAYS_ON 常驻，行为不回退。
    // 2026-12-11：media（本地加工 7 枚）从 core 移出，两模式都不常驻，故不在 relocated 里。
    const relocated = new Set(['skill', 'delegate'])
    for (const g of PRUNABLE_GROUPS) {
      if (!relocated.has(g)) {
        expect(ALWAYS_ON_GROUPS.has(g)).toBe(false)
      }
    }
    const known = new Set([...ALWAYS_ON_GROUPS, ...PRUNABLE_GROUPS])
    for (const g of Object.values(TOOL_GROUP_OF)) {
      expect(known.has(g)).toBe(true)
    }
  })
})

describe('pickToolGroups — 消息里命中哪些可裁剪组', () => {
  it('没有任何命中 → 空（只发常驻组）', () => {
    expect(pickToolGroups('你好')).toEqual([])
  })

  it('文件类消息 → file', () => {
    expect(pickToolGroups('帮我读取工作目录里的 report.md 文件')).toContain('file')
  })

  it('联网类消息 → net', () => {
    expect(pickToolGroups('搜索一下最新的新闻')).toContain('net')
  })

  it('同时命中两组 → 两组都进（上限 2）', () => {
    const groups = pickToolGroups('帮我搜一下网页，然后写进文件里')
    expect(groups).toHaveLength(2)
    expect(new Set(groups)).toEqual(new Set(['net', 'file']))
  })

  it('命中三组以上 → 只取分数最高的 2 组', () => {
    const msg = '提醒 提醒 提醒 日程 文件 搜索 网页 天气 链接 目录'
    expect(pickToolGroups(msg)).toHaveLength(MAX_EXPOSED_GROUPS)
  })

  it('同一句话恒得同一结果（确定性，不依赖 locale）', () => {
    const msg = '读取文件并搜索网页'
    expect(scoreToolGroups(msg)).toEqual(scoreToolGroups(msg))
  })

  // v78 盲区补全：这些句子原先一个 net 命中词都没有，工具被裁掉 → 模型只能凭记忆编
  it('不含"汇率"二字的外汇问题也进 net', () => {
    expect(pickToolGroups('100 美元等于多少人民币')).toContain('net')
  })

  it('股价/比分等实时行情问题进 net', () => {
    expect(pickToolGroups('茅台股价现在多少')).toContain('net')
    expect(pickToolGroups('昨晚的比分是多少')).toContain('net')
  })

  it('口语化天气问题进 net（"冷吗"没有"天气/温度"字样）', () => {
    expect(pickToolGroups('北京明天冷吗')).toContain('net')
  })

  it('IP 归属类问题进 net', () => {
    expect(pickToolGroups('这个 IP 是哪家的')).toContain('net')
  })

  // 2026-12-11：本地加工 7 枚从 core 移出成 media 组，靠这些说法装载
  it('图片/压缩类消息进 media', () => {
    expect(pickToolGroups('帮我把这张图片压缩一下')).toContain('media')
    expect(pickToolGroups('这个 zip 解压到工作目录')).toContain('media')
  })

  it('PDF 合并/格式转换类消息进 media', () => {
    expect(pickToolGroups('把这两个 PDF 合并成一个')).toContain('media')
    expect(pickToolGroups('把这段 JSON 转成 YAML')).toContain('media')
  })
})

describe('resolveToolSurfaceMode — 没配过时按端点位置分默认', () => {
  it('云端端点 → full（线上模型付得起全量 schema，避免"该调不调"）', () => {
    expect(resolveToolSurfaceMode(null, false)).toBe('full')
  })

  it('本地端点 → grouped（小窗口必须省 schema）', () => {
    expect(resolveToolSurfaceMode(null, true)).toBe('grouped')
  })

  it('用户配过就一律听用户的（含云端显式选 grouped）', () => {
    expect(resolveToolSurfaceMode('grouped', false)).toBe('grouped')
    expect(resolveToolSurfaceMode('full', true)).toBe('full')
  })
})

describe('detectModelParamsB — 只认名字里写明的参数量', () => {
  it('常见写法都能认出来', () => {
    expect(detectModelParamsB('qwen3:8b')).toBe(8)
    expect(detectModelParamsB('Qwen3-8B')).toBe(8)
    expect(detectModelParamsB('Qwen2.5:7b')).toBe(7)
    expect(detectModelParamsB('llama-3.1-70b-instruct')).toBe(70)
    expect(detectModelParamsB('deepseek-r1:14b')).toBe(14)
    expect(detectModelParamsB('Qwen3-235B-A22B')).toBe(235)
    expect(detectModelParamsB('gemma-3-27b')).toBe(27)
  })

  it('没写参数量的名字返回 null（不猜）', () => {
    for (const m of ['gpt-4o', 'deepseek-v3', 'kimi-k2', 'claude-3-7-sonnet', 'qwen-plus', 'glm-4.5']) {
      expect(detectModelParamsB(m)).toBeNull()
    }
  })
})

describe('resolveToolSurfacePlan — 按模型档位自动选面（手动配置优先）', () => {
  it('≤13B（含 8B 及以下、9-13B）→ 收窄 + 兜底', () => {
    for (const m of ['qwen3:8b', 'Qwen2.5:7b', 'gemma-3-9b', 'mistral:13b']) {
      expect(resolveToolSurfacePlan(null, false, m)).toMatchObject({
        mode: 'grouped',
        fallbackToFull: true,
        paramsB: detectModelParamsB(m)
      })
    }
  })

  it('≥14B → 全量，无兜底', () => {
    for (const m of ['deepseek-r1:14b', 'gemma-3-27b', 'llama-3.1-70b']) {
      expect(resolveToolSurfacePlan(null, true, m)).toMatchObject({
        mode: 'full',
        fallbackToFull: false,
        paramsB: detectModelParamsB(m)
      })
    }
  })

  it('认不出参数量 → 沿用云端 full / 本地 grouped', () => {
    expect(resolveToolSurfacePlan(null, false, 'gpt-4o')).toMatchObject({
      mode: 'full',
      fallbackToFull: false,
      paramsB: null
    })
    expect(resolveToolSurfacePlan(null, true, 'deepseek-v3')).toMatchObject({
      mode: 'grouped',
      fallbackToFull: true,
      paramsB: null
    })
  })

  it('用户手动配置优先，不被自动档位覆盖', () => {
    expect(resolveToolSurfacePlan('full', true, 'qwen3:8b')).toMatchObject({ mode: 'full', fallbackToFull: false })
    expect(resolveToolSurfacePlan('grouped', false, 'llama-3.1-70b')).toMatchObject({
      mode: 'grouped',
      fallbackToFull: true
    })
  })
})

describe('selectToolSurface — 选择规则', () => {
  const tools = [...toolRegistry.listBuiltin(), mcp('mcp:demo:read_x')]

  it("'*' + 文件类消息 → 裁掉未命中的可裁剪组，MCP 原样保留", () => {
    const r = selectToolSurface({
      tools,
      permissions: ['*'],
      message: '读取工作目录里的文件',
      mode: 'grouped'
    })
    const ids = new Set(r.tools.map((t) => t.id))
    expect(ids.has('fs.read')).toBe(true)
    expect(ids.has('web.search')).toBe(false)
    expect(ids.has('reminder.set')).toBe(false)
    // 常驻组一枚不少（天气查询已按常用工具归入 core）
    for (const id of ['time.now', 'calculator', 'js.eval', 'kb.search', 'todo.write', 'memory.save', 'weather.query', 'code.symbol', 'mcp.symbol', 'shell.exec', 'skill.load', 'agent.delegate']) {
      expect(ids.has(id)).toBe(true)
    }
    // MCP 工具不参与分组裁剪
    expect(ids.has('mcp:demo:read_x')).toBe(true)
    expect(r.groups).toEqual(['file'])
    expect(r.heldBackTools).toBe(15 + 4 + 7) // web 2 枚 + 免费公共 API 13 枚（v77 八枚 + v79 五枚）+ schedule 4 枚 + media 7 枚；weather.query 已转常驻
  })

  it('无关键词 → 只留常驻组 + MCP（含常用工具 weather.query）', () => {
    const r = selectToolSurface({ tools, permissions: ['*'], message: '你好', mode: 'grouped' })
    const ids = new Set(r.tools.map((t) => t.id))
    expect(ids.has('fs.read')).toBe(false)
    expect(ids.has('web.search')).toBe(false)
    expect(ids.has('calendar.read')).toBe(false)
    expect(ids.has('weather.query')).toBe(true)
    expect(ids.has('mcp:demo:read_x')).toBe(true)
    // media（本地加工 7 枚）不再常驻：无关键词时一枚都不进面
    for (const id of ['image.process', 'pdf.merge', 'pdf.split', 'archive.create', 'archive.extract', 'format.convert', 'code.format']) {
      expect(ids.has(id)).toBe(false)
    }
    expect(r.heldBackTools).toBe(6 + 15 + 4 + 7) // file 6 枚（v70 加 project.create、含 fs.apply_patch）+ net 15 枚（v77 八枚 + v79 五枚免费公共 API）+ schedule 4 枚 + media 7 枚；weather.query 已转常驻
    expect(r.groups).toEqual([])
  })

  it('天气查询是常用工具：开封市今天的天气在 grouped 下也带 weather.query', () => {
    const r = selectToolSurface({ tools, permissions: ['*'], message: '开封市今天的天气。', mode: 'grouped' })
    const ids = new Set(r.tools.map((t) => t.id))
    expect(ids.has('weather.query')).toBe(true)
    expect(r.groups).toContain('net')
  })

  it('显式逐条授权（不含 *）→ 一枚都不裁', () => {
    const r = selectToolSurface({
      tools,
      permissions: ['fs.read', 'web.search'],
      message: '读取文件',
      mode: 'grouped'
    })
    expect(r.tools).toHaveLength(tools.length)
    expect(r.heldBackTools).toBe(0)
    expect(r.groups).toEqual([])
  })

  it("mode='full' → 与治理前一致", () => {
    const r = selectToolSurface({ tools, permissions: ['*'], message: '你好', mode: 'full' })
    expect(r.tools).toHaveLength(tools.length)
    expect(r.heldBackTools).toBe(0)
  })

  it('未登记分组的内置工具 fail-open（新增工具忘登记也不会静默消失）', () => {
    const unknown = builtin('brand.new.tool')
    const r = selectToolSurface({
      tools: [...tools, unknown],
      permissions: ['*'],
      message: '你好',
      mode: 'grouped'
    })
    expect(r.tools.map((t) => t.id)).toContain('brand.new.tool')
  })

  it('工具顺序与入参一致（不重排，便于 {{tools}} 文本稳定）', () => {
    const r = selectToolSurface({
      tools,
      permissions: ['*'],
      message: '读取文件',
      mode: 'grouped'
    })
    const inputOrder = tools.filter((t) => r.tools.some((k) => k.id === t.id)).map((t) => t.id)
    expect(r.tools.map((t) => t.id)).toEqual(inputOrder)
  })
})
