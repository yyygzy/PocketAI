// @vitest-environment node
// 产品路线②阶段 1：能力契约（不是步骤链）。
// 钉住三件事：
//  1) 归一化只认有效 goal，列表逐项裁剪且有上限；
//  2) 渲染只列本轮真实可用的技能/工具，不写步骤序号（内置助手空授权 = ['*']）；
//  3) 注册表 + 两个试点内置助手 JSON 联通，没写 manifest 的助手继续走 systemPrompt 回退。
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import type { SkillRecord } from '../src/shared/types'

const { enabledSkills } = vi.hoisted(() => ({
  enabledSkills: { current: [] as SkillRecord[] }
}))
vi.mock('../src/main/db/repositories/skill.repo', () => ({
  skillRepo: {
    listEnabledByIds: (_ids: string[]) => enabledSkills.current
  }
}))

import {
  normalizeCapabilityManifest,
  renderCapabilityContract,
  type AgentCapabilityManifest
} from '../src/shared/agent-capability'
import {
  clearCapabilityManifests,
  getCapabilityManifest,
  registerCapabilityManifest
} from '../src/main/agent/capability-registry'
import { buildAssistantCapabilityBlock } from '../src/main/agent/capability-contract'

const pilot = (over: Partial<AgentCapabilityManifest> = {}): AgentCapabilityManifest =>
  normalizeCapabilityManifest({
    goal: '把问题变成可核验的结论。',
    capabilities: [
      { id: 'skill-data-analyst', name: '数据分析', use: '需要统计时' },
      { id: 'web_search', name: '联网检索', use: '需要外部口径时' },
      { id: 'secret_tool', name: '未授权工具', use: '不该出现' }
    ],
    boundaries: ['只使用本轮列出的工具与已启用技能'],
    acceptance: ['给出可核验的数字'],
    ...over
  })!

const skill = (id: string, name: string): SkillRecord =>
  ({
    id,
    name,
    description: '',
    icon: '',
    category: '',
    tags: [],
    resident: false,
    content: '',
    enabled: true,
    filePath: `${id}.json`,
    isBuiltin: true,
    createdAt: 0,
    updatedAt: 0
  }) as SkillRecord

beforeEach(() => {
  enabledSkills.current = []
  clearCapabilityManifests()
})

describe('normalizeCapabilityManifest — 外部 JSON 归一化', () => {
  it('没有非空 goal 不认；正常对象逐项 trim 并保留上限', () => {
    expect(normalizeCapabilityManifest(null)).toBeNull()
    expect(normalizeCapabilityManifest({})).toBeNull()
    expect(normalizeCapabilityManifest({ goal: '   ' })).toBeNull()
    expect(normalizeCapabilityManifest({ goal: '目标' })).toEqual({
      goal: '目标',
      capabilities: [],
      boundaries: [],
      acceptance: []
    })

    const huge = normalizeCapabilityManifest({
      goal: 'g'.repeat(400),
      capabilities: Array.from({ length: 30 }, (_, i) => ({ id: `t${i}`, use: 'u'.repeat(300) })),
      boundaries: Array.from({ length: 30 }, (_, i) => `b${i}`),
      acceptance: Array.from({ length: 30 }, (_, i) => `a${i}`)
    })!
    expect(huge.goal).toHaveLength(240)
    expect(huge.capabilities).toHaveLength(12)
    expect(huge.capabilities[0]?.use ?? '').toHaveLength(160)
    expect(huge.boundaries).toHaveLength(12)
    expect(huge.acceptance).toHaveLength(12)
  })
})

