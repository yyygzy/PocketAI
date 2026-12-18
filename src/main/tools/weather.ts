// weather.query 工具：Open-Meteo 免费天气 API（无需 Key、无需注册）
// 地理编码：OUTBOUND_FIXED_ENDPOINTS.weatherGeocoding（支持中英文城市名）
// 天气数据：OUTBOUND_FIXED_ENDPOINTS.weatherForecast（WMO weather_code → 中文描述）
// 全部出网走 safeFetch（SSRF 防护 + 超时 + 字节上限）。
import type { BuiltinTool } from './builtin'
import { SafeFetchError, safeFetch } from '../net/safe-fetch'
import { OUTBOUND_FIXED_ENDPOINTS } from '../net/outbound-registry'

/** 单次请求上限：与 web_fetch 的实际每跳预算对齐 */
const REQUEST_TIMEOUT_MS = 15_000
/** 地理编码 + 预报共享总预算：避免两次请求各自吃满时间把整步拖爆 */
const TOTAL_BUDGET_MS = 25_000

/** 从共享 deadline 里取本次请求可用的超时（不额外放大总预算） */
function requestTimeout(deadline: number): number {
  return Math.max(1, Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now()))
}

/**
 * 生成候选地理编码查询词：原始 + strip 行政后缀 + 常见中文→英文拼音映射。
 * open-meteo 的免费地理编码对中文城市名识别能力有限（"郑州市" 直接返回空），
 * 对英文城市名稳定命中。因此多策略重试是必要的。
 */
function buildGeocodeCandidates(raw: string): string[] {
  const candidates: string[] = []
  const trimmed = raw.trim()
  candidates.push(trimmed)
  // strip 常见行政后缀：市/省/自治区/特别行政区/自治州/地区/盟
  const stripped = trimmed.replace(/(市|省|自治区|特别行政区|自治州|地区|盟|县)$/u, '').trim()
  if (stripped && stripped !== trimmed) candidates.push(stripped)
  // 常见中文→英文拼音映射（覆盖中国 TOP 城市）
  const CN_TO_EN: Record<string, string> = {
    '北京': 'Beijing',
    '上海': 'Shanghai',
    '广州': 'Guangzhou',
    '深圳': 'Shenzhen',
    '成都': 'Chengdu',
    '杭州': 'Hangzhou',
    '南京': 'Nanjing',
    '武汉': 'Wuhan',
    '西安': 'Xian',
    '郑州': 'Zhengzhou',
    '长沙': 'Changsha',
    '重庆': 'Chongqing',
    '天津': 'Tianjin',
    '苏州': 'Suzhou',
    '青岛': 'Qingdao',
    '大连': 'Dalian',
    '厦门': 'Xiamen',
    '福州': 'Fuzhou',
    '宁波': 'Ningbo',
    '济南': 'Jinan',
    '沈阳': 'Shenyang',
    '哈尔滨': 'Harbin',
    '长春': 'Changchun',
    '石家庄': 'Shijiazhuang',
    '太原': 'Taiyuan',
    '合肥': 'Hefei',
    '南昌': 'Nanchang',
    '贵阳': 'Guiyang',
    '昆明': 'Kunming',
    '南宁': 'Nanning',
    '海口': 'Haikou',
    '三亚': 'Sanya',
    '兰州': 'Lanzhou',
    '西宁': 'Xining',
    '银川': 'Yinchuan',
    '乌鲁木齐': 'Urumqi',
    '拉萨': 'Lhasa',
    '呼和浩特': 'Hohhot',
    '香港': 'Hong Kong',
    '澳门': 'Macau',
    '台北': 'Taipei',
    '高雄': 'Kaohsiung'
  }
  for (const [zh, en] of Object.entries(CN_TO_EN)) {
    if (trimmed.includes(zh) || stripped.includes(zh)) {
      candidates.push(en)
    }
  }
  // 去重保序
  return [...new Set(candidates)]
}

