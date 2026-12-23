// 工具参数执行前校验（v78 第 4 批）
//
// 现状缺口：`tc.function.arguments` 解析失败会被静默当成 `{}`（engine 里做安全策略预览时如此），
// 真正执行时工具只会回一句"xxx 不能为空"——线上模型拿不到"哪个字段不对、应该是什么类型"，
// 只能靠猜再试一次。这里在**执行前**做一次轻量校验，把结构化错误作为工具结果回注给模型，
// 模型据此可以自行修正（是否重试仍由模型决定，重复调用另有 MAX_REPEAT_TOOL_CALLS 兜底）。
//
// 轻量校验而非完整 JSON Schema：JSON 合法性、必填项、顶层类型，以及项目里已实际用到的
// minimum / maximum / minItems / maxItems / enum / items.type。其余约束仍由工具自身做业务校验，宁可漏报，
// 不能把原本能跑通的调用挡在门外。
import type { ToolSchema } from '../../shared/types'
import { toolError } from '../tools/tool-error'

export interface ToolArgsValidation {
  ok: boolean
  /** 不合法时的可回注文案（含"怎么修"的提示） */
  error?: string
}

interface JsonSchemaField {
  type?: string
  enum?: unknown[]
  minimum?: number
  maximum?: number
  minItems?: number
  maxItems?: number
  items?: {
    type?: string
    enum?: unknown[]
    required?: string[]
    properties?: Record<string, JsonSchemaField>
  }
}

interface JsonSchemaLike {
  type?: string
  properties?: Record<string, JsonSchemaField>
  required?: string[]
}

function typeLabel(type: string | undefined): string {
  return type ? type : '值'
}

function valueTypeLabel(value: unknown): string {
  if (value === null) return 'null'
  return Array.isArray(value) ? 'array' : typeof value
}

function enumLabel(values: unknown[]): string {
  return values.map((v) => JSON.stringify(v)).join(' / ')
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'array':
      return Array.isArray(value)
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value)
    default:
      return true // 不认识的类型（enum/oneOf 等）不做限制
  }
}

