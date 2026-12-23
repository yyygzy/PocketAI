// Tavily 搜索 provider：POST https://api.tavily.com/search
// body { api_key, query, max_results }；响应 results[]
import { providerFetchJson } from '../provider-fetch'
import type { RawSearchHit, SearchProvider } from '../types'
import { OUTBOUND_FIXED_ENDPOINTS } from '../../net/outbound-registry'

interface TavilyItem {
  title?: unknown
  url?: unknown
  content?: unknown
  snippet?: unknown
}

interface TavilyResponse {
  results?: TavilyItem[]
}

export const tavilyProvider: SearchProvider = {
  id: 'tavily',
  requiresKey: true,
  async search({ query, count, apiKey, signal }) {
    const json = await providerFetchJson<TavilyResponse>(`${OUTBOUND_FIXED_ENDPOINTS.tavily}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: apiKey, query, max_results: count }),
      signal,
      timeoutMs: 15_000
    })
    if (!json || typeof json !== 'object') throw new Error('搜索响应解析失败')
    const items: unknown[] = Array.isArray(json.results) ? json.results : []
    // 坏条目（null/非对象）跳过而不是整次搜索崩在 `.title` 上
    return items.flatMap<RawSearchHit>((r) => {
      if (!r || typeof r !== 'object') return []
      const it = r as TavilyItem
      return [{ title: it.title, url: it.url, snippet: it.content ?? it.snippet }]
    })
  }
}