/**
 * 网络类失败补一层「服务/阶段」上下文；safeFetch 已给出可行动原因（超时/连接被重置等），
 * 这里只做定位，不再重复「连接失败」之类的外层结论。SSRF/HTTP 状态/JSON 等原有语义原样透传。
 */
function wrapNetworkError(e: unknown, stage: '地理编码' | '预报'): Error {
  if (e instanceof SafeFetchError && e.phase) {
    return new Error(
      `天气服务不可用（${stage}阶段，open-meteo.com）：${e.message}。请检查网络或代理设置后重试`
    )
  }
  return e instanceof Error ? e : new Error(String(e))
}

/** WMO weather interpretation codes（官方码表 → 中文描述） */
const WMO_CODES: Record<number, string> = {
  0: '晴',
  1: '基本晴',
  2: '局部多云',
  3: '阴',
  45: '雾',
  48: '雾凇（冻结雾）',
  51: '小毛毛雨',
  53: '中毛毛雨',
  55: '大毛毛雨',
  56: '轻冻毛毛雨',
  57: '重冻毛毛雨',
  61: '小雨',
  63: '中雨',
  65: '大雨',
  66: '小冻雨',
  67: '大冻雨',
  71: '小雪',
  73: '中雪',
  75: '大雪',
  77: '雪粒',
  80: '小阵雨',
  81: '中阵雨',
  82: '强阵雨',
  85: '小阵雪',
  86: '大阵雪',
  95: '雷阵雨',
  96: '雷阵雨伴小冰雹',
  99: '雷阵雨伴大冰雹'
}

function describeCode(code: number | undefined): string {
  if (typeof code !== 'number') return '未知'
  return WMO_CODES[code] ?? `未知天气码(${code})`
}

export interface GeocodeHit {
  name: string
  latitude: number
  longitude: number
  country?: string
  admin1?: string
}

/** 导出供 air_quality（free-api.ts）复用同一套 open-meteo 地理编码 */
export async function geocode(location: string, deadline: number, signal?: AbortSignal): Promise<GeocodeHit> {
  const candidates = buildGeocodeCandidates(location)
  let lastError: Error | undefined
  for (const candidate of candidates) {
    // 已被中止：不再发起（后续）候选请求，否则会白发 N-1 个注定被中止的请求。
    // 用带 AbortError 名字的错误，让引擎的中止收尾（isAbortError / signal.aborted）能正确识别。
    // 已被中止：不再发起（后续）候选请求，否则会白发 N-1 个注定被中止的请求。
    // 用带 AbortError 名字的错误，让引擎的中止收尾（isAbortError / signal.aborted）能正确识别。
    if (signal?.aborted) {
      const e = new Error('天气查询已中止')
      e.name = 'AbortError'
      throw e
    }
    try {
      const hit = await geocodeOnce(candidate, deadline, signal)
      return hit
    } catch (e: unknown) {
      lastError = e instanceof Error ? e : new Error(String(e))
      // 用户中止时立即抛出，不再试下一个候选；网络超时等其余失败才继续换候选重试
      if (signal?.aborted) throw lastError
      // 继续试下一个候选
    }
  }
  // 所有候选都失败，抛出最末一个错误
  throw lastError ?? new Error(`未找到地点「${location}」`)
}

/** 单次地理编码请求（内部函数，由 geocode() 的重试循环调用） */
async function geocodeOnce(location: string, deadline: number, signal?: AbortSignal): Promise<GeocodeHit> {
  const url =
    `${OUTBOUND_FIXED_ENDPOINTS.weatherGeocoding}/v1/search?name=` +
    encodeURIComponent(location) +
    '&count=1&language=zh&format=json'
  const res = await safeFetch(url, {
    signal,
    timeoutMs: requestTimeout(deadline),
    maxBytes: 512 * 1024,
    useProxy: true
  })
  if (res.status !== 200) throw new Error(`地理编码服务返回 HTTP ${res.status}`)
  let data: { results?: GeocodeHit[] }
  try {
    data = JSON.parse(res.body.toString('utf8')) as { results?: GeocodeHit[] }
  } catch {
    throw new Error('地理编码服务返回了无效的 JSON 响应')
  }
  const hit = data.results?.[0]
  if (!hit) throw new Error(`未找到地点「${location}」`)
  return hit
}

