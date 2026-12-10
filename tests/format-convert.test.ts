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
})
