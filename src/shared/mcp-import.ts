// Claude Desktop 风格 mcpServers JSON → PocketAI MCP Server 草稿 的纯解析（无依赖，直接 vitest）。
// 支持形态：
//   stdio: { "command": "npx", "args": [...], "env": {...} }
//   http:  { "url": "https://..." }
//          { "type": "http"|"sse", "url": "...", "headers": {...} }（sse 按 http 处理并告警）
// 单条失败不阻断其他条目；落库仍由 IPC 层 mcpServerSaveSchema 兜底校验。
import type { McpRuntime } from './types'
import {
  INTERPRETER_REF_KEY,
  PYTHON_PACKAGES_KEY,
  PORTABLE_EXPORT_COMMAND,
  isSecretEntry,
  REDACTED_PLACEHOLDER
} from './mcp-export'

export interface McpImportDraft {
  name: string
  transport: 'stdio' | 'http'
  runtime: McpRuntime
  command: string | null
  args: string[]
  env: Record<string, string>
  url: string | null
  headers: Record<string, string>
  pythonPackages: string[]
  /** v91 便携 MCP：解释器引用方式（仅 stdio+python 有意义；缺省 custom）。模板/JSON 导入均可携带 */
  interpreterRef?: 'portable' | 'custom'
}

export interface McpImportItem {
  /** 源 JSON mcpServers 对象中的 key */
  key: string
  draft?: McpImportDraft
  error?: string
  /** 非阻断告警（如 sse 按 http 处理、字段被忽略） */
  warning?: string
}

export interface McpImportResult {
  items: McpImportItem[]
  /** 顶层结构非法（非 JSON / 缺 mcpServers 对象）时的整体错误 */
  error?: string
}

/**
 * 按 command basename 推断运行时：
 * node/npx/bun/bunx → node；python/python3/uv/uvx → python；其余 → binary。
 * Windows 下常带 .cmd/.exe 扩展名，先剥掉再匹配。
 */
export function inferMcpRuntime(command: string): McpRuntime {
  const base = command.replace(/\\/g, '/').split('/').pop() ?? command
  const stem = base.replace(/\.(cmd|exe|bat)$/i, '').toLowerCase()
  if (stem === 'node' || stem === 'npx' || stem === 'bun' || stem === 'bunx') return 'node'
  if (stem === 'python' || stem === 'python3' || stem === 'uv' || stem === 'uvx') return 'python'
  return 'binary'
}

/** 任意 JSON 值 → Record<string,string>（值 String 化；非对象返回 null 由调用方报错） */
function coerceStringRecord(raw: unknown): Record<string, string> | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
}

function parseEntry(key: string, raw: unknown): McpImportItem {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { key, error: '条目必须是 JSON 对象' }
  }
  const obj = raw as Record<string, unknown>
  const type = typeof obj.type === 'string' ? obj.type.toLowerCase() : ''
  const url = typeof obj.url === 'string' ? obj.url.trim() : ''
  const rawCommand = typeof obj.command === 'string' ? obj.command.trim() : ''
  // 兼容修复前导出的配置文件：UI/DB 哨兵 'portable' 曾被原样写出。
  // 它是 PocketAI 自有哨兵，不是可执行文件名，导入时还原为标准 python + portable 绑定。
  const legacyPortableSentinel = rawCommand === 'portable'
  const command = legacyPortableSentinel ? PORTABLE_EXPORT_COMMAND : rawCommand

  // type 显式声明 http/sse 优先；type 显式声明 stdio 时即使夹带 url 也不能改判 http；
  // 其余情况有 command 走 stdio，仅有 url 走 http（含未知 type 的兼容告警）
  const isHttp = type === 'http' || type === 'sse' || (type !== 'stdio' && !command && !!url)

  if (isHttp) {
    if (!url) return { key, error: 'http 条目缺少 url' }
    let u: URL
    try {
      u = new URL(url)
    } catch {
      return { key, error: `url 不合法: ${url}` }
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return { key, error: 'url 仅支持 http(s) 协议' }
    }
    let headers: Record<string, string> = {}
    if (obj.headers !== undefined) {
      const h = coerceStringRecord(obj.headers)
      if (!h) return { key, error: 'headers 必须是 JSON 对象' }
      headers = h
    }
    const warning =
      type === 'sse'
        ? 'sse 类型按 http（Streamable HTTP）处理'
        : type && type !== 'http'
          ? `未识别的 type "${obj.type as string}"，按 http 处理`
          : undefined
    return {
      key,
      warning,
      draft: {
        name: key,
        transport: 'http',
        runtime: 'binary',
        command: null,
        args: [],
        env: {},
        url,
        headers,
        pythonPackages: []
      }
    }
  }

  // stdio
  if (!command) return { key, error: '缺少 command 或 url' }
  let args: string[] = []
  if (obj.args !== undefined) {
    if (!Array.isArray(obj.args)) return { key, error: 'args 必须是 JSON 数组' }
    args = obj.args.map(String)
  }
  let env: Record<string, string> = {}
  if (obj.env !== undefined) {
    const e = coerceStringRecord(obj.env)
    if (!e) return { key, error: 'env 必须是 JSON 对象' }
    env = e
  }
  // PocketAI 扩展键：python 运行时 pip 包列表（自身导出 round-trip；标准客户端忽略此键）
  let pythonPackages: string[] = []
  let warning: string | undefined
  const rawPkgs = obj[PYTHON_PACKAGES_KEY]
  if (rawPkgs !== undefined) {
    if (Array.isArray(rawPkgs)) {
      pythonPackages = rawPkgs.map(String)
    } else {
      warning = `${PYTHON_PACKAGES_KEY} 必须是数组，已忽略`
    }
  }

  // PocketAI 扩展键：便携解释器引用。runtime 仍按 command 推断，扩展键只决定解释器绑定。
  const runtime = inferMcpRuntime(command)
  let interpreterRef: 'portable' | 'custom' | undefined
  const rawRef = obj[INTERPRETER_REF_KEY]
  if (rawRef === 'portable' || rawRef === 'custom') {
    interpreterRef = rawRef
  } else if (rawRef !== undefined) {
    warning = `${INTERPRETER_REF_KEY} 只接受 portable/custom，已忽略`
  }
  if (legacyPortableSentinel) {
    interpreterRef = 'portable'
    warning ??= '旧版 command "portable" 已按便携解释器导入'
  }
  if (interpreterRef && runtime !== 'python') {
    warning = `${INTERPRETER_REF_KEY} 仅对 python 运行时生效，已忽略`
    interpreterRef = undefined
  }

  return {
    key,
    warning,
    draft: {
      name: key,
      transport: 'stdio',
      runtime,
      command,
      args,
      env,
      url: null,
      headers: {},
      pythonPackages,
      interpreterRef
    }
  }
}

