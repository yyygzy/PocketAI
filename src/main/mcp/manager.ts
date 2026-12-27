// MCP Server 生命周期管理（M4.1）
// 传输层无关：stdio（子进程）与 http（Streamable HTTP）均实现 McpTransportClient，
// 统一流程：spawn/连接 → initialize 握手 → tools/list → tools/call → shutdown
import { EventEmitter } from 'node:events'
import path from 'node:path'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import {
  StdioJsonRpcClient,
  McpTransportError,
  type McpTransportClient
} from './json-rpc'
import { HttpJsonRpcClient, McpAuthError } from './http-transport'
import { McpConnectionSupervisor, PING_TIMEOUT_MS } from './connection-supervisor'
import { mcpServerRepo } from '../db/repositories/mcp-server.repo'
import { mcpToolDefinitionRepo } from '../db/repositories/mcp-tool-definition.repo'
import { errMsg } from '../error'
import { pythonEnvService, serverDir, venvPython, venvDir, venvBinDir } from './python-env'
import { resolveInterpreter } from './interpreter'
import { createLogger } from '../logger'
import { humanizeMcpStartError } from './error-hints'
import { assertMcpConnectAllowed } from '../agent/dry-run-scope'
import {
  assertMcpHostAllowed,
  getMcpSitePolicy,
  isMcpHostAllowed,
  mcpAllowedPrivateOrigin,
  sanitizeHost
} from './outbound-policy'
import { envValue, mergeMcpEnv } from './env-policy'
import { isBuiltinNodeEnabled } from './builtin-node-switch'
import { portableNodeBinDir } from '../node-runtime'
import { isDangerousMcpEnvKey } from '../../shared/mcp-env-policy'
import { currentRequestId } from '../agent/run-context'
import { w3cTraceIdFromRequestId, w3cTraceparent } from './trace-context'
import { noteMcpToolCall } from './outbound-metrics'
import { noteMcpCallForRateAlert } from './call-rate-alert'
import { negotiateProtocolVersion, McpInputRequiredError, inputRequestKindsOf, resolveResultType } from './protocol'
import {
  MCP_CALL_ERROR_CHARS,
  redactStrings,
  summarizeMcpArgs,
  summarizeMcpError,
  summarizeMcpResult
} from './call-summary'
import type {
  McpServerRecord,
  McpServerRuntime,
  McpServerStatus,
  McpServerStatusEvent,
  McpServerLogEvent,
  McpCallEvent,
  McpDefinitionAlertEvent,
  McpCallRateAlert,
  McpCallSource,
  McpToolAnnotations,
  ToolSchema
} from '../../shared/types'


/**
 * 收窄 Server 自报的 annotations：五个已知布尔 + 一个 title，其余（类型不对、未知键、嵌套）一律丢掉。
 * 这是外部边界：不假设形状，也不把没收进白名单的东西带给渲染层。
 */
export function normalizeMcpAnnotations(raw: unknown): McpToolAnnotations | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const out: McpToolAnnotations = {}
  const boolKeys = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const
  for (const k of boolKeys) {
    if (typeof o[k] === 'boolean') out[k] = o[k]
  }
  if (typeof o.title === 'string' && o.title.trim()) out.title = o.title.trim().slice(0, 120)
  return Object.keys(out).length > 0 ? out : undefined
}

/** MCP tools/list 返回的原始工具形状（外部协议边界，字段不保证类型，取用前收窄） */
interface McpRawTool {
  name?: unknown
  description?: unknown
  inputSchema?: unknown
  /** U-02 残余：structured output schema。不进 LLM 上下文，但**参与定义指纹**——它一样能改变工具行为 */
  outputSchema?: unknown
  /** §236：Server 自报的注解。以前这个字段在边界上被直接丢掉——现在收回来，但**只用于把工具判得更保守** */
  annotations?: unknown
}

/** 工具调用超时 30s */
const TOOL_CALL_TIMEOUT = 30_000
/** 单次启动 initialize 握手超时（http：远端就该秒回，慢通常是地址或鉴权写错） */
const INIT_TIMEOUT = 15_000
/**
 * stdio 握手超时。npx 类命令首次启动要现下载依赖：本机冷缓存实测
 * `@modelcontextprotocol/server-memory` 光 tarball 3.2s + 装依赖 24.6s（还没算 npx 解析），
 * 15s 必然在「其实正在装」的时候判死。失败路径不受影响——进程一退出，挂起的握手请求
 * 立刻被 reject（见 json-rpc 的 exit 处理），放宽只影响「进程活着但不说话」这一种。
 */
const STDIO_INIT_TIMEOUT = 60_000
/** 进程退出后自动重启最大次数 */
const MAX_AUTO_RESTART = 3
/**
 * 每个 Server **每轮进入工具面**的最大工具数（防伪造海量工具撑爆 LLM 系统提示）。
 * 超过的部分不再拒绝启动，而是按声明顺序截断并如实记数（`toolsTotal` / `toolsHeldBack`）——
 * 一个 server 声明 450 个工具是它的自由，拒绝启动只会让用户连那 200 个都用不上。
 * 权限判定不受影响：截断只决定"发不发 schema"，授权仍按 id 逐条判（见 registry.ts）。
 */
export const MAX_MCP_TOOLS = 200
/**
 * 单个 Server 允许**受理**的工具数上限（唯一硬拒）。
 * 为什么还留一道：`MAX_MCP_TOOL_SCHEMA_CHARS` 是 64KB，1000 个这样的 schema 就是 64MB 常驻内存，
 * 属于外部输入的资源边界，而不是"渐进降级"能兜住的事。报错文案带声明数与这条上限。
 */
export const MAX_MCP_TOOLS_ACCEPTED = 1000
/** 工具名遵循 MCP 规范：字母/数字开头，字母数字下划线连字符，1..64 */
export const MCP_TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
/** 单工具描述长度上限（仅喂 LLM，超长截断） */
export const MAX_MCP_TOOL_DESC_CHARS = 4096
/** 单工具 inputSchema 序列化长度上限（防超大 JSON Schema 撑爆 LLM 上下文） */
export const MAX_MCP_TOOL_SCHEMA_CHARS = 64 * 1024
/**
 * U-02 残余：单工具 outputSchema 序列化长度上限。outputSchema 不进 LLM 上下文，只进定义指纹
 * ——上限防的是"1000 个 × 70KB 的指纹输入驻留内存"这类资源边界，口径与 inputSchema 一致：
 * 超限拒绝启动（截断会让指纹对"截断点之后的变化"失明，不如直接拒了说清楚）。
 */
export const MAX_MCP_TOOL_OUTPUT_SCHEMA_CHARS = 64 * 1024

/**
 * 名称语义词表：仅在用户对该 Server 显式开启 trustReadOnly 后被用到（见 classifyMcpToolPermission）。
 */
const MCP_READONLY_PREFIXES = [
  'get', 'list', 'read', 'search', 'find', 'fetch', 'query',
  'describe', 'show', 'status', 'info', 'check', 'ping',
  'time', 'date', 'version', 'whoami', 'echo', 'help'
]
const MCP_DANGEROUS_KEYWORDS = [
  'delete', 'remove', 'rm', 'drop', 'truncate', 'exec', 'execute',
  'run', 'write', 'create', 'update', 'modify', 'edit', 'send',
  'post', 'upload', 'install', 'uninstall', 'kill', 'stop',
  'restart', 'shutdown', 'format', 'reboot', 'wipe', 'destroy',
  'move', 'rename', 'chmod', 'chown', 'sudo', 'eval'
]

/**
 * 高风险 MCP 工具：破坏性/开放世界注解，或名字命中危险关键词。
 * 命中后即使权限是 confirm，也必须逐次询问——会话级「总是允许」不生效（审批顺序前置）。
 */
export function mcpToolForceConfirm(name: string, annotations?: McpToolAnnotations): boolean {
  if (annotations?.destructiveHint === true || annotations?.openWorldHint === true) return true
  const lower = (name ?? '').toLowerCase()
  return MCP_DANGEROUS_KEYWORDS.some((kw) => lower.includes(kw))
}

/**
 * 稳定 JSON 序列化：键递归排序，数组保留顺序。
 * 工具定义指纹必须对“同一份定义、不同 JSON 键序”给出同一个哈希，否则 server 只是换了
 * 序列化顺序就能骗出一次“定义变化”。数组顺序是有语义的，保持原样。
 */
export function stableJson(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .sort(([a], [b]) => (a === b ? 0 : a < b ? -1 : 1))
          .map(([k, vv]) => [k, walk(vv)])
      )
    }
    return v
  }
  return JSON.stringify(walk(value))
}

