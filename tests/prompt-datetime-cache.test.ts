// P0-3：日期时间从稳定 system 前缀移出，保证稳定前缀跨分钟逐字不变
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderPrompt } from '../src/main/assistant/prompt-template'
import { buildDateTimeContext, formatPromptDateTime } from '../src/main/assistant/prompt-datetime'

const TPL = '你是助手。\n当前日期：{{date}}（{{weekday}}）\n当前时间：{{time}}'

describe('renderPrompt deferDateTime', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-23T14:30:00+08:00'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('默认行为不变：仍渲染真实日期与时间', () => {
    const out = renderPrompt(TPL)
    expect(out).toContain('2026-09-23')
    expect(out).toContain('周三')
    expect(out).toContain('14:30')
  })

  it('deferDateTime=true：占位符渲染为空，稳定前缀不含日期时间', () => {
    const out = renderPrompt(TPL, { deferDateTime: true })
    expect(out).not.toMatch(/\d{4}-\d{2}-\d{2}/)
    expect(out).not.toMatch(/\d{2}:\d{2}/)
    expect(out).not.toContain('周三')
  })

  it('稳定前缀跨分钟逐字不变（cache 前缀不会因时间变化失效）', () => {
    const a = renderPrompt(TPL, { deferDateTime: true })
    vi.setSystemTime(new Date('2026-09-23T15:59:00+08:00'))
    const b = renderPrompt(TPL, { deferDateTime: true })
    expect(b).toBe(a)
  })
})

describe('buildDateTimeContext', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-23T14:30:00+08:00'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('模板引用日期/时间占位符时输出当前日期时间（进动态 system 块）', () => {
    const out = buildDateTimeContext(TPL)
    expect(out).toContain('当前日期：2026-09-23（周三）')
    expect(out).toContain('当前时间：14:30')
  })

  it('只引用 {{time}} 时只输出时间行', () => {
    expect(buildDateTimeContext('现在 {{time}}')).toBe('当前时间：14:30')
  })

  it('模板没有日期/时间占位符时不注入（自定义提示词零扰动）', () => {
    expect(buildDateTimeContext('你是助手')).toBe('')
    expect(buildDateTimeContext('')).toBe('')
  })

  it('formatPromptDateTime 补零', () => {
    expect(formatPromptDateTime(new Date(2026, 0, 5, 9, 7))).toEqual({
      date: '2026-01-05',
      time: '09:07',
      weekday: '周一'
    })
  })
})
