// calendar.read 工具：读取本地 .ics（iCalendar）日程文件
//
// - 零依赖轻量解析：RFC5545 unfold（续行）→ VEVENT 块 → DTSTART/DTEND/SUMMARY 等
// - 时区策略：带 Z 后缀按 UTC 转本地；TZID 忽略时区名、按字面时间作本地时间
//  （国内场景日历多为本地时区导出，够用；跨时区日程以 Z 格式为准）
// - RRULE 重复事件 v1 不展开（只返回原定时刻），STATUS:CANCELLED 跳过
// - 配置存 app_config：agent.calendar_enabled / agent.calendar_ics_paths（JSON 数组）
// - SEC-16-09：写入通道只收 AGENT_PICK_ICS_FILE 签发的 path token（resolveIcsPathTokens
//   先把 token 解析回真实路径），渲染端无法再指定任意绝对路径让主进程读
import fs from 'node:fs'
import type { BuiltinTool } from './builtin'
import { appConfigRepo } from '../db/repositories/app-config.repo'
import { resolveSharedPathList, serializeSharedPath, resolveSharedPath } from '../portable-paths'
import type { ApprovalPreviewField, CalendarConfig } from '../../shared/types'
import { errMsg } from '../error'
import { peekPathToken } from '../ipc/dialog-path-token'
import { requireEnum } from './args-guard'

const KEY_ENABLED = 'agent.calendar_enabled'
const KEY_PATHS = 'agent.calendar_ics_paths'
const MAX_PATHS = 10
/** SEC-28：单个 .ics 的字节闸（路径数有 MAX_PATHS，单文件此前无界，恶意/异常导出可打爆内存） */
const MAX_ICS_BYTES = 8 * 1024 * 1024
/** SEC-28：unfold 后单行字符闸（续行可无限拼回上一行，单行本身也是全量物化） */
const MAX_ICS_LINE_CHARS = 64 * 1024

export function getCalendarConfig(): CalendarConfig {
  let paths: string[] = []
  try {
    const raw = appConfigRepo.get(KEY_PATHS)
    if (raw) paths = resolveSharedPathList(JSON.parse(raw) as string[])
  } catch {
    paths = []
  }
  if (!Array.isArray(paths)) paths = []
  return { enabled: appConfigRepo.get(KEY_ENABLED) === '1', paths }
}

/** 读库里的原始（序列化形式）路径清单；坏 JSON 当空清单 */
function readStoredPaths(): string[] {
  try {
    const raw = appConfigRepo.get(KEY_PATHS)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string') : []
  } catch {
    return []
  }
}

/**
 * SEC-16-09：把渲染端传来的 path token 解析回真实路径。
 * 任何不是本进程签发的句柄（含裸绝对路径、过期/未知 token）都解析不出来——
 * 这就是写入通道的闸门：渲染端只能引用「对话框刚选中过」的文件。
 * peek 不消费，保存失败可整批重试；保存成功后由调用方 dropPathToken 一次性作废。
 */
export function resolveIcsPathTokens(tokens: unknown): { paths: string[]; unknownCount: number } {
  const paths: string[] = []
  let unknownCount = 0
  for (const t of Array.isArray(tokens) ? tokens : []) {
    const p = peekPathToken(typeof t === 'string' ? t : undefined, 'calendar.ics')
    if (p) paths.push(p)
    else unknownCount++
  }
  return { paths, unknownCount }
}

/**
 * 清洗待追加的候选路径（复用既有规则：.ics 后缀 + 序列化 + 去重 + 上限）。
 * existing 传当前已存清单（序列化形式）：新增去重要连旧值一起比对，否则同一文件
 * 逐次「添加」会以不同的存储形式混进清单。
 */
export function cleanIcsCandidates(candidates: unknown[], existing: string[]): string[] {
  const seen = new Set(existing.map((p) => p.toLowerCase()))
  // 上限按「清单总数」算：此前只限单次新增 ≤10，逐次「添加」能把总清单顶到任意多条
  const budget = Math.max(0, MAX_PATHS - existing.length)
  const cleaned: string[] = []
  if (budget === 0) return cleaned
  for (const p of candidates) {
    if (typeof p !== 'string') continue
    const trimmed = p.trim()
    if (!trimmed) continue
    const stored = serializeSharedPath(trimmed) ?? trimmed
    if (!/\.ics$/i.test(stored)) continue
    const key = stored.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    cleaned.push(stored)
    if (cleaned.length >= budget) break
  }
  return cleaned
}

