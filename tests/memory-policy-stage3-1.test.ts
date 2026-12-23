// 路线③ 阶段1：记忆的冲突消解与时间衰减。
// 覆盖：文本规范化、写入判定（重复/近似改写/否定冲突/新条目）、注入去重、相关度+时间衰减排序、
// buildMemoryContext(query) 与无参旧行为的边界、Agent 注入把本轮用户输入作为 query。
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

type Row = { id: string; content: string; createdAt: number; updatedAt: number }
const listMock = vi.fn(() => [] as Row[])

vi.mock('../src/main/db/repositories/user-memory.repo', () => ({
  userMemoryRepo: { list: (...args: unknown[]) => listMock(...(args as [])) }
}))

import {
  normalizeMemoryText,
  memorySimilarity,
  classifyMemoryWrite,
  dedupeMemories,
  rankMemories,
  memoryRelevance,
  memoryRecency,
  MEMORY_DECAY_HALF_LIFE_DAYS,
  MEMORY_NEAR_DUPLICATE_THRESHOLD
} from '../src/main/assistant/memory-policy'
import { buildMemoryContext } from '../src/main/assistant/memory'
import { MEMORY_INJECT_MAX_ITEMS, MEMORY_INJECT_MAX_TOTAL_CHARS } from '../src/shared/schemas/memory'

const DAY = 24 * 60 * 60 * 1000
const row = (i: number, content: string, updatedAt: number): Row => ({ id: `m${i}`, content, createdAt: updatedAt, updatedAt })
const linesOf = (ctx: string): string[] => (ctx === '' ? [] : ctx.split('\n').slice(2))

beforeEach(() => {
  listMock.mockClear()
  listMock.mockImplementation(() => [])
})

describe('文本规范化与相似度', () => {
  it('去「用户」前缀、全半角、大小写、空白与标点', () => {
    expect(normalizeMemoryText('  「用户」偏好 简洁回复！ ')).toBe('偏好简洁回复')
    expect(normalizeMemoryText('User likes Python。')).toBe('userlikespython')
    expect(normalizeMemoryText('用户  偏好\t简洁\n回复')).toBe('偏好简洁回复')
    expect(normalizeMemoryText('   ')).toBe('')
  })

  it('同义文本相似度为 1；无关文本为 0；只差虚词接近 1', () => {
    expect(memorySimilarity('用户偏好简洁回复', '偏好简洁回复。')).toBe(1)
    expect(memorySimilarity('用户喜欢猫', '数据库索引优化')).toBe(0)
    expect(memorySimilarity('用户偏好简洁回复', '用户偏好简洁的回复')).toBeGreaterThanOrEqual(0.85)
  })
})

describe('写入判定：冲突消解但不误伤不同事实', () => {
  const existing = [{ id: 'm1', content: '用户偏好简洁回复', updatedAt: 100 }]

  it('完全相同 / 规范化同义 → duplicate', () => {
    expect(classifyMemoryWrite(existing, '用户偏好简洁回复').kind).toBe('duplicate')
    expect(classifyMemoryWrite(existing, '偏好简洁回复。').kind).toBe('duplicate')
  })

  it('近似改写（只差虚词）→ update 并指向旧条目', () => {
    const d = classifyMemoryWrite(existing, '用户偏好简洁的回复')
    expect(d.kind).toBe('update')
    if (d.kind === 'update') expect(d.target.id).toBe('m1')
  })

  it('否定极性翻转（喜欢 ↔ 不喜欢）→ conflict 并指向旧条目', () => {
    const base = [{ id: 'm1', content: '用户喜欢简洁回复', updatedAt: 100 }]
    const d = classifyMemoryWrite(base, '用户不喜欢简洁回复')
    expect(d.kind).toBe('conflict')
    if (d.kind === 'conflict') expect(d.target.id).toBe('m1')
  })

  it('措辞相近但可以是两件不同事实（喜欢猫 / 喜欢狗）→ 不覆盖，判 new', () => {
    expect(classifyMemoryWrite([{ id: 'm1', content: '用户喜欢猫', updatedAt: 100 }], '用户喜欢狗').kind).toBe('new')
    expect(classifyMemoryWrite([{ id: 'm1', content: '用户住在北京', updatedAt: 100 }], '用户住在上海').kind).toBe('new')
  })

  it('多个旧条目命中时取最相似的一条（同分取较新）', () => {
    const rows = [
      { id: 'old', content: '用户偏好简洁回复', updatedAt: 1 },
      { id: 'new', content: '用户偏好简洁的回复', updatedAt: 2 }
    ]
    const d = classifyMemoryWrite(rows, '用户偏好简洁的回复呀')
    expect(d.kind).toBe('update')
    if (d.kind === 'update') expect(d.target.id).toBe('new')
  })
})

