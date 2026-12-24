// MCP 调用记录的预览文本（写库前先把入参/结果压成一行可排障的摘要）
//
// 为什么必须在这里过一道：MCP 工具的入参与返回值都可能带密钥或整段文档正文，
// 而这张表要长期留在库里（none 模式下 app.db 就是明文）。口径同 SEC-14 的文件日志——
// 敏感键名整值替换、单值定长截断，够排障即可，不做「完整存档」。
// 顺序很讲究：**先打码再截断**，反了会把半截密钥留在库里。
//
// 体检-2026-12（U-08 验收标准第 1 条）：原摘要虽打码+截断，非敏感参数/结果正文的
// **实际值前 80/1200 字符仍会入库**（对话正文、文件路径、私人文档都是 PII）。
// 现在入参/结果一律只留「键名 + 类型 + 短哈希」，不存任何原值；哈希用稳定序列化，
// 同一调用可复核、参数一变哈希就变。错误摘要保留打码文本——排障必须看到报错本身。
import { createHash } from 'node:crypto'
import { REDACTED_PLACEHOLDER, SENSITIVE_LOG_KEY_RE } from '../security/log-redact'

/** 单个值在预览里的长度上限（错误摘要等仍需文本的路径沿用） */
export const MCP_CALL_VALUE_CHARS = 80
/** 入参预览总长度上限 */
export const MCP_CALL_ARGS_PREVIEW_CHARS = 500
/** 结果预览总长度上限（结果通常是正文，比入参长，但仍不该存整段） */
export const MCP_CALL_RESULT_PREVIEW_CHARS = 1200
/** 错误信息长度上限 */
export const MCP_CALL_ERROR_CHARS = 300

/**
 * 自由文本层面的密钥打码：键名形态（`api_key: xxx` / `token=xxx`，值可含 `Bearer …`）
 * 与两种最常见的裸密钥形态（`sk-…` / `Bearer …`）。
 * 键名打码只认结构，server 把密钥写进报错正文时就靠这里兜底。
 */
export function redactStrings(text: string): string {
  return text
    .replace(
      /([A-Za-z0-9_.-]*(?:api[_-]?key|token|secret|password|passwd|credential|authorization|access[_-]?key)[A-Za-z0-9_.-]*)\s*[=:]\s*(?:"[^"]*"|'[^']*'|Bearer\s+\S+|[^\s,;]+)/gi,
      `$1=${REDACTED_PLACEHOLDER}`
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, `Bearer ${REDACTED_PLACEHOLDER}`)
    .replace(/\b(?:sk|pk|ghp|xoxb|AIza)[A-Za-z0-9_-]{8,}\b/g, REDACTED_PLACEHOLDER)
}

function clip(s: string, max: number): string {
  const flat = s.replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  // 留一个字符给省略号，保证结果长度严格不超 max
  return `${flat.slice(0, Math.max(0, max - 1))}…`
}

function stringifyValue(v: unknown): string {
  if (typeof v === 'string') return v
  if (v === null || v === undefined) return String(v)
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  try {
    const json = JSON.stringify(v)
    return json ?? String(v)
  } catch {
    return '[unserializable]'
  }
}

/** 打码窗口倍数：只在「保留长度 × 该倍数」内跑正则（错误摘要用） */
const REDACTION_WINDOW_FACTOR = 4

/** 稳定序列化：键排序 + 循环引用占位，保证同值同哈希（用于形状摘要，不落库） */
function stableStringify(v: unknown, seen = new WeakSet<object>()): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? String(v)
  if (seen.has(v)) return '"[circular]"'
  seen.add(v)
  // 只把「当前祖先链」视为循环引用；兄弟节点共享同一子对象不是环（否则摘要哈希失真）
  try {
    if (Array.isArray(v)) return `[${v.map((x) => stableStringify(x, seen)).join(',')}]`
    const obj = v as Record<string, unknown>
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k], seen)}`)
      .join(',')}}`
  } finally {
    seen.delete(v)
  }
}

/** 值摘要哈希（12 位）：足以对账「同参数/不同参数」，不反推原值 */
function valueDigest(v: unknown): string {
  return createHash('sha256').update(stableStringify(v)).digest('hex').slice(0, 12)
}

/** 类型名（形状摘要用），敏感键不进哈希正文 */
function valueType(v: unknown): string {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (typeof v === 'object') return 'object'
  return typeof v
}

/**
 * 入参摘要（体检-2026-12）：只记「键名:类型#12位哈希」+ 总哈希，不存任何值本体。
 * 敏感键名整值替换为 [redacted] 且不附哈希（低熵秘密的哈希可被字典反推）。
 * 非对象入参记 `scalar:<type>#hash`。空对象/无入参返回 null（不存空串占位）。
 */
export function summarizeMcpArgs(args: unknown): string | null {
  if (args === null || args === undefined) return null
  const shape =
    typeof args !== 'object'
      ? `scalar:${valueType(args)}#${valueDigest(args)}`
      : Object.entries(args as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) =>
            SENSITIVE_LOG_KEY_RE.test(k)
              ? `${k}=${REDACTED_PLACEHOLDER}`
              : `${k}:${valueType(v)}#${valueDigest(v)}`
          )
          .join(', ')
  if (shape === '') return null
  const out = `args#${valueDigest(args)} ${shape}`
  return clip(out, MCP_CALL_ARGS_PREVIEW_CHARS)
}

/**
 * 结果摘要（体检-2026-12）：MCP 结果正文常是整段文档/PII，一律只留块类型 + 12 位哈希。
 * content 数组记 `content[n]:text#hash,...`；其它形状记 `type#hash`。空结果返回 null。
 */
export function summarizeMcpResult(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null
  const content = (raw as { content?: unknown }).content
  const shape = Array.isArray(content)
    ? content
        .map((b, i) => {
          const type = b && typeof b === 'object' ? String((b as { type?: unknown }).type ?? 'block') : valueType(b)
          return `${i}:${type}#${valueDigest(b)}`
        })
        .join(', ')
    : `${valueType(raw)}#${valueDigest(raw)}`
  const out = `result#${valueDigest(raw)} ${shape}`
  return out.trim() === '' ? null : clip(out, MCP_CALL_RESULT_PREVIEW_CHARS)
}

/** 错误摘要（含 Error 与非 Error 抛出物） */
export function summarizeMcpError(e: unknown): string | null {
  if (e === null || e === undefined) return null
  const text = e instanceof Error ? `${e.name}: ${e.message}` : stringifyValue(e)
  const redacted = clip(redactStrings(text.slice(0, MCP_CALL_ERROR_CHARS * REDACTION_WINDOW_FACTOR)), MCP_CALL_ERROR_CHARS)
  return redacted === '' ? null : redacted
}