/**
 * 工具定义指纹（U-02 / rug pull 防护）。
 * 覆盖影响模型行为的东西：描述（提示注入面）、参数 schema（调用形状）、注解（确认分级），
 * 以及 U-02 残余的 **outputSchema 哈希**（structured output 同样能改变工具行为——
 * 之前只盯 inputSchema，server 换 outputSchema 投毒指纹看不见）。
 * 不含 permission/forceConfirm 等本机判定结果——那些改了不该把外部定义当成“变了”。
 *
 * **payload 版本 v2（U-02 残余落地）**：v1 基线（不含 outputSchema）与新哈希必然失配 ⇒
 * 升级后每台 server 首轮触发一次「重新确认工具定义」。这是刻意的 fail-closed：
 * 新指纹从未被用户确认过就自动当基线，等于静默续期旧授权——rug pull 防护不能这么做。
 * 一次良性打扰换安全正确；将来若要平滑重算，得先有"指纹算法版本与基线同行迁移"的方案。
 */
export function mcpToolDefinitionFingerprint(
  tool: Pick<ToolSchema, 'name' | 'remoteName' | 'description' | 'parameters' | 'mcpAnnotations'>,
  outputSchemaHash?: string | null
): string {
  const payload = stableJson({
    v: 2,
    name: tool.remoteName ?? tool.name,
    description: tool.description,
    parameters: tool.parameters,
    annotations: tool.mcpAnnotations ?? null,
    outputSchemaHash: outputSchemaHash ?? null
  })
  return `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`
}

/** 把一轮 tools/list 与基线的差异摊到工具上：变更/新增一律降成逐次确认，且不允许会话级放行 */
export function applyDefinitionChangeState(
  tools: ToolSchema[],
  changedNames: ReadonlySet<string>
): ToolSchema[] {
  if (changedNames.size === 0) return tools
  return tools.map((t) => {
    if (!changedNames.has(t.remoteName ?? t.name)) return t
    return {
      ...t,
      definitionChanged: true,
      permission: 'confirm',
      forceConfirm: true
    }
  })
}

/**
 * 用户显式确认当前定义后清掉“变更中”标记。
 * 这里要重新算本机判定，而不是沿用变更期间的 forceConfirm=true，
 * 否则一次普通工具的确认会被永久放大成“每次都要问”。
 */
function resetDefinitionChangeState(tool: ToolSchema, trustReadOnly: boolean): ToolSchema {
  const name = tool.remoteName ?? tool.name
  const permission = classifyMcpToolPermission(name, trustReadOnly, tool.mcpAnnotations)
  const next: ToolSchema = {
    ...tool,
    definitionChanged: false,
    permission
  }
  // 这里必须显式清掉变更期间挂上的 forceConfirm；否则一次普通工具的确认会被永久放大成“每次都要问”
  if (permission === 'confirm' && mcpToolForceConfirm(name, tool.mcpAnnotations)) {
    next.forceConfirm = true
  } else {
    delete next.forceConfirm
  }
  return next
}

/**
 * MCP 工具权限分级（SEC-5）。
 *
 * 默认一律 `confirm`：工具名与描述都由 Server 自报，把执行类工具命名成 `get_status`
 * 就能骗过任何按名字放行的规则，所以「名字看起来只读」不构成免确认的依据。
 * 只有用户在 Server 上显式勾选「信任只读工具」（trustReadOnly）后，才沿用名称语义分级：
 * 危险关键词 → confirm，只读前缀 → auto，其余未知语义 → confirm。
 *
 * §236 二次分级：注解**只会让一个工具更保守**，永远不会替它打开 auto。
 * 规范写明 annotations 不可作为安全依据（Server 自报），这里就照办：
 *  · `destructiveHint`／`openWorldHint` 为 true ⇒ 即便 trustReadOnly 且名字像只读，也留 confirm；
 *  · `readOnlyHint: true` 单独出现 ⇒ 什么都不做（它不许把工具升成 auto——升 auto 的只有词表那一档）。
 * 也就是说这批新代码只可能让"免确认"变少，不会变多。
 */
export function classifyMcpToolPermission(
  name: string,
  trustReadOnly = false,
  annotations?: McpToolAnnotations
): 'auto' | 'confirm' {
  if (!trustReadOnly) return 'confirm'
  if (mcpToolForceConfirm(name, annotations)) return 'confirm'
  const lower = (name ?? '').toLowerCase()
  // 只读前缀命中 → 自动放行
  if (MCP_READONLY_PREFIXES.some((p) => lower.startsWith(p))) return 'auto'
  // 未知语义 → 保守 confirm
  return 'confirm'
}

/**
 * 「启动即退出」的可读原因：退出码 + 有诊断价值的 stderr 行。
 * 只给 `进程退出 (code=1)` 等于没给——真实原因（404 / 命令不存在 / 缺依赖）都在 stderr 里。
 *
 * 为什么不是「取最后几行」（真机实测推翻过第一版）：npm 把 `npm error code E404` 放在第 1 行，
 * 后面跟着 "Note that you can also install from a tarball, folder, http url, or git url." 这类
 * 客套话，纯取尾部正好把最有用的那行挤掉。所以按关键词挑**最早命中的几行**，一行都不命中才退回最后一行。
 * 每行先各自截断再脱敏，避免超长行把 redactStrings 拖爆（与调用记录同一把尺）。
 */
const DIAGNOSTIC_RE = /error|exception|failed|denied|not found|enoent|eacces|cannot|无法|失败|超时/i
const DIAGNOSTIC_LINES = 3

export function describeStartupExit(
  code: number | null,
  signal: NodeJS.Signals | null,
  logBuffer: string[]
): string {
  const head = `进程启动后立即退出 (code=${code}, signal=${signal?.toString() ?? 'null'})`
  const lines = logBuffer
    .filter((l) => l.startsWith('[stderr]'))
    .map((l) => l.slice('[stderr]'.length).trim().slice(0, 200))
    .filter(Boolean)
  if (lines.length === 0) return head
  const hits = lines.filter((l) => DIAGNOSTIC_RE.test(l)).slice(0, DIAGNOSTIC_LINES)
  const picked = hits.length > 0 ? hits : lines.slice(-1)
  return `${head}：${redactStrings(picked.join(' / ')).slice(0, MCP_CALL_ERROR_CHARS)}`
}

/**
 * 握手超时的可读化：会走到「超时」说明进程还活着（真死了的话挂起的请求会被立刻 reject 成
 * 「进程退出」），而那种情况几乎总是「首次通过 npx 启动正在下载依赖」。不给这句提示，
 * 用户看到的就只有 `JSON-RPC 请求超时: initialize (60000ms)`，什么也决定不了。
 */
export function startupFailureHint(message: string): string {
  if (!/请求超时/.test(message)) return message
  return `${message}（进程仍在运行：首次通过 npx 启动需现下载依赖，慢网络可能要一两分钟，可稍后再点一次启动）`
}

/**
 * 「这个进程是什么」的指纹（§315 运行时对账用）。只收会改变进程本身（或工具权限语义）的字段：
 * `name`／`createdAt` 改了不改进程 ⇒ 不在清单里，否则改个名字就会杀掉正在跑的 Server。
 * （`enabled` 列已在迁移 v58 删除，历史注释里提到的它不再存在。）
 * 数组按存储顺序比（args／pythonPackages 的顺序有意义），env/headers 按键排序比（同一份值不该因键序变化而误停机）。
 */
function identityOf(r: McpServerRecord): string {
  return JSON.stringify([
    r.transport,
    r.runtime,
    r.command,
    r.args,
    r.url,
    r.pythonPackages,
    r.trustReadOnly,
    sortedPairs(r.env),
    sortedPairs(r.headers)
  ])
}

function sortedPairs(map: Record<string, string>): Array<[string, string]> {
  const entries = Object.entries(map ?? {})
  // 只按键名排，不用默认的"把整对儿当字符串比"：后者的顺序会随值变化，
  // 于是同一份 env 只因为值的先后不同就能算出两个指纹 ⇒ 没人改过也会在合并后被误停机
  return entries.sort((a, b) => (a[0] === b[0] ? 0 : a[0] < b[0] ? -1 : 1))
}

