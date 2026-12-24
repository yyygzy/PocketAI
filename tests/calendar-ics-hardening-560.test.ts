// @vitest-environment node
// V4-Iter-560：ICS 反转义顺序 / 非法日期时间不静默滚月 / 日历清单总数上限
import { describe, it, expect, vi } from 'vitest'

vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: { get: () => null, set: () => {}, delete: () => {} }
}))

import { unescapeText, parseIcsDate, cleanIcsCandidates } from '../src/main/tools/calendar-ics'

describe('unescapeText — 转义反斜杠后跟 n 不再被误当换行（V4-Iter-560）', () => {
  it('Windows 路径里的 \\\\n 保持为字面 \\n', () => {
    // ICS 文本原文：C:\\new\\file（每个反斜杠都按 RFC 5545 转义成 \\）
    expect(unescapeText('C:\\\\new\\\\file')).toBe('C:\\new\\file')
    expect(unescapeText('a\\\\n')).toBe('a\\n')
  })

  it('既有组合契约不变', () => {
    expect(unescapeText('a\\,b\\;c\\\\d\\ne')).toBe('a,b;c\\d\ne')
    expect(unescapeText('a\\Nb')).toBe('a\nb')
    expect(unescapeText('line1\\nline2')).toBe('line1\nline2')
  })
})

describe('parseIcsDate — 非法日期/时间返回 null，不被 Date 静默滚动（V4-Iter-560）', () => {
  it('带时间的日期同样校验月/日/时/分/秒', () => {
    expect(parseIcsDate('20261301T000000', '')).toBeNull()
    expect(parseIcsDate('20260924T250000', '')).toBeNull()
    expect(parseIcsDate('20260924T146000', '')).toBeNull()
    expect(parseIcsDate('20260924T146100', '')).toBeNull()
    expect(parseIcsDate('20260230T100000', '')).toBeNull()
    expect(parseIcsDate('20260230T100000Z', '')).toBeNull()
  })

  it('全天日期按真实月天数校验（平年 2 月 29 拒绝，闰年接受）', () => {
    expect(parseIcsDate('20260229', '')).toBeNull()
    expect(parseIcsDate('20260230', '')).toBeNull()
    expect(parseIcsDate('20240229', '')).not.toBeNull()
    expect(parseIcsDate('20260431', '')).toBeNull()
  })

  it('合法时间仍正常解析', () => {
    expect(parseIcsDate('20260924T235959', '')).not.toBeNull()
    expect(parseIcsDate('20260924T235959Z', '')).not.toBeNull()
  })
})

describe('cleanIcsCandidates — 清单总数不超过 MAX_PATHS（V4-Iter-560）', () => {
  it('已存 8 条时只能再加 2 条，逐次添加无法突破 10 条上限', () => {
    const existing = Array.from({ length: 8 }, (_, i) => `C:\\cal\\old${i}.ics`)
    const cands = Array.from({ length: 5 }, (_, i) => `C:\\cal\\new${i}.ics`)
    expect(cleanIcsCandidates(cands, existing)).toEqual(['C:\\cal\\new0.ics', 'C:\\cal\\new1.ics'])
  })

  it('已满 10 条时不再接受新增', () => {
    const existing = Array.from({ length: 10 }, (_, i) => `C:\\cal\\old${i}.ics`)
    expect(cleanIcsCandidates(['C:\\cal\\x.ics'], existing)).toEqual([])
  })

  it('空清单仍可一次加满 10 条（既有契约）', () => {
    const eleven = Array.from({ length: 11 }, (_, i) => `C:\\cal\\f${i}.ics`)
    expect(cleanIcsCandidates(eleven, [])).toHaveLength(10)
  })
})
