// 本地模型能力探测缓存：从真实接口读 tools / vision / context_length。
//
// 路由必须保持同步，所以这里分成两条路：
//  - getModelCapabilitiesSync()：同步读缓存，命中即返回；过期时后台刷新（stale-while-revalidate）
//  - refreshModelCapabilities()：唯一的出网入口，带 inflight 去重与短失败 TTL
// 探测失败永远返回 null，不抛给路由；拿不到证据时路由继续走保守口径（本地硬禁区不放行）。
//
// P1-2：除 Ollama /api/show 外，也识别 LM Studio 的模型列表（/api/v0/models、/api/v1/models）：
//  - Ollama 预设（type=ollama）与用户手工配成本地 openai-compatible 的 LM Studio 都覆盖；
//  - 读到的真实窗口写进 detected-model-window 登记表，供同步的 resolveContextWindow 使用。
import { providerRepo } from '../db/repositories/provider.repo'
import { normalizeBaseUrl } from '../providers/types'
import { providerFetch } from '../net/provider-fetch'
import { isLoopbackHost, urlHost } from '../../shared/url-policy'
import { CONSERVATIVE_UNKNOWN_WINDOW_TOKENS } from '../../shared/model-window'
import {
  clearDetectedModelWindows,
  registerModelWindowProbeTrigger,
  setDetectedModelWindow
} from './detected-model-window'

const POSITIVE_TTL_MS = 10 * 60 * 1000
const NEGATIVE_TTL_MS = 30 * 1000
const FETCH_TIMEOUT_MS = 4_000
const FETCH_MAX_BYTES = 2 * 1024 * 1024

/** P1-2：上下文窗口这个数是从哪读来的（日志/排障用） */
export type ModelContextSource =
  | 'ollama-num-ctx'
  | 'ollama-modelinfo'
  | 'lmstudio-loaded'
  | 'lmstudio-max'

export interface ModelCapabilitySnapshot {
  /** /api/show 明确列出 tools 类能力 */
  tools: boolean
  /** /api/show 明确列出 vision 类能力 */
  vision: boolean
  /** false=只探到 context_length，不能据此判定工具/视觉支持 */
  capabilitiesDeclared: boolean
  /** 真实上下文窗口；Ollama 取 num_ctx > modelinfo.context_length，LM Studio 取 loaded > max */
  contextTokens: number | null
  /** 窗口来源；没有 contextTokens 时不带 */
  contextSource?: ModelContextSource
  fetchedAt: number
}

interface CacheEntry {
  providerId: string
  model: string
  snapshot?: ModelCapabilitySnapshot
  nextProbeAt: number
  inflight?: Promise<ModelCapabilitySnapshot | null>
  epoch: number
}

const entries = new Map<string, CacheEntry>()
const providerEpochs = new Map<string, number>()
let globalEpoch = 0

function keyOf(providerId: string, model: string): string {
  return `${providerId}::${model}`
}

function epochOf(providerId: string): number {
  return providerEpochs.get(providerId) ?? 0
}

/** 与 manager.getAdapter 的 localhost→127.0.0.1 口径一致，且只剥末尾一个 /v1。 */
function ollamaNativeBase(baseUrl: string): string {
  let base = normalizeBaseUrl(baseUrl).replace(/\/$/, '')
  try {
    const u = new URL(base)
    if (u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]') {
      u.hostname = '127.0.0.1'
      base = u.toString().replace(/\/$/, '')
    }
  } catch { /* 坏 URL 交给安全出网层报错 */ }
  return base.replace(/\/v1$/i, '')
}

function positiveInt(raw: unknown): number | null {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null
}

function parseContextTokens(payload: Record<string, unknown>): number | null {
  const info = payload.modelinfo ?? payload.model_info
  if (!info || typeof info !== 'object' || Array.isArray(info)) return null
  for (const [name, raw] of Object.entries(info as Record<string, unknown>)) {
    if (!/context_length$/i.test(name)) continue
    const n = positiveInt(raw)
    if (n) return n
  }
  return null
}

/**
 * Ollama 衍生模型（/api/create 带 num_ctx，如 create-context-model 那一路）的 /api/show
 * `parameters` 里会带 `num_ctx 8192`：这是服务端真正会用的窗口，优先于模型架构上限。
 */
function parseShowNumCtx(payload: Record<string, unknown>): number | null {
  const raw = payload.parameters
  if (typeof raw === 'string') {
    const m = raw.match(/(?:^|[\r\n])\s*num_ctx\s+(\d+)\s*(?=$|[\r\n])/i)
    return m?.[1] ? positiveInt(m[1]) : null
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return positiveInt((raw as Record<string, unknown>).num_ctx)
  }
  return null
}