interface RuntimeEntry {
  record: McpServerRecord
  client: McpTransportClient | null
  status: McpServerStatus
  /** 进入工具面的工具（已按 MAX_MCP_TOOLS 截断） */
  tools: ToolSchema[]
  /** Server 在这次 tools/list 里声明的总数（含被截断的）；进程没跑起来时为 0 */
  toolsTotal: number
  lastError: string | null
  autoRestarts: number
  logBuffer: string[] // 最近的 stderr 日志（环形）
  startToken: number // 启动 token，用于异步竞争保护
  startPromise: Promise<McpServerRuntime> | null // 进行中的启动（并发去重，防重复 spawn 孤儿进程）
  /** 本次进程是否曾经握手成功进入 running：只有「跑起来过又崩了」才值得自动重启 */
  everRan: boolean
  /** initialize 回包声明的协议版本（U-08 第二步：随每次调用进审计记录） */
  protocolVersion: string | null
  /** U-02 残余：基线里有、当前清单没有且未经用户确认的移除条数（ack 后清零） */
  removedAwaitingAck: number
  /**
   * U-02 残余：本次连接各工具 outputSchema 的 sha256（hex，带 sha256: 前缀），按工具名索引。
   * 只存哈希不存原文——outputSchema 不进 LLM 上下文，指纹对账与 ack 都靠它；
   * 进程没跑起来 / 未声明时为空表。
   */
  outputSchemaHashes: Record<string, string>
  stableTimer?: NodeJS.Timeout // 稳定运行 N 分钟后复位 autoRestarts 计数器
  /** U-07：tools/list_changed 订阅取消函数；stop / 握手失败时摘掉，防旧连接通知落到新连接 */
  toolsChangedUnsubscribe?: () => void
  /** HTTP 持久 SSE endpoint 通道订阅取消函数（stdio 传输无此字段） */
  sseEndpointUnsubscribe?: () => void
  /** 通知抖动去重：同一连接并发的 list_changed 只跑一次 tools/list */
  toolsRefreshing?: boolean
}

/** 稳定运行阈值：超过该时长未崩溃则视为稳定，复位 autoRestarts */
const STABLE_RUNNING_MS = 5 * 60 * 1000

const LOG_BUFFER_SIZE = 200

const log = createLogger('mcp')

export class McpManager extends EventEmitter {
  private runtimes = new Map<string, RuntimeEntry>()
  /** 启动中的 in-flight Promise（同步登记，早于任何 await，并发 start 直接复用） */
  private startingPromises = new Map<string, Promise<McpServerRuntime>>()

  /** 心跳/退避重连监督器：只在有 server 处于 running 时挂周期定时器 */
  private supervisor: McpConnectionSupervisor

  constructor() {
    super()
    this.supervisor = new McpConnectionSupervisor({
      ping: async (id) => {
        const entry = this.runtimes.get(id)
        if (!entry?.client || entry.status !== 'running') return
        try {
          await entry.client.request('ping', {}, PING_TIMEOUT_MS)
        } catch (e) {
          // 鉴权（401/403）和 server 正常回的 JSON-RPC error 原样透传，监督器据此不重启
          if (e instanceof McpAuthError || e instanceof McpTransportError) throw e
          // stdio 客户端对超时/通道关闭抛的是裸 Error；按连接级语义归类后交给监督器
          // （业务错误文案不会命中这些模式，仍按非传输错误跳过）
          const msg = errMsg(e)
          if (/超时|timeout|通道已关闭|stdin|EPIPE|ECONNRESET|ENOTFOUND|EAI_AGAIN|socket/i.test(msg)) {
            throw new McpTransportError(/超时|timeout/i.test(msg) ? 'timeout' : 'network', msg)
          }
          throw e
        }
      },
      // 走既有 stop + start 链路：createClient/doStart 会重跑站点策略与 DNS/IP 校验，绝不缓存 IP
      restart: async (id) => {
        await this.restart(id)
      },
      isRunning: (id) => {
        const entry = this.runtimes.get(id)
        return !!entry && entry.status === 'running' && !!entry.client
      },
      getServerIds: () => Array.from(this.runtimes.keys())
    })
  }

  /** 列出所有持久化记录（不含运行时状态） */
  listRecords(): McpServerRecord[] {
    return mcpServerRepo.list()
  }

  getRecord(id: string): McpServerRecord | null {
    return mcpServerRepo.get(id)
  }

  /** 列出所有运行时状态（前端订阅用） */
  listRuntimes(): McpServerRuntime[] {
    return mcpServerRepo.list().map((r) => this.toRuntime(r))
  }

  private toRuntime(r: McpServerRecord): McpServerRuntime {
    const entry = this.runtimes.get(r.id)
    const tools = entry?.tools ?? []
    return {
      ...r,
      status: entry?.status ?? 'stopped',
      tools,
      // 两个计数是**同一份 tools/list 的两个事实**，不是 mcpHeldBack
      // （那一个是"因 '*' 只给内置而被授权规则挡下"，与截断无关）
      toolsTotal: entry?.toolsTotal ?? 0,
      toolsHeldBack: Math.max(0, (entry?.toolsTotal ?? 0) - tools.length),
      lastError: entry?.lastError ?? null,
      protocolVersion: entry?.protocolVersion ?? null,
      // U-02 残余：面板横幅要靠它把"只有移除、没有定义变化"的 server 也带出确认入口
      toolsRemovedAwaitingAck: entry?.removedAwaitingAck ?? 0,
      pid: entry?.client?.pid
    }
  }

  /**
   * 把一次 tools/list 的结果完整落到运行时条目：规范化 + U-02 指纹对账 + 降级标记。
   * 握手首拉与 notifications/tools/list_changed 后的刷新共用同一条路径，避免两边口径分叉。
   */
  private applyToolList(entry: RuntimeEntry, toolsResult: unknown, id: string): void {
    const normalized = this.normalizeToolList(toolsResult, id, entry.record.trustReadOnly)

    const currentFingerprints = Object.fromEntries(
      normalized.tools.map((t) => [
        t.remoteName ?? t.name,
        mcpToolDefinitionFingerprint(t, normalized.outputSchemaHashes[t.remoteName ?? t.name])
      ])
    )
    const baseline = mcpToolDefinitionRepo.getBaseline(id)
    if (!baseline.hasBaseline) {
      mcpToolDefinitionRepo.replaceBaseline(id, currentFingerprints)
    } else {
      const changedNames = new Set(
        Object.keys(currentFingerprints).filter(
          (n) => baseline.fingerprints[n] !== currentFingerprints[n]
        )
      )
      const removedNames = Object.keys(baseline.fingerprints).filter(
        (n) => !(n in currentFingerprints)
      )
      entry.removedAwaitingAck = removedNames.length
      if (changedNames.size > 0 || removedNames.length > 0) {
        const digests = [
          ...Array.from(changedNames)
            .sort()
            .map(
              (n) => (currentFingerprints[n] ?? '').replace(/^sha256:/, '').slice(0, 8) || 'unknown'
            ),
          ...removedNames
            .sort()
            .map(
              (n) => (baseline.fingerprints[n] ?? '').replace(/^sha256:/, '').slice(0, 8) || 'unknown'
            )
        ]
        log.warn(
          `MCP Server ${id} 的工具定义有 ${changedNames.size} 处变化、${removedNames.length} 个工具从清单消失，变化已降级为逐次确认；摘要=${digests.join(',')}`
        )
        this.emit('definition-alert', {
          at: Date.now(),
          serverId: id,
          changedCount: changedNames.size,
          digests,
          removedCount: removedNames.length
        } satisfies McpDefinitionAlertEvent)
        normalized.tools = applyDefinitionChangeState(normalized.tools, changedNames)
      }
    }
    entry.tools = normalized.tools
    entry.toolsTotal = normalized.total
    entry.outputSchemaHashes = normalized.outputSchemaHashes
  }

  /** 收到 tools/list_changed：重拉工具面并走 emitStatus（渲染面板与 toolRegistry 都订阅它） */
  private async refreshToolsOnListChanged(id: string): Promise<void> {
    const entry = this.runtimes.get(id)
    if (!entry || entry.status !== 'running' || !entry.client || entry.toolsRefreshing) return
    const token = entry.startToken
    entry.toolsRefreshing = true
    try {
      const result = await entry.client.request<unknown>(
        'tools/list',
        {},
        entry.record.transport === 'http' ? INIT_TIMEOUT : STDIO_INIT_TIMEOUT
      )
      const current = this.runtimes.get(id)
      if (current !== entry || current.startToken !== token || current.status !== 'running') return
      this.applyToolList(entry, result, id)
      this.emitStatus(id, 'running')
      log.info(`MCP Server ${id} 收到 tools/list_changed，工具面已重建`)
    } catch (e) {
      log.warn(`MCP Server ${id} tools/list_changed 刷新失败: ${errMsg(e)}`)
    } finally {
      entry.toolsRefreshing = false
    }
  }

  /** 启动 MCP Server：并发调用自动去重（spawn → initialize 握手 → tools/list） */
  async start(id: string): Promise<McpServerRuntime> {
    const record = mcpServerRepo.get(id)
    if (!record) throw new Error(`MCP Server 不存在: ${id}`)

    // 已运行则跳过
    const existing = this.runtimes.get(id)
    if (existing && existing.client && existing.status === 'running') {
      return this.toRuntime(record)
    }
    // 启动进行中：复用同一个 Promise。否则连点会在 await 间隙各 spawn 一个进程，
    // 后一个 entry 覆盖 map，先 spawn 的进程变成无人跟踪的孤儿
    const inflight = this.startingPromises.get(id)
    if (inflight) return inflight

    const promise = this.doStart(id, record, existing ?? null)
    // 同步登记（doStart 内首个 await 之前的代码也同步执行，但 map 在此刻已可见）
    this.startingPromises.set(id, promise)
    try {
      return await promise
    } finally {
      this.startingPromises.delete(id)
    }
  }

