// 路线③增量：记忆冲突只读审计。
// 口径与写入判定一致：只报否定翻转与近重复，绝不把「喜欢猫/喜欢狗」当成矛盾。
// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  detectMemoryConflicts,
  auditMemoryRecall,
  memorySimilarity,
  MEMORY_CONFLICT_SIMILARITY,
  MEMORY_NEAR_DUPLICATE_THRESHOLD
} from '../src/main/assistant/memory-policy'

const row = (id: string, content: string, updatedAt = 0) => ({ id, content, updatedAt })

describe('detectMemoryConflicts — 只读审计，不误伤不同事实', () => {
  it('否定翻转且足够相似 → negation-flip', () => {
    const findings = detectMemoryConflicts([
      row('new', '用户不喜欢简洁回复', 200),
      row('old', '用户喜欢简洁回复', 100)
    ])
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({
      leftId: 'new',
      rightId: 'old',
      kind: 'negation-flip'
    })
    expect(findings[0]!.similarity).toBeGreaterThanOrEqual(MEMORY_CONFLICT_SIMILARITY)
  })

  it('只差虚词的近改写 → near-duplicate；完全同义交给 dedupe 不报', () => {
    const findings = detectMemoryConflicts([
      row('a', '用户偏好简洁回复', 300),
      row('b', '用户偏好简洁的回复', 200),
      row('c', '偏好简洁回复。', 100)
    ])
    expect(findings).toEqual([
      expect.objectContaining({ leftId: 'a', rightId: 'b', kind: 'near-duplicate' }),
      expect.objectContaining({ leftId: 'b', rightId: 'c', kind: 'near-duplicate' })
    ])
    // a 与 c 规范化后完全相同（相似度 1），交给 dedupe，不在这里报
    expect(findings.some((f) => f.leftId === 'a' && f.rightId === 'c')).toBe(false)
  })

  it('同句式不同取值不是冲突：喜欢猫/喜欢狗、住北京/住上海', () => {
    expect(
      detectMemoryConflicts([
        row('a', '用户喜欢猫', 200),
        row('b', '用户喜欢狗', 100)
      ])
    ).toEqual([])
    expect(
      detectMemoryConflicts([
        row('a', '用户住在北京', 200),
        row('b', '用户住在上海', 100)
      ])
    ).toEqual([])
  })

  it('结果按相似度降序，且空输入不炸', () => {
    expect(detectMemoryConflicts([])).toEqual([])
    const findings = detectMemoryConflicts([
      row('a', '用户喜欢简洁回复'),
      row('b', '用户不喜欢简洁回复'),
      row('c', '用户偏好简洁的回复'),
      row('d', '用户偏好简洁回复')
    ])
    expect(findings.length).toBeGreaterThan(1)
    for (let i = 1; i < findings.length; i++) {
      expect(findings[i - 1]!.similarity).toBeGreaterThanOrEqual(findings[i]!.similarity)
    }
  })

  it('直方图剪枝等价：与逐对 memorySimilarity 暴力判定结果完全一致（含近阈值对）', () => {
    const rows = [
      row('a', '用户喜欢简洁回复'),
      row('b', '用户不喜欢简洁回复'),
      row('c', '用户偏好简洁回复'),
      row('d', '用户偏好简洁的回复'),
      row('e', '用户喜欢猫'),
      row('f', '用户喜欢狗'),
      row('g', '用户住在北京'),
      row('h', '用户住在上海'),
      row('i', '偏好简洁回复。'),
      row('j', '用户每天九点开会'),
      row('k', '用户不每天九点开会'),
      row('l', '用户每天十点开会')
    ]
    // 暴力参照：不经过上界剪枝，直接逐对算 memorySimilarity（否定词口径与实现一致）
    const negRe = /不|没有|没|未|勿|禁止|避免|取消|停止|无需|never|\bnot\b|\bno\b|\bdon'?t\b|\bdoesn'?t\b|\bavoid\b/i
    const brute: string[] = []
    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        const a = rows[i]!
        const b = rows[j]!
        const s = memorySimilarity(a.content, b.content)
        if (s >= 1) continue
        const flip = negRe.test(a.content) !== negRe.test(b.content)
        if (flip && s >= MEMORY_CONFLICT_SIMILARITY) brute.push(`negation-flip:${a.id}:${b.id}:${s}`)
        else if (!flip && s >= MEMORY_NEAR_DUPLICATE_THRESHOLD) brute.push(`near-duplicate:${a.id}:${b.id}:${s}`)
      }
    }
    const actual = detectMemoryConflicts(rows).map((f) => `${f.kind}:${f.leftId}:${f.rightId}:${f.similarity}`)
    expect(actual.sort()).toEqual(brute.sort())
  })
})

describe('auditMemoryRecall — 与知识侧 missingSources 同口径', () => {
  it('空候选取 0；只统计注入行，被裁的相关行进 missingSources', () => {
    expect(auditMemoryRecall([], '中文', [])).toEqual({
      candidateCount: 0,
      injectedCount: 0,
      coverageAtK: 0,
      injectedIds: [],
      droppedIds: [],
      missingSources: []
    })

    const rows = [
      row('in', '用户偏好中文回答', 200),
      row('out', '用户偏好中文回答方式', 100),
      row('irrelevant', '用户喜欢猫', 50)
    ]
    const audit = auditMemoryRecall(rows, '中文回答', ['in'])
    expect(audit.candidateCount).toBe(3)
    expect(audit.injectedCount).toBe(1)
    expect(audit.coverageAtK).toBeCloseTo(1 / 3, 6)
    expect(audit.injectedIds).toEqual(['in'])
    expect(audit.droppedIds).toEqual(['out', 'irrelevant'])
    expect(audit.missingSources.map((m) => m.id)).toEqual(['out'])
    expect(audit.missingSources[0]!.relevance).toBeGreaterThan(0)
  })

  it('无查询时不计算 missingSources（没有"相关"基准）', () => {
    const audit = auditMemoryRecall([row('a', '用户喜欢猫'), row('b', '用户喜欢狗')], '  ', ['a'])
    expect(audit.missingSources).toEqual([])
    expect(audit.droppedIds).toEqual(['b'])
  })
})