function parseShowResponse(raw: unknown): ModelCapabilitySnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const payload = raw as Record<string, unknown>
  const caps = Array.isArray(payload.capabilities)
    ? payload.capabilities.map(String)
    : null
  const numCtx = parseShowNumCtx(payload)
  const modelInfoCtx = parseContextTokens(payload)
  const contextTokens = numCtx ?? modelInfoCtx
  const contextSource: ModelContextSource | undefined =
    numCtx != null ? 'ollama-num-ctx' : modelInfoCtx != null ? 'ollama-modelinfo' : undefined
  if (!caps && contextTokens == null) return null
  return {
    tools: caps?.some((c) => /^(tools?|tool[_-]?use|function[_-]?call(?:ing)?)$/i.test(c)) ?? false,
    vision: caps?.some((c) => /^(vision|image|multimodal)$/i.test(c)) ?? false,
    capabilitiesDeclared: caps !== null,
    contextTokens,
    ...(contextSource ? { contextSource } : {}),
    fetchedAt: Date.now()
  }
}

function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    return isLoopbackHost(urlHost(baseUrl))
  } catch {
    return false
  }
}

/** 默认 Ollama 端口（11434）在 /api/show 失败时不再猜 LM Studio；LM Studio 默认 1234 会走列表探测 */
function shouldTryLmStudioForOllama(baseUrl: string): boolean {
  try {
    const u = new URL(normalizeBaseUrl(baseUrl))
    return (u.port || (u.protocol === 'https:' ? '443' : '80')) !== '11434'
  } catch {
    return false
  }
}

/**
 * 解析 LM Studio 模型列表：
 *  - `loaded_context_length` 是当前已加载实例真正服务的窗口（最准）；
 *  - 未加载时只有 `max_context_length`（模型上限），按保守默认封顶，避免把 128k 当实际窗口用。
 */
function parseLmStudioResponse(
  raw: unknown,
  model: string
): { tokens: number; source: ModelContextSource } | null {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? ((raw as Record<string, unknown>).data ?? (raw as Record<string, unknown>).models)
      : null
  if (!Array.isArray(list)) return null
  const target = model.trim().toLowerCase()
  if (!target) return null
  const items = list.filter(
    (x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)
  )
  const idOf = (rec: Record<string, unknown>): string =>
    String(rec.id ?? rec.model ?? rec.name ?? '').trim().toLowerCase()
  let hit = items.find((rec) => idOf(rec) === target)
  if (!hit) {
    // 配置里可能只写短名，LM Studio 的 id 带 publisher 前缀（publisher/model）
    hit = items.find((rec) => {
      const id = idOf(rec)
      return !!id && (id.endsWith(`/${target}`) || target.endsWith(`/${id}`))
    })
  }
  if (!hit) return null
  const loaded = positiveInt(hit.loaded_context_length ?? hit.loadedContextLength)
  if (loaded) return { tokens: loaded, source: 'lmstudio-loaded' }
  const max = positiveInt(
    hit.max_context_length ?? hit.maxContextLength ?? hit.context_length ?? hit.contextLength
  )
  if (!max) return null
  return { tokens: Math.min(max, CONSERVATIVE_UNKNOWN_WINDOW_TOKENS), source: 'lmstudio-max' }
}

function parseLmStudioSnapshot(raw: unknown, model: string): ModelCapabilitySnapshot | null {
  const found = parseLmStudioResponse(raw, model)
  if (!found) return null
  return {
    tools: false,
    vision: false,
    capabilitiesDeclared: false,
    contextTokens: found.tokens,
    contextSource: found.source,
    fetchedAt: Date.now()
  }
}

async function probeLmStudio(baseUrl: string, model: string): Promise<ModelCapabilitySnapshot | null> {
  const base = ollamaNativeBase(baseUrl)
  for (const path of ['/api/v0/models', '/api/v1/models']) {
    try {
      const res = await providerFetch(
        `${base}${path}`,
        { method: 'GET' },
        { timeoutMs: FETCH_TIMEOUT_MS, maxBytes: FETCH_MAX_BYTES }
      )
      if (!res.ok) continue
      const snapshot = parseLmStudioSnapshot(await res.json(), model)
      if (snapshot) return snapshot
    } catch {
      // 单个端点不可用就试下一个；全失败按读不到处理
    }
  }
  return null
}

/**
 * 实际探测一台 Ollama 模型的真实能力。失败静默返回 null（并进入短 TTL 冷却），
 * 绝不把「探测不到」伪装成「模型不支持」。
 */