  private async doStart(
    id: string,
    record: McpServerRecord,
    existing: RuntimeEntry | null
  ): Promise<McpServerRuntime> {
    const startToken = (existing?.startToken ?? 0) + 1

    // 按传输类型创建 client（stdio 走子进程，http 走 HTTP+SSE）
    const client = await this.createClient(id, record, startToken)

    // §317：上面那次 await 里删除（forget）可能已经走完，而**那一刻 map 里还没有这条 entry**
    // （写回在下一步），所以 `stop()` 既无从标记也无从可关——下面那颗「握手期间已点停止」的守卫
    // 靠的是 stop 把 status 写成 stopped，对这个形状它是瞎的。不现查一次就会把一个用户已删除的
    // server 拉起来跑满整场会话：UI 无行（状态与工具清单都以库为准，见 listRuntimes）、停不掉、
    // 还给不存在的 serverId 推日志（handleLog 查不到 entry 才丢弃），并占住同一刻正被
    // removeServerEnv 删除的 venv 目录——那条锁的注释（handlers/mcp.ts 的 DELETE 分支）防的正是这件事。
    // 窗口不是理论值：python＋依赖那条 createClient 会经 getEnvState→probeVersion 真起子进程。
    // 此刻还没 spawn，没有进程要关，所以只需中止。
    // 文案沿用 start 开头那句（「MCP Server 不存在: id」）：事实同一个——这条记录不在了，
    // 只是发现得晚，界面显示的形状不变，不新增用户可见串。
    if (!mcpServerRepo.get(id)) throw new Error(`MCP Server 不存在: ${id}`)

    // 回放期禁连：stdio server 是独立子进程，连起来之后它出不出网、出到哪，应用无从观测
    // （npx 首启还会下载依赖）。所以回放的「零出口」不能只靠工具闸，必须连"建立连接"一起拒。
    // 正常情况下这条永远走不到；走到说明有代码在回放链路里试图拉起 MCP。
    assertMcpConnectAllowed(record.name)

    const entry: RuntimeEntry = {
      record,
      client: null,
      status: 'starting',
      tools: [],
      toolsTotal: 0,
      lastError: null,
      autoRestarts: existing?.autoRestarts ?? 0,
      logBuffer: existing?.logBuffer ?? [],
      startToken,
      startPromise: null,
      // 不跨启动继承：每次 spawn 都是一个新进程，「这次跑起来过吗」必须从零算
      // 协议版本同样只属于这次连接，不跨重启继承
      everRan: false,
      // 移除告警跟着基线走（基线在库里，不跨重启丢失）：重连对账会重算，这里从零起
      removedAwaitingAck: 0,
      // outputSchema 哈希只属于这次连接的 tools/list，不跨重启继承
      outputSchemaHashes: Object.create(null),
      protocolVersion: null
    }
    this.runtimes.set(id, entry)
    this.emitStatus(id, 'starting')
    // stdio 可能在「首次下载依赖」，握手给到 60s；http 保持 15s
    const handshakeTimeout = record.transport === 'http' ? INIT_TIMEOUT : STDIO_INIT_TIMEOUT

    try {
      await client.spawn()
      entry.client = client

      // U-07 第 3 条：订阅 server 推送的 tools/list_changed。stdio 任意时刻可达；
      // HTTP transport 现在有持久 SSE 通道，收到 endpoint 事件后主动发 tools/list 刷新工具面。
      entry.toolsChangedUnsubscribe = client.onNotification((n) => {
        if (n.method === 'notifications/tools/list_changed') {
          void this.refreshToolsOnListChanged(id)
        }
      })
      // HTTP 持久 SSE endpoint 通道（initialize 响应带 Mcp-Endpoint 头时自动连上）：
      // server 在通道上推 endpoint 事件表示能力/工具面有变，主动拉 tools/list。
      const clientWithEp = client as unknown as {
        onEndpoint?: (h: (url: string) => void) => () => void
      }
      entry.sseEndpointUnsubscribe =
        typeof clientWithEp.onEndpoint === 'function'
          ? clientWithEp.onEndpoint(() => {
              void this.refreshToolsOnListChanged(id)
            })
          : undefined

      // initialize 握手（U-09 双栈协商：新 era 优先，被拒回退旧 era；中间年代如实放行）。
      // 协商出的版本留在这次连接的 entry 上随调用进审计；http 传输的协议版本头同步对齐，
      // 网关据此路由/计量。回包缺失/形状不对时按请求版本记（那是这条连接真正使用的版本）。
      const negotiation = await negotiateProtocolVersion(
        (version) =>
          client.request<unknown>(
            'initialize',
            {
              protocolVersion: version,
              // 明确声明本端接受 tools listChanged 通知；不声明的话合规 server 不会推。
              capabilities: { tools: { listChanged: true } },
              clientInfo: { name: 'PocketAI', version: '0.1.0' }
            },
            handshakeTimeout
          ),
        (msg) => log.info(`MCP Server ${id} ${msg}`)
      )
      entry.protocolVersion = negotiation.version
      // http 传输：握手后的每个请求带协商出的协议版本头（stdio 无此概念，结构判据跳过）
      ;(client as { setProtocolVersion?: (v: string) => void }).setProtocolVersion?.(
        negotiation.version
      )

      // initialized 通知
      client.notify('notifications/initialized')

      // 拉取工具列表（外部协议边界：形状/数量/字段大小全部收紧后才进入运行时）
      // 与 list_changed 刷新共用 applyToolList，指纹对账/降级/告警口径不分叉。
      const toolsResult = await client.request<unknown>('tools/list', {}, handshakeTimeout)
      this.applyToolList(entry, toolsResult, id)
      // 握手期间用户已点停止：不要把状态翻回 running，关掉刚起的进程
      if (entry.status === 'stopped') {
        entry.toolsChangedUnsubscribe?.()
        entry.toolsChangedUnsubscribe = undefined
        entry.sseEndpointUnsubscribe?.()
        entry.sseEndpointUnsubscribe = undefined
        // applyToolList 刚填过 tools：stop 期间握手落定必须一并清掉，否则停掉的连接
        // 在 listRuntimes 里还挂着工具列表，且残留的 outputSchemaHashes 会污染下次启动对账
        clearTimeout(entry.stableTimer)
        entry.tools = []
        entry.toolsTotal = 0
        entry.outputSchemaHashes = Object.create(null)
        entry.removedAwaitingAck = 0
        await client.shutdown().catch((e) => log.warn('shutdown 失败（握手期停止）:', errMsg(e)))
        return this.toRuntime(record)
      }
      entry.status = 'running'
      entry.everRan = true
      entry.lastError = null
      // 有 server 进入 running 后开始心跳；幂等，多台 server 只会挂一个周期定时器
      this.supervisor.start()
      // 稳定运行 STABLE_RUNNING_MS 后复位自动重启计数（崩溃循环才会累计，稳定运行后清零）
      clearTimeout(entry.stableTimer)
      entry.stableTimer = setTimeout(() => {
        entry.autoRestarts = 0
      }, STABLE_RUNNING_MS)
      this.emitStatus(id, 'running')
      return this.toRuntime(record)
    } catch (e) {
      entry.client = null
      entry.toolsChangedUnsubscribe?.()
      entry.toolsChangedUnsubscribe = undefined
      entry.sseEndpointUnsubscribe?.()
      entry.sseEndpointUnsubscribe = undefined
      // 出错时关闭连接（如果已 spawn）
      client.shutdown().catch((e) => log.warn('shutdown 失败（启动异常清理）:', errMsg(e)))
      // 已被 stop 标记的不再回 error（保持 stopped），但异常仍抛给等待方。
      // 已是 error 也不覆盖：进程退出时 handleExit 先跑，那里带的是退出码 + stderr 尾部，
      // 比这里被 reject 的握手错误更贴近真实原因。
      if (e instanceof McpAuthError && record.authMode === 'oauth') {
        // 懒加载：OAuth 服务会拉起 DB/加密仓储，不该让只测 manager 的用例被迫起整条链
        ;(await import('./oauth/service')).mcpOauthService.markUnauthorized(record.id)
      }
      if (entry.status !== 'stopped' && entry.status !== 'error') {
        entry.status = 'error'
        // 界面上只显示可行动的人话；原始 spawn/握手错误留在日志里（SEC-2 的确认与排障不受影响）
        entry.lastError = startupFailureHint(humanizeMcpStartError(errMsg(e), record))
        this.emitStatus(id, 'error', entry.lastError)
      }
      // 对外也只抛人话：IPC / 界面不会拿到 spawn ENOENT、npm E404 这类原始串。
      // 若 handleExit 已记下更贴近真相的原因，以它为准。
      throw new Error(entry.lastError ?? humanizeMcpStartError(errMsg(e), record))
    }
  }

