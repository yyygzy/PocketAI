// P1-5 纯函数：流程模板的生成/导出/导入/启动前闸门
//
// 钉住的语义（都能失败）：
//  · 工具序列按调用顺序拆开、只留参数键名；
//  · 导出 JSON **不含** toolPermissions / id / 参数值；
//  · 导入文件即使写了授权也一律清空，并如实回传被丢弃的条数；
//  · 缺引用 / 一条授权都没确认 / 勾了但这一轮拿不到授权时 blocked=true，清单可逐条列出；
//  · 本机不存在的工具单独列清单（不影响"已确认"的判定）。
import { describe, it, expect } from 'vitest'
import {
  RUNBOOK_EXPORT_VERSION,
  buildRunbookExportPayload,
  evaluateRunbookStart,
  buildCapabilityHint,
  extractCapabilityRefs,
  extractRunbookSteps,
  isAbsolutePathLike,
  missingRunbookRefs,
  resolveRunbookImportItem,
  summarizePrompt,
  uniqueRunbookTools,
  type RunbookRecord
} from '../src/shared/runbook'

const record = (over: Partial<RunbookRecord> = {}): RunbookRecord => ({
  id: 'rb-1',
  name: '每周巡检',
  promptSummary: '检查昨天的构建日志并汇总失败项',
  steps: [
    { toolName: 'shell_exec', toolId: 'shell.exec', argKeys: ['command'] },
    { toolName: 'kb_search', toolId: 'kb.search', argKeys: ['query', 'topK'] }
  ],
  refs: [
    { kind: 'skill', id: 'skill-1', label: '日志分析' },
    { kind: 'knowledge_base', id: 'kb-1', label: '运维手册' },
    { kind: 'mcp', id: 'srv-1', label: 'CI 服务' },
    { kind: 'path', id: 'C:\\work\\logs', label: 'C:\\work\\logs' }
  ],
  toolPermissions: ['shell.exec', '*'],
  createdAt: 1,
  updatedAt: 2,
  ...over
})

describe('extractRunbookSteps', () => {
  it('只取工具步，按并行调用顺序拆开并只保留参数键名', () => {
    const steps = extractRunbookSteps([
      { stepType: 'llm' },
      {
        stepType: 'tools',
        toolName: 'shell_exec, kb_search',
        toolArgs: 'shell_exec {"command":"rm -rf /tmp/x"}\nkb_search {"query":"secret-token","topK":5}'
      },
      { stepType: 'final' }
    ])
    expect(steps.map((s) => s.toolName)).toEqual(['shell_exec', 'kb_search'])
    expect(steps[0]!.argKeys).toEqual(['command'])
    expect(steps[1]!.argKeys).toEqual(['query', 'topK'])
    // 值不进模板：整份 JSON 里不该出现任何参数值
    expect(JSON.stringify(steps)).not.toContain('rm -rf')
    expect(JSON.stringify(steps)).not.toContain('secret-token')
  })

  it('参数被截断/不是 JSON 时保留工具名、键名留空（不猜）', () => {
    const steps = extractRunbookSteps([
      { stepType: 'tools', toolName: 'fs_write', toolArgs: 'fs_write {"path":"C:\\\\a' }
    ])
    expect(steps).toEqual([{ toolName: 'fs_write', toolId: null, argKeys: [] }])
  })

  it('解析器给的授权 id 会写进步骤（模型工具名 ≠ 授权 id）', () => {
    const steps = extractRunbookSteps(
      [{ stepType: 'tools', toolName: 'kb_search', toolArgs: 'kb_search {"query":"x"}' }],
      (name) => (name === 'kb_search' ? 'kb.search' : null)
    )
    expect(steps[0]!.toolId).toBe('kb.search')
  })
})

describe('summarizePrompt / isAbsolutePathLike', () => {
  it('压平空白并截断', () => {
    expect(summarizePrompt('  第一行\n\n第二行  ')).toBe('第一行 第二行')
    expect(summarizePrompt('x'.repeat(600)).length).toBe(501)
  })

  it('认 Windows / UNC / POSIX 绝对路径，不认相对路径', () => {
    expect(isAbsolutePathLike('C:\\work')).toBe(true)
    expect(isAbsolutePathLike('\\\\server\\share')).toBe(true)
    expect(isAbsolutePathLike('/home/u/project')).toBe(true)
    expect(isAbsolutePathLike('./relative')).toBe(false)
  })
})

