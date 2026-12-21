// 五段式 cron 解析与下次触发时间计算（纯函数，主进程/渲染层共用）
//
// 支持的语法：分钟 小时 日 月 星期，每段可为 *、a、a-b、*/n、a-b/n 及逗号列表；
// 星期 0/7 都表示周日。星期与日同时受限时按 Vixie cron 约定取「或」，
// 否则按「与」——这是 crontab 用户最熟悉的行为，也让「每周一 9 点」这类写法直观。
//
// 时间一律按本地日历推进（与 reminder.repo 的 DST 口径一致），不按固定毫秒加法。

export const CRON_FIELD_COUNT = 5

interface FieldRange {
  min: number
  max: number
}

const FIELD_RANGES: readonly FieldRange[] = [
  { min: 0, max: 59 }, // 分钟
  { min: 0, max: 23 }, // 小时
  { min: 1, max: 31 }, // 日
  { min: 1, max: 12 }, // 月
  { min: 0, max: 7 } // 星期（0/7 周日）
]

export interface CronSchedule {
  minutes: Set<number>
  hours: Set<number>
  daysOfMonth: Set<number>
  months: Set<number>
  daysOfWeek: Set<number>
  /** 日/星期是否都是通配：两者都受限时按「或」，否则按「与」 */
  dayWildcard: boolean
  dowWildcard: boolean
}

/** 解析单段：返回该段允许的值集合；非法返回 null */
function parseField(raw: string, range: FieldRange): Set<number> | null {
  if (!raw) return null
  const values = new Set<number>()
  for (const item of raw.split(',')) {
    if (!item) return null
    const slash = item.indexOf('/')
    const base = slash >= 0 ? item.slice(0, slash) : item
    const stepRaw = slash >= 0 ? item.slice(slash + 1) : null
    let step = 1
    if (stepRaw !== null) {
      if (!/^\d+$/.test(stepRaw)) return null
      step = Number(stepRaw)
      if (step < 1) return null
    }
    let start: number
    let end: number
    if (base === '*') {
      start = range.min
      end = range.max
    } else if (/^\d+$/.test(base)) {
      start = Number(base)
      end = stepRaw !== null ? range.max : start
    } else if (/^\d+-\d+$/.test(base)) {
      const [a, b] = base.split('-').map(Number)
      start = a!
      end = b!
    } else {
      return null
    }
    if (start < range.min || end > range.max || start > end) return null
    for (let v = start; v <= end; v += step) values.add(v)
  }
  return values.size > 0 ? values : null
}

/** 解析五段式 cron；非法表达式返回 null（不抛错，便于 zod refine 直接复用） */
export function parseCronExpression(expression: string): CronSchedule | null {
  if (typeof expression !== 'string') return null
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== CRON_FIELD_COUNT) return null
  // 已校验恰好 5 段，FIELD_RANGES 也恰好 5 项，索引必然命中
  const parsed = parts.map((part, i) => parseField(part, FIELD_RANGES[i]!))
  if (parsed.some((p) => p === null)) return null
  const [minutes, hours, daysOfMonth, months, daysOfWeek] = parsed as [
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>
  ]
  // 7 与 0 同为周日，归一化到 0，避免集合里出现两个周日
  if (daysOfWeek.has(7)) {
    daysOfWeek.add(0)
    daysOfWeek.delete(7)
  }
  return {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    dayWildcard: parts[2] === '*',
    dowWildcard: parts[4] === '*'
  }
}

/** 表达式是否合法（schema 校验用） */
export function isValidCronExpression(expression: string): boolean {
  return parseCronExpression(expression) !== null
}

/** 某一天是否匹配 cron 的日/星期约束 */
function dayMatches(schedule: CronSchedule, date: Date): boolean {
  const dom = schedule.daysOfMonth.has(date.getDate())
  const dow = schedule.daysOfWeek.has(date.getDay())
  if (!schedule.dayWildcard && !schedule.dowWildcard) return dom || dow
  if (!schedule.dayWildcard) return dom
  if (!schedule.dowWildcard) return dow
  return true
}

/** 最多向前找 4 年（覆盖闰年 2 月 29 日），避免不可能日期导致死循环 */
const MAX_SEARCH_DAYS = 4 * 366

/**
 * 计算严格晚于 after 的下一次触发时刻；不存在（如 2 月 30 日）返回 null。
 * 按本地日历逐日推进，逐日枚举已排序的小时/分钟，天然满足 DST 口径。
 */
export function nextCronFireAt(expression: string, after: number): number | null {
  const schedule = parseCronExpression(expression)
  if (!schedule) return null
  const hours = [...schedule.hours].sort((a, b) => a - b)
  const minutes = [...schedule.minutes].sort((a, b) => a - b)
  // 从 after 的下一分钟开始（严格 > after）
  const start = new Date(after)
  start.setSeconds(0, 0)
  start.setMinutes(start.getMinutes() + 1)
  const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate())

  for (let dayOffset = 0; dayOffset < MAX_SEARCH_DAYS; dayOffset += 1) {
    const day = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + dayOffset)
    if (!schedule.months.has(day.getMonth() + 1) || !dayMatches(schedule, day)) continue
    for (const hour of hours) {
      for (const minute of minutes) {
        const candidate = new Date(
          day.getFullYear(),
          day.getMonth(),
          day.getDate(),
          hour,
          minute,
          0,
          0
        )
        // DST 跳过的本地时刻会被 Date 归一到别的钟点，跳过以免同一时刻重复触发
        if (candidate.getHours() !== hour || candidate.getMinutes() !== minute) continue
        const ts = candidate.getTime()
        if (ts > after) return ts
      }
    }
  }
  return null
}