/**
 * 保存配置（SEC-16-09 后的写入面：addPaths/removePaths 均为**主进程解析出的绝对路径**，
 * 不再整表替换——渲染端只持有 token，无法把已存路径原样传回，所以追加/移除各自成patch）。
 */
export function setCalendarConfig(patch: {
  enabled?: boolean
  addPaths?: string[]
  removePaths?: string[]
}): CalendarConfig {
  if (typeof patch.enabled === 'boolean') {
    appConfigRepo.set(KEY_ENABLED, patch.enabled ? '1' : '0')
  }
  const stored = readStoredPaths()
  let next = stored
  let changed = false
  if (Array.isArray(patch.addPaths) && patch.addPaths.length > 0) {
    const added = cleanIcsCandidates(patch.addPaths, next)
    if (added.length > 0) {
      next = [...next, ...added]
      changed = true
    }
  }
  if (Array.isArray(patch.removePaths) && patch.removePaths.length > 0) {
    // 移除按解析后的绝对路径比对（Windows 不分大小写）：渲染端拿到的就是回读的绝对路径
    const doomed = new Set(
      patch.removePaths
        .filter((p): p is string => typeof p === 'string')
        .map((p) => (resolveSharedPath(p) ?? p).toLowerCase())
    )
    const kept = next.filter((s) => !doomed.has((resolveSharedPath(s) ?? s).toLowerCase()))
    if (kept.length !== next.length) {
      next = kept
      changed = true
    }
  }
  // 同时 add + remove 时先在内存合并再一次性写库，避免后写的 remove 用旧 stored 覆盖掉新增项
  if (changed) appConfigRepo.set(KEY_PATHS, JSON.stringify(next))
  return getCalendarConfig()
}

/**
 * SEC-16-09 审批披露：calendar_read 审批弹窗补上「实际会读哪些文件」。
 * 参数里只有 range，读取面在主进程配置里，通用启发式（buildToolPreviewFields）看不到；
 * 引擎 buildApprovalDisplay 沿用 fs_write/project_create 的专用 builder 模式在这里接线。
 */
export function buildCalendarApprovalPreview(cfg: CalendarConfig = getCalendarConfig()): {
  fields: ApprovalPreviewField[]
} {
  // 只展示文件名（读全路径对用户判断「会读什么」没有增益，还把目录结构摊给旁观者）
  const names = cfg.paths.map((p) => p.split(/[\\/]/).filter(Boolean).pop() || p)
  const shown = names.slice(0, 8).join('、')
  const value =
    names.length === 0
      ? '（清单为空，本次不会读取任何文件）'
      : `${names.length} 个：${shown}${names.length > 8 ? ' 等' : ''}`
  return { fields: [{ key: 'calendar_files', value }] }
}

// ---------- .ics 解析 ----------

export interface IcsEvent {
  start: Date
  end: Date | null
  allDay: boolean
  summary: string
  location: string | null
  description: string | null
}

/** iCalendar 文本反转义（\n \, \; \\） */
export function unescapeText(s: string): string {
  // 单次扫描：链式 replace 会先把 "\\n"（转义的反斜杠 + n）里的 "\n" 当成换行，
  // 把 Windows 路径（如 C:\\new\\file）改成 C:\<换行>ew\file
  return s.replace(/\\([\\n,;])/gi, (_m, ch: string) => (ch === 'n' || ch === 'N' ? '\n' : ch))
}

/** 年月日是否真实存在（挡 20260230 被 Date 静默滚到 3 月） */
function isValidYmd(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate()
}