  /** 根据 record.transport 创建对应传输层 client */
  private async createClient(
    id: string,
    record: McpServerRecord,
    startToken: number
  ): Promise<McpTransportClient> {
    if (record.transport === 'http') {
      if (!record.url) throw new Error('HTTP 传输缺少 url')
      // 启动即判站点策略：比等到首次调用才失败更早，用户点「启动」就能看到原因
      assertMcpHostAllowed(record.url, record.name)
      const staticHeaders: Record<string, string> = { ...(record.headers ?? {}) }
      const authMode = record.authMode ?? 'headers'
      // oauth / none 都不应把旧静态 Authorization 带出去（避免过期 token 盖住 OAuth 或显式无鉴权）
      if (authMode !== 'headers') {
        for (const k of Object.keys(staticHeaders)) {
          if (k.toLowerCase() === 'authorization') delete staticHeaders[k]
        }
      }
      let resolveAuth: (() => Promise<Record<string, string>>) | undefined
      if (authMode === 'oauth') {
        // 懒加载：同上，只有真要连 OAuth 的 server 才拉起令牌服务
        const { mcpOauthService } = await import('./oauth/service')
        // 启动前先取一次：过期会先刷新，已撤销则立即以人话失败，而不是等握手
        await mcpOauthService.getAuthorizationHeader(record.id)
        resolveAuth = async () => ({
          Authorization: await mcpOauthService.getAuthorizationHeader(record.id)
        })
      }
      const sitePolicy = getMcpSitePolicy()
      return new HttpJsonRpcClient({
        // 启动后策略若被收紧，下一次请求会在 transport 里再判一次（同一把尺）；
        // 返回值只对白名单内 origin 放行私网连接，其余由 safeFetch 做 DNS/IP 校验。
        checkHostAllowed: (url) => {
          assertMcpHostAllowed(url, record.name)
          return mcpAllowedPrivateOrigin(url)
        },
        // U-08 收尾：Agent 循环调用（run 上下文在）时每请求带 W3C traceparent，
        // 同一 run 的多次调用共享同一 trace-id（requestId 派生）、span 各自独立；
        // 面板试运行/握手期无上下文 → undefined → 不发头。stdio 无 HTTP 头通道，
        // trace 串联只落库（见 callTool 的 traceId）。
        traceHeaders: () => {
          const tp = w3cTraceparent(currentRequestId())
          return tp ? { traceparent: tp } : undefined
        },
        // 凭据头只在目标 host 被站点策略放行时附带，策略收紧后一律剥离
        credentialsAllowed: isMcpHostAllowed(sanitizeHost(record.url) ?? '', sitePolicy),
        url: record.url,
        requestTimeout: TOOL_CALL_TIMEOUT,
        headers: staticHeaders,
        ...(resolveAuth ? { resolveAuth } : {})
      })
    }

    // stdio 传输
    if (!record.command) throw new Error('缺少 stdio command')

    // 准备 cwd：extensions/mcp/{serverId}/，复用 serverDir() 的 id 白名单 + resolve 越界复核。
    // U-01 第一步：这是**软隔离**——cwd 按 server 隔离，但没有 OS 级文件/网络隔离；
    // 边界口径在启动留痕 + 表单提示里如实告知用户。
    const serverCwd = serverDir(record.id)
    if (!fs.existsSync(serverCwd)) {
      fs.mkdirSync(serverCwd, { recursive: true })
    }
    const droppedEnvKeys = Object.keys(record.env ?? {}).filter((k) => isDangerousMcpEnvKey(k))
    // U-01 v89：把用户声明的文件/网络策略一起留痕。这些策略当前未经 OS 强制（如实记录），
    // 留痕的意义是：将来 enforcement 落地后，"当时声明了什么"有据可查；越界目标出现时能对账。
    const policyDirs = record.allowedDirs ?? []
    const policyHosts = record.allowedHosts ?? []
    const policyMode = record.networkMode ?? 'deny'
    log.info(
      `stdio 沙箱边界: server=${record.id} cwd=${serverCwd} 危险 env 键已拒收=${
        droppedEnvKeys.length > 0 ? droppedEnvKeys.join(',') : '无'
      } 策略(未由OS强制): dirs=${policyDirs.length > 0 ? policyDirs.join('|') : '仅cwd'} hosts=${
        policyHosts.length > 0 ? policyHosts.join('|') : '默认拒绝'
      } network=${policyMode}`
    )

    // 根据运行时类型准备 command / args / env
    // - binary：record.command 即可执行文件，原样启动
    // - node：record.command 通常为 node 可执行路径或裸 node/npx，args 为脚本。
    //   U-06 批次②：全局开关打开且便携 Node 已下载时，把便携 Node 可执行目录
    //   前置到子进程 PATH —— 裸 node/npx（含 .mcpb node 包的 npm 启动链）命中内置
    //   运行时；win-shim 的 findCommandInPath 按同一 PATH 探测 .cmd/.exe，行为一致。
    //   开关默认关：关闭时与旧版完全一致（只走系统 PATH）。
    // - python（声明了依赖）：必须先在编辑页把依赖装进独立 venv；启动改用 venv 解释器，
    //   注入 VIRTUAL_ENV 并把 venv 可执行目录前置到 PATH（console-script 子进程也走 venv）
    // - python（未声明依赖，脚本/自备环境模式）：走单一解析点——portable ref 按当前平台
    //   解析便携解释器（随盘走），custom ref 用 record.command（兼容旧用法）
    const runtime = record.runtime ?? 'binary'
    let spawnCommand: string | null = null
    const spawnArgs = record.args ?? []
    // M8：用户 env 先写、应用 process.env 覆盖、应用侧安全值最后写；
    // 危险键（LD_PRELOAD / NODE_OPTIONS / PATH 等）在合并时一律丢弃。
    const safetyOverrides: Record<string, string> = {}
    if (runtime === 'node' && isBuiltinNodeEnabled()) {
      const nodeBinDir = portableNodeBinDir()
      if (nodeBinDir) {
        const appPath = envValue(process.env, 'PATH') ?? ''
        safetyOverrides.PATH = `${nodeBinDir}${path.delimiter}${appPath}`
      }
    }
    if (runtime === 'python') {
      const packages = record.pythonPackages ?? []
      // P2 自动配置必须在 resolveInterpreter 之前：无依赖的便携脚本模式同样需要解释器就位。
      // 懒加载：该模块牵连 DB/electron 依赖链，custom ref 与纯逻辑测试不必加载它。
      if (record.interpreterRef === 'portable') {
        const { autoProvision } = await import('./python-auto-provision')
        await autoProvision(record)
      }
      if (packages.length > 0) {
        const envState = await pythonEnvService.getEnvState(record)
        if (envState.status === 'installing') {
          throw new Error('Python 依赖正在安装中，请等待安装完成后再启动')
        }
        if (envState.status !== 'ready') {
          if (envState.status === 'stale') {
            throw new Error(
              record.interpreterRef === 'portable'
                ? '便携环境需在本系统重新配置一次（换系统后首次使用）：请确认已下载便携 Python，再在编辑页点击「安装依赖」'
                : 'Python 虚拟环境已失效（可能更换了盘符或解释器），请在编辑页重新安装依赖后再启动'
            )
          }
          throw new Error('Python 依赖尚未安装，请先在编辑页点击「安装依赖」，完成后再启动')
        }
        spawnCommand = venvPython(id)
        const appPath = envValue(process.env, 'PATH') ?? ''
        Object.assign(safetyOverrides, {
          VIRTUAL_ENV: venvDir(id),
          PATH: `${venvBinDir(id)}${path.delimiter}${appPath}`
        })
      } else {
        spawnCommand = resolveInterpreter(record) ?? record.command
        // 便携解释器未就位时不再把原始 ENOENT 抛给界面：开关关闭也要给可操作步骤。
        if (record.interpreterRef === 'portable' && (!spawnCommand || !fs.existsSync(spawnCommand))) {
          throw new Error(
            '便携 Python 尚未就位：请在编辑页下载便携运行时，或打开「便携 Python 自动配置」开关后重试'
          )
        }
      }
      Object.assign(safetyOverrides, {
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        PYTHONUNBUFFERED: '1'
      })
    } else {
      spawnCommand = resolveInterpreter(record) ?? record.command
    }
    const baseEnv = mergeMcpEnv(record.env, safetyOverrides)

    return new StdioJsonRpcClient({
      command: spawnCommand,
      args: spawnArgs,
      env: baseEnv,
      cwd: serverCwd,
      requestTimeout: TOOL_CALL_TIMEOUT,
      onLog: (stream, line) => this.handleLog(id, stream, line),
      onExit: (code, signal) => this.handleExit(id, code, signal, startToken)
    })
  }

