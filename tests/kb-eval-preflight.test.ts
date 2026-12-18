// 运行前预检：对照库内文档，把不存在/已停用/无分块的期望目标提前列出来
import { describe, it, expect } from 'vitest'
import { preflightKbEvalSet, type KbEvalSet } from '../src/shared/kb-eval'

const set = (): KbEvalSet => ({
  version: 1,
  kbId: 'kbE',
  name: '卷子',
  cases: [
    { id: 'c1', query: 'a', expected: [{ docId: 'd1' }] },
    { id: 'c2', query: 'b', expected: [{ docId: 'd2' }, { docId: 'ghost' }] },
    { id: 'c3', query: 'c', expected: [{ docId: 'd3' }] }
  ]
})

const docs = [
  { id: 'd1', title: '正常文档', source: 'a.md', enabled: true, chunkCount: 3 },
  { id: 'd2', title: '', source: 'b.md', enabled: false, chunkCount: 2 },
  { id: 'd3', title: '空文档', source: 'c.md', enabled: true, chunkCount: 0 }
]

describe('评测卷子运行前预检', () => {
  it('列出不存在、已停用、无分块的目标，按卷子原序且带计数', () => {
    const pf = preflightKbEvalSet(set(), docs)
    expect(pf.passed).toBe(false)
    expect(pf.caseCount).toBe(3)
    expect(pf.targetCount).toBe(4)
    expect(pf.issues).toEqual([
      // 按 expected 原序：d2（停用，title 为空时退回 source）先于 ghost（不存在）
      { caseId: 'c2', docId: 'd2', kind: 'disabled', title: 'b.md' },
      { caseId: 'c2', docId: 'ghost', kind: 'missing' },
      { caseId: 'c3', docId: 'd3', kind: 'empty', title: '空文档' }
    ])
  })

  it('全部目标可用时 ok=true 且无 issue', () => {
    const pf = preflightKbEvalSet(
      { ...set(), cases: [{ id: 'c1', query: 'a', expected: [{ docId: 'd1' }] }] },
      docs
    )
    expect(pf.passed).toBe(true)
    expect(pf.issues).toEqual([])
    expect(pf.targetCount).toBe(1)
  })
})