export function parseMcpServersJson(text: string): McpImportResult {
  let root: unknown
  try {
    root = JSON.parse(text)
  } catch (e) {
    return { items: [], error: `JSON 解析失败：${(e as Error).message}` }
  }
  if (typeof root !== 'object' || root === null || Array.isArray(root)) {
    return { items: [], error: '顶层必须是 JSON 对象' }
  }
  // 兼容两种形态：{ "mcpServers": {...} }（Claude Desktop 标准）或直接 { "<name>": {...} }
  const container =
    'mcpServers' in root ? (root as Record<string, unknown>).mcpServers : root
  if (typeof container !== 'object' || container === null || Array.isArray(container)) {
    return { items: [], error: '缺少 mcpServers 对象' }
  }
  const items = Object.entries(container as Record<string, unknown>).map(([key, v]) =>
    parseEntry(key, v)
  )
  if (items.length === 0) return { items, error: 'mcpServers 为空' }
  return { items }
}

/** 清空凭据后的结果；clearedKeys 形如 `serverName>API_KEY`，供界面逐项提示需重填 */
export interface McpSecretStrip {
  env: Record<string, string>
  headers: Record<string, string>
  clearedKeys: string[]
}

/**
 * 导入侧「密钥一律清空」：命中敏感键名、值形似凭据、或值就是导出占位 REDACTED 的，
 * 一律置空字符串而不是删除键——保留键名才能让界面点名「这个键需要重填」。
 * 非凭据配置（PATH、NODE_ENV、X-Trace 等）原样保留。
 */
export function stripMcpSecrets(
  label: string,
  env: Record<string, string>,
  headers: Record<string, string>
): McpSecretStrip {
  const clearedKeys: string[] = []
  const walk = (rec: Record<string, string>): Record<string, string> => {
    // V4-Iter-611：导入 JSON 可含自有 '__proto__' 键，普通对象会静默丢键、clearedKeys 与实际不符
    const out = Object.create(null) as Record<string, string>
    for (const [k, v] of Object.entries(rec)) {
      if (isSecretEntry(k, v) || String(v) === REDACTED_PLACEHOLDER) {
        out[k] = ''
        clearedKeys.push(`${label}>${k}`)
      } else {
        out[k] = v
      }
    }
    return out
  }
  return { env: walk(env), headers: walk(headers), clearedKeys }
}

/**
 * 同名不覆盖：已被占用的名字加 ` (2)`、` (3)` 后缀并存。
 * 不静默改第一条记录，也不让第二条落库失败——两者都违反「并存」。
 */
export function uniqueMcpServerName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base
  let n = 2
  while (taken.has(`${base} (${n})`)) n++
  return `${base} (${n})`
}
