// P1-1：按 provider::model 持久化「真实 usage / 估算」校准系数。
//
// 纯数学在 token-estimate.ts（避免 DB 依赖污染纯估算模块），这里只做三件事：
//   1. 从 app_config 读/写系数表（JSON，最多 32 条，按最近更新淘汰）；
//   2. 把一次 LLM 调用的真实 prompt tokens 归一后记成样本；
//   3. 给规划/治理/路由调用方提供同步读的 factor（读不到按 1，不影响旧行为）。
//
// 真实输入口径差异：
//   - OpenAI 兼容 / Gemini：promptTokens 已包含缓存命中（cachedTokens 是子集）；
//   - Anthropic 原生：input_tokens 不含 cache_read_input_tokens，需要相加才是整段输入。
//     （适配器目前不采集 cache_creation_input_tokens，首次建缓存那一发会略偏低；由 EWMA
//      与 [0.5, 2.0] 夹逼吸收，后续命中缓存的样本会把系数拉回正常。）
// 取不到 provider 记录（DB 未开、测试桩、配置被删）时按非 Anthropic 处理，绝不抛给主链路。
import { appConfigRepo } from '../db/repositories/app-config.repo'
import { providerRepo } from '../db/repositories/provider.repo'
import {
  TOKEN_CALIBRATION_MAX_FACTOR,
  TOKEN_CALIBRATION_MIN_FACTOR,
  nextTokenCalibration,
  type TokenCalibrationEntry
} from './token-estimate'

export const TOKEN_CALIBRATION_STORE_KEY = 'token_calibration'
export const TOKEN_CALIBRATION_MAX_ENTRIES = 32

export interface UsageLike {
  promptTokens?: number
  cachedTokens?: number
}

function keyOf(providerId: string, model: string): string {
  return `${providerId}::${model}`
}

function pruneEntries(entries: Map<string, TokenCalibrationEntry>): Map<string, TokenCalibrationEntry> {
  if (entries.size <= TOKEN_CALIBRATION_MAX_ENTRIES) return entries
  const sorted = [...entries.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt)
  return new Map(sorted.slice(0, TOKEN_CALIBRATION_MAX_ENTRIES))
}

function parseStoredEntries(raw: string | null): Map<string, TokenCalibrationEntry> {
  const out = new Map<string, TokenCalibrationEntry>()
  if (!raw) return out
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return out
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!key || !value || typeof value !== 'object' || Array.isArray(value)) continue
    const v = value as Record<string, unknown>
    const factor = Number(v.factor)
    const samples = Number(v.samples)
    const updatedAt = Number(v.updatedAt)
    if (!Number.isFinite(factor) || factor < TOKEN_CALIBRATION_MIN_FACTOR || factor > TOKEN_CALIBRATION_MAX_FACTOR) {
      continue
    }
    if (!Number.isFinite(samples) || samples < 1) continue
    out.set(key, {
      factor: Math.round(factor * 10000) / 10000,
      samples: Math.floor(samples),
      updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0
    })
  }
  return pruneEntries(out)
}

// 进程级读缓存：app_config 读本身有缓存，但解析 JSON 每步都做没必要。
// 读库失败（DB 未开/测试桩）时不缓存空表，下次调用继续尝试；写入后同步更新内存。
let cache: Map<string, TokenCalibrationEntry> | null = null

function loadEntries(): Map<string, TokenCalibrationEntry> | null {
  if (cache) return cache
  try {
    cache = parseStoredEntries(appConfigRepo.get(TOKEN_CALIBRATION_STORE_KEY))
    return cache
  } catch {
    return null
  }
}

function persistEntries(entries: Map<string, TokenCalibrationEntry>): void {
  try {
    appConfigRepo.set(TOKEN_CALIBRATION_STORE_KEY, JSON.stringify(Object.fromEntries(entries)))
  } catch {
    // 持久化失败只影响下次启动的冷启动系数，本次进程内仍用内存里的最新系数
  }
}

/** 同步读某台模型的校准系数；没有样本/读库失败返回 undefined（调用方按 1 处理）。 */
export function getTokenCalibrationFactor(providerId: string, model: string): number | undefined {
  if (!providerId || !model) return undefined
  const entries = loadEntries()
  const entry = entries?.get(keyOf(providerId, model))
  return entry && Number.isFinite(entry.factor) ? entry.factor : undefined
}

/** 记一次样本（估算值必须与真实 usage 对应同一次请求，且为未校准的原始估算）。 */
export function recordTokenCalibration(
  providerId: string,
  model: string,
  estimatedTokens: number,
  actualPromptTokens: number,
  now = Date.now()
): TokenCalibrationEntry | null {
  if (!providerId || !model) return null
  try {
    // 读库失败（loadEntries 返回 null）时不能拿空表当基线再落盘：那样会把 app_config 里
    // 其它模型已有的系数整表覆盖成只剩这一条，也违背「读库失败不缓存空表、下次继续尝试」口径
    const entries = loadEntries()
    if (!entries) return null
    const key = keyOf(providerId, model)
    const next = nextTokenCalibration(entries.get(key), estimatedTokens, actualPromptTokens, now)
    if (!next) return null
    entries.set(key, next)
    cache = pruneEntries(entries)
    persistEntries(cache)
    return next
  } catch {
    return null
  }
}

/** 把真实输入 token 归一：Anthropic 原生要加回 cache_read；其余直接取 promptTokens。 */
export function actualPromptTokensOf(
  usage: UsageLike | undefined | null,
  providerType?: string
): number | null {
  if (!usage) return null
  const prompt = Number(usage.promptTokens)
  if (!Number.isFinite(prompt) || prompt <= 0) return null
  const cached = Number(usage.cachedTokens ?? 0)
  const extra = providerType === 'anthropic' && Number.isFinite(cached) && cached > 0 ? cached : 0
  return Math.round(prompt + extra)
}

/** 从一次 LLM 调用的 usage 记样本；usage 缺失/无效时静默跳过。 */
export function recordTokenCalibrationFromUsage(
  providerId: string,
  model: string,
  estimatedTokens: number,
  usage: UsageLike | undefined | null
): TokenCalibrationEntry | null {
  if (!providerId || !model || !usage) return null
  let providerType: string | undefined
  try {
    providerType = providerRepo.get(providerId)?.type
  } catch {
    providerType = undefined
  }
  const actual = actualPromptTokensOf(usage, providerType)
  if (actual === null) return null
  return recordTokenCalibration(providerId, model, estimatedTokens, actual)
}

/** 备份恢复整库替换后清空内存系数缓存（与 clearAppConfigCache 同一步调）。 */
export function clearTokenCalibrationCache(): void {
  cache = null
}