describe('导出载荷（SEC-3 同口径）', () => {
  it('不带工具授权、不带本机 id，也不带参数值', () => {
    const payload = buildRunbookExportPayload([record({ toolPermissions: ['grant-only-local'] })])
    expect(payload.version).toBe(RUNBOOK_EXPORT_VERSION)
    expect(payload.kind).toBe('pocketai.runbooks')
    expect(payload.runbooks).toHaveLength(1)
    const json = JSON.stringify(payload)
    expect(json).not.toContain('toolPermissions')
    // 授权值只在本机：导出后不该出现
    expect(json).not.toContain('grant-only-local')
    expect(json).not.toContain('rb-1')
    // 步骤与引用照常带（引用用于导入后的缺失清单）
    expect(payload.runbooks[0]!.steps.map((s) => s.toolName)).toEqual(['shell_exec', 'kb_search'])
    expect(payload.runbooks[0]!.refs).toHaveLength(4)
  })
})

describe('导入解析', () => {
  it('缺 name 视为无效', () => {
    expect(resolveRunbookImportItem({ name: '   ' })).toBeNull()
    expect(resolveRunbookImportItem(null)).toBeNull()
  })

  it('文件里写了工具授权也一律清空（必须用户重勾）', () => {
    const resolved = resolveRunbookImportItem({
      name: '外部模板',
      promptSummary: '做点什么',
      steps: [{ toolName: 'shell_exec', toolId: 'shell.exec', argKeys: ['command'] }],
      refs: [{ kind: 'skill', id: 's', label: '技能' }],
      toolPermissions: ['*', 'shell.exec', 'fs_write']
    })
    expect(resolved).not.toBeNull()
    expect(resolved!.draft.toolPermissions).toEqual([])
    expect(resolved!.droppedTools).toBe(3)
  })

  it('坏引用只丢那一条并计数，不整单失败', () => {
    const resolved = resolveRunbookImportItem({
      name: 't',
      steps: [],
      refs: [
        { kind: 'skill', id: 'ok', label: 'ok' },
        { kind: 'unknown', id: 'x', label: 'x' },
        { kind: 'mcp', id: '', label: '空 id' },
        'not-an-object'
      ]
    })
    expect(resolved!.draft.refs).toEqual([{ kind: 'skill', id: 'ok', label: 'ok' }])
    expect(resolved!.droppedRefs).toBe(3)
  })
})

// 产品路线②阶段 1：能力引用契约——tool / tool_group 作为新 kind 进入模板语言，
// 但老数据（不含这两个 kind、lookup 不传可选集合）逐字保持原行为。
describe('能力引用契约（路线②阶段 1）', () => {
  it('导出载荷透传 tool / tool_group 引用（kind + id + label，不含授权）', () => {
    const rb = record({
      refs: [
        { kind: 'tool', id: 'shell.exec', label: '终端' },
        { kind: 'tool_group', id: 'work', label: '工作类工具' }
      ]
    })
    const payload = buildRunbookExportPayload([rb])
    expect(payload.runbooks[0]!.refs).toEqual([
      { kind: 'tool', id: 'shell.exec', label: '终端' },
      { kind: 'tool_group', id: 'work', label: '工作类工具' }
    ])
    expect(JSON.stringify(payload)).not.toContain('toolPermissions')
  })

  it('导入能识别新 kind，不再当坏引用丢弃', () => {
    const resolved = resolveRunbookImportItem({
      name: '能力模板',
      steps: [],
      refs: [
        { kind: 'tool', id: 'shell.exec', label: '终端' },
        { kind: 'tool_group', id: 'work', label: '工作类' },
        { kind: 'unknown', id: 'x', label: '未知' }
      ]
    })
    expect(resolved!.draft.refs).toEqual([
      { kind: 'tool', id: 'shell.exec', label: '终端' },
      { kind: 'tool_group', id: 'work', label: '工作类' }
    ])
    expect(resolved!.droppedRefs).toBe(1)
  })

  it('老 JSON（无新 kind / 无可选集合）逐字可读且视为全部可解析', () => {
    const resolved = resolveRunbookImportItem({
      name: '老模板',
      steps: [{ toolName: 'shell_exec', toolId: 'shell.exec', argKeys: ['command'] }],
      refs: [{ kind: 'skill', id: 'skill-1', label: '技能' }]
    })
    expect(resolved!.draft.refs).toEqual([{ kind: 'skill', id: 'skill-1', label: '技能' }])
    // 老 lookup 不传 toolIds/toolGroupIds：新 kind 一律可解析，缺失清单为空
    const missing = missingRunbookRefs(
      [
        { kind: 'tool', id: 'any.tool', label: '工具' },
        { kind: 'tool_group', id: 'any-group', label: '工具组' }
      ],
      {
        skillIds: new Set(),
        knowledgeBaseIds: new Set(),
        mcpServerIds: new Set(),
        pathExists: () => false
      }
    )
    expect(missing).toEqual([])
  })

  it('提供可选集合时，tool / tool_group 按集合判缺失', () => {
    const missing = missingRunbookRefs(
      [
        { kind: 'tool', id: 'shell.exec', label: '终端' },
        { kind: 'tool', id: 'gone.tool', label: '本机没有的工具' },
        { kind: 'tool_group', id: 'work', label: '工作类' },
        { kind: 'tool_group', id: 'gone-group', label: '本机没有的组' }
      ],
      {
        skillIds: new Set(),
        knowledgeBaseIds: new Set(),
        mcpServerIds: new Set(),
        pathExists: () => false,
        toolIds: new Set(['shell.exec']),
        toolGroupIds: new Set(['work'])
      }
    )
    expect(missing.map((r) => r.label)).toEqual(['本机没有的工具', '本机没有的组'])
  })
})

