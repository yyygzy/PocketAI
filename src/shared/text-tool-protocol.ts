// 小模型工具调用文本协议（ReAct 兜底）
//
// 背景：Agent 工具链依赖模型原生 function calling；不支持 tools 的本地小模型
// 会直接报错或忽略工具。本模块提供文本协议兜底：
//  1. isToolsUnsupportedError：识别 provider 的「模型不支持 tools」类报错；
//  2. buildTextProtocolPrompt：把工具清单以文本形式注入 system prompt，
//     约定模型用 ```tool_call 围栏 JSON 声明调用；
//  3. extractTextToolCalls：从模型纯文本回复中抽取工具调用。
// 全部纯函数，引擎侧负责执行与消息回填。
import type { ToolSchema } from './types'

/** 匹配 Ollama / LM Studio / vLLM 等主流端点的「不支持 tools」报错文案 */
export function isToolsUnsupportedError(message: string): boolean {
  return /does not support (?:the )?tools?|tools? (?:are )?not supported|unsupported[^\n]*tools?|not support tool/i.test(
    String(message ?? '')
  )
}

/**
 * 已知原生支持 function calling 的模型族（v78 第 4 批）。
 *
 * 为什么需要：线上模型（DeepSeek/Qwen/GPT…）被网关或代理挡掉 tools 时，报错文案也可能
 * 撞上 `isToolsUnsupportedError` 的正则。自动降级到文本协议对这类模型是**明显更差**的路径
 * （没有原生工具调用、靠围栏 JSON，稳定性与成功率都低）。因此"已知支持"的模型不自动降级，
 * 由用户显式开启该模型的文本协议开关（text-protocol-prefs）来兜底。
 */
const KNOWN_TOOLS_CAPABLE_RE =
  /deepseek|qwen|qwq|gpt-|o1|o3|o4|claude|gemini|kimi|moonshot|glm-|llama-?3|mistral-large|doubao/i

export function isKnownToolsCapableModel(model: string): boolean {
  return KNOWN_TOOLS_CAPABLE_RE.test(String(model ?? '').toLowerCase())
}

export interface TextToolCall {
  name: string
  arguments: Record<string, unknown>
}

export interface ExtractTextToolCallsResult {
  calls: TextToolCall[]
  /** 出现了 ```tool_call 围栏但内容不是合法 JSON——可提示模型纠正后重试 */
  hasBadBlock: boolean
}

const TOOL_CALL_FENCE_RE = /```tool_call[ \t]*\r?\n?([\s\S]*?)```/g

/** 解析围栏内 JSON → TextToolCall；返回 null 表示该块非法 */
function parseCallBlock(raw: string): TextToolCall | null {
  let obj: unknown
  try {
    obj = JSON.parse(raw.trim())
  } catch {
    return null
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return null
  const rec = obj as Record<string, unknown>
  const name = rec.name
  if (typeof name !== 'string' || !name.trim()) return null
  const args = rec.arguments
  return {
    name: name.trim(),
    arguments:
      typeof args === 'object' && args !== null && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {}
  }
}

/**
 * 从模型回复文本中抽取工具调用。
 * - ```tool_call 围栏块（可多个）：JSON 合法且含非空 name 即收录；JSON 非法 → hasBadBlock
 * - 无围栏时宽松兜底：
 *     a) 整段恰是一个含 name+arguments 的 JSON 对象，且 name 命中已知工具 → 视为单次调用
 *     b) （2026-12-09 新增）整段是 arguments 片段（无 name），
 *        且参数键能匹配到某个已知工具的 schema → 猜测工具名后视为单次调用
 *        这兜住 Qwen3-8B 等"原生 function calling 格式不规范"的模型
 *        （它们 finish_reason=stop、原生 tool_calls 为空、content 是裸 arguments JSON）
 */
export function extractTextToolCalls(
  text: string,
  knownToolNames?: ReadonlySet<string>
): ExtractTextToolCallsResult {
  const src = String(text ?? '')
  const calls: TextToolCall[] = []
  let hasBadBlock = false

  const fenced = [...src.matchAll(TOOL_CALL_FENCE_RE)]
  for (const m of fenced) {
    const call = parseCallBlock(m[1] ?? '')
    if (call) calls.push(call)
    else hasBadBlock = true
  }
  if (fenced.length > 0) return { calls, hasBadBlock }

  // 无围栏：整段宽松兜底（防小模型忘写围栏）
  const trimmed = src.trim()
  if (!trimmed) return { calls, hasBadBlock }

  // 先试完整 JSON（带 name + arguments）
  if (trimmed.startsWith('{')) {
    let obj: unknown
    try {
      obj = JSON.parse(trimmed)
    } catch {
      // 不是完整 JSON → 试 arguments 片段兜底
      return tryGuessedCall(trimmed, knownToolNames)
    }
    if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
      return tryGuessedCall(trimmed, knownToolNames)
    }
    const rec = obj as Record<string, unknown>
    if (typeof rec.name === 'string' && rec.name.trim() && 'arguments' in rec) {
      // 有 name → 标准路径
      if (knownToolNames && !knownToolNames.has(rec.name.trim())) {
        return { calls, hasBadBlock }
      }
      const call = parseCallBlock(trimmed)
      if (call) return { calls: [call], hasBadBlock }
    }
    // 无 name 但有 arguments → 尝试猜工具名
    if (!('name' in rec) && 'arguments' in rec && typeof rec.arguments === 'object' && rec.arguments !== null) {
      const guessed = guessToolByArgsKeys(rec.arguments as Record<string, unknown>, knownToolNames)
      if (guessed) {
        return {
          calls: [{ name: guessed, arguments: rec.arguments as Record<string, unknown> }],
          hasBadBlock: false
        }
      }
    }
  }

  // 不是以 { 开头 → 也试一下（模型可能只输出了 "arguments": {...} 片段）
  return tryGuessedCall(trimmed, knownToolNames)
}

