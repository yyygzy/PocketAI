// V4-Iter-543 模块加固回归：
// ① reminder.repo 脏 repeat_rule 不再放行（daily=0/负数、weekly 越界星期会让调度器死循环），computeNextFireAt 兜底；
// ② memory_save 500 字截断不把 emoji 代理对切成孤立半对；
// ③ 聊天文档附件 txt/md/html 与本地 HTML 入库走同一套 GB18030 兜底（不再静默 U+FFFD）；
// ④ CSV 字段中段的裸引号按普通字符处理（不再吞掉后续行）。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const runMock = vi.fn<(sql: string, ...args: unknown[]) => { changes: number }>(() => ({ changes: 1 }))
const getMock = vi.fn<(sql: string, ...args: unknown[]) => unknown>(() => undefined)
const allMock = vi.fn<(sql: string, ...args: unknown[]) => unknown[]>(() => [])
const prepareMock = vi.fn<(sql: string) => { run: typeof runMock; get: typeof getMock; all: typeof allMock }>(() => ({
  run: runMock,
  get: getMock,
  all: allMock
}))

vi.mock('../src/main/db/database', () => ({
  dbService: { getHandle: () => ({ prepare: prepareMock }) }
}))

const listMock = vi.fn(() => [] as Array<{ id: string; content: string; createdAt: number; updatedAt: number }>)
const addMock = vi.fn()
const updateMock = vi.fn()

vi.mock('../src/main/db/repositories/user-memory.repo', () => ({
  userMemoryRepo: {
    list: (...args: unknown[]) => listMock(...(args as [])),
    add: (...args: unknown[]) => addMock(...(args as [string])),
    update: (...args: unknown[]) => updateMock(...(args as [string, string]))
  }
}))

import { reminderRepo, computeNextFireAt } from '../src/main/db/repositories/reminder.repo'
import { memorySaveTool } from '../src/main/tools/memory-save'
import { parseDocumentBytes } from '../src/main/knowledge/parsers'

const DAY = 24 * 60 * 60 * 1000
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

beforeEach(() => {
  runMock.mockClear()
  getMock.mockClear()
  allMock.mockClear()
  prepareMock.mockClear()
  getMock.mockImplementation(() => undefined)
  listMock.mockClear()
  listMock.mockImplementation(() => [])
  addMock.mockClear()
  updateMock.mockClear()
  addMock.mockImplementation(() => ({ id: 'm1', content: 'x', createdAt: 1, updatedAt: 1 }))
})

describe('reminder — 脏 repeat_rule 挡在解析口（防调度器死循环）', () => {
  const parse = (repeatRuleJson: string) => {
    getMock.mockImplementationOnce(() => ({
      id: 'r1',
      text: '开会',
      fire_at: 1000,
      status: 'pending',
      conversation_id: null,
      created_at: 1,
      repeat_rule: repeatRuleJson
    }))
    return reminderRepo.get('r1')!.repeatRule
  }

  it('daily：整数 1–365 放行，0 / 负数 / 小数 / 超界一律判无规则', () => {
    expect(parse('{"kind":"daily","intervalDays":3}')).toEqual({ kind: 'daily', intervalDays: 3 })
    expect(parse('{"kind":"daily","intervalDays":1}')).toEqual({ kind: 'daily', intervalDays: 1 })
    expect(parse('{"kind":"daily","intervalDays":365}')).toEqual({ kind: 'daily', intervalDays: 365 })
    expect(parse('{"kind":"daily","intervalDays":0}')).toBeUndefined()
    expect(parse('{"kind":"daily","intervalDays":-2}')).toBeUndefined()
    expect(parse('{"kind":"daily","intervalDays":1.5}')).toBeUndefined()
    expect(parse('{"kind":"daily","intervalDays":366}')).toBeUndefined()
  })

  it('weekly：越界/非整数脏值被丢弃并去重排序；一个合法星期都不剩则整条不认', () => {
    expect(parse('{"kind":"weekly","weekdays":[3,1,3,8,0,1.5]}')).toEqual({
      kind: 'weekly',
      weekdays: [1, 3]
    })
    expect(parse('{"kind":"weekly","weekdays":[9]}')).toBeUndefined()
    expect(parse('{"kind":"weekly","weekdays":[]}')).toBeUndefined()
    expect(parse('{"kind":"weekly","weekdays":["1"]}')).toBeUndefined()
  })

  it('monthly：整数 1–31 放行，0 / 32 / 小数判无规则', () => {
    expect(parse('{"kind":"monthly","dayOfMonth":31}')).toEqual({ kind: 'monthly', dayOfMonth: 31 })
    expect(parse('{"kind":"monthly","dayOfMonth":0}')).toBeUndefined()
    expect(parse('{"kind":"monthly","dayOfMonth":32}')).toBeUndefined()
    expect(parse('{"kind":"monthly","dayOfMonth":2.5}')).toBeUndefined()
  })
})

