// 评测卷子模板生成：过滤停用/无分块文档、截断上限、产物能过卷子校验、文件名
import { describe, it, expect } from 'vitest'
import {
  buildKbEvalTemplate,
  kbEvalTemplateFileName,
  stringifyKbEvalTemplate,
  KB_EVAL_TEMPLATE_MAX_CASES
} from '../src/shared/kb-eval-template'
import { parseKbEvalSet } from '../src/shared/kb-eval'

const docs = [
  { id: 'd1', title: '退款政策', enabled: true, chunkCount: 3 },
  { id: 'd2', title: '已停用文档', enabled: false, chunkCount: 5 },
  { id: 'd3', title: '还没索引', enabled: true, chunkCount: 0 },
  { id: 'd4', title: '发货说明', enabled: true, chunkCount: 2 }
]

describe('评测卷子模板', () => {
  it('只抽已启用且有分块的文档，docId 对得上、id 连续不重复', () => {
    const set = buildKbEvalTemplate('kbE', '评测卷草稿', docs)
    expect(set.version).toBe(1)
    expect(set.kbId).toBe('kbE')
    expect(set.name).toBe('评测卷草稿')
    expect(set.cases.map((c) => c.id)).toEqual(['c01', 'c02'])
    expect(set.cases.map((c) => c.expected)).toEqual([[{ docId: 'd1' }], [{ docId: 'd4' }]])
    expect(set.cases[0]!.query).toContain('退款政策')
    expect(set.cases[1]!.note).toContain('发货说明')
  })

  it('序列化后能被 parseKbEvalSet 原样读回（导入即可用）', () => {
    const set = buildKbEvalTemplate('kbE', '评测卷草稿', docs)
    const parsed = parseKbEvalSet(stringifyKbEvalTemplate(set))
    expect(parsed).toEqual(set)
  })

  it('文档多于上限时截断到上限', () => {
    const many = Array.from({ length: KB_EVAL_TEMPLATE_MAX_CASES + 5 }, (_, i) => ({
      id: `d${i}`,
      title: `文档${i}`,
      enabled: true,
      chunkCount: 1
    }))
    expect(buildKbEvalTemplate('kbE', '草稿', many).cases).toHaveLength(KB_EVAL_TEMPLATE_MAX_CASES)
  })

  it('没有可用文档时抛中文错误（不生成一份永远满分的空卷子）', () => {
    expect(() => buildKbEvalTemplate('kbE', '草稿', docs.slice(1, 3))).toThrow(/没有可用文档/)
  })

  it('文件名：kb-eval-template-<kbId>-<时间戳>.json，非法字符被替换', () => {
    const d = new Date(2026, 11, 18, 9, 5, 7)
    expect(kbEvalTemplateFileName('kbE', d)).toBe('kb-eval-template-kbE-20261218-090507.json')
    expect(kbEvalTemplateFileName('a/b c', d)).toBe('kb-eval-template-a_b_c-20261218-090507.json')
  })
})
