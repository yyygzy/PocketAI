// 统一 Agent 工具错误格式：所有回注给模型的工具错误都是
//   {"ok": false, "code": "<STABLE_CODE>", "error": "<human readable>"}
// 目的：消除 [CODE] 前缀 / 纯文本 / 只有 ok:error 的 JSON 三种风格混用，
// 让模型与渲染端都能按同一个 code 字段判断与提示。
import { errMsg } from '../error'

export interface ToolErrorPayload {
  ok: false
  code: string
  error: string
}

/** 构造统一格式的工具错误字符串（作为工具结果 content 回注给模型） */
export function toolError(code: string, message: string): string {
  return JSON.stringify({ ok: false, code, error: message } satisfies ToolErrorPayload)
}

/** 从一段工具结果文本里取统一错误 code；非统一格式返回 null */
export function toolErrorCode(content: string): string | null {
  try {
    const parsed: unknown = JSON.parse(content)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>
      if (obj.ok === false && typeof obj.code === 'string') return obj.code
    }
  } catch {
    // 非 JSON（历史纯文本错误），保持 null
  }
  return null
}

/** [FORMAT_INVALID] xxx / [BAD_ARGS] xxx → code = FORMAT_INVALID / BAD_ARGS */
const BRACKET_CODE_RE = /^\[([A-Za-z][A-Z0-9_]*)\]\s*([\s\S]*)$/

/** SNAPSHOT_NOT_FOUND: xxx → code = SNAPSHOT_NOT_FOUND（fs.write 等历史冒号前缀） */
const COLON_CODE_RE = /^([A-Z][A-Z0-9_]{2,})\s*[:：]\s*([\s\S]*)$/

/** 历史纯文本错误前缀 → 稳定 code（冒号中英文都认） */
const PREFIX_CODES: Array<[RegExp, string]> = [
  [/^参数校验失败[：:]\s*/, 'INVALID_ARGUMENTS'],
  [/^表达式求值失败[：:]\s*/, 'EXPRESSION_EVAL_FAILED'],
  [/^prettier\s*格式化失败[：:]\s*/i, 'CODE_FORMAT_FAILED'],
  [/^工具执行失败[：:]\s*/, 'TOOL_EXECUTION_FAILED']
]

/**
 * 把任意 throw 值 / 历史错误文本归一化成统一格式。
 * 已经是 {ok:false,error} 的 JSON 只补齐 code（缺省 TOOL_EXECUTION_FAILED），不二次包裹。
 */
export function normalizeToolError(error: unknown): string {
  const message = errMsg(error)

  try {
    const parsed: unknown = JSON.parse(message)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>
      if (obj.ok === false && typeof obj.error === 'string') {
        const code = typeof obj.code === 'string' && obj.code ? obj.code : 'TOOL_EXECUTION_FAILED'
        return toolError(code, obj.error)
      }
    }
  } catch {
    // 不是 JSON，继续按文本形态识别
  }

  const bracket = BRACKET_CODE_RE.exec(message)
  if (bracket) {
    const code = bracket[1] ?? 'TOOL_EXECUTION_FAILED'
    const rest = bracket[2]?.trim() || code
    return toolError(code, rest)
  }

  const colon = COLON_CODE_RE.exec(message)
  if (colon) {
    const code = colon[1] ?? 'TOOL_EXECUTION_FAILED'
    const rest = colon[2]?.trim() || code
    return toolError(code, rest)
  }

  for (const [re, code] of PREFIX_CODES) {
    if (re.test(message)) return toolError(code, message.replace(re, '').trim())
  }

  return toolError('TOOL_EXECUTION_FAILED', message)
}
