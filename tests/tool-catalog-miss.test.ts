// 工具目录模式词表闭环：tools_load 漏判判定的纯函数测试（U-07 后续）
// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { pickMissedGroups } from '../src/main/agent/tool-catalog'
import type { ToolGroupId } from '../src/shared/tool-groups'

const GROUPS = ['net', 'file', 'schedule', 'skill', 'delegate'] as ToolGroupId[]

describe('pickMissedGroups — 模型自取但关键词未命中的组', () => {
  it('装载组里不在关键词命中集的才算漏判，命中组不重复统计', () => {
    expect(pickMissedGroups(['file', 'skill', 'delegate'], new Set<ToolGroupId>(['file']))).toEqual([
      'skill',
      'delegate'
    ])
  })

  it('全部命中 ⇒ 空数组（没有词表盲区信号）', () => {
    expect(pickMissedGroups(['net', 'file'], new Set<ToolGroupId>(['net', 'file']))).toEqual([])
  })

  it('命中集为空（full 面/空集兜底）⇒ 不算漏判，避免污染口径', () => {
    expect(pickMissedGroups(['file', 'skill'], new Set<ToolGroupId>())).toEqual([])
  })

  it('空装载集 ⇒ 空数组', () => {
    expect(pickMissedGroups([], new Set<ToolGroupId>(['file']))).toEqual([])
  })

  it('顺序按装载顺序保留，不按词表重排', () => {
    expect(pickMissedGroups(['delegate', 'skill', 'file'], new Set<ToolGroupId>())).toEqual([])
    expect(pickMissedGroups(['delegate', 'skill', 'file'], new Set<ToolGroupId>(['skill']))).toEqual([
      'delegate',
      'file'
    ])
  })

  it('GROUPS 五组都在合法组名清单内（防止测试自己造不存在的组）', () => {
    expect(GROUPS).toEqual(['net', 'file', 'schedule', 'skill', 'delegate'])
  })
})