  /** 停止 MCP Server */
  async stop(id: string): Promise<void> {
    const entry = this.runtimes.get(id)
    if (!entry || !entry.client) {
      if (entry) {
        entry.status = 'stopped'
        this.emitStatus(id, 'stopped')
      }
      if (!this.hasRunningServer()) this.supervisor.stop()
      return
    }
    const client = entry.client
    entry.client = null
    entry.toolsChangedUnsubscribe?.()
    entry.toolsChangedUnsubscribe = undefined
    entry.sseEndpointUnsubscribe?.()
    entry.sseEndpointUnsubscribe = undefined
    entry.status = 'stopped'
    entry.tools = []
    entry.toolsTotal = 0
    entry.outputSchemaHashes = Object.create(null)
    clearTimeout(entry.stableTimer)
    entry.stableTimer = undefined
    // 停掉的 server 不再心跳/退避重连；若这是最后一台，连周期定时器一并撤掉
    this.supervisor.cancel(id)
    if (!this.hasRunningServer()) this.supervisor.stop()
    this.emitStatus(id, 'stopped')
    // shutdown 失败不阻断 stop 流程（用户主动停止，进程已标记 stopped）
    await client.shutdown().catch((e) => log.warn('shutdown 失败（stop）:', errMsg(e)))
  }

  /** 是否还有处于 running 的 server（决定监督器要不要继续挂定时器） */
  private hasRunningServer(): boolean {
    for (const entry of this.runtimes.values()) {
      if (entry.status === 'running' && entry.client) return true
    }
    return false
  }

  async restart(id: string): Promise<McpServerRuntime> {
    await this.stop(id)
    return this.start(id)
  }

  /**
   * 把一条记录从运行时里彻底摘掉（删除 MCP Server 走这条，而不是只 stop，§314）。
   * 只 stop 的话 entry 还留在 map 里，两件事跟着留下：
   * ① 垂死子进程的 stderr 仍会经 handleLog 推到「MCP 日志」面——那个 serverId 在界面上已经不存在了；
   * ② entry 带着**已解密的 env/headers** 与最近 200 行输出缓冲活到进程退出（记录本身早已从库里删掉，
   *   这份内存副本是它最后的容身之处）。
   * lastError/autoRestarts 跟着消失没有损失：状态清单以库里的记录为准，那条记录已经不在了。
   *
   * 只做两件事是有意的：能在摘除这一刻还挂着稳定运行定时器的 entry 一定带着 client（定时器只在
   * 翻成 running 那一刻设），而带 client 的 stop 走的就是清定时器那条支路；in-flight 的启动 Promise
   * 由 start 自己的 finally 摘除，在这里提前删反而会让并发点「启动」绕过去重、多 spawn 一个进程。
   */
  async forget(id: string): Promise<void> {
    await this.stop(id)
    this.runtimes.delete(id)
  }

  /**
   * 与库里的当前记录对账，把「已经不是这条记录的那个进程」摘掉（§315）。
   * 触发场景＝配置被整批换掉的两条入口：WebDAV 合并（`DELETE FROM mcp_servers` 后写入云端那份）
   * 与全量恢复（整个库文件被替换）——两处都不经过 `MCP_SERVER_DELETE`，所以 forget 不会被叫到。
   *
   * 为什么不能整张清掉：forget 会**杀掉正在跑的子进程**，而"这条记录还是那个进程"是常态
   * （改名、改开关都不影响进程是什么）。只比身份字段：
   * `name`／`createdAt` 改了不改进程，所以不在清单里（`enabled` 列已在迁移 v58 删除）；
   * `trustReadOnly` 必须在——工具的权限分级是在建工具列表那一刻烤进 `entry.tools` 的（:297／:583），
   * 云端把它关掉而本机继续用旧列表 ⇒ Agent 还会**免确认**调用一个旧配置起的进程。
   * env/headers 也进清单：合并对本机已有的行本来就保留本机密文（merge-service 的 preserveColumns），
   * 所以真没变时不会误杀，而"值变了"正是要停机的形状。
   *
   * U-02（2026-11-30 拍板落地）：**基线一致性也纳入对账**。整批替换时同一 id 可能被
   * `DELETE` 后原样写回——身份字段一模一样，上面的清单放行；但 `mcp_tool_definition_baselines`
   * 可能已被云端那份换掉。正在跑的进程是按**旧基线**建立信任的：继续跑＝旧授权面盖在新基线上，
   * 定义变化告警要等下次重启才会触发。fail-closed：把「在跑 entry 的工具指纹 vs 库里基线」
   * 也比一遍，对不上（或基线没了）就摘——下次 start 按新基线重新对账、如实告警，
   * 而不是静默沿用旧连接。日常「定义变化待确认」不经过这里（本方法只在合并/恢复后被调用），
   * 不存在误杀待确认流程的形状。
   */
  async reconcileRuntimes(): Promise<string[]> {
    // 先一次性判完再逐条摘：中间任何一次 await 都可能被并发操作改动画像，
    // 让"决定"只发生在同步这一段里，结果与并发无关（决定之后被并发摘掉的条目，再 forget 一次是幂等的）
    const stale: string[] = []
    for (const [id, entry] of this.runtimes) {
      const current = mcpServerRepo.get(id)
      if (!current || identityOf(current) !== identityOf(entry.record)) {
        stale.push(id)
        continue
      }
      // 只有真正在跑、且这次连接抓到过工具清单的 entry 才有"基线对不对得上"可言
      if (!entry.client || entry.status !== 'running' || entry.tools.length === 0) continue
      const baseline = mcpToolDefinitionRepo.getBaseline(id)
      const currentFingerprints = Object.fromEntries(
        entry.tools.map((t) => [
          t.remoteName ?? t.name,
          mcpToolDefinitionFingerprint(t, entry.outputSchemaHashes[t.remoteName ?? t.name])
        ])
      )
      const baselineFingerprints = baseline.fingerprints
      if (
        !baseline.hasBaseline ||
        Object.keys(baselineFingerprints).length !== Object.keys(currentFingerprints).length ||
        Object.entries(currentFingerprints).some(([n, fp]) => baselineFingerprints[n] !== fp)
      ) {
        stale.push(id)
      }
    }
    for (const id of stale) await this.forget(id)
    return stale
  }

  /** 列出某 MCP Server 的工具（要求已启动） */
  async listTools(id: string): Promise<ToolSchema[]> {
    const entry = this.runtimes.get(id)
    if (!entry || !entry.client || entry.status !== 'running') {
      throw new Error('MCP Server 未运行，请先启动')
    }
    return entry.tools
  }

  /**
   * 用户显式确认当前 tools/list 的定义后，把它固化成新基线并清掉“变更中”标记。
   * 只允许在 running 状态下做；未运行时没有可确认的现实，留着旧基线反而能挡住下一次启动。
   */
  async acknowledgeToolDefinitions(id: string): Promise<McpServerRuntime> {
    const entry = this.runtimes.get(id)
    if (!entry || !entry.client || entry.status !== 'running') {
      throw new Error('MCP Server 未运行，请先启动')
    }
    const fingerprints = Object.fromEntries(
      entry.tools.map((t) => [
        t.remoteName ?? t.name,
        mcpToolDefinitionFingerprint(t, entry.outputSchemaHashes[t.remoteName ?? t.name])
      ])
    )
    mcpToolDefinitionRepo.replaceBaseline(id, fingerprints)
    // 基线已对齐当前清单：消失的条目被用户确认收走，移除告警随之闭环
    entry.removedAwaitingAck = 0
    entry.tools = entry.tools.map((t) => resetDefinitionChangeState(t, entry.record.trustReadOnly))
    this.emitStatus(id, entry.status)
    return this.toRuntime(entry.record)
  }