describe('注入去重：同义/近重复只留最新一条', () => {
  it('保留先出现（最新）的一条，丢弃后面的近重复；不同事实全部保留', () => {
    const rows = [
      row(1, '用户偏好简洁回复', 300),
      row(2, '用户偏好简洁的回复', 200),
      row(3, '用户喜欢猫', 100),
      row(4, '用户住在北京', 50)
    ]
    const out = dedupeMemories(rows)
    expect(out.map((r) => r.id)).toEqual(['m1', 'm3', 'm4'])
  })

  it('直方图剪枝等价：与逐对 memorySimilarity 暴力去重结果一致（含近阈值对）', () => {
    const rows = [
      row(1, '用户偏好简洁回复', 300),
      row(2, '用户偏好简洁的回复', 200),
      row(3, '用户喜欢猫', 100),
      row(4, '用户喜欢狗', 90),
      row(5, '用户喜欢简洁回复', 80),
      row(6, '用户不喜欢简洁回复', 70),
      row(7, '用户每天九点开会', 60),
      row(8, '用户每天十点开会', 50),
      row(9, '偏好简洁回复。', 40),
      row(10, '用户住在北京', 30),
      row(11, '用户住在上海', 20)
    ]
    // 暴力参照：不经过直方图上界剪枝，直接逐对算 memorySimilarity
    const brute: Row[] = []
    for (const r of rows) {
      if (!brute.some((k) => memorySimilarity(k.content, r.content) >= MEMORY_NEAR_DUPLICATE_THRESHOLD)) {
        brute.push(r)
      }
    }
    expect(dedupeMemories(rows).map((r) => r.id)).toEqual(brute.map((r) => r.id))
  })
})

describe('时间衰减与相关度排序', () => {
  const now = 1_000 * DAY
  it('半衰期 90 天：0 天=1，90 天=0.5，未来时间按 0 天算', () => {
    expect(memoryRecency(now, now)).toBe(1)
    expect(memoryRecency(now - MEMORY_DECAY_HALF_LIFE_DAYS * DAY, now)).toBeCloseTo(0.5, 6)
    expect(memoryRecency(now + 5 * DAY, now)).toBe(1)
  })

  it('相关度按查询二元组覆盖率计算：命中越多越高，无关为 0', () => {
    const q = '请用中文回答这个问题'
    expect(memoryRelevance(q, '用户偏好中文回答')).toBeGreaterThan(0)
    expect(memoryRelevance(q, '用户喜欢猫')).toBe(0)
    expect(memoryRelevance('中文', '用户偏好中文回答')).toBe(1)
  })

  it('相关但较旧的记忆排在「新但完全无关」之前；同为无关时新的在前', () => {
    const rows = [
      row(1, '用户住在上海', now - 400 * DAY),
      row(2, '用户喜欢猫', now),
      row(3, '用户偏好中文回答', now - 300 * DAY)
    ]
    const out = rankMemories(rows, '请用中文回答这个问题', now)
    expect(out.map((r) => r.id)).toEqual(['m3', 'm2', 'm1'])
  })

  it('相关度相同按时间新鲜度排；排序不丢行（不物理删除）', () => {
    const rows = [
      row(1, '用户偏好简洁回复', now - 100 * DAY),
      row(2, '用户偏好简洁回复', now),
      row(3, '用户喜欢猫', now - 10 * DAY)
    ]
    const out = rankMemories(rows, '简洁回复', now)
    expect(out.length).toBe(3)
    expect(out[0]!.id).toBe('m2')
    expect(out[1]!.id).toBe('m1')
  })
})

