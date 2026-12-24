// MCP Streamable HTTP transport 客户端
//
// 实现 MCP 协议的 Streamable HTTP transport（POST + SSE 响应流）：
//  - 每个 JSON-RPC 请求 POST 到 server URL，Accept: text/event-stream
//  - 响应可能是 SSE 流（event: result / event: notification）或直接 JSON
//  - initialize 响应的 Mcp-Session-Id header 作为会话 ID，后续请求带上
//  - 通知（notifications）从响应流中提取并转发
//
// 安全边界：
//  - URL 已由 shared/schemas/mcp.ts 校验为 http(s)，站点策略默认拒绝清单外 host
//  - 所有请求走 safeFetch：逐次 DNS 校验 + IP pinning + 流式字节上限 + maxRedirects:0
//  - localhost/内网 server 仅在用户显式加入白名单时以 allowPrivateOrigin 放行
//  - 凭据头仅在目标 host 被站点策略放行时附带；跨 origin 一律不跟随跳转
//  - 连接超时 + SSE 事件字节上限，防恶意 server 巨事件内存耗尽
//  - 不做进程管理（无 spawn/exit），shutdown 仅发送协议级 shutdown 请求

import { EventEmitter } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { Readable } from 'node:stream'
import { errMsg, isAbortError } from '../error'
import { resolveAndValidate, safeFetch, SafeFetchError } from '../net/safe-fetch'
import { noteMcpHttpRequest } from './outbound-metrics'
import { LATEST_PROTOCOL_VERSION } from './protocol'
import {
  McpBusinessError,
  McpTransportError,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpTransportClient
} from './json-rpc'

/**
 * 解析 HTTP / SSE 回包中的 JSON-RPC 响应（外部协议边界）。
 * null / 原始值 / 数组 / 非 2.0 / 错误体畸形一律归为 protocol 错误：
 * 否则 `msg.error` 会抛 TypeError 被外层当成 'network'，触发 manager 无意义的 HTTP 重连重试。
 */
function parseJsonRpcResponse(text: string): JsonRpcResponse {
  let msg: unknown
  try {
    msg = JSON.parse(text)
  } catch {
    throw new McpTransportError('protocol', 'JSON-RPC 响应不是合法 JSON')
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    throw new McpTransportError('protocol', 'JSON-RPC 响应不是对象')
  }
  const obj = msg as Record<string, unknown>
  if (obj.jsonrpc !== '2.0' || (!('result' in obj) && !('error' in obj))) {
    throw new McpTransportError('protocol', 'JSON-RPC 响应格式非法')
  }
  if (obj.error !== undefined) {
    const err = obj.error as { code?: unknown; message?: unknown } | null
    if (
      !err ||
      typeof err !== 'object' ||
      typeof err.code !== 'number' ||
      typeof err.message !== 'string'
    ) {
      throw new McpTransportError('protocol', 'JSON-RPC 错误对象格式非法')
    }
    throw new McpBusinessError(err.code, err.message)
  }
  return obj as unknown as JsonRpcResponse
}

