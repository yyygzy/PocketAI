import { describe, it, expect } from 'vitest'
import { parseCronExpression, isValidCronExpression, nextCronFireAt } from '../src/shared/cron'

// 用本地时间构造，避免时区差异导致断言漂移
const at = (y: number, m: number, d: number, h = 0, mi = 0) => new Date(y, m - 1, d, h, mi, 0, 0).getTime()

describe('parseCronExpression', () => {
  it('解析五段：*、列表、范围、步长', () => {
    const s = parseCronExpression('*/15 8-10 1,15 1,6 1-5')
    expect(s).not.toBeNull()
    expect([...s!.minutes]).toEqual([0, 15, 30, 45])
    expect([...s!.hours]).toEqual([8, 9, 10])
    expect([...s!.daysOfMonth]).toEqual([1, 15])
    expect([...s!.months]).toEqual([1, 6])
    expect([...s!.daysOfWeek]).toEqual([1, 2, 3, 4, 5])
  })

  it('星期 7 归一化为 0（周日）', () => {
    const s = parseCronExpression('0 0 * * 7')
    expect([...s!.daysOfWeek]).toEqual([0])
  })

  it('非法表达式返回 null', () => {
    for (const bad of ['', '* * * *', '* * * * * *', '60 * * * *', '* 24 * * *', '*/0 * * * *', '* * 0 * *', 'a * * * *']) {
      expect(isValidCronExpression(bad)).toBe(false)
    }
  })
})

describe('nextCronFireAt', () => {
  it('每天 9:00：当天已过则取次日', () => {
    const after = at(2026, 6, 15, 9, 1)
    expect(nextCronFireAt('0 9 * * *', after)).toBe(at(2026, 6, 16, 9, 0))
  })

  it('严格晚于 after：恰好命中时刻取下一次', () => {
    const exact = at(2026, 6, 15, 9, 0)
    expect(nextCronFireAt('0 9 * * *', exact)).toBe(at(2026, 6, 16, 9, 0))
  })

  it('工作日 9 点跳过周末（周五→周一）', () => {
    const friday = at(2026, 7, 17, 10, 0) // 2026-07-17 是周五
    expect(nextCronFireAt('0 9 * * 1-5', friday)).toBe(at(2026, 7, 20, 9, 0))
  })

  it('每月 1 号:', () => {
    expect(nextCronFireAt('0 9 1 * *', at(2026, 6, 15, 12, 0))).toBe(at(2026, 7, 1, 9, 0))
  })

  it('闰年 2 月 29 日能找到（4 年窗口）', () => {
    expect(nextCronFireAt('0 9 29 2 *', at(2026, 3, 1, 0, 0))).toBe(at(2028, 2, 29, 9, 0))
  })

  it('不可能日期（2 月 30 日）返回 null', () => {
    expect(nextCronFireAt('0 9 30 2 *', at(2026, 1, 1, 0, 0))).toBeNull()
  })

  it('非法表达式返回 null', () => {
    expect(nextCronFireAt('bad cron', Date.now())).toBeNull()
  })
})
