// MCP 试运行的参数辅助：
// 1. buildExampleArgs：只认 default / examples[0] / enum[0] 生成示例值，没有就留空，不编造。
// 2. buildToolArgFields：从顶层 inputSchema.properties 提取可渲染为表单的字段（字符串/数字/布尔/枚举），
//    嵌套对象与数组仍交给原始 JSON 文本框，不在本批展开。

export type ToolArgFieldType = 'string' | 'number' | 'boolean' | 'enum'

export interface ToolArgField {
  key: string
  type: ToolArgFieldType
  required: boolean
  title?: string
  description?: string
  enumValues?: Array<string | number | boolean>
}

const MAX_FORM_FIELDS = 12

export function buildExampleArgs(parameters: unknown): Record<string, unknown> {
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) return {}
  const props = (parameters as { properties?: unknown }).properties
  if (!props || typeof props !== 'object' || Array.isArray(props)) return {}

  const out: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(props as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const schema = raw as { default?: unknown; examples?: unknown; enum?: unknown }
    if (schema.default !== undefined) {
      out[key] = schema.default
      continue
    }
    if (Array.isArray(schema.examples) && schema.examples.length > 0) {
      out[key] = schema.examples[0]
      continue
    }
    if (Array.isArray(schema.enum) && schema.enum.length > 0) out[key] = schema.enum[0]
  }
  return out
}

/** 从 JSON Schema 提取顶层可表单化字段；无 properties / 非法输入返回空数组 */
export function buildToolArgFields(parameters: unknown): ToolArgField[] {
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) return []
  const root = parameters as { properties?: unknown; required?: unknown }
  const props = root.properties
  if (!props || typeof props !== 'object' || Array.isArray(props)) return []
  const required = new Set(
    Array.isArray(root.required) ? root.required.filter((k): k is string => typeof k === 'string') : []
  )

  const fields: ToolArgField[] = []
  for (const [key, raw] of Object.entries(props as Record<string, unknown>)) {
    if (fields.length >= MAX_FORM_FIELDS) break
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const schema = raw as {
      type?: unknown
      enum?: unknown
      title?: unknown
      description?: unknown
    }
    const title = typeof schema.title === 'string' && schema.title.trim() ? schema.title.trim() : undefined
    const description =
      typeof schema.description === 'string' && schema.description.trim()
        ? schema.description.trim()
        : undefined
    const base = { key, required: required.has(key), title, description }

    if (Array.isArray(schema.enum)) {
      const enumValues = schema.enum.filter(
        (v): v is string | number | boolean =>
          typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
      )
      if (enumValues.length > 0) {
        fields.push({ ...base, type: 'enum', enumValues })
        continue
      }
    }

    const rawType = Array.isArray(schema.type)
      ? schema.type.find((t) => t !== 'null')
      : schema.type
    if (rawType === 'boolean') {
      fields.push({ ...base, type: 'boolean' })
    } else if (rawType === 'number' || rawType === 'integer') {
      fields.push({ ...base, type: 'number' })
    } else if (rawType === 'string') {
      fields.push({ ...base, type: 'string' })
    }
    // object / array / 未声明类型：保留给原始 JSON 文本框，避免伪造不完整表单
  }
  return fields
}
