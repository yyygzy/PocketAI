// 五段式 cron 解析与下次触发时间计算（纯函数，主进程/渲染层共用）
//
// 支持的语法：分钟 小时 日 月 星期，每段可为 *、a、a-b、*/n、a-b/n 及逗号列表；
// 星期 0/7 都表示周日。星期与日同时受限时按 Vixie cron 约定取「或」，
// 否则按「与」——这是 crontab 用户最熟悉的行为，也让「每周一 9 点」这类写法直观。
//
// 另支持 Vixie 扩展（依赖具体月份，解析时单独记下、匹配时按当月历法算）：
//  · 日字段 L＝当月最后一天，LW＝当月最后一个工作日，nW＝离 n 号最近的工作日；
//  · 星期字段 n#m＝当月第 m 个星期 n（如 5#1＝第一个周五，1#3＝第三个周一）。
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
  /** Vixie 扩展：日字段 L＝当月最后一天（可与普通日号并存） */
  lastDayOfMonth: boolean
  /** Vixie 扩展：日字段 LW＝当月最后一个工作日 */
  lastWeekdayOfMonth: boolean
  /** Vixie 扩展：日字段 nW＝离当月 n 号最近的工作日 */
  nearestWeekdays: Set<number>
  /** Vixie 扩展：星期字段 n#m＝当月第 m 个星期 n（映射：星期→第几个列表） */
  nthWeekdays: Map<number, number[]>
}

/**
 * 解析普通单段：返回该段允许的值集合；非法返回 null。
 * allowEmpty=true 时不要求集合非空——供扩展字段把特殊 token 剔除后复用；
 * 调用方负责保证「普通值 + 扩展 token」合起来非空。
 */
function parseField(raw: string, range: FieldRange, allowEmpty = false): Set<number> | null {
  if (!raw) return allowEmpty ? new Set<number>() : null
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
  return values.size > 0 || allowEmpty ? values : null
}

/**
 * 解析日字段：拆出 L / LW / nW 三类扩展 token，其余交给普通解析器。
 * 返回 null 表示整段非法；普通集合与扩展 token 可以并存（如 `1,L,15W`）。
 */
function parseDayField(raw: string): {
  values: Set<number>
  lastDay: boolean
  lastWeekday: boolean
  nearest: Set<number>
} | null {
  const ordinary: string[] = []
  let lastDay = false
  let lastWeekday = false
  const nearest = new Set<number>()
  const range = FIELD_RANGES[2]! // 日：1..31
  for (const item of raw.split(',')) {
    if (!item) return null
    if (item === 'L') {
      lastDay = true
    } else if (item === 'LW') {
      lastWeekday = true
    } else {
      const m = /^(\d+)W$/.exec(item)
      if (m) {
        const day = Number(m[1])
        if (day < range.min || day > range.max) return null
        nearest.add(day)
      } else {
        ordinary.push(item)
      }
    }
  }
  const values = parseField(ordinary.join(','), range, true)
  if (!values) return null
  if (values.size === 0 && !lastDay && !lastWeekday && nearest.size === 0) return null
  return { values, lastDay, lastWeekday, nearest }
}

/**
 * 解析星期字段：拆出 n#m 扩展 token（当月第 m 个星期 n），其余交给普通解析器。
 * 星期的 7 归一到 0 在调用方统一做（含 nthWeekdays 的 key）。
 */
function parseDowField(raw: string): { values: Set<number>; nth: Map<number, number[]> } | null {
  const ordinary: string[] = []
  const nth = new Map<number, number[]>()
  const range = FIELD_RANGES[4]! // 星期：0..7
  for (const item of raw.split(',')) {
    if (!item) return null
    const m = /^(\d+)#(\d+)$/.exec(item)
    if (m) {
      const dow = Number(m[1])
      const which = Number(m[2])
      if (dow < range.min || dow > range.max || which < 1 || which > 5) return null
      const key = dow === 7 ? 0 : dow
      // V4-Iter-603：同一星期几可有多个 # 项（如 1#1,1#3），不能互相覆盖
      const list = nth.get(key) ?? []
      list.push(which)
      nth.set(key, list)
    } else {
      ordinary.push(item)
    }
  }
  const values = parseField(ordinary.join(','), range, true)
  if (!values) return null
  if (values.size === 0 && nth.size === 0) return null
  return { values, nth }
}