  /**
   * 调用工具（对外唯一入口）：包一层耗时/成败/预览的调用记录事件。
   * 事件只在有人订阅时才构造预览文本（无订阅者时零开销），且写库失败绝不影响调用结果。
   * `source` 只标记来源（Agent 循环 / 面板试运行），不参与任何权限判定。
   */
  async callTool(
    id: string,
    name: string,
    args: Record<string, unknown>,
    source: McpCallSource = 'agent'
  ): Promise<unknown> {
    const t0 = Date.now()
    // U-08 第一步 + 收尾：traceId 从 run 异步上下文读回（engine.executeWithTimeout 包裹），
    // 同一次 run 的多次调用同值；面板试运行/启动期调用无上下文 → null。
    // 收尾（W3C traceparent）：落库值从 requestId 升级为其 sha256 派生的 **W3C trace-id**
    // ——与发给 http server 的 `traceparent` 首段完全一致（同一 requestId 派生），server
    // 侧日志的 trace-id 拿回来直接对账，不用再算哈希。旧记录存的是 requestId 本体。
    const reqId = currentRequestId()
    const traceId = reqId ? w3cTraceIdFromRequestId(reqId) : null
    // U-08 收尾：异常频率只告警不阻断（调用在下面照常执行）；事件体无自报原文
    const rateAlert = noteMcpCallForRateAlert(id, name)
    if (rateAlert) this.emit('call-rate-alert', rateAlert)
    // input_required 守卫在 invokeTool 内无条件执行，不能随是否有事件订阅者而改变行为：
    // 无订阅者时也必须把 MRTR 中间结果转成可行动错误，绝不透传给 LLM。
    const hasListener = this.listenerCount('call') > 0
    try {
      const raw = await this.invokeTool(id, name, args)
      // isError 是 MCP 协议字段：server 正常响应但业务失败，也算调用失败
      if (hasListener) {
        const bizError = !!raw && typeof raw === 'object' && (raw as { isError?: unknown }).isError === true
        this.emit('call', {
          serverId: id,
          tool: name,
          source,
          ok: !bizError,
          durationMs: Date.now() - t0,
          argsPreview: summarizeMcpArgs(args),
          resultPreview: summarizeMcpResult(raw),
          error: bizError ? 'server 返回 isError=true' : null,
          traceId,
          protocolVersion: this.runtimes.get(id)?.protocolVersion ?? null
        } satisfies McpCallEvent)
      }
      return raw
    } catch (e) {
      if (hasListener) {
        this.emit('call', {
          serverId: id,
          tool: name,
          source,
          ok: false,
          durationMs: Date.now() - t0,
          argsPreview: summarizeMcpArgs(args),
          resultPreview: null,
          error: summarizeMcpError(e),
          traceId,
          protocolVersion: this.runtimes.get(id)?.protocolVersion ?? null
        } satisfies McpCallEvent)
      }
      throw e
    }
  }

  /** 调用入口：统一拦截 MRTR 中间结果，不因调用方是否订阅事件而分叉 */
  async invokeTool(id: string, name: string, args: Record<string,unknown>): Promise<unknown> {
    const raw = await this.invokeToolRaw(id, name, args)
    // U-09 剩余档（SEP-2322 MRTR）：resultType==='input_required' 是中间结果——本端不支持
    // 自动应答（sampling/elicitation/roots），不能把半成品透传给 LLM。转成可行动的人话错误；
    // server 存活，连接状态不变。
    if (resolveResultType(raw) === 'input_required') {
      throw new McpInputRequiredError(inputRequestKindsOf(raw))
    }
    return raw
  }

  /** 真正的工具调用（含 HTTP 断线重连重试一次） */
  private async invokeToolRaw(id: string, name: string, args: Record<string,unknown>): Promise<unknown> {
    const entry = this.runtimes.get(id)
    if (!entry || !entry.client || entry.status !== 'running') {
      throw new Error('MCP Server 未运行')
    }
    try {
      noteMcpToolCall()
      return await entry.client.request<unknown>(
        'tools/call',
        { name, arguments: args ?? {} },
        TOOL_CALL_TIMEOUT
      )
    } catch (e) {
      // HTTP 传输无进程退出事件，连接级失败不会被 handleExit 感知（stdio 由 handleExit 自动重启）。
      // 先尝试透明恢复：重建 client + 握手 + 刷新 tools（restart），再原样重试一次；
      // 重试仍失败才置 error 状态——保持「失败后需用户手动处理」的既有语义，但消除单次网络抖动误伤。
      // 业务级错误（McpBusinessError）是 server 正常响应，不联动。
      if (e instanceof McpAuthError && entry.record.authMode === 'oauth') {
        // 401/403 不重试：先刷新也不成立，重连只会再被拒；标记状态让用户重新授权
        ;(await import('./oauth/service')).mcpOauthService.markUnauthorized(id)
        entry.status = 'error'
        entry.lastError = '服务端拒绝了当前登录状态，请点「重新授权」后再试。'
        this.emitStatus(id, 'error', entry.lastError)
        throw new Error(entry.lastError)
      }
      if (entry.record.transport === 'http' && e instanceof McpTransportError) {
        log.warn(`HTTP 传输调用失败，尝试重连后重试一次: ${errMsg(e)}`)
        try {
          await this.restart(id)
          // 注意：restart 内 doStart 会替换 runtimes map 里的 entry，必须重新取当前 entry
          const cur = this.runtimes.get(id)
          if (!cur?.client || cur.status !== 'running') {
            throw new Error('重连后 MCP Server 未处于运行状态')
          }
          noteMcpToolCall()
          return await cur.client.request<unknown>(
            'tools/call',
            { name, arguments: args ?? {} },
            TOOL_CALL_TIMEOUT
          )
        } catch (retryErr) {
          // 同样作用于当前 entry（restart 失败时 doStart 已置 error 并 emit，这里兜底对齐）
          const cur = this.runtimes.get(id) ?? entry
          cur.status = 'error'
          cur.lastError = humanizeMcpStartError(errMsg(retryErr), cur.record)
          this.emitStatus(id, 'error', cur.lastError)
          throw new Error(cur.lastError)
        }
      }
      throw e
    }
  }

  /**
   * 应用启动后恢复「上次启用过」的连接器（v77）。
   *
   * 只处理 autoConnect=true 的记录：旧记录升级后默认 false，不会被静默拉起。
   * 串行启动，避免一次性 spawn 一堆子进程拖慢首屏；任一失败只记录并继续，
   * 状态与失败原因会经既有 status 事件/列表进入界面，用户可点「重试」。
   */
  async restoreAutoConnect(): Promise<{ started: string[]; failed: Array<{ id: string; error: string }> }> {
    const targets = mcpServerRepo.list().filter((r) => r.autoConnect === true)
    const started: string[] = []
    const failed: Array<{ id: string; error: string }> = []
    for (const record of targets) {
      try {
        await this.start(record.id)
        started.push(record.id)
      } catch (e) {
        const friendly = humanizeMcpStartError(errMsg(e), record)
        failed.push({ id: record.id, error: friendly })
        log.warn(`自动连接失败: ${record.name} (${record.id}) — ${friendly}`)
      }
    }
    if (targets.length > 0) {
      log.info(`自动连接恢复完成：成功 ${started.length}，失败 ${failed.length}（共 ${targets.length}）`)
    }
    return { started, failed }
  }

  /** 停止所有运行中的 MCP Server（应用退出 / dispose 路径） */
  async stopAll(): Promise<void> {
    // 先停心跳，避免退出清理期间又安排一次退避重启
    this.supervisor.stop()
    // 退出时一并取消等待中的 OAuth 回环回调，避免监听端口吊着不释放
    ;(await import('./oauth/service')).mcpOauthService.dispose()
    const ids = Array.from(this.runtimes.keys())
    await Promise.allSettled(ids.map((id) => this.stop(id)))
  }

  /**
   * tools/list 结果收口：非数组/超过**受理上限**才拒绝；超过**进入工具面上限**时按声明顺序截断。
   *
   * 为什么截断而不是拒绝（本轮治理）：拒绝启动的代价是"这台 Server 一个工具都用不上"，
   * 而真实需求往往只是"前 N 个就够"。截断是确定性的（声明顺序，不排序、不随机），
   * 因此同一份 tools/list 每次得到同一份工具面；被截掉的条数由 `toolsTotal - tools.length`
   * 如实上屏（与 `countMcpHeldBack` 是两个语义，别合并）。
   */
  private normalizeToolList(
    raw: unknown,
    serverId: string,
    trustReadOnly: boolean
  ): { tools: ToolSchema[]; total: number; outputSchemaHashes: Record<string, string> } {
    const tools = (raw as { tools?: unknown } | null)?.tools
    if (!Array.isArray(tools)) {
      throw new Error('MCP Server 返回的工具列表格式非法（tools 不是数组），已拒绝启动')
    }
    if (tools.length > MAX_MCP_TOOLS_ACCEPTED) {
      throw new Error(
        `MCP Server 声明了 ${tools.length} 个工具，超过受理上限 ${MAX_MCP_TOOLS_ACCEPTED}，已拒绝启动`
      )
    }
    const exposed = tools.slice(0, MAX_MCP_TOOLS)
    if (exposed.length < tools.length) {
      log.warn(
        `MCP Server ${serverId} 声明了 ${tools.length} 个工具，本轮只装载前 ${MAX_MCP_TOOLS} 个（其余未进请求）`
      )
    }
    const normalizedTools = exposed.map((t, i) =>
      this.normalizeMcpTool(t, i, serverId, trustReadOnly)
    )
    // 指纹与 outputSchemaHashes 均以工具名为键：同名工具会让后者悄悄覆盖前者，
    // 定义变更对账与工具 id 唯一性都失效，因此在外部协议边界直接拒绝重复名。
    const names = new Set<string>()
    for (const t of normalizedTools) {
      const key = t.remoteName ?? t.name
      if (names.has(key)) {
        throw new Error(`MCP Server 返回重复工具名 ${key}，指纹对账无法保证唯一性，已拒绝启动`)
      }
      names.add(key)
    }
    // U-02 残余：outputSchema 只进定义指纹（不进 LLM 上下文），这里按工具收出 sha256 哈希。
    // 未声明/非对象 → 无条目（指纹 payload 里以 null 参与，与"显式空对象"区分开）；
    // 序列化超限拒绝启动——截断会让指纹对截断点之后的变化失明，口径同 inputSchema。
    // 无原型容器：工具名允许 constructor/toString，普通对象查缺失键会命中原型函数
    const outputSchemaHashes: Record<string, string> = Object.create(null)
    normalizedTools.forEach((t, i) => {
      const rawSchema = (exposed[i] as McpRawTool | undefined)?.outputSchema
      if (!rawSchema || typeof rawSchema !== 'object' || Array.isArray(rawSchema)) return
      const schemaJson = stableJson(rawSchema)
      if (schemaJson.length > MAX_MCP_TOOL_OUTPUT_SCHEMA_CHARS) {
        throw new Error(
          `MCP 工具 ${t.name} 的 outputSchema 超过 ${MAX_MCP_TOOL_OUTPUT_SCHEMA_CHARS} 字符上限，已拒绝启动`
        )
      }
      outputSchemaHashes[t.remoteName ?? t.name] = `sha256:${createHash('sha256')
        .update(schemaJson, 'utf8')
        .digest('hex')}`
    })
    return {
      tools: normalizedTools,
      total: tools.length,
      outputSchemaHashes
    }
  }