/** 解析 DTSTART/DTEND 值；返回 { date, allDay }；无法解析返回 null */
export function parseIcsDate(propValue: string, rawParams: string): { date: Date; allDay: boolean } | null {
  const value = propValue.trim()
  if (/^\d{8}$/.test(value)) {
    // VALUE=DATE 全天事件：本地零点
    const y = Number(value.slice(0, 4))
    const m = Number(value.slice(4, 6))
    const d = Number(value.slice(6, 8))
    if (!isValidYmd(y, m, d)) return null
    return { date: new Date(y, m - 1, d), allDay: true }
  }
  const m = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/)
  if (!m) return null
  const [, ys, ms, ds, hs, mins, ss, z] = m
  const y = Number(ys)
  const mo = Number(ms) - 1
  const d = Number(ds)
  const h = Number(hs)
  const mi = Number(mins)
  const s = Number(ss)
  // 逐字段校验范围：否则 20261301T000000 / T250000 / 20260230T100000 会被 Date 静默滚成别的时刻
  if (!isValidYmd(y, mo + 1, d) || h > 23 || mi > 59 || s > 60) return null
  if (z === 'Z') return { date: new Date(Date.UTC(y, mo, d, h, mi, s)), allDay: false }
  // TZID 参数存在与否都按本地字面时间处理（见文件头时区策略）
  void rawParams
  return { date: new Date(y, mo, d, h, mi, s), allDay: false }
}

/** 读取单个 .ics：先过字节闸再整读（超限直接抛，由调用方计入 readErrors） */
export function readIcsContent(p: string): string {
  if (fs.statSync(p).size > MAX_ICS_BYTES) {
    throw new Error(`ICS 超过 ${Math.floor(MAX_ICS_BYTES / (1024 * 1024))}MB 上限，已跳过`)
  }
  return fs.readFileSync(p, 'utf8')
}

export function parseIcs(content: string): IcsEvent[] {
  // unfold：以空格/Tab 开头的续行拼回上一行（按行拆分需兼容 \r\n 与 \n）
  const rawLines = content.split(/\r\n|\n|\r/)
  const lines: string[] = []
  for (const line of rawLines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && lines.length > 0) {
      // 续行无限拼接会把「一行」撑到任意长度，超过上限即丢弃后续部分
      lines[lines.length - 1] = (lines[lines.length - 1] + line.slice(1)).slice(0, MAX_ICS_LINE_CHARS)
    } else {
      lines.push(line.slice(0, MAX_ICS_LINE_CHARS))
    }
  }

  const events: IcsEvent[] = []
  let cur: Record<string, string> | null = null
  let nested = 0 // VEVENT 内子组件（VALARM/VTIMEZONE 等）嵌套深度：其属性不得覆盖事件字段
  for (const line of lines) {
    const upper = line.toUpperCase()
    if (upper.startsWith('BEGIN:VEVENT')) {
      cur = {}
      nested = 0
      continue
    }
    if (upper.startsWith('END:VEVENT')) {
      if (cur) {
        const startInfo = cur.DTSTART ? parseIcsDate(cur.DTSTART, cur.__DTSTART_PARAMS ?? '') : null
        if (startInfo && cur.STATUS?.toUpperCase() !== 'CANCELLED') {
          const endInfo = cur.DTEND ? parseIcsDate(cur.DTEND, cur.__DTEND_PARAMS ?? '') : null
          events.push({
            start: startInfo.date,
            end: endInfo?.date ?? null,
            allDay: startInfo.allDay,
            summary: unescapeText(cur.SUMMARY ?? '(无标题)'),
            location: cur.LOCATION ? unescapeText(cur.LOCATION) : null,
            description: cur.DESCRIPTION ? unescapeText(cur.DESCRIPTION) : null
          })
        }
      }
      cur = null
      nested = 0
      continue
    }
    if (cur && upper.startsWith('BEGIN:')) {
      nested++
      continue
    }
    if (cur && upper.startsWith('END:')) {
      if (nested > 0) nested--
      continue
    }
    // 只认 VEVENT 直属属性；VALARM 的 DESCRIPTION/SUMMARY 不能覆盖事件自身字段
    if (!cur || nested > 0) continue
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const propPart = line.slice(0, colon)
    const value = line.slice(colon + 1)
    const semi = propPart.indexOf(';')
    const propName = (semi >= 0 ? propPart.slice(0, semi) : propPart).toUpperCase()
    const params = semi >= 0 ? propPart.slice(semi + 1) : ''
    if (propName === 'DTSTART') {
      cur.DTSTART = value
      cur.__DTSTART_PARAMS = params
    } else if (propName === 'DTEND') {
      cur.DTEND = value
      cur.__DTEND_PARAMS = params
    } else if (propName === 'SUMMARY' || propName === 'LOCATION' || propName === 'DESCRIPTION' || propName === 'STATUS') {
      cur[propName] = value
    }
  }
  return events
}

