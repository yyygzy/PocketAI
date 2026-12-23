// 博查（Bocha）搜索 provider：POST https://api.bochaai.com/v1/web-search
// Bearer + body { query, count, summary }；响应 data.webPages.value[]
import { providerFetchJson } from '../provider-fetch'
import type { RawSearchHit, SearchProvider } from '../types'
import { OUTBOUND_FIXED_ENDPOINTS } from '../../net/outbound-registry'

interface BochaItem {
  name?: unknown
  url?: unknown
  snippet?: unknown
  summary?: unknown
}

interface BochaResponse {
  data?: { webPages?: { value?: BochaItem[] } }
}

export const bochaProvider: SearchProvider = {
  id: 'bocha',
  requiresKey: true,
  async search({ query, count, apiKey, signal }) {
    const json = await providerFetchJson<BochaResponse>(`${OUTBOUND_FIXED_ENDPOINTS.bocha}/v1/web-search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query, count, summary: true }),
      signal,
      timeoutMs: 15_000
    })
    if (!json || typeof json !== 'object') throw new Error('搜索响应解析失败')
    // value 非数组（接口变了/限流时返回对象）或数组里混进 null 时，.map 直接抛 TypeError 会把
    // 整次搜索变成一句莫名的「r.map is not a function」；与 tavily/searxng 同口径：非数组当空、坏条目跳过
    const raw = json.data?.webPages?.value
    const items: unknown[] = Array.isArray(raw) ? raw : []
    return items.flatMap<RawSearchHit>((r) => {
      if (!r || typeof r !== 'object') return []
      const it = r as BochaItem
      return [{ title: it.name, url: it.url, snippet: it.snippet ?? it.summary }]
    })
  }
}