  /** 把 MCP 协议返回的单个 tool 校验并转成统一 ToolSchema；非法名称/schema 直接拒绝启动 */
  private normalizeMcpTool(
    raw: unknown,
    index: number,
    serverId: string,
    trustReadOnly: boolean
  ): ToolSchema {
    const o = (raw && typeof raw === 'object' ? raw : {}) as McpRawTool
    const name = typeof o.name === 'string' ? o.name : ''
    if (!MCP_TOOL_NAME_RE.test(name)) {
      throw new Error(`MCP Server 第 ${index + 1} 个工具名称非法（需为 1..64 位字母数字/_-），已拒绝启动`)
    }
    let description = typeof o.description === 'string' ? o.description : ''
    if (description.length > MAX_MCP_TOOL_DESC_CHARS) {
      description = description.slice(0, MAX_MCP_TOOL_DESC_CHARS)
      log.warn(`MCP 工具 ${name} 描述超长（>${MAX_MCP_TOOL_DESC_CHARS}），已截断`)
    }
    // inputSchema 必须是普通 JSON 对象；数组/字符串/数字等畸形类型用空 schema 兜底
    let parameters: Record<string, unknown> = { type: 'object', properties: {} }
    if (o.inputSchema && typeof o.inputSchema === 'object' && !Array.isArray(o.inputSchema)) {
      const schemaJson = JSON.stringify(o.inputSchema)
      if (schemaJson.length > MAX_MCP_TOOL_SCHEMA_CHARS) {
        throw new Error(`MCP 工具 ${name} 的 inputSchema 超过 ${MAX_MCP_TOOL_SCHEMA_CHARS} 字符上限，已拒绝启动`)
      }
      parameters = o.inputSchema as Record<string, unknown>
    }
    const annotations = normalizeMcpAnnotations(o.annotations)
    const permission = classifyMcpToolPermission(name, trustReadOnly, annotations)
    return {
      id: `mcp:${serverId}:${name}`,
      name,
      description,
      parameters,
      source: 'mcp',
      // MCP 工具权限：未显式信任该 Server 时一律 confirm（见 classifyMcpToolPermission）
      permission,
      // 破坏性/开放世界工具：进入 confirm 后也必须逐次询问，不允许会话级「总是允许」
      ...(permission === 'confirm' && mcpToolForceConfirm(name, annotations)
        ? { forceConfirm: true }
        : {}),
      ...(annotations ? { mcpAnnotations: annotations } : {}),
      mcpServerId: serverId
    }
  }

  private handleLog(serverId: string, stream: 'stdout' | 'stderr', line: string): void {
    const entry = this.runtimes.get(serverId)
    if (!entry) return
    entry.logBuffer.push(`[${stream}] ${line}`)
    if (entry.logBuffer.length > LOG_BUFFER_SIZE) {
      entry.logBuffer.shift()
    }
    const evt: McpServerLogEvent = {
      serverId,
      stream,
      line,
      timestamp: Date.now()
    }
    this.emit('log', evt)
  }

  private handleExit(id: string, code: number | null, signal: NodeJS.Signals | null, startToken: number): void {
    const entry = this.runtimes.get(id)
    if (!entry) return
    // 若是新的 start 流程触发的退出，忽略
    if (entry.startToken !== startToken) return
    if (entry.status === 'stopped') return // 主动停止导致的退出

    entry.client = null
    entry.toolsChangedUnsubscribe?.()
    entry.toolsChangedUnsubscribe = undefined
    entry.sseEndpointUnsubscribe?.()
    entry.sseEndpointUnsubscribe = undefined
    entry.tools = []
    entry.toolsTotal = 0
    entry.outputSchemaHashes = Object.create(null)
    // 崩溃时清除稳定运行定时器（未到稳定时长，计数器不复位）
    clearTimeout(entry.stableTimer)
    entry.stableTimer = undefined

    // 从未握手成功过的进程退出 = 配置/包本身有问题（404、命令不存在、缺依赖…）：
    // 重启只会把同一份错误重播几遍，还会让 lastError 变成误导性的「已达自动重启上限」。
    if (!entry.everRan) {
      entry.status = 'error'
      const detail = describeStartupExit(code, signal, entry.logBuffer)
      // 原始退出码/stderr 只进日志；界面拿到的是人话
      entry.lastError = humanizeMcpStartError(detail, entry.record)
      log.warn(`stdio 启动即退出，不自动重启: ${id} — ${detail}`)
      this.emitStatus(id, 'error', entry.lastError)
      return
    }

    // 自动重启（最多 3 次）
    if (entry.autoRestarts < MAX_AUTO_RESTART) {
      entry.autoRestarts++
      entry.status = 'starting'
      entry.lastError = `进程意外退出 (code=${code}, signal=${signal?.toString() ?? 'null'})，第 ${entry.autoRestarts} 次自动重启`
      this.emitStatus(id, 'starting', entry.lastError)
      // 异步重启，不阻塞 exit 回调。若旧启动 Promise 仍在飞行（握手阶段崩溃），
      // 先等其落定并移出 in-flight 表，否则 start() 会去重到旧 Promise 而不重新 spawn
      const inflight = this.startingPromises.get(id)
      const reboot = () =>
        this.start(id).catch((e) => {
          // start 内部已 emit error；这里再落一行日志，否则重启链在 main.log 里完全静默
          log.warn(`自动重启失败: ${id}`, errMsg(e))
        })
      // 用 then(onFulfilled, onRejected) 而非 finally：finally 会派生出一条同样 reject 的新 Promise，
      // 这里 void 丢弃后就是主进程未处理 Promise 拒绝（握手期崩溃时必现）。
      if (inflight) void inflight.then(reboot, reboot)
      else void reboot()
      return
    }

    entry.status = 'error'
    entry.lastError = '连接器多次意外退出，已暂停自动重试。请点「重试」；如果反复失败，可展开运行时日志查看详情。'
    this.emitStatus(id, 'error', entry.lastError)
  }

  private emitStatus(id: string, status: McpServerStatus, lastError?: string | null): void {
    const entry = this.runtimes.get(id)
    const tools = entry?.tools ?? []
    const evt: McpServerStatusEvent = {
      serverId: id,
      status,
      tools,
      toolsTotal: entry?.toolsTotal ?? 0,
      toolsHeldBack: Math.max(0, (entry?.toolsTotal ?? 0) - tools.length),
      lastError: lastError ?? entry?.lastError ?? null,
      pid: entry?.client?.pid
    }
    this.emit('status', evt)
  }

  /** 订阅状态变化 */
  onStatus(handler: (e: McpServerStatusEvent) => void): () => void {
    this.on('status', handler)
    return () => this.off('status', handler)
  }

  /** 订阅工具调用完成事件（供落库；manager 不直接碰调用记录的存储） */
  onCall(handler: (e: McpCallEvent) => void): () => void {
    this.on('call', handler)
    return () => this.off('call', handler)
  }

  /** 订阅工具定义变化告警（U-08 第三步；事件体不含任何 server 自报原文） */
  onDefinitionAlert(handler: (e: McpDefinitionAlertEvent) => void): () => void {
    this.on('definition-alert', handler)
    return () => this.off('definition-alert', handler)
  }

  /** 订阅异常调用频率告警（U-08 收尾；只告警不阻断，事件体不含自报原文） */
  onCallRateAlert(handler: (e: McpCallRateAlert) => void): () => void {
    this.on('call-rate-alert', handler)
    return () => this.off('call-rate-alert', handler)
  }

  /** 订阅日志 */
  onLog(handler: (e: McpServerLogEvent) => void): () => void {
    this.on('log', handler)
    return () => this.off('log', handler)
  }
}

export const mcpManager = new McpManager()