// 产品路线②阶段 2：从 trace 步骤抽能力引用集合——去重、工具组反查、MCP 跳过、上限、稳定顺序。
describe('能力抽取（路线②阶段 2）', () => {
  const steps = [
    { toolName: 'shell_exec', toolId: 'shell.exec', argKeys: ['command'] },
    { toolName: 'js_eval', toolId: 'js.eval', argKeys: ['code'] },
    { toolName: 'shell_exec', toolId: 'shell.exec', argKeys: ['command'] }, // 同工具重复步
    { toolName: 'mcp_ci_fetch', toolId: 'mcp_ci_fetch', argKeys: [] }
  ]
  const groupOf = (id: string): string | null =>
    id === 'shell.exec' ? 'shell' : id === 'js.eval' ? 'core' : null

  it('同一工具多步只产一条 tool 引用，工具组按 groupOf 反查且同样去重', () => {
    const refs = extractCapabilityRefs(steps, { groupOf })
    expect(refs).toEqual([
      { kind: 'tool', id: 'shell.exec', label: 'shell_exec' },
      { kind: 'tool_group', id: 'shell', label: 'shell' },
      { kind: 'tool', id: 'js.eval', label: 'js_eval' },
      { kind: 'tool_group', id: 'core', label: 'core' },
      { kind: 'tool', id: 'mcp_ci_fetch', label: 'mcp_ci_fetch' }
    ])
  })

  it('不同工具属于同一组时，tool_group 引用只产一条（seen 去重）', () => {
    const sameGroupSteps = [
      { toolName: 'kb_search', toolId: 'kb.search', argKeys: [] },
      { toolName: 'calculator', toolId: 'calculator', argKeys: [] },
      { toolName: 'js_eval', toolId: 'js.eval', argKeys: [] }
    ]
    const allCore = (): string | null => 'core'
    const refs = extractCapabilityRefs(sameGroupSteps, { groupOf: allCore })
    expect(refs.filter((r) => r.kind === 'tool_group')).toEqual([
      { kind: 'tool_group', id: 'core', label: 'core' }
    ])
    expect(refs.length).toBe(4) // 3 个 tool + 1 个去重后的 group
  })

  it('skipTool 命中的工具不产 tool 引用，也不产其工具组引用', () => {
    const refs = extractCapabilityRefs(steps, {
      groupOf,
      skipTool: (t) => t.toolName === 'shell_exec'
    })
    expect(refs.map((r) => r.id)).toEqual(['js.eval', 'core', 'mcp_ci_fetch'])
  })

  it('labelOf 自定义展示名；不传 options 时只产 tool 引用（零回归）', () => {
    const custom = extractCapabilityRefs(steps.slice(0, 1), {
      labelOf: (t) => `工具:${t.toolId}`
    })
    expect(custom).toEqual([{ kind: 'tool', id: 'shell.exec', label: '工具:shell.exec' }])
    const plain = extractCapabilityRefs(steps.slice(0, 1))
    expect(plain).toEqual([{ kind: 'tool', id: 'shell.exec', label: 'shell_exec' }])
  })

  it('稳定顺序＝首次出现顺序，且总量封顶 RUNBOOK_REFS_MAX', () => {
    const many = Array.from({ length: 80 }, (_, i) => ({
      toolName: `tool_${i}`,
      toolId: `tool.${i}`,
      argKeys: []
    }))
    const refs = extractCapabilityRefs(many)
    expect(refs.length).toBe(50)
    expect(refs[0]).toEqual({ kind: 'tool', id: 'tool.0', label: 'tool_0' })
    expect(refs[49]).toEqual({ kind: 'tool', id: 'tool.49', label: 'tool_49' })
  })
})