export interface HttpTransportOptions {
  url: string
  /** 每个请求的超时（ms），默认 30000 */
  requestTimeout?: number
  /** SSE 单事件/响应体最大字节数，默认 32MB（与 stdio 对齐） */
  maxLineBytes?: number
  /** 自定义请求头（如 Authorization）；协议头（Content-Type/Accept/Mcp-Session-Id）后写优先，不可被覆盖 */
  headers?: Record<string, string>
  /**
   * 动态鉴权头（v78 OAuth）：每次请求前调用，返回值里的 Authorization 覆盖静态 headers。
   * 抛错即中止本次请求（由 manager 转成「需要重新授权」的人话）。
   */
  resolveAuth?: () => Promise<Record<string, string>>
  /**
   * 站点策略钩子（由 manager 注入）：每次发请求前判这个 URL 能不能连，抛错即拒发。
   * 返回值是「显式放行私网的目标 origin」（无则 undefined），透传给 safeFetch 的
   * allowPrivateOrigin，避免白名单外域名解析到内网时被放行。
   * 做成注入而不是在这里 import 策略模块，是为了让 transport 保持零依赖——
   * 策略要读 app_config（→ 数据库 → electron），不该把协议层单元测试一起拖进去。
   */
  checkHostAllowed?: (url: string) => string | undefined | void
  /** 目标 host 未被站点策略放行时，用户配置的凭据头一律不附带 */
  credentialsAllowed?: boolean
  /**
   * W3C trace 头钩子（由 manager 注入，U-08 收尾）：每次请求前取当前 run 的
   * `traceparent`（无 run 上下文返回 undefined → 不发头）。同样走注入而非 import
   * ——trace 派生要读 run 异步上下文（agent/run-context），不把协议层测试拖进去。
   * traceparent 不是凭据头（只有无密钥的 trace/span id），不参与凭据剥离。
   */
  traceHeaders?: () => Record<string, string> | undefined
}

/** 鉴权失败（401/403）：只带状态码，不带任何 token/响应体 */
export class McpAuthError extends McpTransportError {
  readonly status: number
  constructor(status: number) {
    super('auth', '服务端拒绝了当前授权，需要重新授权。')
    this.name = 'McpAuthError'
    this.status = status
  }
}

/** 单条 SSE 事件的最大字节数（与 stdio NDJSON 上限对齐） */
export const DEFAULT_MAX_BYTES = 32 * 1024 * 1024

/** 单次 POST 请求体最大字节数（防巨型请求撑爆内存/网络） */
const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024

/** SSE 持久通道重连初始退避（ms） */
const SSE_RECONNECT_INITIAL_MS = 1_000
/** SSE 持久通道重连退避上限（ms） */
const SSE_RECONNECT_MAX_MS = 30_000

/**
 * 解析 SSE 流的异步生成器：从 ReadableStream 按 \n\n 切分事件，
 * 每个事件返回 { event, data }。
 *
 * 字节上限在「事件分隔符到达前」的累积阶段生效：pendingBytes 超过 maxBytes
 * 立即抛错终止请求（HTTP 单请求作用域，无需像 stdio 长连接那样丢弃单行保活），
 * 防止恶意 server 持续发送不含空行的数据导致 buffer 无界增长。
 */
export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number
): AsyncGenerator<{ event: string; data: string }> {
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  /** 当前缓冲区（尚未切分的不完整事件）的 UTF-8 字节数 */
  let pendingBytes = 0
  const reader = stream.getReader()

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      // SSE 规范允许 CRLF/CR 换行；统一归一化后再按空行切分，否则 \r\n\r\n 永远匹配不到 \n\n。
      // 块尾悬空的 \r 留到下一块，避免 \r|\n 被拆包时凭空造出空行（会触发 protocol error）。
      const trailingCR = buffer.endsWith('\r')
      if (trailingCR) buffer = buffer.slice(0, -1)
      buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
      if (trailingCR) buffer += '\r'
      pendingBytes = Buffer.byteLength(buffer, 'utf8')
      if (pendingBytes > maxBytes) {
        // 不回显任何内容，防错误路径把巨串带入日志
        throw new McpTransportError('protocol', `SSE 事件超过 ${maxBytes} 字节上限，已终止响应读取`)
      }

      // SSE 事件以空行（\n\n）分隔
      let sepIndex: number
      while ((sepIndex = buffer.indexOf('\n\n')) !== -1) {
        const rawEvent = buffer.slice(0, sepIndex)
        buffer = buffer.slice(sepIndex + 2)
        // 剩余缓冲区按实际字节数重新计数（精确，事件数量级合理时成本可忽略）
        pendingBytes = Buffer.byteLength(buffer, 'utf8')

        let event = 'message'
        const dataLines: string[] = []
        for (const line of rawEvent.split('\n')) {
          if (line.startsWith('event:')) {
            event = line.slice(6).trim()
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart())
          }
          // 忽略 comment（: 开头）和其他字段
        }
        const data = dataLines.join('\n')
        if (Buffer.byteLength(data, 'utf8') > maxBytes) continue // 防御性丢弃
        yield { event, data }
      }
    }
    // 流结束时缓冲区剩余内容为不完整事件，忽略
  } finally {
    reader.releaseLock()
  }
}

