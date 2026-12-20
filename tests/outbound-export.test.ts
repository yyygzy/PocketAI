import { describe, expect, it } from 'vitest'
import type { OutboundEntryView } from '../src/shared/types'
import { buildOutboundCsv, OUTBOUND_CSV_HEADERS } from '../src/main/export/outbound-export'

const entry = (over: Partial<OutboundEntryView> = {}): OutboundEntryView => ({
  id: 'e1',
  labelKey: 'outbound.cat',
  purposeKey: 'outbound.purpose',
  kind: 'fixed',
  transport: 'safeFetch',
  configSource: 'none',
  endpoints: ['https://a.example'],
  addresses: [{ label: '主地址', value: 'https://a.example' }],
  ...over
})

describe('buildOutboundCsv', () => {
  it('BOM + 固定英文表头 + CRLF，逐条枚举注册表视图', () => {
    const csv = buildOutboundCsv([
      entry(),
      entry({ id: 'e2', kind: 'local-loopback', transport: 'child-process', endpoints: [], addresses: [] })
    ])
    expect(csv.startsWith('\uFEFF')).toBe(true)
    expect(csv).toContain(OUTBOUND_CSV_HEADERS.join(','))
    expect(csv.split('\r\n').length).toBe(4) // 表头 + 2 行 + 末尾空行
    expect(csv).toContain('主地址=https://a.example')
    expect(csv).toMatch(/e2,outbound\.cat,outbound\.purpose,local-loopback,child-process,.*yes,yes\r\n/)
  })

  it('逗号/引号/换行按 RFC 4180 转义；resolveError 不伪装成未配置', () => {
    const csv = buildOutboundCsv([
      entry({
        id: 'e,1',
        labelKey: 'a"b',
        purposeKey: 'line1\nline2',
        addresses: [],
        resolveError: '读取失败: x'
      })
    ])
    expect(csv).toContain('"e,1"')
    expect(csv).toContain('"a""b"')
    expect(csv).toContain('"line1\nline2"')
    expect(csv).toContain('读取失败: x')
    expect(csv).toContain('读取失败: x,no,no\r\n')
  })
})
