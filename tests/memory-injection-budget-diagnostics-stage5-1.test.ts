// 路线③增量：记忆注入预算诊断。
// 钉住：buildMemoryContext 文本行为不变；新诊断给出 injectedIds/droppedIds/覆盖率/被裁相关项。
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

type Row = { id: string; content: string; createdAt: number; updatedAt: number }
const listMock = vi.fn(() => [] as Row[])

vi.mock('../src/main/db/repositories/user-memory.repo', () => ({
  userMemoryRepo: { list: (...args: unknown[]) => listMock(...(args as [])) }
}))

import { buildMemoryContext, buildMemoryContextWithDiagnostics } from '../src/main/assistant/memory'
import {
  MEMORY_INJECT_MAX_ITEMS,
  MEMORY_INJECT_MAX_TOTAL_CHARS
} from '../src/shared/schemas/memory'

const row = (i: number, content: string, updatedAt: number): Row => ({
  id: `m${i}`,
  content,
  createdAt: updatedAt,
  updatedAt
})

beforeEach(() => {
  listMock.mockClear()
  listMock.mockImplementation(() => [])
})

describe('buildMemoryContextWithDiagnostics — 与原函数同源', () => {
  it('原函数返回诊断的 text，字节级一致', () => {
    const now = Date.now()
    listMock.mockImplementation(() => [
      row(1, '用户偏好简洁回复', now),
      row(2, '用户偏好中文回答', now - 10 * 24 * 60 * 60 * 1000)
    ])
    expect(buildMemoryContext('回复风格')).toBe(buildMemoryContextWithDiagnostics('回复风格').text)
  })

  it('传 query：去重后的注入 id、被裁 id 与覆盖率一一对应', () => {
    const now = Date.now()
    listMock.mockImplementation(() => [
      row(1, '用户偏好简洁回复', now),
      row(2, '用户偏好简洁的回复', now - 10 * 24 * 60 * 60 * 1000),
      row(3, '用户喜欢猫', now - 20 * 24 * 60 * 60 * 1000)
    ])
    const d = buildMemoryContextWithDiagnostics('简洁回复')
    // 去重发生在候选集之前：m2 不进候选，也不算"预算裁掉"
    expect(d.injectedIds).toEqual(['m1', 'm3'])
    expect(d.droppedIds).toEqual([])
    expect(d.truncated).toBe(false)
    expect(d.audit.candidateCount).toBe(2)
    expect(d.audit.injectedCount).toBe(2)
    expect(d.audit.coverageAtK).toBe(1)
  })

  it('条数上限裁掉的相关记忆进 missingSources，预算不顶破', () => {
    const now = Date.now()
    const rows: Row[] = []
    for (let i = 0; i < MEMORY_INJECT_MAX_ITEMS + 1; i++) {
      const a = String.fromCharCode(0x4e00 + i * 17)
      rows.push(row(i + 1, `用户偏好中文回答${a}${a}${a}记录`, now - i * 1000))
    }
    listMock.mockImplementation(() => rows)

    const d = buildMemoryContextWithDiagnostics('中文回答')
    expect(d.injectedIds).toHaveLength(MEMORY_INJECT_MAX_ITEMS)
    expect(d.droppedIds).toEqual([`m${MEMORY_INJECT_MAX_ITEMS + 1}`])
    expect(d.audit.missingSources.map((m) => m.id)).toEqual([`m${MEMORY_INJECT_MAX_ITEMS + 1}`])
    expect(d.audit.missingSources[0]!.relevance).toBeGreaterThan(0)

    const used = d.text.split('\n').slice(2).reduce((n, l) => n + l.length, 0)
    expect(used).toBeLessThanOrEqual(MEMORY_INJECT_MAX_TOTAL_CHARS)
  })

  it('不传 query：保持 repo 顺序与不去重语义，且没有相关基准', () => {
    const now = Date.now()
    listMock.mockImplementation(() => [
      row(1, '用户偏好简洁回复', now),
      row(2, '用户偏好简洁的回复', now - 1000)
    ])
    const d = buildMemoryContextWithDiagnostics()
    expect(d.injectedIds).toEqual(['m1', 'm2'])
    expect(d.droppedIds).toEqual([])
    expect(d.truncated).toBe(false)
    expect(d.audit.coverageAtK).toBe(1)
    expect(d.audit.missingSources).toEqual([])
  })
})
