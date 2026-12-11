// @vitest-environment node
// 统一工具错误格式：构造 / 归一化 / 从结果里取 code
import { describe, it, expect } from 'vitest'
import { toolError, toolErrorCode, normalizeToolError } from '../src/main/tools/tool-error'

describe('toolError — 统一结构', () => {
  it('输出 {ok:false,code,error} 的 JSON 字符串', () => {
    expect(JSON.parse(toolError('FORMAT_INVALID', '格式不对'))).toEqual({
      ok: false,
      code: 'FORMAT_INVALID',
      error: '格式不对'
    })
  })
})

describe('normalizeToolError — 历史格式归一化', () => {
  it('已经是统一格式：只补 code，不二次包裹', () => {
    const out = normalizeToolError('{"ok":false,"code":"IMAGE_INVALID","error":"图片无效"}')
    expect(JSON.parse(out)).toEqual({ ok: false, code: 'IMAGE_INVALID', error: '图片无效' })
  })

  it('只有 ok:error 的 JSON：补默认 code', () => {
    const out = normalizeToolError('{"ok":false,"error":"出错了"}')
    expect(JSON.parse(out)).toEqual({ ok: false, code: 'TOOL_EXECUTION_FAILED', error: '出错了' })
  })

  it('[CODE] 前缀 → code 字段', () => {
    const out = normalizeToolError(new Error('[FORMAT_INVALID] 输入不是合法 JSON'))
    expect(JSON.parse(out)).toEqual({ ok: false, code: 'FORMAT_INVALID', error: '输入不是合法 JSON' })
  })

  it('大写冒号前缀 → code 字段（fs.write 快照错误）', () => {
    const out = normalizeToolError(new Error('SNAPSHOT_NOT_FOUND: 快照不存在'))
    expect(JSON.parse(out)).toEqual({ ok: false, code: 'SNAPSHOT_NOT_FOUND', error: '快照不存在' })
  })

  it('纯文本前缀 → 稳定 code（中英文冒号都认）', () => {
    expect(JSON.parse(normalizeToolError(new Error('参数校验失败：缺少 query')))).toMatchObject({
      ok: false,
      code: 'INVALID_ARGUMENTS',
      error: '缺少 query'
    })
    expect(JSON.parse(normalizeToolError(new Error('表达式求值失败: 除数为零')))).toMatchObject({
      ok: false,
      code: 'EXPRESSION_EVAL_FAILED',
      error: '除数为零'
    })
    expect(JSON.parse(normalizeToolError(new Error('prettier 格式化失败: 语法错误')))).toMatchObject({
      ok: false,
      code: 'CODE_FORMAT_FAILED',
      error: '语法错误'
    })
  })

  it('未知错误 → TOOL_EXECUTION_FAILED，保留原文', () => {
    expect(JSON.parse(normalizeToolError(new Error('随便什么错误')))).toEqual({
      ok: false,
      code: 'TOOL_EXECUTION_FAILED',
      error: '随便什么错误'
    })
  })
})

describe('toolErrorCode — 从工具结果取 code', () => {
  it('统一格式取到 code；非统一格式返回 null', () => {
    expect(toolErrorCode('{"ok":false,"code":"BAD_ARGS","error":"x"}')).toBe('BAD_ARGS')
    expect(toolErrorCode('[BAD_ARGS] 参数错误')).toBeNull()
    expect(toolErrorCode('工具执行失败: x')).toBeNull()
  })
})
