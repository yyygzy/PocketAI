// 提示词里的当前日期/时间（P0-3：从稳定 system 前缀里移出来）
//
// 为什么单独成文件：日期时间每分钟都变，留在稳定 system 前缀里会让 prompt cache 跨分钟整段失效。
// 现在稳定提示词里把占位符渲染为空（保持跨分钟逐字不变），实际日期时间作为动态 system 块注入
// （在稳定前缀的缓存断点之后）；模板里没引用日期/时间占位符时不注入，避免无端改变自定义提示词。
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

function pad(n: number): string {
  return n < 10 ? '0' + n : String(n)
}

export interface PromptDateTime {
  date: string
  time: string
  weekday: string
}

export function formatPromptDateTime(now: Date = new Date()): PromptDateTime {
  return {
    date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    time: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
    weekday: WEEKDAYS[now.getDay()]!
  }
}

const DATE_RE = /\{\{\s*(date|weekday)\s*\}\}/
const TIME_RE = /\{\{\s*time\s*\}\}/

/** 动态 system 块里的当前日期时间文本；模板未引用相关占位符时返回空串 */
export function buildDateTimeContext(template: string, now: Date = new Date()): string {
  if (!template) return ''
  const hasDate = DATE_RE.test(template)
  const hasTime = TIME_RE.test(template)
  if (!hasDate && !hasTime) return ''
  const { date, time, weekday } = formatPromptDateTime(now)
  const lines: string[] = []
  if (hasDate) lines.push(`当前日期：${date}（${weekday}）`)
  if (hasTime) lines.push(`当前时间：${time}`)
  return lines.join('\n')
}