export const weatherTool: BuiltinTool = {
  schema: {
    id: 'weather.query',
    name: 'weather_query',
    description:
      '查询指定城市的实时天气与自然日预报（含温度/体感/湿度/风速/降水与天气现象）。current 是实时观测（带 observedAt），daily 是各自然日的全天预报；两者口径不同，同一天可能不同。免费公共服务，无需配置。参数：location (string，城市名，中英文均可)，days (number, 可选, 预报天数 1-3, 默认 1=仅当天)。',
    parameters: {
      type: 'object',
      properties: {
        location: { type: 'string', description: '城市名，如 北京 / Shanghai' },
        days: { type: 'number', description: '预报天数 1-3，默认 1', minimum: 1, maximum: 3 }
      },
      required: ['location'],
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    // 外层兜底必须大于两次请求共享的 25s 预算，避免先撞引擎默认的 30s 工具超时
    timeoutMs: 45_000
  },
  async execute(args, ctx) {
    const location = String(args?.location ?? '').trim()
    if (!location) throw new Error('location 不能为空')
    const daysRaw = args?.days === undefined ? 1 : Number(args?.days)
    if (!Number.isInteger(daysRaw) || daysRaw < 1 || daysRaw > 3) {
      throw new Error(`days 必须是 1-3 的整数，收到 ${JSON.stringify(args?.days)}`)
    }
    const days = daysRaw
    const deadline = Date.now() + TOTAL_BUDGET_MS

    const hit = await geocode(location, deadline, ctx?.signal).catch((e: unknown) => {
      throw wrapNetworkError(e, '地理编码')
    })
    const url =
      `${OUTBOUND_FIXED_ENDPOINTS.weatherForecast}/v1/forecast` +
      `?latitude=${hit.latitude}&longitude=${hit.longitude}` +
      '&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m,precipitation' +
      '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum' +
      `&timezone=auto&forecast_days=${days}`
    const res = await safeFetch(url, {
      signal: ctx?.signal,
      timeoutMs: requestTimeout(deadline),
      maxBytes: 512 * 1024,
      useProxy: true
    }).catch((e: unknown) => {
      throw wrapNetworkError(e, '预报')
    })
    if (res.status !== 200) throw new Error(`天气服务返回 HTTP ${res.status}`)
    let data: {
      current?: Record<string, number>
      daily?: {
        time: string[]
        weather_code: number[]
        temperature_2m_max: number[]
        temperature_2m_min: number[]
        precipitation_sum: number[]
      }
    }
    try {
      data = JSON.parse(res.body.toString('utf8')) as typeof data
    } catch {
      throw new Error('天气服务返回了无效的 JSON 响应')
    }

    const c = data.current
    const currentMeta = c ? (c as unknown as Record<string, unknown>) : null
    const observedAt = typeof currentMeta?.time === 'string' ? currentMeta.time : null
    const daily = (data.daily?.time ?? []).map((date, i) => ({
      date,
      weather: describeCode(data.daily?.weather_code?.[i]),
      maxTemp: data.daily?.temperature_2m_max?.[i],
      minTemp: data.daily?.temperature_2m_min?.[i],
      precipMm: data.daily?.precipitation_sum?.[i]
    }))

    return JSON.stringify({
      location: { name: hit.name, admin1: hit.admin1 ?? null, country: hit.country ?? null },
      current: c
        ? {
            observedAt,
            temperature: c.temperature_2m,
            feelsLike: c.apparent_temperature,
            humidity: c.relative_humidity_2m,
            windSpeed: c.wind_speed_10m,
            precipMm: c.precipitation,
            weather: describeCode(c.weather_code)
          }
        : null,
      daily,
      note: 'current 为实时观测；daily 为各自然日的全天预报，可能与当前实时天气或当前降水量不同。',
      unit: '°C'
    })
  }
}
