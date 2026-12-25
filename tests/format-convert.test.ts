// @vitest-environment node
// format_convert：CSV 列数不匹配必须报错，不静默丢弃/补空
import { describe, it, expect } from 'vitest'
import { convertFormat } from '../src/main/tools/format-convert'
import { normalizeToolError } from '../src/main/tools/tool-error'

describe('convertFormat — CSV 列数一致性', () => {
  it('表头 2 列、数据行 4 列 → 明确报错，不丢弃多余列', () => {
    expect(() =>
      convertFormat({ from: 'csv', to: 'json', input: 'a,b\n1,2,3,4' })
    ).toThrow(/第 2 行有 4 列，但表头有 2 列/)
  })

  it('数据行列数不足也报错（不补空字符串）', () => {
    expect(() =>
      convertFormat({ from: 'csv', to: 'json', input: 'a,b,c\n1,2' })
    ).toThrow(/第 2 行有 2 列，但表头有 3 列/)
  })

  it('错误经过统一归一化后 code=CSV_COLUMN_COUNT_MISMATCH', () => {
    try {
      convertFormat({ from: 'csv', to: 'json', input: 'a,b\n1,2,3,4' })
      throw new Error('预期抛错')
    } catch (e) {
      expect(JSON.parse(normalizeToolError(e))).toMatchObject({
        ok: false,
        code: 'CSV_COLUMN_COUNT_MISMATCH'
      })
    }
  })

  it('列数一致时正常转换', () => {
    const out = convertFormat({ from: 'csv', to: 'json', input: 'a,b\n1,2' })
    expect(JSON.parse(out.output)).toEqual([{ a: '1', b: '2' }])
  })

  it('csvAsObject=false 时保留二维数组（无表头概念，不校验列数）', () => {
    const out = convertFormat({ from: 'csv', to: 'json', input: 'a,b\n1,2,3,4', csvAsObject: false })
    expect(JSON.parse(out.output)).toEqual([['a', 'b'], ['1', '2', '3', '4']])
  })

  it('CR-only 与 CRLF 行尾按换行解析，不吞掉整表（V4-Iter-587）', () => {
    const cr = convertFormat({ from: 'csv', to: 'json', input: 'a,b\r1,2\r3,4' })
    expect(JSON.parse(cr.output)).toEqual([{ a: '1', b: '2' }, { a: '3', b: '4' }])
    const crlf = convertFormat({ from: 'csv', to: 'json', input: 'a,b\r\n1,2\r\n3,4\r\n' })
    expect(JSON.parse(crlf.output)).toEqual([{ a: '1', b: '2' }, { a: '3', b: '4' }])
  })

  it('表头 __proto__ 不触发原型 setter 丢列（V4-Iter-589）', () => {
    const out = convertFormat({ from: 'csv', to: 'json', input: '__proto__,a\n123,456\n' })
    expect(JSON.parse(out.output)).toEqual([JSON.parse('{"__proto__":"123","a":"456"}')])
    const yaml = convertFormat({ from: 'csv', to: 'yaml', input: '__proto__,a\n123,456\n' })
    expect(yaml.output).toContain('123')
  })
})

describe('convertFormat — 大整数与 YAML schema', () => {
  it('JSON 输入 2^53+1 → 明确拒绝，不静默改成 2^53', () => {
    expect(() =>
      convertFormat({ from: 'json', to: 'yaml', input: '{"n":9007199254740993}' })
    ).toThrow(/超出 JS 安全整数范围/)
  })

  it('归一化后 code=FORMAT_UNSAFE_INTEGER', () => {
    try {
      convertFormat({ from: 'json', to: 'yaml', input: '{"n":9007199254740993}' })
      throw new Error('预期抛错')
    } catch (e) {
      expect(JSON.parse(normalizeToolError(e))).toMatchObject({
        ok: false,
        code: 'FORMAT_UNSAFE_INTEGER'
      })
    }
  })

  it('YAML 输入里的不安全整数也拒绝', () => {
    expect(() =>
      convertFormat({ from: 'yaml', to: 'json', input: 'n: 9007199254740993' })
    ).toThrow(/FORMAT_UNSAFE_INTEGER/)
  })

  it('YAML 块标量里的同款大整数是字符串，不误拒', () => {
    const out = convertFormat({
      from: 'yaml',
      to: 'json',
      input: 'n: |\n  9007199254740993\n'
    })
    expect(JSON.parse(out.output)).toEqual({ n: '9007199254740993\n' })
  })

  it('YAML 数字前缀后跟字母是字符串，不误拒', () => {
    const out = convertFormat({
      from: 'yaml',
      to: 'json',
      input: 'n: 9007199254740993abc'
    })
    expect(JSON.parse(out.output)).toEqual({ n: '9007199254740993abc' })
  })

  it('YAML 不安全整数经过 normalizeToolError 仍保留 code', () => {
    try {
      convertFormat({ from: 'yaml', to: 'json', input: 'n: 9007199254740993' })
      throw new Error('预期抛错')
    } catch (e) {
      expect(JSON.parse(normalizeToolError(e))).toMatchObject({
        ok: false,
        code: 'FORMAT_UNSAFE_INTEGER'
      })
    }
  })

  it('字符串形式的大整数正常转换', () => {
    const out = convertFormat({ from: 'json', to: 'yaml', input: '{"n":"9007199254740993"}' })
    expect(out.output).toContain("'9007199254740993'")
  })

  it('YAML 注释里的大整数不算输入数字', () => {
    const out = convertFormat({ from: 'yaml', to: 'json', input: 'a: 1 # 9007199254740993' })
    expect(JSON.parse(out.output)).toEqual({ a: 1 })
  })

  it('YAML 固定为 JSON_SCHEMA（YAML 1.2 / JSON 风格）', () => {
    const out = convertFormat({
      from: 'yaml',
      to: 'json',
      input: 'a: yes\nb: no\nc: on\nd: off\ne: 0123\nf: 0o123\ng: 0x1f'
    })
    expect(JSON.parse(out.output)).toEqual({ a: 'yes', b: 'no', c: 'on', d: 'off', e: 123, f: 83, g: 31 })
  })
})
