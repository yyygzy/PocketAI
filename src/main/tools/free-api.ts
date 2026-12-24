// 免费公共 API 工具集（无需 Key、无需注册，v77 批次八件套）
// 与 weather.query 同一打法：参数校验 → 固定域名 GET → safeFetch（SSRF 防护 + 超时 +
// 字节上限）→ 结果裁剪后返回 JSON 字符串。所有请求传 useProxy: true，复用用户在设置里
// 配置的 HTTP 代理（未配置时代码路径等同直连）。
//
// 服务清单（2026-11 实测全部可达）：
//   exchange_rate  → open.er-api.com                160+ 币种汇率，每日更新
//   ip_lookup      → ipwho.is                       IP 归属/运营商/时区（根路径=查本机）
//   crypto_price   → api.coingecko.com              加密货币实时价格（备源 www.okx.com）
//   public_holiday → date.nager.at                  各国未来公共节假日
//   wiki_summary   → *.wikipedia.org（语言子域白名单）百科词条摘要
//   air_quality    → air-quality-api.open-meteo.com PM2.5/PM10/AQI（含 open-meteo 地理编码）
//   dictionary_en  → api.dictionaryapi.dev          英文词典：音标/释义/例句
//   translate      → api.mymemory.translated.net    机器翻译（匿名 5000 字符/天）
// v79 第一批梯队（同一打法）：
//   worldbank_indicator → api.worldbank.org        世界银行经济指标（GDP/人口等）
//   btc_fees            → mempool.space             BTC 链上手续费建议（sat/vB）
//   metal_price         → api.gold-api.com          黄金/白银现货参考价（USD/盎司）
//   earthquake_feed     → earthquake.usgs.gov       全球地震速报（GeoJSON）
//   sun_times           → api.open-meteo.com        日出日落/紫外线（复用 open-meteo 地理编码）
import type { BuiltinTool, ToolExecuteContext } from './builtin'
import { SafeFetchError, safeFetch } from '../net/safe-fetch'
import { OUTBOUND_FIXED_ENDPOINTS } from '../net/outbound-registry'
import { geocode } from './weather'
import { requireRange } from './args-guard'

/** 单次请求超时与字节上限（与 weather 对齐） */
const REQUEST_TIMEOUT_MS = 15_000
const MAX_BYTES = 512 * 1024

/**
 * 统一的 GET + JSON 解析：非 200 / 非法 JSON 抛带服务名的可行动错误。
 * SafeFetchError（网络层）由调用方用 wrapNetworkError 补上下文，这里不吞。
 */
async function getJson<T>(serviceName: string, url: string, ctx?: ToolExecuteContext, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
  const res = await safeFetch(url, {
    signal: ctx?.signal,
    timeoutMs,
    maxBytes: MAX_BYTES,
    useProxy: true
  })
  if (res.status !== 200) throw new Error(`${serviceName}返回 HTTP ${res.status}`)
  try {
    return JSON.parse(res.body.toString('utf8')) as T
  } catch {
    throw new Error(`${serviceName}返回了无效的 JSON 响应`)
  }
}

/** 网络层失败补一层服务名上下文；safeFetch 的可行动原因（超时/连接被重置等）原样透传 */
function wrapNetworkError(e: unknown, serviceName: string): Error {
  if (e instanceof SafeFetchError && e.phase) {
    return new Error(`${serviceName}不可用：${e.message}。请检查网络或代理设置后重试`)
  }
  return e instanceof Error ? e : new Error(String(e))
}

// ── exchange_rate：open.er-api.com 汇率 ─────────────────────

interface FxResponse {
  result?: string
  base_code?: string
  time_last_update_utc?: string
  rates?: Record<string, number>
}

