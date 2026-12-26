// MCP Server 配置导出（Claude Desktop 风格 mcpServers JSON），与 mcp-import 的解析对称。
//
// 安全默认：env/headers 中的敏感值默认替换为 REDACTED——判定同时看键名（authorization/token/…）
// 与值的形态（sk-/ghp_/Bearer/高熵串），因为键名由用户或模板自填，`KEY_1`/`X-Auth` 会躲过键名匹配。
// 便携场景配置文件可能随 U 盘丢失，换机导入后按 x-pocketai-redacted-keys 清单手动补密钥即可。
// 不导出 id/createdAt（旧 enabled 列已在迁移 v58 删除）；runtime 不导出（导入端按 command basename 推断）；
// python 包名走 PocketAI 扩展键 x-pocketai-python-packages（标准客户端忽略未知键）；
// 便携解释器引用走 x-pocketai-interpreter-ref——command 写标准 'python' 让其他客户端可读，
// PocketAI 导入时凭扩展键恢复 portable 绑定，不再把 UI 哨兵 'portable' 导出成 binary。
import type { McpServerRecord } from './types'

/** 脱敏占位值：导入后为非空字符串（结构校验通过）但连接必然失败，强制用户手填 */
export const REDACTED_PLACEHOLDER = 'REDACTED'

/** 敏感键名匹配（大小写不敏感）：authorization / api-key（含 X-API-KEY 等前缀）/ token / secret / password / credential / bearer */
const SENSITIVE_KEY_RE = /authorization|api[_-]?key|token|secret|password|passwd|credential|bearer/i

/**
 * 值侧识别（键名不可信——`KEY_1` / `GH_PAT` / `X-Auth` 都躲过键名匹配）：
 * - 已知厂商 token 形态（sk-/ghp_/xox/AKIA/AIza/ya29./ntn_ 等）；
 * - `Bearer <12+ 非空白>`；
 * - 24+ 位「无空白且同时含大小写与数字」的高熵串（路径/URL/普通配置难以命中）。
 */
const KNOWN_TOKEN_VALUE_RE =
  /^(?:sk-[A-Za-z0-9_\-.]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|xox[baprs]-[A-Za-z0-9\-]{6,}|AKIA[0-9A-Z]{8,}|AIza[0-9A-Za-z_\-.]{10,}|ya29\.[0-9A-Za-z_\-.]{6,}|ntn_[0-9A-Za-z]{8,})$/
const HIGH_ENTROPY_RE = /^[A-Za-z0-9_\-.+/=]{24,}$/
const BEARER_VALUE_RE = /^Bearer\s+\S{12,}$/i

/** 值是否形似凭据（空值/明显配置值返回 false） */
export function looksLikeSecret(value: string): boolean {
  const v = String(value ?? '').trim()
  if (!v) return false
  if (KNOWN_TOKEN_VALUE_RE.test(v)) return true
  if (BEARER_VALUE_RE.test(v)) return true
  if (HIGH_ENTROPY_RE.test(v) && /[A-Z]/.test(v) && /[a-z]/.test(v) && /\d/.test(v)) return true
  return false
}

/** PocketAI 扩展键：python 运行时的 pip 包列表（标准 mcpServers 格式无此字段） */
export const PYTHON_PACKAGES_KEY = 'x-pocketai-python-packages'

/** PocketAI 扩展键：便携解释器引用；仅 'portable' 需要显式写出，custom 是缺省语义 */
export const INTERPRETER_REF_KEY = 'x-pocketai-interpreter-ref'

/** 导出便携 Python Server 时写入 command 的标准值（UI/DB 哨兵 'portable' 不外泄） */
export const PORTABLE_EXPORT_COMMAND = 'python'

export interface McpExportEntry {
  // stdio
  command?: string
  args?: string[]
  env?: Record<string, string>
  // http
  type?: 'http'
  url?: string
  headers?: Record<string, string>
  // 扩展
  [PYTHON_PACKAGES_KEY]?: string[]
  [INTERPRETER_REF_KEY]?: 'portable'
}