// 产品路线②阶段 3：能力引用→软提示翻译——只读 refs 不读 steps、按 kind 分组、空 refs 零回归。
describe('能力消费软提示（路线②阶段 3）', () => {
  it('空 refs 返回空文本与空组列表（零回归锚点：调用方据此跳过注入）', () => {
    expect(buildCapabilityHint([])).toEqual({ text: '', toolGroupIds: [] })
  })

  it('按 kind 分组、同类去重、保留标签，并声明仅供参考不照搬步骤', () => {
    const hint = buildCapabilityHint([
      { kind: 'tool', id: 'shell.exec', label: '终端' },
      { kind: 'tool', id: 'shell.exec', label: '终端' }, // 同类重复
      { kind: 'tool_group', id: 'shell', label: 'Shell 能力组' },
      { kind: 'skill', id: 's1', label: 'PDF 技能' },
      { kind: 'knowledge_base', id: 'kb1', label: '产品文档' },
      { kind: 'mcp', id: 'srv-ci', label: 'CI 服务' }
    ])
    expect(hint.toolGroupIds).toEqual(['shell'])
    expect(hint.text).toContain('工具：终端')
    expect(hint.text).toContain('能力组：Shell 能力组')
    expect(hint.text).toContain('技能：PDF 技能')
    expect(hint.text).toContain('知识库：产品文档')
    expect(hint.text).toContain('MCP 服务：CI 服务')
    expect(hint.text).toContain('仅供参考')
    expect(hint.text).toContain('不必照搬模板的历史步骤')
    // 同一工具标签只出现一次（分组内去重）
    expect(hint.text.match(/终端/g)).toHaveLength(1)
  })

  it('只含 steps 而无 refs 时提示为空——外壳不重放步骤序列', () => {
    // 能力提示完全由 refs 决定；steps（历史步骤序列）不参与，路径交模型自己规划
    const hint = buildCapabilityHint([])
    expect(hint.text).toBe('')
  })

  it('label 为空时回退用 id，且新 kind（tool/tool_group）与旧 kind 一视同仁', () => {
    const hint = buildCapabilityHint([
      { kind: 'tool', id: 'shell.exec', label: '   ' },
      { kind: 'path', id: '/data/x', label: '' }
    ])
    expect(hint.text).toContain('工具：shell.exec')
    expect(hint.text).toContain('路径：/data/x')
  })
})

