// MCP Server 数据访问
//
// env / headers 是凭据载体（stdio 环境变量、http Authorization 头），整列字段级加密落盘；
// 出 IPC 一律掩码（见 handlers/mcp.ts），保存时按占位符回填原值，因此「只改命令不改密钥」
// 的保存不会把掩码写成真实值。密钥轮换由 credential-rotation 走 exportAllSecrets/restoreAllSecrets。
import { randomUUID } from 'node:crypto'
import { dbService } from '../database'
import { mustGet } from '../must-get'
import { encryptSecretMap, decryptSecretMap, isCipherText, hasUndecryptableCipher } from '../../crypto/field-encrypt'
import { noneModeSecretBlock } from '../../crypto/none-mode-gate'
import { restoreMaskedMap } from '../../../shared/secret-mask'
import { resolveSharedPath, resolveSharedPathList, serializeSharedPath, serializeSharedPathList } from '../../portable-paths'
import { createLogger } from '../../logger'
import { errMsg } from '../../error'
import type { McpServerRecord, McpTransport, McpRuntime } from '../../../shared/types'

const log = createLogger('crypto')

interface McpServerRow {
  id: string
  name: string
  transport: McpTransport
  runtime: McpRuntime
  command: string | null
  args: string | null // JSON 数组字符串
  env: string | null // JSON 对象字符串
  url: string | null
  created_at: number
  python_packages?: string | null // JSON 字符串数组（v16 起；旧库可能无此列）
  headers?: string | null // JSON 对象字符串（v41 起；旧库可能无此列）
  trust_read_only?: number | null // 0/1（v44 起；旧库按未信任处理）
  auto_connect?: number | null // 0/1（v77 起；旧库按不自动连接处理）
  catalog_id?: string | null // 连接器目录 id（v77 起）
  auth_mode?: string | null // none|headers|oauth（v78 起；旧库按 headers/none 处理）
  allowed_dirs?: string | null // JSON 字符串数组（v89 起；U-01 每 server 文件策略，默认 []）
  allowed_hosts?: string | null // JSON 字符串数组（v89 起；U-01 每 server 域名策略，默认 []）
  network_mode?: string | null // deny|allow（v89 起；U-01 stdio 出网档位，默认 deny）
  interpreter_ref?: string | null // portable|custom（v91 起；旧库按 custom 处理）
}