export async function refreshModelCapabilities(
  providerId: string,
  model: string,
): Promise<ModelCapabilitySnapshot | null> {
  if (!providerId || !model) return null
  const key = keyOf(providerId, model)
  let entry = entries.get(key)
  if (entry?.inflight) return entry.inflight
  // 失败后短 TTL 内不再打网络；成功缓存过期则继续走 SWR 刷新。
  if (entry && Date.now() < entry.nextProbeAt) return entry.snapshot ?? null
  if (!entry) {
    entry = { providerId, model, nextProbeAt: 0, epoch: epochOf(providerId) }
    entries.set(key, entry)
  }

  const epoch = entry.epoch
  const global = globalEpoch
  const current = entry
  const task = (async (): Promise<ModelCapabilitySnapshot | null> => {
    let snapshot: ModelCapabilitySnapshot | null = null
    try {
      const record = providerRepo.get(providerId)
      if (record && record.enabled !== false) {
        if (record.type === 'ollama') {
          let showSnapshot: ModelCapabilitySnapshot | null = null
          try {
            const url = `${ollamaNativeBase(record.baseUrl)}/api/show`
            const res = await providerFetch(
              url,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model, name: model })
              },
              { timeoutMs: FETCH_TIMEOUT_MS, maxBytes: FETCH_MAX_BYTES }
            )
            if (res.ok) showSnapshot = parseShowResponse(await res.json())
          } catch {
            // /api/show 不可用：若这个 ollama 预设其实是 LM Studio（1234），下面改读模型列表
          }
          snapshot = showSnapshot
          if ((!snapshot || snapshot.contextTokens == null) && shouldTryLmStudioForOllama(record.baseUrl)) {
            const lmStudio = await probeLmStudio(record.baseUrl, model)
            if (lmStudio) {
              snapshot = snapshot
                ? {
                    ...snapshot,
                    contextTokens: lmStudio.contextTokens,
                    contextSource: lmStudio.contextSource
                  }
                : lmStudio
            }
          }
        } else if (record.type === 'openai-compatible' && isLocalBaseUrl(record.baseUrl)) {
          // 用户手工把 LM Studio 配成 openai-compatible（本地回环）时同样尝试读真实窗口
          snapshot = await probeLmStudio(record.baseUrl, model)
        }
      }
    } catch {
      // 网络/解析异常与「能力不支持」是两件事：这里只做冷却，不下结论。
    }
    if (entries.get(key) === current && current.epoch === epoch && global === globalEpoch) {
      current.snapshot = snapshot ?? current.snapshot
      current.nextProbeAt = Date.now() + (snapshot ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS)
      if (snapshot) setDetectedModelWindow(providerId, model, snapshot.contextTokens)
    }
    return snapshot
  })()
  current.inflight = task
  void task.finally(() => {
    if (entries.get(key) === current) current.inflight = undefined
  })
  return task
}

/** 路由用的同步读：命中即返回；过期仍先返回旧值，同时后台去重刷新。 */
export function getModelCapabilitiesSync(
  providerId: string,
  model: string,
): ModelCapabilitySnapshot | undefined {
  const entry = entries.get(keyOf(providerId, model))
  if (!entry?.snapshot) return undefined
  if (!entry.inflight && Date.now() >= entry.nextProbeAt) {
    void refreshModelCapabilities(providerId, model)
  }
  return entry.snapshot
}

/** 启动 / Ollama 启动后的预热（含本地 LM Studio 形态）；并发去重由 refreshModelCapabilities 负责。 */
export async function primeOllamaCapabilities(): Promise<void> {
  try {
    const providers = providerRepo.list().filter(
      (p) =>
        p.enabled !== false &&
        (p.type === 'ollama' || (p.type === 'openai-compatible' && isLocalBaseUrl(p.baseUrl)))
    )
    await Promise.all(
      providers.flatMap((p) => p.models.map((model) => refreshModelCapabilities(p.id, model)))
    )
  } catch {
    // 预热是纯优化，失败不影响任何请求路径。
  }
}

/** 配置/模型变化时丢弃旧证据；带 id 时只丢该 provider，带 model 时只丢这一台。 */
export function invalidateModelCapabilities(providerId?: string, model?: string): void {
  if (!providerId) {
    globalEpoch++
    entries.clear()
    providerEpochs.clear()
    clearDetectedModelWindows()
    return
  }
  providerEpochs.set(providerId, epochOf(providerId) + 1)
  for (const [key, entry] of entries) {
    if (entry.providerId !== providerId) continue
    if (model && entry.model !== model) continue
    entries.delete(key)
  }
  clearDetectedModelWindows(providerId, model)
}

// P1-2：窗口解析发现本地模型还没有探测结果时懒触发一次（只对本地端点出网）。
registerModelWindowProbeTrigger((providerId, model) => {
  try {
    const record = providerRepo.get(providerId)
    if (!record || record.enabled === false) return
    const local =
      record.type === 'ollama' ||
      (record.type === 'openai-compatible' && isLocalBaseUrl(record.baseUrl))
    if (!local) return
    void refreshModelCapabilities(providerId, model)
  } catch {
    // provider 记录读不到时静默，窗口解析继续走保守默认
  }
})