/** 解析五段式 cron；非法表达式返回 null（不抛错，便于 zod refine 直接复用） */
export function parseCronExpression(expression: string): CronSchedule | null {
  if (typeof expression !== 'string') return null
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== CRON_FIELD_COUNT) return null
  // 已校验恰好 5 段；日/星期交给各自的解析器（含扩展 token），其余走普通解析
  const minutes = parseField(parts[0]!, FIELD_RANGES[0]!)
  const hours = parseField(parts[1]!, FIELD_RANGES[1]!)
  const dayPart = parseDayField(parts[2]!)
  const months = parseField(parts[3]!, FIELD_RANGES[3]!)
  const dowPart = parseDowField(parts[4]!)
  if (!minutes || !hours || !dayPart || !months || !dowPart) return null
  const daysOfMonth = dayPart.values
  const daysOfWeek = dowPart.values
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
    // `*` / `*/1` / `1-31` / `0-6` 都表示全量集合：若只按字面 '*' 判 wildcard，
    // `*/1` 配受限 dow/dom 会误走 Vixie「或」而变成每天触发。
    dayWildcard: dayPart.values.size === 31,
    dowWildcard: dowPart.values.size === 7,
    lastDayOfMonth: dayPart.lastDay,
    lastWeekdayOfMonth: dayPart.lastWeekday,
    nearestWeekdays: dayPart.nearest,
    nthWeekdays: dowPart.nth
  }
}

/** 表达式是否合法（schema 校验用） */
export function isValidCronExpression(expression: string): boolean {
  return parseCronExpression(expression) !== null
}

/** 当月最后一天（本地日历，Date 用「下月 0 号」取当月末） */
function lastDayOfMonth(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate()
}

/** 离当月 n 号最近的工作日：周六取前一工作日、周日取后一工作日，越界则反向取 */
function nearestWeekdayOfMonth(date: Date, day: number): number {
  const last = lastDayOfMonth(date)
  // V4-Iter-603：钳制到当月天数，否则 31W 在 2 月会溢出到下月算星期，导致整月静默跳过
  day = Math.min(day, last)
  const target = new Date(date.getFullYear(), date.getMonth(), day)
  const dow = target.getDay()
  if (dow === 6) {
    // 周六 → 周五；若 n 是当月 1 号且恰为周六，就顺延到周一（3 号）
    return day > 1 ? day - 1 : day + 2
  }
  if (dow === 0) {
    // 周日 → 周一；若已顶到月末，就退到周五
    return day < last ? day + 1 : day - 2
  }
  return day
}

/** 当月最后一个工作日（周一至周五） */
function lastWeekdayOfMonth(date: Date): number {
  let day = lastDayOfMonth(date)
  const cursor = new Date(date.getFullYear(), date.getMonth(), day)
  while (cursor.getDay() === 0 || cursor.getDay() === 6) {
    day -= 1
    cursor.setDate(day)
  }
  return day
}

/** 日字段是否匹配（含 L / LW / nW 扩展） */
function domMatches(schedule: CronSchedule, date: Date): boolean {
  const dom = date.getDate()
  if (schedule.daysOfMonth.has(dom)) return true
  if (schedule.lastDayOfMonth && dom === lastDayOfMonth(date)) return true
  if (schedule.lastWeekdayOfMonth && dom === lastWeekdayOfMonth(date)) return true
  for (const day of schedule.nearestWeekdays) {
    if (dom === nearestWeekdayOfMonth(date, day)) return true
  }
  return false
}

/** 星期字段是否匹配（含 n#m 扩展：当月第 m 个星期 n） */
function dowMatches(schedule: CronSchedule, date: Date): boolean {
  if (schedule.daysOfWeek.has(date.getDay())) return true
  for (const [dow, whiches] of schedule.nthWeekdays) {
    if (date.getDay() !== dow) continue
    // 同星期几的日期相差 7 天：第 m 个 = 首个日期 + (m-1)*7
    const first = 1 + ((dow - new Date(date.getFullYear(), date.getMonth(), 1).getDay() + 7) % 7)
    if (whiches.some((nth) => date.getDate() === first + (nth - 1) * 7)) return true
  }
  return false
}

/** 某一天是否匹配 cron 的日/星期约束 */
function dayMatches(schedule: CronSchedule, date: Date): boolean {
  if (!schedule.dayWildcard && !schedule.dowWildcard) return domMatches(schedule, date) || dowMatches(schedule, date)
  if (!schedule.dayWildcard) return domMatches(schedule, date)
  if (!schedule.dowWildcard) return dowMatches(schedule, date)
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
