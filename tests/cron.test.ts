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

  it('解析 Vixie 扩展：L / LW / nW / n#m，可与普通字段并存', () => {
    const s = parseCronExpression('0 9 L,LW,15W * 1,5#1')
    expect(s).not.toBeNull()
    expect(s!.lastDayOfMonth).toBe(true)
    expect(s!.lastWeekdayOfMonth).toBe(true)
    expect([...s!.nearestWeekdays]).toEqual([15])
    expect([...s!.daysOfMonth]).toEqual([])
    expect([...s!.daysOfWeek]).toEqual([1]) // 5#1 不进普通集合
    // V4-Iter-603：nthWeekdays 支持同一星期几多个 # 项，故值为数组
    expect(s!.nthWeekdays.get(5)).toEqual([1])
  })

  it('非法扩展：星期上的 L/W、日上的 #、# 超出 1..5、nW 越界一律拒绝', () => {
    for (const bad of [
      '0 9 * * L',
      '0 9 * * 15W',
      '0 9 5#1 * *',
      '0 9 * * 5#0',
      '0 9 * * 5#6',
      '0 9 32W * *',
      '0 9 0W * *',
      '0 9 LW,W * *'
    ]) {
      expect(isValidCronExpression(bad), bad).toBe(false)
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

  it('日与星期同时受限取或：1 号或周一都触发', () => {
    // 7/6 是周一但不是 1 号；8/1 是 1 号但不是周一（周六）
    expect(nextCronFireAt('0 9 1 * 1', at(2026, 7, 2, 0, 0))).toBe(at(2026, 7, 6, 9, 0))
    expect(nextCronFireAt('0 9 1 * 1', at(2026, 7, 31, 0, 0))).toBe(at(2026, 8, 1, 9, 0))
  })

  it('*/1 等价全量段：不把受限的另一段拖进 Vixie「或」而每天触发', () => {
    // 2026-11-02 是周一；0 9 */1 * 1 等价于 0 9 * * 1，下一触发为下周一 11-09
    expect(nextCronFireAt('0 9 */1 * 1', at(2026, 11, 2, 9, 0))).toBe(at(2026, 11, 9, 9, 0))
    // 0 9 1 * */1 等价于 0 9 1 * *，11-02 之后下一触发为 12-01
    expect(nextCronFireAt('0 9 1 * */1', at(2026, 11, 2, 9, 0))).toBe(at(2026, 12, 1, 9, 0))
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

  describe('Vixie 扩展触发日', () => {
    it('L＝当月最后一天（2026-06 是 30 号，周二）', () => {
      expect(nextCronFireAt('0 9 L * *', at(2026, 6, 15, 12, 0))).toBe(at(2026, 6, 30, 9, 0))
    })

    it('L 在闰年 2 月取 29 号（2028-02-29）', () => {
      expect(nextCronFireAt('0 9 L 2 *', at(2028, 2, 1, 0, 0))).toBe(at(2028, 2, 29, 9, 0))
    })

    it('LW＝当月最后一个工作日（2026-05-31 是周日 ⇒ 取 29 号周五）', () => {
      expect(nextCronFireAt('0 9 LW * *', at(2026, 5, 15, 12, 0))).toBe(at(2026, 5, 29, 9, 0))
    })

    it('nW：15 号是周六 ⇒ 取前一工作日（2026-08-14 周五）', () => {
      expect(nextCronFireAt('0 9 15W * *', at(2026, 8, 1, 0, 0))).toBe(at(2026, 8, 14, 9, 0))
    })

    it('nW：1 号是周六 ⇒ 顺延到周一（2026-08-03）', () => {
      expect(nextCronFireAt('0 9 1W * *', at(2026, 7, 20, 0, 0))).toBe(at(2026, 8, 3, 9, 0))
    })

    it('nW：号数是周日 ⇒ 顺延到周一（2026-06-07 周日 ⇒ 06-08）', () => {
      expect(nextCronFireAt('0 9 7W * *', at(2026, 6, 1, 0, 0))).toBe(at(2026, 6, 8, 9, 0))
    })

    it('nW：月末周日 ⇒ 回退到前一工作日周五（2026-05-31 周日 ⇒ 05-29）', () => {
      expect(nextCronFireAt('0 9 31W * *', at(2026, 5, 1, 0, 0))).toBe(at(2026, 5, 29, 9, 0))
    })

    it('n#m：5#1＝第一个周五（2026-07-03）、1#3＝第三个周一（2026-07-20）', () => {
      expect(nextCronFireAt('0 9 * * 5#1', at(2026, 7, 1, 9, 1))).toBe(at(2026, 7, 3, 9, 0))
      expect(nextCronFireAt('0 9 * * 1#3', at(2026, 7, 1, 9, 1))).toBe(at(2026, 7, 20, 9, 0))
    })

    it('V4-Iter-603：同一星期几多个 # 项（1#1,1#3）全部保留并依次触发', () => {
      const s = parseCronExpression('0 9 * * 1#1,1#3')
      expect(s!.nthWeekdays.get(1)).toEqual([1, 3])
      expect(nextCronFireAt('0 9 * * 1#1,1#3', at(2026, 7, 1, 9, 1))).toBe(at(2026, 7, 6, 9, 0))
      expect(nextCronFireAt('0 9 * * 1#1,1#3', at(2026, 7, 6, 9, 1))).toBe(at(2026, 7, 20, 9, 0))
    })

    it('V4-Iter-603：31W 在短月份钳制到月末再取最近工作日（2026-02-28 周六 ⇒ 02-27）', () => {
      expect(nextCronFireAt('0 9 31W * *', at(2026, 2, 1, 0, 0))).toBe(at(2026, 2, 27, 9, 0))
    })

    it('扩展与普通日号并存时按「或」：L 与 5 号都触发，取更早的 5 号', () => {
      expect(nextCronFireAt('0 9 5,L * *', at(2026, 6, 1, 0, 0))).toBe(at(2026, 6, 5, 9, 0))
    })

    it('非法扩展表达式返回 null', () => {
      expect(nextCronFireAt('0 9 * * 5#6', at(2026, 7, 1, 0, 0))).toBeNull()
      expect(nextCronFireAt('0 9 32W * *', at(2026, 7, 1, 0, 0))).toBeNull()
    })
  })

  /**
   * 跨夏令时：沿用 reminder-dst-410 的宿主口径——Windows/部分 CI 不认 TZ 环境变量，
   * vmThreads 沙箱里 process.env.TZ 也被隔离，无法把宿主换成有 DST 的时区；
   * 于是按宿主在切换日是否真的跨过 DST 决定是否跳过。本机（Asia/Shanghai）无 DST 即跳过，
   * 不把"本地没有夏令时"伪装成验证通过。DST 时区下这些用例照常跑真实断言。
   */
  const springDst =
    new Date(at(2024, 3, 30)).getTimezoneOffset() !== new Date(at(2024, 3, 31)).getTimezoneOffset()
  const fallDst =
    new Date(at(2024, 10, 26)).getTimezoneOffset() !== new Date(at(2024, 10, 27)).getTimezoneOffset()

  describe('跨夏令时（本地日历口径，仅 DST 宿主执行）', () => {
    it.skipIf(!springDst)('春季前跳：每天 09:00 跨过跳钟日，本地钟点仍是 09:00、间隔 23h', () => {
      const before = at(2024, 3, 30, 9, 0)
      const next = nextCronFireAt('0 9 * * *', at(2024, 3, 30, 9, 1))
      expect(next).not.toBeNull()
      const d = new Date(next!)
      expect(d.getHours()).toBe(9)
      expect(d.getMinutes()).toBe(0)
      expect(d.getDate()).toBe(31)
      expect(d.getTime() - before).toBe(23 * 3_600_000)
      expect(d.getTimezoneOffset()).not.toBe(new Date(before).getTimezoneOffset())
    })

    it.skipIf(!springDst)('春季被跳过的钟点（02:00）不触发：3/31 没有 02:00，取 4/1', () => {
      const next = nextCronFireAt('0 2 * * *', at(2024, 3, 30, 2, 1))
      expect(next).not.toBeNull()
      const d = new Date(next!)
      expect(d.getDate()).toBe(1)
      expect(d.getMonth()).toBe(3) // 4 月
      expect(d.getHours()).toBe(2)
    })

    it.skipIf(!fallDst)('秋季回拨：01:00 出现两次只取第一次，本地钟点稳定、间隔 25h', () => {
      const before = at(2024, 10, 26, 9, 0)
      const next = nextCronFireAt('0 9 * * *', at(2024, 10, 26, 9, 1))
      expect(next).not.toBeNull()
      const d = new Date(next!)
      expect(d.getDate()).toBe(27)
      expect(d.getHours()).toBe(9)
      expect(d.getTime() - before).toBe(25 * 3_600_000)
    })
  })
})
