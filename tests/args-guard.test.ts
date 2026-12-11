// 统一前置校验闸：只依赖入参、不碰外部状态、不做静默夹取或默认值扩展。
import { describe, it, expect } from 'vitest'
import { requireEnum, requireRange, requireNonEmpty } from '../src/main/tools/args-guard'

describe('requireEnum', () => {
  it('合法枚举原样返回', () => {
    expect(requireEnum('today', ['today', 'all'], 'range')).toBe('today')
  })

  it('未知枚举拒绝，且错误文案带收到值', () => {
    expect(() => requireEnum('tody', ['today', 'all'], 'range'))
      .toThrow('range 必须是 today / all 之一；收到 "tody"')
  })

  it('缺失/空值不静默套默认值', () => {
    expect(() => requireEnum('', ['today', 'all'], 'range')).toThrow('range 必须是')
    expect(() => requireEnum(undefined, ['today', 'all'], 'range')).toThrow('range 必须是')
  })
})

describe('requireRange', () => {
  it('闭区间内原样返回', () => {
    expect(requireRange(50, 1, 100, 'maxResults')).toBe(50)
    expect(requireRange(1, 1, 100, 'maxResults')).toBe(1)
    expect(requireRange(100, 1, 100, 'maxResults')).toBe(100)
  })

  it('越界一律拒绝，不夹取', () => {
    expect(() => requireRange(0, 1, 100, 'maxResults')).toThrow('maxResults 必须在 1-100 之间')
    expect(() => requireRange(101, 1, 100, 'maxResults')).toThrow('maxResults 必须在 1-100 之间')
    expect(() => requireRange(-5, 1, 100, 'maxResults')).toThrow('maxResults 必须在 1-100 之间')
  })

  it('integer 模式拒绝浮点', () => {
    expect(() => requireRange(2.7, 1, 100, 'line', { integer: true })).toThrow('line 必须是整数')
    expect(() => requireRange('abc', 1, 100, 'line', { integer: true })).toThrow('line 必须是数字')
  })

  it('optional + default 仅在真正缺失时套默认值', () => {
    expect(requireRange(undefined, 1, 100000, 'maxChars', { optional: true, default: 8000 })).toBe(8000)
    expect(requireRange('', 1, 100000, 'maxChars', { optional: true, default: 8000 })).toBe(8000)
    expect(() => requireRange(-1, 1, 100000, 'maxChars', { optional: true, default: 8000 }))
      .toThrow('maxChars 必须在 1-100000 之间')
  })
})

describe('requireNonEmpty', () => {
  it('非空字符串 trim 后返回', () => {
    expect(requireNonEmpty('  zip.zip  ', 'input')).toBe('zip.zip')
  })

  it('空值一律拒绝', () => {
    expect(() => requireNonEmpty('', 'input')).toThrow('input 不能为空')
    expect(() => requireNonEmpty(null, 'input')).toThrow('input 不能为空')
    expect(() => requireNonEmpty(undefined, 'input')).toThrow('input 不能为空')
  })
})