interface DnsPinnedSseResponse {
  status: number
  headers: Record<string, string>
  body: ReadableStream<Uint8Array>
}

/**
 * 体检第四批 F1：SSE 持久连接如果用裸 fetch，会在 TCP 层重新做 DNS 解析，
 * resolveAndValidate 的校验结果被丢弃、造成 TOCTOU（DNS 重绑定）窗口。
 *
 * 安全口径：resolveAndValidate 先拿校验过的 IP → node:http(s) 直接连那个 IP，
 * TLS servername + Host 头保留原域名让证书校验通过（safeFetch POST 同口径）。
 * fetch redirect:'error' 同口径：手动看 location 头，有跳转直接拒。
 */
async function dnsPinnedSseGet(
  u: URL,
  verifiedIp: string,
  headers: Record<string, string>,
  signal?: AbortSignal
): Promise<DnsPinnedSseResponse> {
  const mod = u.protocol === 'https:' ? https : http
  const pathname = u.pathname + (u.search || '')
  const hostHeader = u.host // 包含 port（如果有），跟 safeFetch 同口径

  return new Promise<DnsPinnedSseResponse>((resolve, reject) => {
    const req = mod.request({
      method: 'GET',
      hostname: verifiedIp,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: pathname,
      headers: { ...headers, host: hostHeader },
      servername: u.hostname, // TLS SNI 用原域名（证书校验按它走）
    }, (res) => {
      // fetch redirect:'error' 同口径
      const location = res.headers['location']
      if (location) {
        req.destroy()
        reject(new Error(`SSE 重定向被拒（同 fetch redirect:'error' 口径）: ${location}`))
        return
      }
      resolve({
        status: res.statusCode ?? 0,
        headers: Object.fromEntries(
          Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(',') : String(v)])
        ),
        body: Readable.toWeb(res) as ReadableStream<Uint8Array>,
      })
    })

    req.on('error', reject)
    req.on('timeout', () => { req.destroy(new Error('SSE DNS-pinned request timeout')) })

    if (signal) {
      if (signal.aborted) req.destroy()
      else signal.addEventListener('abort', () => req.destroy(), { once: true })
    }

    req.end()
  })
}

/**
 * 有界读取整个响应体：累积字节超过 maxBytes 立即抛错，
 * 防止 `res.text()` 把恶意 server 的超大响应整体读进内存。
 */
export async function readBoundedBody(
  res: Response,
  maxBytes: number
): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        throw new McpTransportError('protocol', `响应体超过 ${maxBytes} 字节上限，已终止读取`)
      }
      parts.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(parts).toString('utf8')
}

/** safeFetch 已按 maxBytes 流式读体；这里再做一次防御性检查并把 Buffer 转成文本 */
function boundedText(body: Buffer, maxBytes: number): string {
  if (body.byteLength > maxBytes) {
    throw new McpTransportError('protocol', `响应体超过 ${maxBytes} 字节上限，已终止读取`)
  }
  return body.toString('utf8')
}

/** 把 safeFetch 缓冲的响应体喂给 SSE 解析器（本传输的 SSE 是单次请求的有界响应） */
function parseSseBody(body: Buffer, maxBytes: number): AsyncGenerator<{ event: string; data: string }> {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (body.byteLength > 0) controller.enqueue(body)
      controller.close()
    }
  })
  return parseSseStream(stream, maxBytes)
}

