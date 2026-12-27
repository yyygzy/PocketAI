// Multi-Query 多查询扩展：用 LLM 把用户查询改写成多个不同视角的等价查询，
// 每个变体独立走 向量 + BM25 双路检索，结果与原查询一起 RRF 融合，
// 覆盖同义词/相关术语/上下位概念，提升单一措辞查询的召回质量。
// 失败时返回 null，由调用方降级为仅用原 query 检索。
import { providerManager } from '../providers/manager'
import { withLlmTimeout } from './llm-timeout'
import { tryResolvePrivacyLocalTarget } from '../agent/privacy-divert-lazy'

/**
 * Multi-Query 单次调用超时：真机 qwen2.5:3b 实测约 12.9s，20s 留足余量；
 * 超时后返回 null，本轮只用原查询检索（降级留痕）。
 */
export const MULTI_QUERY_TIMEOUT_MS = 20_000

const CACHE_TTL_MS = 5 * 60 * 1000 // 5 分钟
const CACHE_MAX_ENTRIES = 200
interface CacheEntry<T> { value: T; ts: number }
const mqCache = new Map<string, CacheEntry<string[] | null>>()

function cacheGet<T>(map: Map<string, CacheEntry<T>>, key: string): T | undefined {
  const e = map.get(key)
  if (!e) return undefined
  if (Date.now() - e.ts > CACHE_TTL_MS) { map.delete(key); return undefined }
  return e.value
}
function cachePut<T>(map: Map<string, CacheEntry<T>>, key: string, value: T): void {
  map.set(key, { value, ts: Date.now() })
  if (map.size > CACHE_MAX_ENTRIES) {
    const firstKey = map.keys().next().value
    if (firstKey !== undefined) map.delete(firstKey)
  }
}
export function clearMultiQueryCache(): void { mqCache.clear() }

const MULTI_QUERY_SYSTEM_PROMPT = `你是检索查询改写助手。给定用户的检索问题，把它改写成 3-4 个不同视角、不同措辞的等价检索查询，覆盖同义词、相关术语、上下位概念，帮助从知识库中召回更多相关内容。
要求：
- 每行一个查询，共 3-4 行
- 不要编号、不要解释、不要加引号
- 保持与原问题相同的语言`

/** 变体查询数量上限（超过截断） */
export const MAX_MULTI_QUERIES = 4
/** 单条变体长度上限（过长视为模型输出异常，丢弃该条） */
export const MAX_VARIANT_CHARS = 200

/**
 * 解析 LLM 输出为变体查询列表（纯函数）：
 * 按行切分 → 去行首序号/列表前缀 → trim/去空 → 丢弃超长 → 去重 → 限量
 */
export function parseMultiQueries(
  text: string,
  max = MAX_MULTI_QUERIES
): string[] {
  if (!Number.isFinite(max) || max <= 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of String(text ?? '').split('\n')) {
    let line = raw.trim()
    // 去常见序号前缀："1."、"1、"、"1)"、"-"、"*"
    line = line.replace(/^(?:\d+[.、)]|[-*])\s*/, '').trim()
    if (!line || line.length > MAX_VARIANT_CHARS) continue
    if (seen.has(line)) continue
    seen.add(line)
    out.push(line)
    if (out.length >= max) break
  }
  return out
}

/**
 * 生成变体查询。失败/无 adapter/解析为空返回 null。
 */
export async function generateMultiQueries(
  query: string,
  providerId: string,
  model: string
): Promise<string[] | null> {
  // 路线④深化：隐私开关开启且查询命中敏感内容、本地过硬门禁 ⇒ 本轮改走本地（缓存键按实际目标隔离）
  const divert = await tryResolvePrivacyLocalTarget({ userInput: query, currentProviderId: providerId })
  const effectiveProviderId = divert?.target.providerId ?? providerId
  const effectiveModel = divert?.target.model ?? model

  const cacheKey = `${effectiveProviderId}::${effectiveModel}::${query}`
  const cached = cacheGet(mqCache, cacheKey)
  if (cached !== undefined) return cached  // 包括 null

  // getAdapter 对不存在/已禁用的 Provider 会抛错（不返回 null）：接住并按「无 adapter」返回 null 降级
  let adapter: ReturnType<typeof providerManager.getAdapter> | null = null
  try {
    adapter = providerManager.getAdapter(effectiveProviderId)
  } catch {
    return null
  }
  if (!adapter) return null

  let result: string[] | null
  try {
    const r = await withLlmTimeout('Multi-Query 生成', MULTI_QUERY_TIMEOUT_MS, (signal) =>
      adapter.streamChat(
        [
          { role: 'system', content: MULTI_QUERY_SYSTEM_PROMPT },
          { role: 'user', content: query }
        ],
        { model: effectiveModel, temperature: 0.7, maxTokens: 240, signal },
        { onDelta: () => {} }
      )
    )
    const parsed = parseMultiQueries(r.content)
    result = parsed.length > 0 ? parsed : null
  } catch {
    result = null
  }

  cachePut(mqCache, cacheKey, result)
  return result
}
