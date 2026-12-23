// @vitest-environment node
// 工具参数执行前校验（v78 第 4 批）
//
// 目标：把"缺必填 / 类型不对 / JSON 非法"变成模型看得懂、能自行修正的结构化错误；
// 同时保持宽松——schema 没声明的类型不拦，本来能跑通的调用不能被挡在门外。
import { describe, expect, it } from 'vitest'
import { validateToolArguments } from '../src/main/agent/tool-args-validate'
import type { ToolSchema } from '../src/shared/types'

function schema(partial: {
  properties?: Record<string, Record<string, unknown>>
  required?: string[]
}): ToolSchema {
  return {
    id: 'demo.x',
    name: 'demo_x',
    description: '演示',
    parameters: { type: 'object', ...partial },
    source: 'builtin',
    permission: 'auto'
  }
}

describe('validateToolArguments — JSON 形态', () => {
  it('非法 JSON → 明确报错（不静默当 {} 执行）', () => {
    const r = validateToolArguments(schema({}), '{"location": "北京"')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('不是合法 JSON')
  })

  it('数组/标量 → 报"必须是 JSON 对象"', () => {
    expect(validateToolArguments(schema({}), '["a"]').ok).toBe(false)
    expect(validateToolArguments(schema({}), '"abc"').ok).toBe(false)
  })

  it('数组 items.properties 中嵌套字段类型不对 → 拒绝（避免非字符串被静默当空串删文本）', () => {
    const s = schema({
      properties: {
        edits: {
          type: 'array',
          items: {
            type: 'object',
            required: ['old', 'new'],
            properties: { old: { type: 'string' }, new: { type: 'string' } }
          }
        }
      },
      required: ['edits']
    })
    expect(validateToolArguments(s, '{"edits":[{"old":"foo","new":"bar"}]}').ok).toBe(true)
    const bad = validateToolArguments(s, '{"edits":[{"old":"foo","new":123}]}')
    expect(bad.ok).toBe(false)
    expect(bad.error).toContain('edits[0].new')
  })

  it('空字符串参数按 {} 处理（无必填时通过）', () => {
    expect(validateToolArguments(schema({}), '').ok).toBe(true)
  })
})

describe('validateToolArguments — 必填与类型', () => {
  it('缺必填 → 报字段名与期望类型', () => {
    const s = schema({ properties: { location: { type: 'string' } }, required: ['location'] })
    const r = validateToolArguments(s, '{}')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('location')
    expect(r.error).toContain('string')
  })

  it('必填空字符串 → 明确报"不能为空"而不是"缺少参数"', () => {
    const s = schema({ properties: { query: { type: 'string' } }, required: ['query'] })
    const r = validateToolArguments(s, '{"query":"  "}')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('必填参数 query（string）不能为空')
    expect(r.error).not.toContain('缺少必填参数')
  })

  it('minimum/maximum → 越界数值执行前拦截', () => {
    const s = schema({ properties: { days: { type: 'number', minimum: 1, maximum: 3 } } })
    const low = validateToolArguments(s, '{"days":0}')
    expect(low.ok).toBe(false)
    expect(low.error).toContain('days 不能小于 1')
    const high = validateToolArguments(s, '{"days":4}')
    expect(high.ok).toBe(false)
    expect(high.error).toContain('days 不能大于 3')
    expect(validateToolArguments(s, '{"days":2}').ok).toBe(true)
  })

  it('类型不匹配 → 报实际类型', () => {
    const s = schema({ properties: { days: { type: 'number' } } })
    const r = validateToolArguments(s, '{"days":"3"}')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('days')
    expect(r.error).toContain('number')
    expect(r.error).toContain('string')
  })

  it('合法整数/布尔/数组通过', () => {
    const s = schema({
      properties: { days: { type: 'integer' }, flag: { type: 'boolean' }, items: { type: 'array' } }
    })
    expect(validateToolArguments(s, '{"days":3,"flag":true,"items":[1,2]}').ok).toBe(true)
  })
})

describe('validateToolArguments — schema 子约束', () => {
  it('minItems：空数组在执行前被拦住', () => {
    const s = schema({
      properties: { inputs: { type: 'array', minItems: 1, items: { type: 'string' } } },
      required: ['inputs']
    })
    const r = validateToolArguments(s, '{"inputs":[]}')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('inputs')
    expect(r.error).toContain('至少')
  })

  it('maxItems：超长数组在执行前被拦住', () => {
    const s = schema({ properties: { inputs: { type: 'array', maxItems: 2 } } })
    const r = validateToolArguments(s, '{"inputs":["a","b","c"]}')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('最多')
  })

  it('items.type：数组元素类型不对时定位到下标', () => {
    const s = schema({ properties: { inputs: { type: 'array', items: { type: 'string' } } } })
    const r = validateToolArguments(s, '{"inputs":["a",2]}')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('inputs[1]')
  })

  it('items.required：数组元素缺字段时定位到下标', () => {
    const s = schema({
      properties: {
        todos: {
          type: 'array',
          items: { type: 'object', required: ['content', 'status'] }
        }
      },
      required: ['todos']
    })
    const r = validateToolArguments(
      s,
      '{"todos":[{"content":"a","status":"pending"},{"status":"pending"}]}'
    )
    expect(r.ok).toBe(false)
    expect(r.error).toContain('todos[1]')
    expect(r.error).toContain('content')
  })

  it('items.required：空字符串也视为缺失', () => {
    const s = schema({
      properties: { todos: { type: 'array', items: { type: 'object', required: ['content'] } } }
    })
    const r = validateToolArguments(s, '{"todos":[{"content":"  "}]}')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('content')
  })

  it('enum：非枚举值在执行前被拦住', () => {
    const s = schema({ properties: { mode: { type: 'string', enum: ['fast', 'safe'] } } })
    const r = validateToolArguments(s, '{"mode":"other"}')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('mode')
    expect(r.error).toContain('fast')
  })
})

describe('validateToolArguments — 统一错误格式', () => {
  it('错误是 {ok:false,code:"INVALID_ARGUMENTS",error} 的 JSON 字符串', () => {
    const s = schema({ properties: { location: { type: 'string' } }, required: ['location'] })
    const r = validateToolArguments(s, '{}')
    expect(r.ok).toBe(false)
    const payload = JSON.parse(r.error!)
    expect(payload).toEqual({
      ok: false,
      code: 'INVALID_ARGUMENTS',
      error: expect.stringContaining('缺少必填参数 location')
    })
  })

  it('合法调用不产生 error 字段', () => {
    expect(validateToolArguments(schema({}), '').error).toBeUndefined()
  })
})

describe('validateToolArguments — 宽松边界', () => {
  it('schema 未声明类型 → 不拦（enum/oneOf 等交给工具自身）', () => {
    const s = schema({ properties: { mode: {} } })
    expect(validateToolArguments(s, '{"mode":"deep"}').ok).toBe(true)
  })

  it('可选字段未提供 → 通过', () => {
    const s = schema({ properties: { target: { type: 'string' } } })
    expect(validateToolArguments(s, '{"base":"USD"}').ok).toBe(true)
  })

  it('没有 schema（未知/MCP 未注册）→ 只校验 JSON 形态', () => {
    expect(validateToolArguments(null, '{"anything":1}').ok).toBe(true)
    expect(validateToolArguments(undefined, '{bad').ok).toBe(false)
  })
})
