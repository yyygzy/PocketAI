// SystemPrompt 模板变量渲染（M3.1）
// Phase 2: 基础变量 + {{knowledge}}
// Phase 3: + {{tools}}
// Skills:  + {{skills}}（模板缺省时自动追加到末尾）

import { formatPromptDateTime } from './prompt-datetime'

export interface PromptContext {
  userName?: string
  knowledge?: string
  tools?: string
  skills?: string
  memory?: string
  /**
   * P0-3：把 {{date}}/{{time}}/{{weekday}} 渲染为空串，让稳定 system 前缀跨分钟不变。
   * 实际日期时间改由 buildDateTimeContext(template) 注入动态 system 块。
   */
  deferDateTime?: boolean
}

export function renderPrompt(template: string, ctx: PromptContext = {}): string {
  if (!template) return ''

  const { date, time, weekday } = formatPromptDateTime()
  const deferred = ctx.deferDateTime === true

  const map: Record<string, string> = {
    date: deferred ? '' : date,
    time: deferred ? '' : time,
    weekday: deferred ? '' : weekday,
    user_name: ctx.userName ?? '',
    knowledge: ctx.knowledge ?? '',
    tools: ctx.tools ?? '',
    skills: ctx.skills ?? '',
    memory: ctx.memory ?? ''
  }

  const rendered = template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(map, key) ? map[key]! : match
  )

  let result = rendered
  // 兜底：助手启用了技能但模板没写 {{skills}}，自动追加到末尾，保证技能生效
  // V4-Iter-601：占位符替换允许 {{ skills }} 带空白，兜底判断也必须用同源正则，否则重复注入
  if (ctx.skills && ctx.skills.trim() && !/\{\{\s*skills\s*\}\}/.test(template)) {
    result = result.trimEnd() + '\n\n' + ctx.skills
  }
  // 兜底：有用户记忆但模板没写 {{memory}}，自动追加到末尾
  if (ctx.memory && ctx.memory.trim() && !/\{\{\s*memory\s*\}\}/.test(template)) {
    result = result.trimEnd() + '\n\n' + ctx.memory
  }
  return result
}
