// 评测集格式校验的纠错提示：一次列出多处、路径带下标、英文提示换成中文可操作文案
import { describe, it, expect } from 'vitest'
import { parseKbEvalSet } from '../src/shared/kb-eval'

const base = () => ({
  version: 1,
  kbId: 'kbE',
  name: '卷子',
  cases: [{ id: 'c1', query: '退款', expected: [{ docId: 'd1' }] }]
})

const errOf = (raw: unknown): string => {
  try {
    parseKbEvalSet(JSON.stringify(raw))
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
  throw new Error('应当校验失败')
}

describe('评测集格式校验提示', () => {
  it('一次列出多处问题：首行保留总数与第一处，后续以「· 」逐行列出', () => {
    const msg = errOf({
      ...base(),
      cases: [
        { id: 'c1', query: '', expected: [{ docId: 'd1' }] },
        { id: 'c2', expected: [{ docId: 'd1' }] }
      ]
    })
    expect(msg).toContain('评测集格式不符（共 2 处）：')
    expect(msg).toContain('cases.0.query — 不能为空')
    expect(msg).toContain('\n· cases.1.query — 缺少必填字段')
  })

  it('字段名拼错（未知字段）直接点出来', () => {
    const msg = errOf({
      ...base(),
      cases: [{ id: 'c1', query: '退款', expect: [{ docId: 'd1' }] }]
    })
    expect(msg).toMatch(/cases\.0 — 存在未知字段：expect/)
    expect(msg).toMatch(/expected — 缺少必填字段/)
  })

  it('版本不符给出应为/当前值；重复 caseId 与重复目标仍带中文说明', () => {
    expect(errOf({ ...base(), version: 2 })).toContain('version — 值必须是 1（当前是 2）')
    const dupId = errOf({
      ...base(),
      cases: [
        { id: 'c1', query: 'a', expected: [{ docId: 'd1' }] },
        { id: 'c1', query: 'b', expected: [{ docId: 'd2' }] }
      ]
    })
    expect(dupId).toContain('cases.1.id — 用例 id 重复：c1')
    const dupTarget = errOf({
      ...base(),
      cases: [{ id: 'c1', query: 'a', expected: [{ docId: 'd1' }, { docId: 'd1' }] }]
    })
    expect(dupTarget).toContain('cases.0.expected.1 — 期望命中里有重复目标')
  })

  it('数量越界与类型不对给中文说明', () => {
    expect(errOf({ ...base(), cases: [] })).toContain('cases — 至少要有 1 条')
    expect(errOf({ ...base(), name: 'x'.repeat(201) })).toContain('name — 长度不能超过 200 个字符')
    expect(errOf({ ...base(), cases: [{ id: 'c1', query: 'a', expected: 'd1' }] })).toContain(
      'cases.0.expected — 类型不对：应为 array，实际是 string'
    )
  })

  it('问题超过上限时截断并注明还有多少处', () => {
    const badCases = Array.from({ length: 12 }, (_, i) => ({ id: `c${i}`, query: '', expected: [{ docId: 'd1' }] }))
    const msg = errOf({ ...base(), cases: badCases })
    expect(msg).toContain('共 12 处')
    expect(msg).toContain('其余 4 处未列出')
    expect(msg.split('\n').filter((l) => l.startsWith('· '))).toHaveLength(8)
  })
})
