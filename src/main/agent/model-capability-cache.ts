// Ollama 能力探测缓存：从真实 /api/show 读 tools / vision / context_length。
//
// 路由必须保持同步，所以这里分成两条路：
//  - getModelCapabilitiesSync()：同步读缓存，命中即返回；过期时后台刷新（stale-while-revalidate）
//  - refreshModelCapabilities()：唯一的出网入口，带 inflight 去重与短失败 TTL
// 探测失败永远返回 null，不抛给路由；拿不到证据时路由继续走保守口径（本地硬禁区不放行）。
import { providerRepo } from '../db/repositories/provider.repo'
import { normalizeBaseUrl } from '../providers/types'
import { providerFetch } from '../net/provider-fetch'

const POSITIVE_TTL_MS = 10 * 60 * 1000
const NEGATIVE_TTL_MS = 30 * 1000
const FETCH_TIMEOUT_MS = 4_000
const FETCH_MAX_BYTES = 2 * 1024 * 1024

export interface ModelCapabilitySnapshot {
  /** /api/show 明确列出 tools 类能力 */
  tools: boolean
  /** /api/show 明确列出 vision 类能力 */
  vision: boolean
  /** false=只探到 context_length，不能据此判定工具/视觉支持 */
  capabilitiesDeclared: boolean
  /** modelinfo 里 *context_length 的真实窗口；探不到为 null */
  contextTokens: number | null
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

function parseContextTokens(payload: Record<string, unknown>): number | null {
  const info = payload.modelinfo ?? payload.model_info
  if (!info || typeof info !== 'object' || Array.isArray(info)) return null
  for (const [name, raw] of Object.entries(info as Record<string, unknown>)) {
    if (!/context_length$/i.test(name)) continue
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return Math.floor(n)
  }
  return null
}

function parseShowResponse(raw: unknown): ModelCapabilitySnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const payload = raw as Record<string, unknown>
  const caps = Array.isArray(payload.capabilities)
    ? payload.capabilities.map(String)
    : null
  const contextTokens = parseContextTokens(payload)
  if (!caps && contextTokens == null) return null
  return {
    tools: caps?.some((c) => /^(tools?|tool[_-]?use|function[_-]?call(?:ing)?)$/i.test(c)) ?? false,
    vision: caps?.some((c) => /^(vision|image|multimodal)$/i.test(c)) ?? false,
    capabilitiesDeclared: caps !== null,
    contextTokens,
    fetchedAt: Date.now()
  }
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
      if (record && record.type === 'ollama' && record.enabled !== false) {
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
        if (res.ok) snapshot = parseShowResponse(await res.json())
      }
    } catch {
      // 网络/解析异常与「能力不支持」是两件事：这里只做冷却，不下结论。
    }
    if (entries.get(key) === current && current.epoch === epoch && global === globalEpoch) {
      current.snapshot = snapshot ?? current.snapshot
      current.nextProbeAt = Date.now() + (snapshot ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS)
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

/** 启动 / Ollama 启动后的预热；并发去重由 refreshModelCapabilities 负责。 */
export async function primeOllamaCapabilities(): Promise<void> {
  try {
    const providers = providerRepo.list().filter((p) => p.type === 'ollama' && p.enabled !== false)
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
    return
  }
  providerEpochs.set(providerId, epochOf(providerId) + 1)
  for (const [key, entry] of entries) {
    if (entry.providerId !== providerId) continue
    if (model && entry.model !== model) continue
    entries.delete(key)
  }
}