describe('buildMemoryContext(query)：相关度+衰减注入，且不破坏预算与无参旧行为', () => {
  it('传 query：相关的旧记忆进入注入并排在无关新记忆之前', () => {
    const now = Date.now()
    listMock.mockImplementation(() => [
      row(1, '用户喜欢猫', now),
      row(2, '用户偏好中文回答', now - 300 * DAY)
    ])
    const lines = linesOf(buildMemoryContext('请用中文回答这个问题'))
    expect(lines[0]).toBe('- 用户偏好中文回答')
    expect(lines[1]).toBe('- 用户喜欢猫')
  })

  it('传 query：近重复只注入一条（最新的那条）', () => {
    const now = Date.now()
    listMock.mockImplementation(() => [
      row(1, '用户偏好简洁回复', now),
      row(2, '用户偏好简洁的回复', now - 10 * DAY)
    ])
    const lines = linesOf(buildMemoryContext('回复风格'))
    expect(lines).toEqual(['- 用户偏好简洁回复'])
  })

  it('不传 query：近重复原样保留、顺序＝repo 顺序（旧行为零回归）', () => {
    const now = Date.now()
    listMock.mockImplementation(() => [
      row(1, '用户偏好简洁回复', now),
      row(2, '用户偏好简洁的回复', now - 10 * DAY)
    ])
    expect(linesOf(buildMemoryContext())).toEqual(['- 用户偏好简洁回复', '- 用户偏好简洁的回复'])
  })

  it('传 query：旧且无关的记忆在条数预算竞争时被裁掉（该忘的忘），预算不被顶破', () => {
    const now = Date.now()
    const rows: Row[] = []
    for (let i = 0; i < 60; i++) {
      const a = String.fromCharCode(0x4e00 + i * 17)
      const b = String.fromCharCode(0x4e00 + i * 17 + 3)
      rows.push(row(i + 1, `杂项${a}${b}记录`, now - 500 * DAY))
    }
    rows.push(row(999, '用户偏好中文回答', now - 100 * DAY))
    listMock.mockImplementation(() => rows)
    const lines = linesOf(buildMemoryContext('请用中文回答这个问题'))
    expect(lines.length).toBeLessThanOrEqual(MEMORY_INJECT_MAX_ITEMS)
    expect(lines[0]).toBe('- 用户偏好中文回答')
    const used = lines.reduce((n, l) => n + l.length, 0)
    expect(used).toBeLessThanOrEqual(MEMORY_INJECT_MAX_TOTAL_CHARS)
  })

  it('传空白 query：走旧路径（不排序不去重）', () => {
    const now = Date.now()
    listMock.mockImplementation(() => [row(1, '用户喜欢猫', now), row(2, '用户偏好中文回答', now - 300 * DAY)])
    expect(linesOf(buildMemoryContext('   '))).toEqual(['- 用户喜欢猫', '- 用户偏好中文回答'])
  })
})

describe('接线契约：Agent 注入把本轮用户输入作为 query', () => {
  it('engine.ts 调用 buildMemoryContextWithDiagnostics(content)（原 buildMemoryContext 只取 .text）', () => {
    const src = fs
      .readFileSync(path.resolve(__dirname, '..', 'src', 'main', 'agent', 'engine.ts'), 'utf-8')
      .replace(/\r\n/g, '\n')
    expect(src).toMatch(/buildMemoryContextWithDiagnostics\(content\)/)
  })

  it('engine.ts 记忆构建失败降级为空诊断，不让 Agent 运行整体失败（与 chat-service 同口径）', () => {
    const src = fs
      .readFileSync(path.resolve(__dirname, '..', 'src', 'main', 'agent', 'engine.ts'), 'utf-8')
      .replace(/\r\n/g, '\n')
    const idx = src.indexOf('buildMemoryContextWithDiagnostics(content)')
    expect(idx).toBeGreaterThan(0)
    expect(src.slice(Math.max(0, idx - 400), idx)).toContain('try {')
    expect(src.slice(idx, idx + 600)).toMatch(/catch\s*\(err\)\s*\{[\s\S]*记忆上下文构建失败/)
  })
})