export class HttpJsonRpcClient implements McpTransportClient {
  private nextId = 1
  private closed = false
  private sessionId: string | null = null
  /** U-09：本次连接实际采用的协议版本（默认最新受支持版本，协商后由 manager 对齐） */
  private protocolVersion: string = LATEST_PROTOCOL_VERSION
  private emitter = new EventEmitter()
  /** 当前正在进行的请求的 AbortController（shutdown 时统一中止） */
  private inflight = new Set<AbortController>()

  // ---------- SSE 持久 endpoint 通知通道 ----------
  /** SSE 持久连接的 AbortController */
  private sseAbortController?: AbortController
  /** 重连定时器（指数退避，1s → 2s → ... → 30s） */
  private sseReconnectTimer?: ReturnType<typeof setTimeout>
  /** 上次成功连接到的 endpoint URL（避免重复连接同一个 URL） */
  private sseLastEndpoint?: string
  /** 下次重连延迟（ms） */
  private sseReconnectDelay = SSE_RECONNECT_INITIAL_MS

  constructor(private readonly opts: HttpTransportOptions) {}

  /** 凭据头：host 未被策略放行时一律剥离，防止跨 origin 泄露 */
  private static readonly CREDENTIAL_HEADERS = new Set([
    'authorization',
    'proxy-authorization',
    'cookie',
    'set-cookie',
    'x-api-key',
    'api-key'
  ])

