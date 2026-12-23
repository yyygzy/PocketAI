// HyDE（Hypothetical Document Embeddings）：用 LLM 基于用户查询生成一段假设性答案文档，
// 用该文档的 embedding 做向量检索，提升短查询/模糊查询的召回质量。
// 失败时返回 null，由调用方降级用原 query 检索。
import { providerManager } from '../providers/manager'
import { withLlmTimeout } from './llm-timeout'
import { tryResolvePrivacyLocalTarget } from '../agent/privacy-divert-lazy'

/**
 * HyDE 单次调用超时：真机 qwen2.5:3b 实测约 8.6s，20s 留足余量；
 * 超时后返回 null，向量路退回用原查询检索（降级留痕）。
 */
export const HYDE_TIMEOUT_MS = 20_000

const CACHE_TTL_MS = 5 * 60 * 1000 // 5 分钟
const CACHE_MAX_ENTRIES = 200
interface CacheEntry<T> { value: T; ts: number }
const hydeCache = new Map<string, CacheEntry<string | null>>()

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
export function clearHydeCache(): void { hydeCache.clear() }

const HYDE_SYSTEM_PROMPT = `你是一个知识库内容生成助手。给定用户的问题，写一段大约 100-200 字的假设性答案段落。
这段文字应当像是从该主题的技术文档/百科条目中摘录的，风格平实、信息密集、包含相关术语。
不要解释，不要加标题，直接输出段落正文。`

/**
 * 生成假设文档。失败/无 adapter 返回 null。
 */
export async function generateHypotheticalDoc(
  query: string,
  providerId: string,
  model: string
): Promise<string | null> {
  // 路线④深化：隐私开关开启且查询命中敏感内容、本地过硬门禁 ⇒ 本轮改走本地（缓存键按实际目标隔离）
  const divert = await tryResolvePrivacyLocalTarget({ userInput: query, currentProviderId: providerId })
  const effectiveProviderId = divert?.target.providerId ?? providerId
  const effectiveModel = divert?.target.model ?? model

  const cacheKey = `${effectiveProviderId}::${effectiveModel}::${query}`
  const cached = cacheGet(hydeCache, cacheKey)
  if (cached !== undefined) return cached  // 包括 null

  // getAdapter 对不存在/已禁用的 Provider 会抛错（不返回 null）：接住并按「无 adapter」返回 null 降级
  let adapter: ReturnType<typeof providerManager.getAdapter> | null = null
  try {
    adapter = providerManager.getAdapter(effectiveProviderId)
  } catch {
    return null
  }
  if (!adapter) return null

  let result: string | null
  try {
    const r = await withLlmTimeout('HyDE 生成', HYDE_TIMEOUT_MS, (signal) =>
      adapter.streamChat(
        [
          { role: 'system', content: HYDE_SYSTEM_PROMPT },
          { role: 'user', content: query }
        ],
        { model: effectiveModel, temperature: 0.7, maxTokens: 300, signal },
        { onDelta: () => {} }
      )
    )
    const text = r.content.trim()
    result = text.length > 0 ? text : null
  } catch {
    result = null
  }

  cachePut(hydeCache, cacheKey, result)
  return result
}