// ---------- 工具 ----------

export function fmtLocal(d: Date): { date: string; time: string | null } {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: d.getHours() === 0 && d.getMinutes() === 0 ? null : `${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
}

/** range → [起, 止)（upcoming 为 now 起未来 30 天） */
export function rangeWindow(range: string): { label: string; from: Date; to: Date | null } {
  const now = new Date()
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  // 按日历日加减，不能用 24h 毫秒：DST 切换日会是 23h/25h，固定 DAY 会让 today/tomorrow/upcoming 偏一小时
  const addDays = (d: Date, n: number): Date => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)
  switch (range) {
    case 'today':
      return { label: '今天', from: dayStart, to: addDays(dayStart, 1) }
    case 'tomorrow':
      return { label: '明天', from: addDays(dayStart, 1), to: addDays(dayStart, 2) }
    case 'this-week': {
      const dow = (now.getDay() + 6) % 7 // 周一=0
      const monday = addDays(dayStart, -dow)
      return { label: '本周', from: monday, to: addDays(monday, 7) }
    }
    case 'upcoming':
      // 同样按日历日加减保留当日时刻：DST 切换时固定 30*DAY 毫秒会偏 ±1h
      return {
        label: '未来30天',
        from: now,
        to: new Date(now.getFullYear(), now.getMonth(), now.getDate() + 30, now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds())
      }
    default:
      return { label: '全部', from: new Date(0), to: null }
  }
}

export const calendarReadTool: BuiltinTool = {
  schema: {
    id: 'calendar.read',
    name: 'calendar_read',
    description:
      '读取用户配置的本地日历日程（.ics 文件，需在 Agent 页启用并添加日历文件）。参数：range (string，可选：today/tomorrow/this-week/upcoming/all，默认 today)。',
    parameters: {
      type: 'object',
      properties: {
        range: { type: 'string', enum: ['today', 'tomorrow', 'this-week', 'upcoming', 'all'], description: 'today / tomorrow / this-week / upcoming / all' }
      },
      required: [],
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'confirm'
  },
  async execute(args) {
    // 前置闸：range 是纯本地枚举，先于 getCalendarConfig（外部配置探测）校验。
    // 不在这里拦，拼错的 range 会先读配置再被 rangeWindow 静默吞成"全部"。
    const range = requireEnum(args?.range ?? 'today', ['today', 'tomorrow', 'this-week', 'upcoming', 'all'], 'range')
    const cfg = getCalendarConfig()
    if (!cfg.enabled) throw new Error('日历工具未启用：请到 Agent 页勾选「日历」并添加 .ics 日历文件')
    if (cfg.paths.length === 0) throw new Error('未添加日历文件：请到 Agent 页点击「添加 .ics」选择日历导出文件')

    const win = rangeWindow(range)

    const all: (IcsEvent & { source: string })[] = []
    const errors: string[] = []
    for (const p of cfg.paths) {
      try {
        const content = readIcsContent(p)
        for (const ev of parseIcs(content)) all.push({ ...ev, source: p })
      } catch (e) {
        errors.push(`${p}: ${errMsg(e)}`)
      }
    }

    const hit = all
      .filter((ev) => ev.start >= win.from && (win.to === null || ev.start < win.to))
      .sort((a, b) => a.start.getTime() - b.start.getTime())
      .slice(0, 50)
      .map((ev) => ({
        ...fmtLocal(ev.start),
        end: ev.end ? fmtLocal(ev.end).date : null,
        allDay: ev.allDay,
        summary: ev.summary,
        location: ev.location,
        description: ev.description && ev.description.length > 200 ? ev.description.slice(0, 200) + '…' : ev.description
      }))

    return JSON.stringify({
      range: win.label,
      count: hit.length,
      events: hit,
      ...(errors.length > 0 ? { readErrors: errors } : {})
    })
  }
}