export interface McpExportPayload {
  mcpServers: Record<string, McpExportEntry>
}

export interface McpExportResult extends McpExportPayload {
  /** 被脱敏的键值数量（UI 提示导入后需手填） */
  redactedCount: number
  /** 被脱敏的条目，形如 `fs>API_KEY` / `remote>authorization`，供导出文件与 UI 逐项提示 */
  redactedEntries: string[]
}

export interface McpExportOptions {
  /** 是否脱敏敏感值，默认 true */
  redactSecrets?: boolean
}

/** 导出文件里的脱敏清单扩展键（标准客户端忽略未知键，PocketAI 用于提示需补哪些密钥） */
export const REDACTED_KEYS_NOTE = 'x-pocketai-redacted-keys'

/**
 * 键名命中敏感规则或值形似凭据 ⇒ 该键值视为凭据。
 * 导出脱敏与导入清空共用这一判据：两处口径一旦分叉，就会出现「导出没脱、导入没清」的缝。
 */
export function isSecretEntry(key: string, value: string): boolean {
  return SENSITIVE_KEY_RE.test(key) || looksLikeSecret(value)
}

/** 复制一份字符串映射，命中敏感键名或形似凭据的值时替换；返 [新映射, 脱敏键列表] */
function redactRecord(
  rec: Record<string, string>,
  redact: boolean
): [Record<string, string>, string[]] {
  // V4-Iter-609：env/header 键允许任意字符串，普通对象遇 '__proto__' 会静默丢键、脱敏计数虚报
  const out = Object.create(null) as Record<string, string>
  const hit: string[] = []
  for (const [k, v] of Object.entries(rec)) {
    if (redact && isSecretEntry(k, v)) {
      out[k] = REDACTED_PLACEHOLDER
      hit.push(k)
    } else {
      out[k] = v
    }
  }
  return [out, hit]
}

/**
 * 导出记录列表为标准 mcpServers 载荷。
 * 同名记录（理论上不该有）后者覆盖前者；空 env/headers 省略键；
 * 与运行状态/启用状态无关：配置本体一律导出（旧 enabled 列已在迁移 v58 删除）。
 */
export function buildMcpExportPayload(
  records: McpServerRecord[],
  opts: McpExportOptions = {}
): McpExportResult {
  const redact = opts.redactSecrets !== false
  // V4-Iter-609：server name 允许任意非空字符串，用无原型对象承载 '__proto__' 等同名键，避免导出静默丢条目
  const mcpServers = Object.create(null) as Record<string, McpExportEntry>
  const redactedEntries: string[] = []

  for (const r of records) {
    if (r.transport === 'http') {
      const entry: McpExportEntry = { type: 'http', url: r.url ?? '' }
      if (Object.keys(r.headers).length > 0) {
        const [headers, hits] = redactRecord(r.headers, redact)
        entry.headers = headers
        redactedEntries.push(...hits.map((k) => `${r.name}>${k}`))
      }
      mcpServers[r.name] = entry
      continue
    }

    const portable =
      r.transport === 'stdio' && r.runtime === 'python' && r.interpreterRef === 'portable'
    const entry: McpExportEntry = {
      command: portable ? PORTABLE_EXPORT_COMMAND : r.command ?? '',
      args: r.args
    }
    if (portable) entry[INTERPRETER_REF_KEY] = 'portable'
    if (Object.keys(r.env).length > 0) {
      const [env, hits] = redactRecord(r.env, redact)
      entry.env = env
      redactedEntries.push(...hits.map((k) => `${r.name}>${k}`))
    }
    if (r.runtime === 'python' && r.pythonPackages.length > 0) {
      entry[PYTHON_PACKAGES_KEY] = r.pythonPackages
    }
    mcpServers[r.name] = entry
  }

  return { mcpServers, redactedCount: redactedEntries.length, redactedEntries }
}