/**
 * 尝试把一段裸 JSON/JSON 片段解析为 arguments 并猜工具名。
 * 输入可能是完整对象 { ... } 或裸片段 "arguments": { ... }。
 */
function tryGuessedCall(
  trimmed: string,
  knownToolNames?: ReadonlySet<string>
): ExtractTextToolCallsResult {
  // 尝试把 "arguments": { ... } 这种片段包成完整对象
  let toParse = trimmed
  if (!trimmed.startsWith('{')) {
    // 可能是裸 '"arguments": {...}' 片段
    if (trimmed.includes('"arguments"') || trimmed.includes("'arguments'")) {
      toParse = `{${trimmed.startsWith('"') ? '' : '"arguments": '}${trimmed}}`
    } else {
      return { calls: [], hasBadBlock: false }
    }
  }
  let obj: unknown
  try {
    obj = JSON.parse(toParse)
  } catch {
    return { calls: [], hasBadBlock: false }
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return { calls: [], hasBadBlock: false }
  const rec = obj as Record<string, unknown>
  // 先看有没有 arguments 字段
  const argsObj = typeof rec.arguments === 'object' && rec.arguments !== null ? (rec.arguments as Record<string, unknown>) : rec
  if (typeof rec.name === 'string' && rec.name.trim()) {
    // 有 name 且 arguments 就是对象本身或 rec.arguments
    const call = { name: rec.name.trim(), arguments: argsObj }
    if (knownToolNames && !knownToolNames.has(call.name)) return { calls: [], hasBadBlock: false }
    return { calls: [call], hasBadBlock: false }
  }
  // 无 name → 猜
  const guessed = guessToolByArgsKeys(argsObj, knownToolNames)
  if (guessed) {
    return { calls: [{ name: guessed, arguments: argsObj }], hasBadBlock: false }
  }
  return { calls: [], hasBadBlock: false }
}

/**
 * 根据参数键猜工具名。命中即返回；不命中返回 undefined。
 * 规则按"唯一性"排序——path 几乎只读文件相关，query 几乎只出现在 search，command 只出现在 shell：
 *   path / input → 读文件/图片处理 / read_file / image_process
 *   query → web_search / knowledge_search
 *   command → shell_exec / run_tests
 *   url → web_fetch / mcp_http
 *   name（参数键，不是工具名）→ delegate / load_skill / enable_skill
 */
function guessToolByArgsKeys(
  args: Record<string, unknown>,
  knownToolNames?: ReadonlySet<string>
): string | undefined {
  if (!knownToolNames || knownToolNames.size === 0) return undefined
  const keys = new Set(Object.keys(args))
  if (keys.has('path') || keys.has('input')) {
    const candidates = ['read_file', 'image_process', 'pdf_merge', 'pdf_split']
    return candidates.find((c) => knownToolNames.has(c))
  }
  if (keys.has('query')) {
    const candidates = ['web.search', 'kb_search', 'web_search']
    return candidates.find((c) => knownToolNames.has(c))
  }
  if (keys.has('command')) {
    const candidates = ['shell_exec', 'run_tests']
    return candidates.find((c) => knownToolNames.has(c))
  }
  if (keys.has('url')) {
    const candidates = ['web.fetch', 'mcp_http', 'web_fetch']
    return candidates.find((c) => knownToolNames.has(c))
  }
  return undefined
}

/**
 * 生成注入 system prompt 的文本协议说明（含工具清单）。
 * 与 extractTextToolCalls 的解析规则严格对应。
 */
export function buildTextProtocolPrompt(tools: ToolSchema[]): string {
  const lines: string[] = [
    '',
    '## 工具调用协议（重要）',
    '',
    '你可以调用工具。调用方法是：在回复中输出 ```tool_call 代码围栏，围栏内为 JSON 对象，',
    '格式：{"name": "工具名", "arguments": { 参数对象 }}。一次可输出多个围栏块调用多个工具。',
    '不要在 JSON 外的围栏内写注释。不需要工具时直接用自然语言回答，不要输出 tool_call 围栏。',
    '输出围栏后请立即结束本轮回复，等待系统提供工具结果。',
    '',
    '可用工具清单：'
  ]
  for (const tool of tools) {
    lines.push(`### ${tool.name}`)
    if (tool.description) lines.push(tool.description)
    lines.push(`参数(JSON Schema): ${JSON.stringify(tool.parameters ?? {})}`)
  }
  lines.push('')
  return lines.join('\n')
}
