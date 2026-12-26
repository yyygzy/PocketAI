import { describe, it, expect } from 'vitest'
import { formatDateTime, fileTimestamp, daySeparatorLabel, isDifferentDay } from '../src/renderer/src/utils/time'

// 固定「现在」：2026-10-02 14:30:00 本地
const NOW = new Date(2026, 9, 2, 14, 30, 0).getTime()

const t = (k: string, p?: Record<string, string | number>) => {
  if (k === 'chat.dateSepDate') return `${p!.m}/${p!.d}`
  return k
}

describe('time utils', () => {
  it('formatDateTime 输出 YYYY-MM-DD HH:mm 补零', () => {
    expect(formatDateTime(new Date(2026, 0, 5, 9, 5).getTime())).toBe('2026-01-05 09:05')
    expect(formatDateTime(new Date(2026, 11, 31, 23, 59).getTime())).toBe('2026-12-31 23:59')
  })

  it('fileTimestamp 无空格无冒号', () => {
    const s = fileTimestamp(new Date(2026, 9, 2, 14, 30).getTime())
    expect(s).toBe('20261002-1430')
    expect(s).not.toMatch(/[\s:]/)
  })

  it('daySeparatorLabel 今天/昨天/更早', () => {
    const today = new Date(2026, 9, 2, 8, 0).getTime()
    const yesterday = new Date(2026, 9, 1, 20, 0).getTime()
    const older = new Date(2026, 8, 15, 12, 0).getTime()
    expect(daySeparatorLabel(today, t, NOW)).toBe('chat.dateSepToday')
    expect(daySeparatorLabel(yesterday, t, NOW)).toBe('chat.dateSepYesterday')
    expect(daySeparatorLabel(older, t, NOW)).toBe('9/15')
  })

  it('V4-Iter-605：夏令时切换日按本地日历日算「昨天」，不用 86_400_000 加法', () => {
    const prev = process.env.TZ
    process.env.TZ = 'America/New_York'
    try {
      // 春令时向前跳 1 小时：now=3/9 00:30 EDT，昨天是 3/8（而非 3/7 23:30 EST）
      const springNow = Date.parse('2026-03-09T04:30:00Z')
      const springYesterday = Date.parse('2026-03-08T15:00:00Z')
      expect(daySeparatorLabel(springYesterday, t, springNow)).toBe('chat.dateSepYesterday')
      // 秋令时向后拨 1 小时：now=11/1 23:30 EST，昨天是 10/31（而非 11/1 00:30 EDT）
      const fallNow = Date.parse('2026-11-02T04:30:00Z')
      const fallYesterday = Date.parse('2026-11-01T00:00:00Z')
      expect(daySeparatorLabel(fallYesterday, t, fallNow)).toBe('chat.dateSepYesterday')
    } finally {
      if (prev === undefined) delete process.env.TZ
      else process.env.TZ = prev
    }
  })

  it('isDifferentDay 跨年/跨月正确', () => {
    expect(isDifferentDay(new Date(2026, 0, 1, 23, 59).getTime(), new Date(2026, 0, 2, 0, 1).getTime())).toBe(true)
    expect(isDifferentDay(new Date(2026, 0, 1, 10, 0).getTime(), new Date(2026, 0, 1, 23, 59).getTime())).toBe(false)
  })
})