export const exchangeRateTool: BuiltinTool = {
  schema: {
    id: 'exchange.rate',
    name: 'exchange_rate',
    description:
      '查询实时外汇汇率（160+ 币种，每日更新，免 Key 免配置）。参数：base (string, 可选, 三位币种代码如 USD/CNY/EUR，默认 USD)，target (string, 可选, 指定目标币种则只返回该一档汇率)。返回汇率仅为市场参考中间价。',
    parameters: {
      type: 'object',
      properties: {
        base: { type: 'string', description: '基准币种三位代码，如 USD，默认 USD' },
        target: { type: 'string', description: '目标币种三位代码（可选），只返回 base→target 汇率' }
      },
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 20_000
  },
  async execute(args, ctx) {
    const code = (v: unknown, field: string): string => {
      const s = String(v ?? '').trim().toUpperCase()
      if (!/^[A-Z]{3}$/.test(s)) throw new Error(`${field} 必须是三位币种代码（如 USD/CNY/EUR）`)
      return s
    }
    const base =
      args?.base == null || String(args.base).trim() === '' ? 'USD' : code(args.base, 'base')
    // target 在出网前先校验：参数不合法不发起请求
    const targetRaw = args?.target
    const hasTarget = targetRaw != null && String(targetRaw).trim() !== ''
    const target = hasTarget ? code(targetRaw, 'target') : null
    let data: FxResponse
    try {
      data = await getJson<FxResponse>('汇率服务', `${OUTBOUND_FIXED_ENDPOINTS.fxErApi}/v6/latest/${base}`, ctx)
    } catch (e) {
      throw wrapNetworkError(e, '汇率服务')
    }
    if (data.result !== 'success' || !data.rates) {
      throw new Error(`汇率服务未返回 ${base} 的汇率数据`)
    }
    if (target) {
      const rate = data.rates[target]
      if (rate == null) throw new Error(`不支持的币种：${target}（基准 ${base} 下无此汇率）`)
      return JSON.stringify({
        base: data.base_code ?? base,
        target,
        rate,
        updatedAt: data.time_last_update_utc ?? null
      })
    }
    return JSON.stringify({
      base: data.base_code ?? base,
      updatedAt: data.time_last_update_utc ?? null,
      rates: data.rates
    })
  }
}

// ── ip_lookup：ipwho.is ─────────────────────────────────────

interface IpWhoResponse {
  success?: boolean
  message?: string
  ip?: string
  type?: string
  country?: string
  country_code?: string
  region?: string
  city?: string
  latitude?: number
  longitude?: number
  connection?: { asn?: number; org?: string; isp?: string; domain?: string }
  timezone?: { id?: string; utc?: string; current_time?: string }
}

export const ipLookupTool: BuiltinTool = {
  schema: {
    id: 'ip.lookup',
    name: 'ip_lookup',
    description:
      '查询 IP 地址的归属地与运营商（国家/省州/城市/经纬度/时区/ISP/ASN）。不传参数时查询本机出口 IP。免费公共服务，无需配置。参数：ip (string, 可选, IPv4/IPv6 地址)。',
    parameters: {
      type: 'object',
      properties: {
        ip: { type: 'string', description: '要查询的 IPv4/IPv6 地址，留空查询本机' }
      },
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 20_000
  },
  async execute(args, ctx) {
    const ip = String(args?.ip ?? '').trim()
    // 宽松字符校验（数字/十六进制/冒号/点）：挡住注入与乱串，具体合法性交给服务端
    if (ip && !/^[0-9a-fA-F.:]{3,45}$/.test(ip)) {
      throw new Error('ip 格式无效（应为 IPv4/IPv6 地址）')
    }
    const url = ip ? `${OUTBOUND_FIXED_ENDPOINTS.ipWho}/${encodeURIComponent(ip)}` : `${OUTBOUND_FIXED_ENDPOINTS.ipWho}/`
    let data: IpWhoResponse
    try {
      data = await getJson<IpWhoResponse>('IP 查询服务', url, ctx)
    } catch (e) {
      throw wrapNetworkError(e, 'IP 查询服务')
    }
    if (data.success === false) {
      throw new Error(`IP 查询失败：${data.message ?? '未知原因'}`)
    }
    return JSON.stringify({
      ip: data.ip ?? null,
      type: data.type ?? null,
      country: data.country ?? null,
      countryCode: data.country_code ?? null,
      region: data.region ?? null,
      city: data.city ?? null,
      latitude: data.latitude ?? null,
      longitude: data.longitude ?? null,
      isp: data.connection?.isp ?? null,
      org: data.connection?.org ?? null,
      asn: data.connection?.asn ?? null,
      timezone: data.timezone?.id ?? null,
      localTime: data.timezone?.current_time ?? null
    })
  }
}

// ── crypto_price：coingecko（备源 OKX）──────────────────────

/** coingecko id → OKX instId 基础币（备源只覆盖常见币种，计价 USDT≈USD） */
const OKX_SYMBOLS: Readonly<Record<string, string>> = {
  bitcoin: 'BTC',
  ethereum: 'ETH',
  tether: 'USDT',
  binancecoin: 'BNB',
  solana: 'SOL',
  ripple: 'XRP',
  dogecoin: 'DOGE',
  cardano: 'ADA',
  tron: 'TRX',
  litecoin: 'LTC',
  polkadot: 'DOT'
}

interface CgEntry {
  [key: string]: number | undefined
}

export const cryptoPriceTool: BuiltinTool = {
  schema: {
    id: 'crypto.price',
    name: 'crypto_price',
    description:
      '查询加密货币实时价格（CoinGecko 免 Key，常见币种另有 OKX 备源）。参数：coin (string, 可选, CoinGecko 币种 id 如 bitcoin/ethereum/solana，默认 bitcoin)，vs (string, 可选, 计价币如 usd/cny/jpy，默认 usd)。返回价格与 24h 涨跌幅。',
    parameters: {
      type: 'object',
      properties: {
        coin: { type: 'string', description: 'CoinGecko 币种 id，如 bitcoin、ethereum，默认 bitcoin' },
        vs: { type: 'string', description: '计价币，如 usd、cny，默认 usd' }
      },
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 20_000
  },
  async execute(args, ctx) {
    const coin = String(args?.coin ?? 'bitcoin').trim().toLowerCase() || 'bitcoin'
    const vs = String(args?.vs ?? 'usd').trim().toLowerCase() || 'usd'
    if (!/^[a-z0-9-]{2,30}$/.test(coin)) {
      throw new Error('coin 应为 CoinGecko 币种 id（小写字母/数字/连字符，如 bitcoin）')
    }
    if (!/^[a-z]{2,10}$/.test(vs)) throw new Error('vs 应为计价币代码（如 usd/cny/jpy）')
    const url =
      `${OUTBOUND_FIXED_ENDPOINTS.coinGecko}/api/v3/simple/price?ids=${encodeURIComponent(coin)}` +
      `&vs_currencies=${encodeURIComponent(vs)}&include_24hr_change=true`
    let data: Record<string, CgEntry>
    try {
      data = await getJson<Record<string, CgEntry>>('行情服务', url, ctx)
    } catch (e) {
      // 主源失败：常见币种且计价 usd 时走 OKX 备源（USDT≈USD），否则原样抛出
      const sym = Object.prototype.hasOwnProperty.call(OKX_SYMBOLS, coin) ? OKX_SYMBOLS[coin] : undefined
      if (sym && vs === 'usd') {
        try {
          const okx = await getJson<{ code?: string; data?: Array<{ last?: string }> }>(
            '行情备源',
            `${OUTBOUND_FIXED_ENDPOINTS.okxPublic}/api/v5/market/ticker?instId=${sym}-USDT`,
            ctx
          )
          const last = okx.code === '0' ? Number(okx.data?.[0]?.last) : NaN
          if (Number.isFinite(last)) {
            return JSON.stringify({
              coin,
              vs: 'usd',
              price: last,
              source: `okx(${sym}/USDT≈USD)`,
              note: '主源 CoinGecko 不可用，价格来自 OKX 备源（USDT 计价近似 USD）'
            })
          }
        } catch {
          /* 备源也失败 → 抛主源原始错误 */
        }
      }
      throw e
    }
    const entry = data[coin]
    const price = entry?.[vs]
    if (!entry || typeof price !== 'number') {
      throw new Error(`未找到币种「${coin}」，请使用 CoinGecko 的币种 id（如 bitcoin/ethereum/solana）`)
    }
    const change = entry[`${vs}_24h_change`]
    return JSON.stringify({
      coin,
      vs,
      price,
      change24h: typeof change === 'number' ? Number(change.toFixed(2)) : null,
      source: 'coingecko'
    })
  }
}

// ── public_holiday：date.nager.at ───────────────────────────

interface NagerHoliday {
  date: string
  localName: string
  name: string
  global?: boolean
  counties?: string[] | null
  types?: string[]
}

export const publicHolidayTool: BuiltinTool = {
  schema: {
    id: 'holiday.public',
    name: 'public_holiday',
    description:
      '查询某国未来的公共节假日列表（未来一年内，免 Key）。参数：country (string, 可选, 两位国家代码 ISO 3166-1 alpha-2 如 CN/US/JP，默认 CN)。返回日期、本地名、英文名与适用地区。',
    parameters: {
      type: 'object',
      properties: {
        country: { type: 'string', description: '两位国家代码，如 CN、US、JP，默认 CN' }
      },
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 20_000
  },
  async execute(args, ctx) {
    const country = String(args?.country ?? 'CN').trim().toUpperCase() || 'CN'
    if (!/^[A-Z]{2}$/.test(country)) {
      throw new Error('country 必须是两位国家代码（ISO 3166-1 alpha-2，如 CN/US/JP）')
    }
    let data: NagerHoliday[]
    try {
      data = await getJson<NagerHoliday[]>(
        '节假日服务',
        `${OUTBOUND_FIXED_ENDPOINTS.nagerDate}/api/v3/NextPublicHolidays/${country}`,
        ctx
      )
    } catch (e) {
      throw wrapNetworkError(e, '节假日服务')
    }
    if (!Array.isArray(data)) throw new Error('节假日服务返回了意外结构')
    const MAX_ITEMS = 15
    const holidays = data.slice(0, MAX_ITEMS).map((h) => ({
      date: h.date,
      localName: h.localName,
      name: h.name,
      global: h.global ?? true,
      counties: h.counties ?? null,
      types: h.types ?? []
    }))
    return JSON.stringify({
      country,
      total: data.length,
      truncated: data.length > MAX_ITEMS,
      holidays
    })
  }
}

// ── wiki_summary：wikipedia REST ────────────────────────────

/** 语言子域白名单：不放开任意子域，防止把 lang 参数当成跳板 */
const WIKI_LANG_LIST = ['zh', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'ru', 'pt', 'it'] as const
const WIKI_LANGS = new Set<string>(WIKI_LANG_LIST)

interface WikiSummaryResponse {
  title?: string
  description?: string
  extract?: string
  content_urls?: { desktop?: { page?: string } }
}

export const wikiSummaryTool: BuiltinTool = {
  schema: {
    id: 'wiki.summary',
    name: 'wiki_summary',
    description:
      '查询维基百科词条摘要（首段概述，免 Key）。参数：title (string, 必填, 词条标题)，lang (string, 可选, 语言代码 zh/en/ja/ko/fr/de/es/ru/pt/it，默认 zh)。适合查人物/地名/概念等背景知识。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '词条标题，如 北京 / Beijing / 量子计算' },
        lang: { type: 'string', enum: [...WIKI_LANG_LIST], description: '语言代码，默认 zh，支持 zh/en/ja/ko/fr/de/es/ru/pt/it' }
      },
      required: ['title'],
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 20_000
  },
  async execute(args, ctx) {
    const title = String(args?.title ?? '').trim()
    if (!title) throw new Error('title 不能为空')
    const lang = String(args?.lang ?? 'zh').trim().toLowerCase() || 'zh'
    if (!WIKI_LANGS.has(lang)) {
      throw new Error(`暂不支持语言「${lang}」（支持 zh/en/ja/ko/fr/de/es/ru/pt/it）`)
    }
    let data: WikiSummaryResponse
    try {
      data = await getJson<WikiSummaryResponse>(
        '维基百科服务',
        `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`,
        ctx
      )
    } catch (e) {
      throw wrapNetworkError(e, '维基百科服务')
    }
    if (!data.extract) throw new Error(`百科未找到词条「${title}」或该词条无摘要`)
    return JSON.stringify({
      title: data.title ?? title,
      description: data.description ?? null,
      extract: data.extract,
      url: data.content_urls?.desktop?.page ?? null,
      lang
    })
  }
}

// ── air_quality：open-meteo air-quality ─────────────────────

export const airQualityTool: BuiltinTool = {
  schema: {
    id: 'air.quality',
    name: 'air_quality',
    description:
      '查询指定地点的实时空气质量（PM2.5/PM10/臭氧/NO2/SO2/CO 与美国 AQI，免 Key）。参数：location (string, 城市名，中英文均可) 或 latitude+longitude (number 对) —— 两者必须提供一个。',
    parameters: {
      type: 'object',
      properties: {
        location: { type: 'string', description: '城市名，如 北京 / Shanghai（与经纬度二选一）' },
        latitude: { type: 'number', minimum: -90, maximum: 90, description: '纬度（-90~90，与 location 二选一）' },
        longitude: { type: 'number', minimum: -180, maximum: 180, description: '经度（-180~180，与 location 二选一）' }
      },
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    // 可能要地理编码 + 查询两次请求：与 weather.query 相同的 25s 共享预算 + 45s 外层兜底
    timeoutMs: 45_000
  },
  async execute(args, ctx) {
    // 前置闸：显式传了纬度或经度却非法时直接拒绝，不静默降级成 location 查询。
    const coordGiven = (args?.latitude !== undefined && args?.latitude !== null && String(args.latitude).trim() !== '')
      || (args?.longitude !== undefined && args?.longitude !== null && String(args.longitude).trim() !== '')
    const lat = coordGiven ? requireRange(args.latitude, -90, 90, 'latitude') : NaN
    const lon = coordGiven ? requireRange(args.longitude, -180, 180, 'longitude') : NaN
    if (coordGiven && (!Number.isFinite(lat) || !Number.isFinite(lon))) {
      throw new Error('latitude 与 longitude 必须同时提供')
    }
    const hasCoord = coordGiven
    let where: { name: string; country: string | null; admin1: string | null } | { latitude: number; longitude: number }
    let queryLat: number
    let queryLon: number
    if (hasCoord) {
      queryLat = lat
      queryLon = lon
      where = { latitude: lat, longitude: lon }
    } else {
      const location = String(args?.location ?? '').trim()
      if (!location) throw new Error('location 或 latitude/longitude 必须提供一个')
      const hit = await geocode(location, Date.now() + 25_000, ctx?.signal).catch((e: unknown) => {
        throw wrapNetworkError(e, '地理编码服务')
      })
      queryLat = hit.latitude
      queryLon = hit.longitude
      where = { name: hit.name, country: hit.country ?? null, admin1: hit.admin1 ?? null }
    }
    const url =
      `${OUTBOUND_FIXED_ENDPOINTS.airQuality}/v1/air-quality?latitude=${queryLat}&longitude=${queryLon}` +
      '&current=pm2_5,pm10,ozone,nitrogen_dioxide,sulphur_dioxide,carbon_monoxide,us_aqi&timezone=auto'
    let data: { current?: Record<string, number | null | string>; current_units?: Record<string, string> }
    try {
      data = await getJson<typeof data>('空气质量服务', url, ctx)
    } catch (e) {
      throw wrapNetworkError(e, '空气质量服务')
    }
    const c = data.current
    if (!c) throw new Error('空气质量服务未返回当前数据')
    return JSON.stringify({
      location: where,
      current: {
        pm25: c.pm2_5 ?? null,
        pm10: c.pm10 ?? null,
        ozone: c.ozone ?? null,
        no2: c.nitrogen_dioxide ?? null,
        so2: c.sulphur_dioxide ?? null,
        co: c.carbon_monoxide ?? null,
        usAqi: c.us_aqi ?? null
      },
      units: {
        pm25: data.current_units?.pm2_5 ?? 'μg/m³',
        pm10: data.current_units?.pm10 ?? 'μg/m³',
        usAqi: '指数(0-500，越大越差)'
      },
      time: typeof c.time === 'string' ? c.time : null
    })
  }
}

// ── dictionary_en：dictionaryapi.dev ────────────────────────

interface DictEntry {
  word?: string
  phonetic?: string
  phonetics?: Array<{ text?: string; audio?: string }>
  meanings?: Array<{
    partOfSpeech?: string
    definitions?: Array<{ definition?: string; example?: string }>
  }>
}

export const dictionaryTool: BuiltinTool = {
  schema: {
    id: 'dict.en',
    name: 'dictionary_en',
    description:
      '查询英文单词释义（音标/词性/定义/例句，免 Key）。仅支持英文单词。参数：word (string, 必填, 英文单词)。',
    parameters: {
      type: 'object',
      properties: {
        word: { type: 'string', description: '英文单词，如 hello、resilient' }
      },
      required: ['word'],
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 20_000
  },
  async execute(args, ctx) {
    const word = String(args?.word ?? '').trim()
    if (!word) throw new Error('word 不能为空')
    if (!/^[a-zA-Z][a-zA-Z\s'-]{0,40}$/.test(word)) {
      throw new Error('word 应为英文单词（本工具仅支持英文词典）')
    }
    let data: DictEntry[]
    try {
      data = await getJson<DictEntry[]>(
        '词典服务',
        `${OUTBOUND_FIXED_ENDPOINTS.dictionaryApi}/api/v2/entries/en/${encodeURIComponent(word.toLowerCase())}`,
        ctx
      )
    } catch (e) {
      throw wrapNetworkError(e, '词典服务')
    }
    const entry = Array.isArray(data) ? data[0] : undefined
    if (!entry) throw new Error(`词典未收录「${word}」`)
    const meanings = (entry.meanings ?? []).slice(0, 4).map((m) => ({
      partOfSpeech: m.partOfSpeech ?? null,
      definitions: (m.definitions ?? []).slice(0, 3).map((d) => ({
        definition: d.definition ?? '',
        example: d.example ?? null
      }))
    }))
    return JSON.stringify({
      word: entry.word ?? word,
      phonetic: entry.phonetic ?? null,
      phonetics: (entry.phonetics ?? [])
        .map((p) => p.text)
        .filter((t): t is string => typeof t === 'string' && t !== ''),
      meanings
    })
  }
}

// ── translate：mymemory ─────────────────────────────────────

interface MyMemoryResponse {
  responseStatus?: number | string
  responseDetails?: string
  responseData?: { translation?: string; match?: number }
}

export const translateTool: BuiltinTool = {
  schema: {
    id: 'translate.mymemory',
    name: 'translate',
    description:
      '文本翻译（MyMemory 免 Key 机器翻译，匿名额度每日 5000 字符）。参数：text (string, 必填, 待翻译文本, 单次最长 1000 字符)，from (string, 可选, 源语言代码如 en/zh-CN，默认 en)，to (string, 可选, 目标语言代码，默认 zh-CN)。语言代码需明确指定（不支持 auto 自动检测）。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '待翻译文本，单次最长 1000 字符' },
        from: { type: 'string', description: '源语言代码，如 en、zh-CN，默认 en' },
        to: { type: 'string', description: '目标语言代码，如 zh-CN、en，默认 zh-CN' }
      },
      required: ['text'],
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 20_000
  },
  async execute(args, ctx) {
    const text = String(args?.text ?? '').trim()
    if (!text) throw new Error('text 不能为空')
    if (text.length > 1000) {
      throw new Error('单次翻译最长 1000 字符（匿名额度每日 5000 字符，请分段翻译）')
    }
    const lang = (v: unknown, field: string): string => {
      const s = String(v ?? '').trim()
      if (!/^[a-z]{2}(-[A-Za-z]{2,8})?$/.test(s)) {
        throw new Error(`${field} 必须是语言代码（如 en、zh-CN、ja，不支持 auto）`)
      }
      return s
    }
    const from = args?.from == null || String(args.from).trim() === '' ? 'en' : lang(args.from, 'from')
    const to = args?.to == null || String(args.to).trim() === '' ? 'zh-CN' : lang(args.to, 'to')
    let data: MyMemoryResponse
    try {
      data = await getJson<MyMemoryResponse>(
        '翻译服务',
        `${OUTBOUND_FIXED_ENDPOINTS.myMemory}/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(from)}|${encodeURIComponent(to)}`,
        ctx
      )
    } catch (e) {
      throw wrapNetworkError(e, '翻译服务')
    }
    const translation = data.responseData?.translation
    if (!translation) {
      const detail = data.responseDetails ? `：${data.responseDetails}` : ''
      throw new Error(`翻译服务未返回结果${detail}`)
    }
    return JSON.stringify({
      translation,
      from,
      to,
      match: typeof data.responseData?.match === 'number' ? data.responseData.match : null
    })
  }
}

// ── worldbank_indicator：api.worldbank.org 经济指标 ──────────
// 官方数据，无 Key；响应 [meta, rows|null]。rows 按年份倒序，裁剪到 ≤10 个点。

interface WorldBankRow {
  date?: string
  value?: number | null
  country?: { value?: string }
  indicator?: { value?: string }
}

export const worldBankTool: BuiltinTool = {
  schema: {
    id: 'worldbank.indicator',
    name: 'worldbank_indicator',
    description:
      '查询世界银行官方经济指标（GDP/人口/通胀/失业率等，免 Key，按国家与指标代码取最近若干年）。参数：indicator (string, 必填, 指标代码如 NY.GDP.MKTP.CD 为 GDP、SP.POP.TOTL 为人口)，country (string, 可选, ISO2/ISO3 国家码如 CN/USA，默认 CN)，years (number, 可选, 返回年份数 1-10，默认 5)。',
    parameters: {
      type: 'object',
      properties: {
        indicator: { type: 'string', description: '世界银行指标代码，如 NY.GDP.MKTP.CD（GDP）' },
        country: { type: 'string', description: '国家码，如 CN / USA / CHN，默认 CN' },
        years: { type: 'number', minimum: 1, maximum: 10, description: '返回最近几年，1-10，默认 5' }
      },
      required: ['indicator'],
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 20_000
  },
  async execute(args, ctx) {
    const indicator = String(args?.indicator ?? '').trim()
    if (!indicator) throw new Error('indicator 不能为空（如 NY.GDP.MKTP.CD）')
    if (!/^[A-Za-z][A-Za-z0-9._]{1,40}$/.test(indicator)) {
      throw new Error('indicator 必须是指标代码（字母/数字/点/下划线，如 NY.GDP.MKTP.CD）')
    }
    const country = String(args?.country ?? '').trim() || 'CN'
    if (!/^[A-Za-z0-9]{2,4}$/.test(country)) {
      throw new Error('country 必须是 2-4 位国家码（如 CN / USA / CHN）')
    }
    const years = Math.min(10, Math.max(1, Math.floor(Number(args?.years) || 5)))

    let data: [unknown, WorldBankRow[] | null]
    try {
      data = await getJson<[unknown, WorldBankRow[] | null]>(
        '世界银行服务',
        `${OUTBOUND_FIXED_ENDPOINTS.worldBank}/v2/country/${encodeURIComponent(country)}/indicator/${encodeURIComponent(indicator)}?format=json&per_page=${years}&page=1`,
        ctx
      )
    } catch (e) {
      throw wrapNetworkError(e, '世界银行服务')
    }
    const rows = Array.isArray(data?.[1]) ? data[1] : []
    const points = rows
      .filter((r) => r && typeof r.date === 'string' && typeof r.value === 'number')
      .slice(0, years)
      .map((r) => ({ year: r.date as string, value: r.value as number }))
    if (points.length === 0) {
      throw new Error(`世界银行未返回 ${country} 的 ${indicator} 数据（国家码或指标代码可能不适用）`)
    }
    return JSON.stringify({
      country: rows[0]?.country?.value ?? country,
      indicator: { id: indicator, name: rows[0]?.indicator?.value ?? null },
      points,
      note: '世界银行年度数据，数值单位以指标定义为准'
    })
  }
}

// ── btc_fees：mempool.space 链上手续费 ───────────────────────
// 响应极小（实测 74B），无 Key。

interface MempoolFees {
  fastestFee?: number
  halfHourFee?: number
  hourFee?: number
  economyFee?: number
  minimumFee?: number
}

export const btcFeesTool: BuiltinTool = {
  schema: {
    id: 'btc.fees',
    name: 'btc_fees',
    description:
      '查询比特币链上手续费建议（sat/vB：最快/半小时/一小时/经济/最低档，免 Key）。无参数。用于解释当前转账成本或选择费率档位。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 20_000
  },
  async execute(_args, ctx) {
    let data: MempoolFees
    try {
      data = await getJson<MempoolFees>('比特币手续费服务', `${OUTBOUND_FIXED_ENDPOINTS.mempool}/api/v1/fees/recommended`, ctx)
    } catch (e) {
      throw wrapNetworkError(e, '比特币手续费服务')
    }
    if (typeof data.fastestFee !== 'number') {
      throw new Error('比特币手续费服务未返回费率数据')
    }
    return JSON.stringify({
      unit: 'sat/vB',
      fastest: data.fastestFee,
      halfHour: data.halfHourFee ?? null,
      hour: data.hourFee ?? null,
      economy: data.economyFee ?? null,
      minimum: data.minimumFee ?? null,
      source: 'mempool.space'
    })
  }
}

// ── metal_price：api.gold-api.com 金银现货价 ─────────────────
// 免 Key；返回 USD/盎司的现货参考价（小服务，失败要能降级成"查不到"而非硬依赖）。

interface GoldApiPrice {
  name?: string
  price?: number
  updatedAt?: string
  updatedAtReadable?: string
}

const METALS: Readonly<Record<string, { symbol: 'XAU' | 'XAG'; label: string }>> = {
  gold: { symbol: 'XAU', label: '黄金' },
  xau: { symbol: 'XAU', label: '黄金' },
  silver: { symbol: 'XAG', label: '白银' },
  xag: { symbol: 'XAG', label: '白银' }
}

export const metalPriceTool: BuiltinTool = {
  schema: {
    id: 'metal.price',
    name: 'metal_price',
    description:
      '查询黄金/白银现货参考价（美元/盎司，免 Key）。参数：metal (string, 可选, gold/silver，默认 gold)。价格来自公开聚合服务，仅供行情参考。',
    parameters: {
      type: 'object',
      properties: {
        metal: { type: 'string', enum: ['gold', 'silver'], description: 'gold 或 silver，默认 gold' }
      },
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 20_000
  },
  async execute(args, ctx) {
    const raw = String(args?.metal ?? '').trim().toLowerCase() || 'gold'
    const hit = Object.prototype.hasOwnProperty.call(METALS, raw) ? METALS[raw] : undefined
    if (!hit) throw new Error('metal 只支持 gold 或 silver')
    let data: GoldApiPrice
    try {
      data = await getJson<GoldApiPrice>(
        '贵金属行情服务',
        `${OUTBOUND_FIXED_ENDPOINTS.goldApi}/price/${hit.symbol}`,
        ctx
      )
    } catch (e) {
      throw wrapNetworkError(e, '贵金属行情服务')
    }
    if (typeof data.price !== 'number') throw new Error('贵金属行情服务未返回价格')
    return JSON.stringify({
      metal: hit.label,
      symbol: hit.symbol,
      price: data.price,
      unit: 'USD/盎司',
      updatedAt: data.updatedAt ?? data.updatedAtReadable ?? null
    })
  }
}

// ── earthquake_feed：earthquake.usgs.gov 地震速报 ────────────
// GeoJSON，无 Key；按震级选 feed，裁剪到最多 8 条事件。

interface UsgsFeature {
  properties?: {
    mag?: number | null
    place?: string | null
    time?: number
    url?: string
    tsunami?: number
  }
  geometry?: { coordinates?: number[] }
}

export const earthquakeTool: BuiltinTool = {
  schema: {
    id: 'earthquake.feed',
    name: 'earthquake_feed',
    description:
      '查询全球地震速报（USGS 官方，免 Key）。参数：min_magnitude (number, 可选, 最低震级 2.5/4.5/5+，默认 4.5)，days (number, 可选, 1 或 7，默认 1)。返回时间、震级、地点、深度、海啸标记与详情链接，最多 8 条。',
    parameters: {
      type: 'object',
      properties: {
        min_magnitude: { type: 'number', minimum: 2.5, maximum: 9, description: '最低震级，2.5~9，默认 4.5（>=5 用显著地震源）' },
        days: { type: 'number', enum: [1, 7], description: '时间范围：1 或 7 天，默认 1' }
      },
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 20_000
  },
  async execute(args, ctx) {
    const minMagRaw = Number(args?.min_magnitude)
    const minMag = Number.isFinite(minMagRaw) ? Math.min(9, Math.max(2.5, minMagRaw)) : 4.5
    const days = Number(args?.days) >= 7 ? 7 : 1
    const level = minMag >= 5 ? 'significant' : minMag >= 4.5 ? '4.5' : '2.5'
    const span = days === 7 ? 'week' : 'day'
    const url = `${OUTBOUND_FIXED_ENDPOINTS.usgs}/earthquakes/feed/v1.0/summary/${level}_${span}.geojson`

    let data: { features?: UsgsFeature[] }
    try {
      data = await getJson<{ features?: UsgsFeature[] }>('地震速报服务', url, ctx)
    } catch (e) {
      throw wrapNetworkError(e, '地震速报服务')
    }
    const all = Array.isArray(data?.features) ? data.features : []
    // 先在过滤后的结果上判 truncated：低于 minMag 的事件被滤掉不算「命中结果被截断」
    const matched = all
      .filter((f) => typeof f?.properties?.mag === 'number' && (f.properties?.mag as number) >= minMag)
    const events = matched
      .slice(0, 8)
      .map((f) => ({
        // 上游时间戳可能是超 JS Date 范围的数（JSON 可解析出 Infinity/1e20）：坏值降级为 null，不拖垮整批有效事件
        time: typeof f.properties?.time === 'number' && Number.isFinite(f.properties.time) && Math.abs(f.properties.time) <= 8.64e15
          ? new Date(f.properties.time).toISOString()
          : null,
        magnitude: f.properties?.mag ?? null,
        place: f.properties?.place ?? null,
        depthKm:
          Array.isArray(f.geometry?.coordinates) && typeof f.geometry?.coordinates[2] === 'number'
            ? f.geometry.coordinates[2]
            : null,
        tsunami: f.properties?.tsunami === 1,
        url: f.properties?.url ?? null
      }))
    return JSON.stringify({
      feed: `${level}_${span}`,
      minMagnitude: minMag,
      count: events.length,
      events,
      truncated: matched.length > events.length,
      source: 'USGS'
    })
  }
}

// ── sun_times：open-meteo 日出日落与紫外线 ───────────────────
// 复用 open-meteo 地理编码（weather.ts 的 geocode），不引入新域名。

interface SunForecast {
  timezone?: string
  daily?: {
    time?: string[]
    sunrise?: string[]
    sunset?: string[]
    uv_index_max?: number[]
  }
}

export const sunTimesTool: BuiltinTool = {
  schema: {
    id: 'sun.times',
    name: 'sun_times',
    description:
      '查询指定地点的日出/日落时刻与紫外线指数（免 Key）。参数：location (string, 城市名，中英文均可) 或 latitude+longitude (number 对)，二者提供一个；days (number, 可选, 1-3，默认 1)。时刻为目标地点本地时间（ISO 8601）。',
    parameters: {
      type: 'object',
      properties: {
        location: { type: 'string', description: '城市名，如 北京 / Shanghai（与经纬度二选一）' },
        latitude: { type: 'number', minimum: -90, maximum: 90, description: '纬度（-90~90，与 location 二选一）' },
        longitude: { type: 'number', minimum: -180, maximum: 180, description: '经度（-180~180，与 location 二选一）' },
        days: { type: 'number', minimum: 1, maximum: 3, description: '预报天数 1-3，默认 1' }
      },
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    // 可能地理编码 + 查询两次请求：与 weather.query / air.quality 同一预算
    timeoutMs: 45_000
  },
  async execute(args, ctx) {
    // 前置闸：显式传了纬度或经度却非法时直接拒绝，不静默降级成 location 查询。
    const coordGiven = (args?.latitude !== undefined && args?.latitude !== null && String(args.latitude).trim() !== '')
      || (args?.longitude !== undefined && args?.longitude !== null && String(args.longitude).trim() !== '')
    const lat = coordGiven ? requireRange(args.latitude, -90, 90, 'latitude') : NaN
    const lon = coordGiven ? requireRange(args.longitude, -180, 180, 'longitude') : NaN
    if (coordGiven && (!Number.isFinite(lat) || !Number.isFinite(lon))) {
      throw new Error('latitude 与 longitude 必须同时提供')
    }
    const hasCoord = coordGiven
    let where: { name: string; admin1: string | null; country: string | null } | { latitude: number; longitude: number }
    let queryLat: number
    let queryLon: number
    const deadline = Date.now() + 25_000
    if (hasCoord) {
      queryLat = lat
      queryLon = lon
      where = { latitude: lat, longitude: lon }
    } else {
      const location = String(args?.location ?? '').trim()
      if (!location) throw new Error('location 或 latitude/longitude 必须提供一个')
      const hit = await geocode(location, deadline, ctx?.signal).catch((e: unknown) => {
        throw wrapNetworkError(e, '地理编码服务')
      })
      queryLat = hit.latitude
      queryLon = hit.longitude
      where = { name: hit.name, admin1: hit.admin1 ?? null, country: hit.country ?? null }
    }
    const days = Math.min(3, Math.max(1, Math.floor(Number(args?.days) || 1)))
    const url =
      `${OUTBOUND_FIXED_ENDPOINTS.weatherForecast}/v1/forecast` +
      `?latitude=${queryLat}&longitude=${queryLon}` +
      '&daily=sunrise,sunset,uv_index_max' +
      `&timezone=auto&forecast_days=${days}`
    let data: SunForecast
    try {
      data = await getJson<SunForecast>('日出日落服务', url, ctx, Math.max(1, Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now())))
    } catch (e) {
      throw wrapNetworkError(e, '日出日落服务')
    }
    const dates = data?.daily?.time ?? []
    if (dates.length === 0) throw new Error('日出日落服务未返回预报数据')
    return JSON.stringify({
      location: where,
      timezone: data.timezone ?? 'unknown',
      days: dates.map((date, i) => ({
        date,
        sunrise: data.daily?.sunrise?.[i] ?? null,
        sunset: data.daily?.sunset?.[i] ?? null,
        uvIndexMax: data.daily?.uv_index_max?.[i] ?? null
      }))
    })
  }
}