  /** 组装请求头：trace 头最前，自定义头其次，OAuth 动态头再次，协议头后写优先 */
  private buildHeaders(authHeaders?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      // traceparent 每请求现取（span-id 每次不同）；用户显式配了同名头时以用户为准
      ...(this.opts.traceHeaders?.() ?? {}),
      ...(this.opts.headers ?? {}),
      ...(authHeaders ?? {})
    }
    if (this.opts.credentialsAllowed === false) {
      for (const k of Object.keys(headers)) {
        if (HttpJsonRpcClient.CREDENTIAL_HEADERS.has(k.toLowerCase())) delete headers[k]
      }
    }
    headers['Content-Type'] = 'application/json'
    headers.Accept = 'text/event-stream'
    // MCP Streamable HTTP 要求每个请求显式带协议版本（网关据此路由/计量）。
    // U-09：默认最新受支持版本；initialize 协商完成后由 manager 通过 setProtocolVersion
    // 对齐到本次连接实际采用的版本（旧 server 回退到旧 era 时头随之回落）。
    // 用户自定义头在前，协议头在此后写覆盖，防误配。
    headers['MCP-Protocol-Version'] = this.protocolVersion
    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId
    }
    return headers
  }

  /**
   * U-09：initialize 协商完成后，把本次连接实际采用的协议版本同步给传输层。
   * 仅接受短 ASCII（与协议层收窄口径一致），防止任意串进请求头。
   */
  setProtocolVersion(version: string): void {
    if (typeof version === 'string' && version.length > 0 && version.length <= 32 && /^[A-Za-z0-9._-]+$/.test(version)) {
      this.protocolVersion = version
    }
  }

  private async authHeaders(): Promise<Record<string, string> | undefined> {
    return this.opts.resolveAuth ? this.opts.resolveAuth() : undefined
  }

  /**
   * 站点策略钩子：拒绝时抛错，返回仅对该 origin 生效的私网放行标记。
   * 必须按**实际连接目标**调用：Mcp-Endpoint / endpoint 事件可能给出与 server URL 不同的
   * origin，若沿用原 URL 的判断结果，私网放行会被错误继承到 attacker 指定的地址。
   */
  private checkHostAllowed(url: string = this.opts.url): string | undefined {
    const allowedOrigin = this.opts.checkHostAllowed?.(url)
    return typeof allowedOrigin === 'string' ? allowedOrigin : undefined
  }

  /** http 传输无本地进程，pid 恒为 undefined */
  get pid(): number | undefined {
    return undefined
  }

  get transportClosed(): boolean {
    return this.closed
  }

  /** http 传输无需预连接，spawn 仅做空操作（与 stdio 接口对齐） */
  async spawn(): Promise<void> {
    // no-op：http 连接在每次 request 时按需建立
  }

  /**
   * 发送 JSON-RPC 请求并等待响应。
   * 支持两种响应形态：
   *  1. Content-Type: application/json —— 直接解析为 JSON-RPC 响应
   *  2. Content-Type: text/event-stream —— 解析 SSE，等待 event: result
   */
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('HTTP 传输通道已关闭'))
    }

    const id = this.nextId++
    const req: JsonRpcRequest = { jsonrpc: '2.0', id, method, params }
    const body = JSON.stringify(req)
    if (Buffer.byteLength(body, 'utf8') > MAX_REQUEST_BODY_BYTES) {
      return Promise.reject(new Error(`请求体超过 ${MAX_REQUEST_BODY_BYTES} 字节上限`))
    }

    const timeout = timeoutMs ?? this.opts.requestTimeout ?? 30000
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    this.inflight.add(controller)

    const cleanup = () => {
      clearTimeout(timer)
      this.inflight.delete(controller)
    }

    return (async (): Promise<T> => {
      try {
        const headers = this.buildHeaders(await this.authHeaders())

        // 站点策略（默认拒绝清单外 host）：每次请求前判，拒绝时抛错给调用方。
        // 返回值只包含「白名单内 origin」，safeFetch 会以它做私网放行并逐跳 DNS 校验。
        const allowPrivateOrigin = this.checkHostAllowed()
        noteMcpHttpRequest()

        const maxBytes = this.opts.maxLineBytes ?? DEFAULT_MAX_BYTES
        const res = await safeFetch(this.opts.url, {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
          timeoutMs: timeout,
          maxBytes,
          maxRedirects: 0, // 等价于 redirect:'error'：任何跳转都拒绝，防 SSRF/凭据外送
          useProxy: true,
          allowPrivateOrigin
        })

        // 401/403 只报状态码：不解析/不回显响应体，避免把 OAuth 错误详情或 token 带进日志
        if (res.status === 401 || res.status === 403) {
          throw new McpAuthError(res.status)
        }
        // 非 2xx 一律不算成功：错误页/网关响应不得推进 session、endpoint，也不得被当 JSON-RPC 解析。
        if (res.status < 200 || res.status >= 300) {
          throw new McpTransportError('network', `MCP HTTP ${res.status}`)
        }

        // 提取 session ID（initialize 响应通常带 Mcp-Session-Id；safeFetch 头名为小写）
        const sid = res.headers['mcp-session-id']
        if (sid) this.sessionId = sid

        // Mcp-Endpoint 头：server 宣告持久 SSE 通知通道（initialize 响应最常见，但后续请求
        // 也可能返回——每次都更新，让 transport 自适应 endpoint 迁移）
        const endpointHeader = res.headers['mcp-endpoint']?.trim()
        if (endpointHeader) this.maybeConnectSseEndpoint(endpointHeader)

        const contentType = res.headers['content-type'] ?? ''

        // 形态 1：直接 JSON 响应（有界读取）
        if (contentType.includes('application/json')) {
          return parseJsonRpcResponse(boundedText(res.body, maxBytes)).result as T
        }

        // 形态 2：SSE 流（safeFetch 已流式收满并有界，交由 SSE 解析器提取事件）
        if (contentType.includes('text/event-stream')) {
          for await (const evt of parseSseBody(res.body, maxBytes)) {
            if (evt.event === 'result') {
              return parseJsonRpcResponse(evt.data).result as T
            }
            if (evt.event === 'notification') {
              try {
                const n = JSON.parse(evt.data) as JsonRpcNotification
                this.emitter.emit('notification', n)
              } catch {
                // 通知解析失败忽略，不影响请求响应
              }
            }
            // server 在单次请求 SSE 里直接推 endpoint：emit 给 manager + 尝试连持久通道
            if (evt.event === 'endpoint') {
              const url = this.handleEndpointEvent(evt.data)
              if (url) {
                this.emitter.emit('endpoint', url)
                this.maybeConnectSseEndpoint(url)
              }
            }
          }
          throw new McpTransportError('protocol', 'SSE 流结束未收到 result 事件')
        }

        // 未知 Content-Type：尝试当 JSON 解析（同样有界读取）
        const text = boundedText(res.body, maxBytes)
        return parseJsonRpcResponse(text).result as T
      } catch (e) {
        // 已分类的错误原样透传；OAuth 服务的「需重新授权」错误也原样透传
        if (e instanceof McpTransportError || e instanceof McpBusinessError) throw e
        if (e instanceof Error && e.name === 'McpOauthAuthRequiredError') throw e
        if (
          isAbortError(e) ||
          (e instanceof SafeFetchError && controller.signal.aborted)
        ) {
          throw new McpTransportError('timeout', `JSON-RPC 请求超时: ${method} (${timeout}ms)`)
        }
        // safeFetch 网络/SSRF 失败 / JSON 响应体畸形：连接级失败
        throw new McpTransportError(e instanceof SyntaxError ? 'protocol' : 'network', errMsg(e))
      } finally {
        cleanup()
      }
    })()
  }

  /** 发送通知（POST，不等响应） */
  notify(method: string, params?: unknown): void {
    if (this.closed) return
    const notif: JsonRpcNotification = { jsonrpc: '2.0', method, params }
    const body = JSON.stringify(notif)
    if (Buffer.byteLength(body, 'utf8') > MAX_REQUEST_BODY_BYTES) return

    // 通知没有失败回传通道：被站点策略拒了就静默放弃，与网络失败同一口径。
    // 必须放在创建 AbortController 之前——早退也要清干净，不能留下永不中止的 inflight。
    let allowPrivateOrigin: string | undefined
    try {
      allowPrivateOrigin = this.checkHostAllowed()
    } catch {
      return
    }
    noteMcpHttpRequest()

    const timeout = this.opts.requestTimeout ?? 30000
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    this.inflight.add(controller)

    void (async () => {
      try {
        const headers = this.buildHeaders(await this.authHeaders())
        await safeFetch(this.opts.url, {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
          timeoutMs: timeout,
          maxBytes: this.opts.maxLineBytes ?? DEFAULT_MAX_BYTES,
          maxRedirects: 0,
          useProxy: true,
          allowPrivateOrigin
        })
      } catch {
        // 通知失败静默忽略（含取不到授权头）
      } finally {
        clearTimeout(timer)
        this.inflight.delete(controller)
      }
    })()
  }

  onNotification(handler: (n: JsonRpcNotification) => void): () => void {
    this.emitter.on('notification', handler)
    return () => this.emitter.off('notification', handler)
  }

  /**
   * 优雅关闭：先发协议级 shutdown 请求（尽力而为），再中止所有进行中的请求。
   * 注意 shutdown 请求必须在置 closed 之前发出——request 入口对 closed 通道直接拒绝，
   * 若先标记 closed，协议消息永远发不出去（http 无本地进程可杀，只能走协议通知）。
   */
  async shutdown(timeoutMs = 3000): Promise<void> {
    if (this.closed) return

    // shutdown 请求自带 timeoutMs，完成/超时后其 controller 已从 inflight 移除
    try {
      await this.request('shutdown', undefined, timeoutMs)
    } catch (e) {
      console.debug('[http.shutdown] shutdown 请求失败:', e)
      // 服务器未响应/不支持无关紧要：HTTP 无本地进程需要回收
    }

    // 先断开 SSE 持久通道（它不参与 inflight，需要单独清理）
    this.disconnectSseEndpoint()

    this.closed = true
    for (const c of this.inflight) {
      try { c.abort() } catch (e) { console.debug('[http.shutdown] inflight abort 失败:', e) }
    }
    this.inflight.clear()
  }

  // ========================================================================
  // SSE 持久 endpoint 通知通道
  // ========================================================================

  /**
   * 订阅 server 通过持久 SSE 推送的 endpoint 事件。
   * 收到时 url 字符串参数就是新的 endpoint 地址。manager 通常在此时
   * 触发 tools/list 主动刷新工具面（无需等下一次 POST 请求）。
   */
  onEndpoint(handler: (url: string) => void): () => void {
    this.emitter.on('endpoint', handler)
    return () => this.emitter.off('endpoint', handler)
  }

  /**
   * 解析 SSE 事件里的 endpoint 数据：JSON 格式 `{ endpoint: "https://..." }`，
   * 也接受裸 URL 字符串。非法格式返回 undefined（静默忽略，不破坏流程）。
   */
  private handleEndpointEvent(data: unknown): string | undefined {
    let url: unknown
    if (typeof data === 'string') {
      // 尝试当 JSON 解析；失败也接受裸字符串 URL
      try {
        const parsed = JSON.parse(data) as Record<string, unknown>
        url = parsed?.endpoint
        if (!url && typeof parsed === 'string') url = parsed
      } catch {
        url = data.trim() || undefined
      }
    } else if (data && typeof data === 'object') {
      url = (data as Record<string, unknown>).endpoint
    }
    if (typeof url !== 'string' || !url.trim()) return undefined
    return url.trim()
  }

  /** 判断并建立/切换 SSE 持久通道：同一个 endpoint 不重复连，新 endpoint 则先断旧再连新 */
  private maybeConnectSseEndpoint(url: string): void {
    if (this.closed) return
    try {
      const u = new URL(url)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return
    } catch {
      return
    }
    if (url === this.sseLastEndpoint) return
    // 新 endpoint：先断开旧连接（如果有），再连新的
    this.disconnectSseEndpoint()
    this.connectSseEndpoint(url)
  }

  /**
   * 建立到 endpoint URL 的持久 SSE GET 长连接。
   * 安全边界：
   *  - 先用 resolveAndValidate 做 DNS 实 IP 校验（与 safeFetch 同口径防 SSRF/重绑定）
   *  - checkHostAllowed 站点策略必须放行
   *  - fetch 只带协议头（MCP-Protocol-Version / Mcp-Session-Id / Accept），不带任何凭据头
   *  - parseSseStream 按 DEFAULT_MAX_BYTES（32MB）上限截断
   *  - redirect:'error' 防跨 host 跳转
   */
  private connectSseEndpoint(url: string): void {
    this.sseLastEndpoint = url
    this.sseReconnectDelay = SSE_RECONNECT_INITIAL_MS
    const ac = new AbortController()
    this.sseAbortController = ac
    // 每次 await 期间都可能被 endpoint 切换 / disconnectSseEndpoint 取代：
    // 过期的旧连接不得清掉新连接的 sseAbortController / sseLastEndpoint，也不得回连旧地址
    const isCurrent = () => this.sseAbortController === ac && !this.closed

    void (async () => {
      let res: DnsPinnedSseResponse
      try {
        // 站点策略（与 POST 请求同口径：Mcp-Endpoint 头可能来自任何 server，
        // 必须再次判站点策略，防止恶意 server 把端点指向白名单外的 host）
        let allowPrivateOrigin: string | undefined
        try {
          // 关键：按 endpoint URL 重新判，而不是复用原 server URL 的放行结果。
          allowPrivateOrigin = this.checkHostAllowed(url)
        } catch {
          // 策略直接拒绝：不重连、不重试——需要用户先把 host 加入白名单
          if (!isCurrent()) return
          this.sseLastEndpoint = undefined
          this.sseAbortController = undefined
          return
        }

        // DNS 实 IP 校验（resolveAndValidate 会逐次解析并校验地址不落私网/环回）
        const u = new URL(url)
        let verifiedIp: string
        try {
          verifiedIp = await resolveAndValidate(u, !!allowPrivateOrigin)
        } catch {
          if (!isCurrent()) return
          // DNS 校验失败：断 SSE 通道；指数退避重连
          this.sseLastEndpoint = undefined
          this.sseAbortController = undefined
          this.scheduleSseReconnect(url)
          return
        }

        const headers: Record<string, string> = {
          Accept: 'text/event-stream',
          'MCP-Protocol-Version': this.protocolVersion
        }
        if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId

        // 体检第四批 F1：用 dnsPinnedSseGet 替代裸 fetch，TCP 连接钉住已校验的 verifiedIp，
        // TLS SNI + Host 头保留原域名。与 safeFetch POST 同口径（safeFetch 也是这么做的）。
        res = await dnsPinnedSseGet(u, verifiedIp, headers, ac.signal)
      } catch (e) {
        if (isAbortError(e) || !isCurrent()) return // disconnectSseEndpoint/新连接主动取代，正常退出
        // 网络/DNS 失败：指数退避重连
        this.sseLastEndpoint = undefined
        this.sseAbortController = undefined
        this.scheduleSseReconnect(url)
        return
      }
      if (!isCurrent()) {
        ac.abort()
        return
      }

      if (res.status < 200 || res.status >= 300) {
        // 非 2xx：指数退避重连
        if (!isCurrent()) return
        this.sseLastEndpoint = undefined
        this.sseAbortController = undefined
        this.scheduleSseReconnect(url)
        return
      }

      // 成功连上：消费 SSE 流
      try {
        for await (const evt of parseSseStream(res.body, DEFAULT_MAX_BYTES)) {
          if (evt.event === 'endpoint') {
            const newUrl = this.handleEndpointEvent(evt.data)
            if (newUrl) {
              // 先 emit 给 manager（它可能据此触发 tools/list 或切 endpoint）
              this.emitter.emit('endpoint', newUrl)
              if (newUrl !== this.sseLastEndpoint) {
                // server 要求切换 endpoint：断开当前连接、连新地址
                this.disconnectSseEndpoint()
                this.connectSseEndpoint(newUrl)
                return
              }
            }
          }
          // 其他 event（notification 等）暂不在此通道处理——单次 POST 的 SSE 响应已覆盖
        }
        // 流干净结束（server 主动关）：指数退避重连
      } catch (e) {
        if (isAbortError(e)) return
        // 解析错误或传输中断：指数退避重连
      }

      // 断开后指数退避重连
      if (!isCurrent()) return
      this.sseLastEndpoint = undefined
      this.sseAbortController = undefined
      if (!this.closed) this.scheduleSseReconnect(url)
    })()
  }

  /** 断开 SSE 持久通道：中止 AbortController、清掉定时器、重置状态 */
  private disconnectSseEndpoint(): void {
    if (this.sseReconnectTimer) {
      clearTimeout(this.sseReconnectTimer)
      this.sseReconnectTimer = undefined
    }
    if (this.sseAbortController) {
      try { this.sseAbortController.abort() } catch (e) { console.debug('[disconnectSseEndpoint] sseAbort 失败:', e) }
      this.sseAbortController = undefined
    }
    this.sseLastEndpoint = undefined
    this.sseReconnectDelay = SSE_RECONNECT_INITIAL_MS
  }

  /**
   * 指数退避重连定时器：1s → 2s → 4s → ... → 30s 上限，
   * 每次重新从 url 开始连（可能在连接过程中被新的 endpoint 头覆盖）。
   */
  private scheduleSseReconnect(url: string): void {
    if (this.closed) return
    if (this.sseReconnectTimer) clearTimeout(this.sseReconnectTimer)
    const delay = Math.min(this.sseReconnectDelay, SSE_RECONNECT_MAX_MS)
    this.sseReconnectDelay = Math.min(this.sseReconnectDelay * 2, SSE_RECONNECT_MAX_MS)
    this.sseReconnectTimer = setTimeout(() => {
      this.sseReconnectTimer = undefined
      if (!this.closed && !this.sseAbortController) {
        this.connectSseEndpoint(url)
      }
    }, delay)
  }
}