/** 校验工具参数；schema 缺失时只校验 JSON 形态 */
function validateToolArgumentsRaw(
  schema: ToolSchema | null | undefined,
  argsJson: string
): ToolArgsValidation {
  const raw = String(argsJson ?? '').trim()
  let parsed: unknown = {}
  if (raw) {
    try {
      parsed = JSON.parse(raw)
    } catch {
      return {
        ok: false,
        error: '参数校验失败：arguments 不是合法 JSON。请按工具 schema 输出 JSON 对象后重新调用。'
      }
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      error: '参数校验失败：arguments 必须是 JSON 对象（不能是数组或标量）。请修正后重新调用。'
    }
  }
  const params = schema?.parameters as JsonSchemaLike | undefined
  if (!params) return { ok: true }

  const args = parsed as Record<string, unknown>
  for (const key of params.required ?? []) {
    const v = args[key]
    const t = params.properties?.[key]?.type
    if (v === undefined || v === null) {
      return {
        ok: false,
        error: `参数校验失败：缺少必填参数 ${key}（${typeLabel(t)}）。请按工具 schema 补齐后重新调用。`
      }
    }
    // 必填字符串传了但全是空白：明确说"不能为空"，别让 Agent 误以为自己没传参数
    if (typeof v === 'string' && v.trim() === '') {
      return {
        ok: false,
        error: `参数校验失败：必填参数 ${key}（${typeLabel(t)}）不能为空。请提供有效值后重新调用。`
      }
    }
  }
  for (const [key, def] of Object.entries(params.properties ?? {})) {
    const v = args[key]
    if (v === undefined) continue
    if (!def?.type || matchesType(v, def.type)) {
      // schema 写了 minimum/maximum 就执行前拦住，别等工具自己截断或兜底
      if (typeof v === 'number') {
        if (typeof def?.minimum === 'number' && v < def.minimum) {
          return {
            ok: false,
            error: `参数校验失败：${key} 不能小于 ${def.minimum}，收到 ${v}。请修正后重新调用。`
          }
        }
        if (typeof def?.maximum === 'number' && v > def.maximum) {
          return {
            ok: false,
            error: `参数校验失败：${key} 不能大于 ${def.maximum}，收到 ${v}。请修正后重新调用。`
          }
        }
      }
      // 顶层 enum：项目里的 schema 都是标量/字符串枚举，按 JSON 值直接比较即可
      if (Array.isArray(def?.enum) && !def.enum.includes(v)) {
        return {
          ok: false,
          error: `参数校验失败：${key} 必须是以下值之一：${enumLabel(def.enum)}。请修正后重新调用。`
        }
      }
      if (Array.isArray(v)) {
        if (typeof def?.minItems === 'number' && v.length < def.minItems) {
          return {
            ok: false,
            error: `参数校验失败：${key} 至少需要 ${def.minItems} 项，收到 ${v.length} 项。请补齐后重新调用。`
          }
        }
        if (typeof def?.maxItems === 'number' && v.length > def.maxItems) {
          return {
            ok: false,
            error: `参数校验失败：${key} 最多允许 ${def.maxItems} 项，收到 ${v.length} 项。请精简后重新调用。`
          }
        }
        const itemsDef = def?.items
        if (itemsDef?.type || Array.isArray(itemsDef?.enum) || Array.isArray(itemsDef?.required)) {
          for (let i = 0; i < v.length; i++) {
            const item = v[i]
            if (itemsDef?.type && !matchesType(item, itemsDef.type)) {
              return {
                ok: false,
                error: `参数校验失败：${key}[${i}] 必须是 ${itemsDef.type}，收到 ${valueTypeLabel(item)}。请修正后重新调用。`
              }
            }
            if (Array.isArray(itemsDef?.enum) && !itemsDef!.enum!.includes(item)) {
              return {
                ok: false,
                error: `参数校验失败：${key}[${i}] 必须是以下值之一：${enumLabel(itemsDef!.enum!)}。请修正后重新调用。`
              }
            }
            if (Array.isArray(itemsDef?.required)) {
              if (!item || typeof item !== 'object' || Array.isArray(item)) {
                return {
                  ok: false,
                  error: `参数校验失败：${key}[${i}] 必须是 object，收到 ${valueTypeLabel(item)}。请修正后重新调用。`
                }
              }
              const itemObj = item as Record<string, unknown>
              for (const nestedKey of itemsDef!.required!) {
                const nestedValue = itemObj[nestedKey]
                const nestedBlank = typeof nestedValue === 'string' && nestedValue.trim() === ''
                if (nestedValue === undefined || nestedValue === null || nestedBlank) {
                  return {
                    ok: false,
                    error: `参数校验失败：${key}[${i}] 缺少必填字段 ${nestedKey}。请补齐后重新调用。`
                  }
                }
                const nestedType = itemsDef.properties?.[nestedKey]?.type
                if (nestedType && !matchesType(nestedValue, nestedType)) {
                  return {
                    ok: false,
                    error: `参数校验失败：${key}[${i}].${nestedKey} 必须是 ${nestedType}，收到 ${valueTypeLabel(nestedValue)}。请修正后重新调用。`
                  }
                }
              }
            }
          }
        }
      }
      continue
    }
    return {
      ok: false,
      error: `参数校验失败：${key} 必须是 ${def.type}，收到 ${valueTypeLabel(v)}。请修正后重新调用。`
    }
  }
  return { ok: true }
}

/**
 * 对外入口：把纯文本校验错误包装成统一工具错误格式。
 * 内部逻辑保持原来的纯文本（便于测试与复用），只在边界上做一次结构化。
 */
export function validateToolArguments(
  schema: ToolSchema | null | undefined,
  argsJson: string
): ToolArgsValidation {
  const result = validateToolArgumentsRaw(schema, argsJson)
  if (!result.ok && result.error) {
    const detail = result.error.replace(/^参数校验失败[：:]\s*/, '')
    return { ok: false, error: toolError('INVALID_ARGUMENTS', detail) }
  }
  return result
}