/** v89：字符串数组列的兜底解析——库内容被外部篡改/损坏时按「未配置」处理（默认拒绝语义不受影响） */
function parseStringList(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .map((x) => String(x).trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

function rowToRecord(row: McpServerRow): McpServerRecord {
  let args: string[] = []
  let env: Record<string, string> = {}
  let headers: Record<string, string> = {}
  let pythonPackages: string[] = []
  try {
    if (row.args) args = JSON.parse(row.args)
  } catch {
    args = []
  }
  // env/headers 为字段级密文（v1:…）；decryptSecretMap 兼容历史明文 JSON 与损坏值（→ {}）
  env = decryptSecretMap(row.env)
  headers = decryptSecretMap(row.headers)
  try {
    if (row.python_packages) {
      const parsed: unknown = JSON.parse(row.python_packages)
      // 库内容可能被外部工具篡改为非数组 JSON：必须兜底，否则渲染端 .join 会崩
      pythonPackages = Array.isArray(parsed) ? parsed.map((x) => String(x)) : []
    }
  } catch {
    pythonPackages = []
  }
  // pythonPackages 仅在 stdio + python 运行时下有意义，其余恒为 []
  const runtime = row.runtime ?? 'binary'
  if (row.transport !== 'stdio' || runtime !== 'python') pythonPackages = []
  // v91 便携 MCP：interpreterRef 仅 stdio+python 有意义；旧库无此列/值非法一律回退 custom（旧行为）
  const interpreterRef =
    row.transport === 'stdio' && runtime === 'python' && row.interpreter_ref === 'portable'
      ? 'portable'
      : 'custom'
  // headers 仅在 http 传输下有意义，stdio 恒为 {}
  if (row.transport !== 'http') headers = {}
  // v89：文件/网络策略。列表解析兜底为空数组（默认拒绝），档位只认 deny/allow
  const allowedDirs = parseStringList(row.allowed_dirs)
  const allowedHosts = parseStringList(row.allowed_hosts)
  const networkMode = row.network_mode === 'allow' ? 'allow' : 'deny'
  return {
    id: row.id,
    name: row.name,
    transport: row.transport,
    runtime,
    command: resolveSharedPath(row.command) ?? null,
    args: resolveSharedPathList(args),
    env,
    url: row.url,
    headers,
    createdAt: row.created_at,
    // v44 前的旧库无此列 → 一律按「不信任」处理（SEC-5 的默认必须偏保守）
    trustReadOnly: row.trust_read_only === 1,
    // v77 前的旧库无此列 → 不自动连接（默认不把历史记录静默拉起）
    autoConnect: row.auto_connect === 1,
    catalogId: row.catalog_id ?? null,
    // v78 前的旧库无此列：http 沿用静态 Headers 的旧行为，stdio 没有鉴权概念
    authMode:
      row.auth_mode === 'none' || row.auth_mode === 'headers' || row.auth_mode === 'oauth'
        ? row.auth_mode
        : row.transport === 'http'
          ? 'headers'
          : 'none',
    pythonPackages,
    // U-01 v89：默认空 + deny；allowedDirs 仅 stdio 有意义（http 没有 cwd），恒归一化为 []
    allowedDirs: row.transport === 'stdio' ? allowedDirs : [],
    allowedHosts,
    networkMode,
    // v91 便携 MCP
    interpreterRef
  }
}

/** 保存前归一化：pythonPackages 仅 stdio+python 保留，元素强制为去空白字符串并丢弃空行；
 *  headers 仅 http 保留，key/value 去空白并丢弃空 key */
function normalizeInput(
  input: Partial<McpServerRecord> & { name: string },
  existing: McpServerRecord | null
): {
  transport: McpTransport
  runtime: McpRuntime
  pythonPackages: string[]
  headers: Record<string, string>
  authMode: 'none' | 'headers' | 'oauth'
  allowedDirs: string[]
  allowedHosts: string[]
  networkMode: 'deny' | 'allow'
  interpreterRef: 'portable' | 'custom'
} {
  const transport = input.transport ?? existing?.transport ?? 'stdio'
  const runtime = input.runtime ?? existing?.runtime ?? 'binary'
  const rawPkgs = input.pythonPackages ?? existing?.pythonPackages ?? []
  const pythonPackages =
    transport === 'stdio' && runtime === 'python'
      ? rawPkgs.map((p) => String(p).trim()).filter(Boolean)
      : []
  const rawHeaders = input.headers ?? existing?.headers ?? {}
  const headers =
    transport === 'http'
      ? Object.fromEntries(
          Object.entries(rawHeaders)
            .map(([k, v]) => [k.trim(), String(v)] as const)
            .filter(([k]) => k.length > 0)
        )
      : {}
  // stdio 没有 HTTP 鉴权；http 缺省沿用旧行为（静态 Headers）
  const authMode =
    transport === 'http'
      ? input.authMode ?? existing?.authMode ?? 'headers'
      : 'none'
  // U-01 v89：allowedDirs 仅 stdio 有意义；allowedHosts 双传输保留；networkMode 只认 deny/allow
  const rawDirs = input.allowedDirs ?? existing?.allowedDirs ?? []
  const allowedDirs =
    transport === 'stdio'
      ? rawDirs.map((d) => String(d).trim()).filter(Boolean)
      : []
  const rawHosts = input.allowedHosts ?? existing?.allowedHosts ?? []
  const allowedHosts = rawHosts.map((h) => String(h).trim()).filter(Boolean)
  const networkMode = (input.networkMode ?? existing?.networkMode) === 'allow' ? 'allow' : 'deny'
  // v91 便携 MCP：仅 stdio+python 保留用户选择；其余恒为 custom（portable 只对 python 解释器有定义）
  // V4-Iter-609：partial 保存省略 interpreterRef 时必须沿用旧值，否则改个名字就把便携绑定重置成 custom
  const interpreterRef =
    transport === 'stdio' &&
    runtime === 'python' &&
    (input.interpreterRef ?? existing?.interpreterRef) === 'portable'
      ? 'portable'
      : 'custom'
  return { transport, runtime, pythonPackages, headers, authMode, allowedDirs, allowedHosts, networkMode, interpreterRef }
}

export const mcpServerRepo = {
  list(): McpServerRecord[] {
    const rows = dbService
      .getHandle()
      .prepare('SELECT * FROM mcp_servers ORDER BY created_at ASC')
      .all() as McpServerRow[]
    return rows.map(rowToRecord)
  },

  get(id: string): McpServerRecord | null {
    const row = dbService
      .getHandle()
      .prepare('SELECT * FROM mcp_servers WHERE id=?')
      .get(id) as McpServerRow | undefined
    return row ? rowToRecord(row) : null
  },

  save(input: Partial<McpServerRecord> & { name: string }): McpServerRecord {
    const db = dbService.getHandle()
    const existing = input.id ? this.get(input.id) : null
    const id = input.id || randomUUID()
    // 渲染层提交的是掩码视图：占位值回填原值，未提交则沿用原值（新增记录无原值 → 丢弃占位）
    const env =
      input.env !== undefined ? restoreMaskedMap(input.env, existing?.env) : (existing?.env ?? {})
    const headers =
      input.headers !== undefined
        ? restoreMaskedMap(input.headers, existing?.headers)
        : undefined
    const {
      transport,
      runtime,
      pythonPackages,
      headers: normalizedHeaders,
      authMode,
      allowedDirs,
      allowedHosts,
      networkMode,
      interpreterRef
    } = normalizeInput({ ...input, env, headers }, existing)
    // B2：明文模式下新密钥一律拒绝（掩码回填/改键名/删键都不触发），错误经 safeHandle 回 UI
    const block = noneModeSecretBlock([
      { field: 'env', next: env, existing: existing?.env },
      { field: 'headers', next: normalizedHeaders, existing: existing?.headers }
    ])
    if (block) throw new Error(block)
    const envCipher = encryptSecretMap(env)
    const headersCipher = encryptSecretMap(normalizedHeaders)
    const trustReadOnly =
      input.trustReadOnly !== undefined ? (input.trustReadOnly ? 1 : 0) : existing?.trustReadOnly ? 1 : 0
    // 自动连接/目录 id：未提交则沿用已有值；新记录缺省不自动连接
    const autoConnect =
      input.autoConnect !== undefined ? (input.autoConnect ? 1 : 0) : existing?.autoConnect ? 1 : 0
    const catalogId =
      input.catalogId !== undefined
        ? (input.catalogId || null)
        : (existing?.catalogId ?? null)

    if (existing) {
      db.prepare(
        `UPDATE mcp_servers SET
           name=?, transport=?, runtime=?, command=?, args=?, env=?, url=?, python_packages=?, headers=?, trust_read_only=?, auto_connect=?, catalog_id=?, auth_mode=?, allowed_dirs=?, allowed_hosts=?, network_mode=?, interpreter_ref=?
         WHERE id=?`
      ).run(
        input.name ?? existing.name,
        transport,
        runtime,
        serializeSharedPath(input.command ?? existing.command ?? null),
        JSON.stringify(serializeSharedPathList(input.args ?? existing.args ?? [])),
        envCipher,
        input.url ?? existing.url,
        JSON.stringify(pythonPackages),
        headersCipher,
        trustReadOnly,
        autoConnect,
        catalogId,
        authMode,
        JSON.stringify(allowedDirs),
        JSON.stringify(allowedHosts),
        networkMode,
        interpreterRef,
        id
      )
    } else {
      const now = Date.now()
      db.prepare(
        `INSERT INTO mcp_servers
           (id, name, transport, runtime, command, args, env, url, created_at, python_packages, headers, trust_read_only, auto_connect, catalog_id, auth_mode, allowed_dirs, allowed_hosts, network_mode, interpreter_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        input.name,
        transport,
        runtime,
        serializeSharedPath(input.command ?? null),
        JSON.stringify(serializeSharedPathList(input.args ?? [])),
        envCipher,
        input.url ?? null,
        now,
        JSON.stringify(pythonPackages),
        headersCipher,
        trustReadOnly,
        autoConnect,
        catalogId,
        authMode,
        JSON.stringify(allowedDirs),
        JSON.stringify(allowedHosts),
        networkMode,
        interpreterRef
      )
    }
    return mustGet(() => this.get(id), 'MCP Server')
  },

  delete(id: string): void {
    dbService.getHandle().prepare('DELETE FROM mcp_servers WHERE id=?').run(id)
  },

  /** 显式启用/停用开机自动连接（不触碰其他配置；记录不存在时无操作） */
  setAutoConnect(id: string, enabled: boolean): void {
    dbService
      .getHandle()
      .prepare('UPDATE mcp_servers SET auto_connect=? WHERE id=?')
      .run(enabled ? 1 : 0, id)
  },

  /**
   * 历史明文 env/headers（JSON 明文、非 v1: 密文）→ 当前字段密钥密文的一次性升级（幂等）。
   * 必须在字段密钥可用时调用（DB 打开且解锁完成后，见 index.ts 阶段 3）。
   * 只动非密文列：已加密的行绝不经解密失败路径被回写空值（那才是真的丢数据）。
   */
  migratePlaintextSecrets(): void {
    const db = dbService.getHandle()
    const rows = db.prepare('SELECT id, env, headers FROM mcp_servers').all() as Pick<
      McpServerRow,
      'id' | 'env' | 'headers'
    >[]
    const stmtEnv = db.prepare('UPDATE mcp_servers SET env=? WHERE id=?')
    const stmtHeaders = db.prepare('UPDATE mcp_servers SET headers=? WHERE id=?')
    let upgraded = 0
    for (const row of rows) {
      if (row.env && !isCipherText(row.env)) {
        stmtEnv.run(encryptSecretMap(decryptSecretMap(row.env)), row.id)
        upgraded++
      }
      if (row.headers && !isCipherText(row.headers)) {
        stmtHeaders.run(encryptSecretMap(decryptSecretMap(row.headers)), row.id)
        upgraded++
      }
    }
    if (upgraded > 0) log.info(`MCP Server env/headers 已升级为字段加密: ${upgraded} 列`)
  },

  /** 轮换前（旧字段密钥仍可用）：导出全部 env/headers 明文快照，仅进程内存；解不开的行单列进 undecryptable（§375，同 provider） */
  exportAllSecrets(): {
    snapshot: Record<string, { env: Record<string, string>; headers: Record<string, string> }>
    undecryptable: string[]
  } {
    const snapshot = Object.create(null) as Record<string, { env: Record<string, string>; headers: Record<string, string> }>
    const undecryptable: string[] = []
    const rows = dbService
      .getHandle()
      .prepare('SELECT id, env, headers FROM mcp_servers')
      .all() as { id: string; env: string | null; headers: string | null }[]
    for (const row of rows) {
      const env = decryptSecretMap(row.env)
      const headers = decryptSecretMap(row.headers)
      if (Object.keys(env).length > 0 || Object.keys(headers).length > 0) {
        snapshot[row.id] = { env, headers }
      } else if (hasUndecryptableCipher(row.env) || hasUndecryptableCipher(row.headers)) {
        undecryptable.push(row.id)
      }
    }
    return { snapshot, undecryptable }
  },

  /**
   * 轮换后（新字段密钥已生效）：用新密钥重加密并只改写 env/headers 两列。
   * 行已删除则跳过（不复活配置）；单行失败仅告警，不影响其余凭据。
   */
  restoreAllSecrets(
    snapshot: Record<string, { env: Record<string, string>; headers: Record<string, string> }>
  ): void {
    const db = dbService.getHandle()
    const stmt = db.prepare('UPDATE mcp_servers SET env=?, headers=? WHERE id=?')
    for (const [id, secrets] of Object.entries(snapshot)) {
      try {
        stmt.run(encryptSecretMap(secrets.env), encryptSecretMap(secrets.headers), id)
      } catch (e) {
        log.warn(`MCP 凭据轮换恢复失败 ${id}:`, errMsg(e))
      }
    }
  }
}