describe('computeNextFireAt — 脏规则直接调用也不卡死 / 不交回非法时刻', () => {
  const now = new Date(2026, 8, 20, 18, 0, 0, 0).getTime()

  it('daily intervalDays=0 / 负数 ⇒ 按 1 天口径兜底，结果有限且 > now', () => {
    for (const bad of [0, -7]) {
      const prev = now - 3 * DAY
      const next = computeNextFireAt(prev, { kind: 'daily', intervalDays: bad }, now)
      expect(Number.isFinite(next)).toBe(true)
      expect(next).toBeGreaterThan(now)
      expect(next - now).toBeLessThanOrEqual(DAY + 60 * 60 * 1000)
    }
  })

  it('weekly 全是越界星期（旧写法逐日循环永远匹配不上）⇒ 退回 7 天周期', () => {
    const prev = now - 30 * DAY
    const next = computeNextFireAt(prev, { kind: 'weekly', weekdays: [8, 0, 1.5] }, now)
    expect(Number.isFinite(next)).toBe(true)
    expect(next).toBeGreaterThan(now)
    expect(next - now).toBeLessThanOrEqual(7 * DAY + 60 * 60 * 1000)
  })

  it('weekly 合法星期被保留，越界值不干扰匹配', () => {
    const prev = new Date(2026, 8, 14, 9, 0, 0, 0).getTime() // 周一
    const next = computeNextFireAt(prev, { kind: 'weekly', weekdays: [9, 3] }, now)
    expect(next).toBeGreaterThan(now)
    expect(new Date(next).getDay()).toBe(3)
  })

  it('monthly dayOfMonth=NaN（旧写法交回 NaN）⇒ 兜底 1 号，结果有限且 > now', () => {
    const prev = now - 40 * DAY
    const next = computeNextFireAt(prev, { kind: 'monthly', dayOfMonth: Number.NaN }, now)
    expect(Number.isFinite(next)).toBe(true)
    expect(next).toBeGreaterThan(now)
    expect(new Date(next).getDate()).toBe(1)
  })
})

describe('memory_save — 500 字截断不切开代理对', () => {
  it('第 500 个码元恰好是 emoji 的高代理项 ⇒ 退一位截断，不落孤立半对', async () => {
    const raw = 'y'.repeat(499) + '😀' + 'z'.repeat(20)
    await memorySaveTool.execute({ content: raw })
    const saved = addMock.mock.calls[0]![0] as string
    expect(saved).toBe('y'.repeat(499))
    expect(LONE_SURROGATE.test(saved)).toBe(false)
  })

  it('emoji 完整落在 500 码元内 ⇒ 保留完整 emoji，不误删', async () => {
    const raw = 'y'.repeat(498) + '😀' + 'z'.repeat(20)
    await memorySaveTool.execute({ content: raw })
    const saved = addMock.mock.calls[0]![0] as string
    expect(saved).toBe('y'.repeat(498) + '😀')
    expect(saved.length).toBe(500)
    expect(LONE_SURROGATE.test(saved)).toBe(false)
  })
})

// GBK「中文测试」→ 8 个非法 UTF-8 字节：配 600 个 ASCII 后非法占比 <2%（过二进制闸）、>0.5%（触发 GB18030 兜底）
const GBK_CHEWEN = [0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]

describe('parseDocumentBytes / 本地 HTML — 非 UTF-8 文本走同一套 GB18030 兜底', () => {
  it('聊天 txt 附件：GBK 中文不再整篇变 U+FFFD，带回 notice', async () => {
    const buf = Buffer.concat([
      Buffer.from('a'.repeat(600), 'utf8'),
      Buffer.from(GBK_CHEWEN),
      Buffer.from('\n', 'utf8')
    ])
    const parsed = await parseDocumentBytes('日志.txt', new Uint8Array(buf))
    expect(parsed.text).toContain('中文测试')
    expect(parsed.text).not.toContain('\uFFFD')
    expect(parsed.notice).toContain('GB18030')
  })

  it('聊天 html 附件：GBK 正文同样兜底解码', async () => {
    const buf = Buffer.concat([
      Buffer.from(`<html><body>${'a'.repeat(600)}`, 'utf8'),
      Buffer.from(GBK_CHEWEN),
      Buffer.from('</body></html>', 'utf8')
    ])
    const parsed = await parseDocumentBytes('页面.html', new Uint8Array(buf))
    expect(parsed.text).toContain('中文测试')
    expect(parsed.notice).toContain('GB18030')
  }, 20_000) // 首次 await import('cheerio') 冷加载较慢

  it('UTF-8 文本附件行为不变：不带 notice', async () => {
    const parsed = await parseDocumentBytes(
      '正常.txt',
      new Uint8Array(Buffer.from('这是一段正常的中文文本', 'utf8'))
    )
    expect(parsed.text).toBe('这是一段正常的中文文本')
    expect(parsed.notice).toBeUndefined()
  })
})

describe('CSV 解析 — 字段中段裸引号按普通字符处理', () => {
  it('27" 屏 这样的值不再吞掉后续逗号与换行', async () => {
    const csv = '名称,规格\n显示器,27" 屏\n键盘,104键'
    const parsed = await parseDocumentBytes('设备.csv', new Uint8Array(Buffer.from(csv, 'utf8')))
    expect(parsed.text).toContain('名称: 显示器 | 规格: 27" 屏')
    expect(parsed.text).toContain('名称: 键盘 | 规格: 104键')
  })
})