describe('启动前校验', () => {
  const lookup = {
    skillIds: new Set(['skill-1']),
    knowledgeBaseIds: new Set<string>(),
    mcpServerIds: new Set(['srv-1']),
    pathExists: (p: string) => p === 'C:\\work\\logs'
  }
  // 本机注册表 + 这一轮的授权面（渲染端从 TOOL_POLICY_SNAPSHOT 取，这里直接给结果）
  const known = [
    { id: 'shell.exec', name: 'shell_exec' },
    { id: 'kb.search', name: 'kb_search' },
    { id: 'mcp:ci:deploy', name: 'mcp_ci_deploy' }
  ]
  const granted = new Set(['shell.exec', 'kb.search', 'mcp:ci:deploy'])

  it('逐条列出缺失引用（知识库不存在、相对路径不算可用）', () => {
    const refs = [
      { kind: 'skill' as const, id: 'skill-1', label: '有' },
      { kind: 'knowledge_base' as const, id: 'kb-1', label: '缺的知识库' },
      { kind: 'mcp' as const, id: 'srv-1', label: '有' },
      { kind: 'path' as const, id: 'C:\\work\\logs', label: '有' },
      { kind: 'path' as const, id: './relative', label: '相对路径' }
    ]
    const missing = missingRunbookRefs(refs, lookup)
    expect(missing.map((r) => r.label)).toEqual(['缺的知识库', '相对路径'])
  })

  it('缺引用时 blocked=true，清单原样带出', () => {
    const gate = evaluateRunbookStart(record({ toolPermissions: ['shell.exec', 'kb.search'] }), {
      missingRefs: [{ kind: 'mcp', id: 'srv-9', label: '另一台机器的 MCP' }],
      known,
      grantedIds: granted
    })
    expect(gate.blocked).toBe(true)
    expect(gate.missingRefs).toHaveLength(1)
    expect(gate.unconfirmed).toBe(false)
  })

  it('导入后授权为空时同样 blocked（必须重勾）', () => {
    const gate = evaluateRunbookStart(record({ toolPermissions: [] }), { missingRefs: [], known, grantedIds: granted })
    expect(gate.unconfirmed).toBe(true)
    expect(gate.blocked).toBe(true)
  })

  it('勾了但这一轮拿不到授权的工具要拦下，并逐条列出', () => {
    const gate = evaluateRunbookStart(record({ toolPermissions: ['shell.exec', 'kb.search'] }), {
      missingRefs: [],
      known,
      grantedIds: new Set(['kb.search', 'mcp:ci:deploy'])
    })
    expect(gate.unauthorizedTools.map((t) => t.toolId)).toEqual(['shell.exec'])
    expect(gate.blocked).toBe(true)
  })

  it('本机没有的工具只列清单、不当成"没确认"：其余勾齐即可放行', () => {
    const gate = evaluateRunbookStart(
      record({
        steps: [
          { toolName: 'shell_exec', toolId: 'shell.exec', argKeys: ['command'] },
          { toolName: 'mcp_old_gone', toolId: 'mcp:old:gone', argKeys: [] }
        ],
        toolPermissions: ['shell.exec', 'mcp:old:gone']
      }),
      { missingRefs: [], known, grantedIds: granted }
    )
    expect(gate.missingTools.map((t) => t.toolName)).toEqual(['mcp_old_gone'])
    expect(gate.unconfirmed).toBe(false)
    expect(gate.blocked).toBe(false)
  })

  it('老模板 toolId 为空时按模型侧工具名回注册表解析', () => {
    const gate = evaluateRunbookStart(
      record({
        steps: [{ toolName: 'kb_search', toolId: null, argKeys: ['query'] }],
        toolPermissions: ['kb.search']
      }),
      { missingRefs: [], known, grantedIds: granted }
    )
    expect(gate.tools).toEqual([
      { toolName: 'kb_search', toolId: 'kb.search', available: true, confirmed: true, granted: true }
    ])
    expect(gate.blocked).toBe(false)
  })

  it('引用齐全 + 授权齐全且这一轮拿得到才放行', () => {
    const gate = evaluateRunbookStart(record({ toolPermissions: ['shell.exec', 'kb.search'] }), {
      missingRefs: [],
      known,
      grantedIds: granted
    })
    expect(gate.blocked).toBe(false)
    expect(gate.tools.map((t) => [t.toolId, t.available, t.confirmed, t.granted])).toEqual([
      ['shell.exec', true, true, true],
      ['kb.search', true, true, true]
    ])
  })
})

describe('uniqueRunbookTools', () => {
  it('按授权 id 去重，同一工具的并行调用只留一项', () => {
    const tools = uniqueRunbookTools([
      { toolName: 'kb_search', toolId: 'kb.search', argKeys: [] },
      { toolName: 'kb_search', toolId: 'kb.search', argKeys: [] },
      { toolName: 'shell_exec', toolId: null, argKeys: [] }
    ])
    expect(tools).toEqual([
      { toolName: 'kb_search', toolId: 'kb.search' },
      { toolName: 'shell_exec', toolId: 'shell_exec' }
    ])
  })
})