describe('renderCapabilityContract — 只列可用能力，不写步骤', () => {
  it('技能按启用集合过滤，工具按显式授权过滤，未授权能力不出现', () => {
    const text = renderCapabilityContract({
      manifest: pilot(),
      availableSkillIds: new Set(['skill-data-analyst']),
      availableToolIds: new Set(['web_search']),
      skillNames: { 'skill-data-analyst': '数据分析' }
    })
    expect(text).toContain('## 能力契约（按目标自主规划，不按固定步骤顺序执行）')
    expect(text).toContain('目标：把问题变成可核验的结论。')
    expect(text).toContain('- 数据分析（技能）：需要统计时')
    expect(text).toContain('- 联网检索（工具）：需要外部口径时')
    expect(text).not.toContain('secret_tool')
    expect(text).not.toContain('未授权工具')
    expect(text).toContain('边界：')
    expect(text).toContain('- 只使用本轮列出的工具与已启用技能')
    expect(text).toContain('验收：')
    expect(text).toContain('- 给出可核验的数字')
    expect(text).not.toMatch(/^\s*\d+[.、)]/m)
  })

  it("内置助手空授权 ['*'] 表示全部工具可用，但仍不列未启用技能", () => {
    const text = renderCapabilityContract({
      manifest: pilot(),
      availableSkillIds: new Set(),
      availableToolIds: new Set(['*'])
    })
    expect(text).toContain('- 联网检索（工具）')
    expect(text).not.toContain('数据分析（技能）')
  })

  it('本轮没有可用能力时直说，不诱导模型调用不存在的工具', () => {
    const text = renderCapabilityContract({
      manifest: pilot(),
      availableSkillIds: new Set(),
      availableToolIds: new Set()
    })
    expect(text).toContain('- 本轮没有可用能力；直接基于上下文回答。')
  })

  it('整块超长截断，避免把动态 system 变成 token 黑洞', () => {
    const text = renderCapabilityContract({
      manifest: pilot({
        goal: 'g'.repeat(240),
        boundaries: Array.from({ length: 12 }, (_, i) => `边界${i}`.padEnd(160, 'x')),
        acceptance: Array.from({ length: 12 }, (_, i) => `验收${i}`.padEnd(160, 'y'))
      }),
      availableSkillIds: new Set(['skill-data-analyst']),
      availableToolIds: new Set(['web_search'])
    })
    expect(text.length).toBeLessThanOrEqual(2400)
    expect(text.endsWith('…')).toBe(true)
  })
})

describe('capability-registry — 运行时注册表', () => {
  it('注册/读取/清理；无效输入清掉旧值，不残留上一版契约', () => {
    registerCapabilityManifest('asst-test', { goal: '第一版', capabilities: [] })
    expect(getCapabilityManifest('asst-test')?.goal).toBe('第一版')
    registerCapabilityManifest('asst-test', { goal: '' })
    expect(getCapabilityManifest('asst-test')).toBeNull()
    registerCapabilityManifest('asst-test', { goal: '第二版' })
    clearCapabilityManifests()
    expect(getCapabilityManifest('asst-test')).toBeNull()
  })
})

describe('buildAssistantCapabilityBlock — 接线到真实技能/工具集合', () => {
  it('技能名取启用技能记录，工具按本轮授权渲染；无 manifest 返回 null', () => {
    enabledSkills.current = [skill('skill-data-analyst', '数据分析')]
    registerCapabilityManifest('asst-test', pilot())
    const block = buildAssistantCapabilityBlock(
      'asst-test',
      ['skill-data-analyst'],
      ['web_search']
    )
    expect(block).toContain('- 数据分析（技能）：需要统计时')
    expect(block).toContain('- 联网检索（工具）：需要外部口径时')
    expect(buildAssistantCapabilityBlock('asst-unknown', [], [])).toBeNull()
  })
})

describe('全部内置助手 JSON — 能力契约可直接注册', () => {
  const load = (file: string) =>
    JSON.parse(readFileSync(new URL(`../extensions/assistants/${file}`, import.meta.url), 'utf8'))

  const builtinFiles = [
    'asst-default.json',
    'asst-analyst.json',
    'asst-pm.json',
    'asst-coder.json',
    'asst-writer.json',
    'asst-translator.json',
    'asst-academic.json',
    'asst-tutor.json'
  ]

  for (const file of builtinFiles) {
    it(`${file} 的 capabilityManifest 合法且不再依赖编号步骤`, () => {
      const json = load(file)
      const normalized = normalizeCapabilityManifest(json.capabilityManifest)
      expect(normalized).not.toBeNull()
      expect(normalized!.goal).toBeTruthy()
      expect(normalized!.capabilities.length).toBeGreaterThan(0)
      expect(normalized!.boundaries.length).toBeGreaterThan(0)
      expect(normalized!.acceptance.length).toBeGreaterThan(0)
      expect(normalized!.capabilities.every((c) => c.id && !/^\d+[.、)]/.test(c.use ?? ''))).toBe(true)
      registerCapabilityManifest(json.id, json.capabilityManifest)
      expect(getCapabilityManifest(json.id)?.goal).toBe(normalized!.goal)
    })
  }
})
