// weather.query 工具 execute 全分支测试
//
// 覆盖 src/main/tools/weather.ts 的 weatherTool.execute：
//  - location 校验：空串抛错
//  - days 合法性：<1 / >3 / 非整数 / 非数字 → 明确抛错（不再静默钳位）
//  - geocode 分支：非 200 抛错、无效 JSON 抛错、results 空抛错
//  - forecast 分支：非 200 抛错、无效 JSON 抛错
//  - 正常流程：geocode 返回 hit + forecast 返回 current + daily → 输出结构
//  - current 缺失 → current: null
//  - daily 缺失 → daily: []
//  - describeCode：WMO 已知码（0=晴/45=雾/95=雷阵雨）、未知码、非数字
//
// 策略：mock safeFetch 按 url 分派 geocode（geocoding-api.open-meteo.com）
//       与 forecast（api.open-meteo.com），返回可控 status/body Buffer。
//       describeCode 与 geocode 未 export，通过 weatherTool.execute 间接覆盖。
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('../src/main/net/safe-fetch', () => ({
  safeFetch: vi.fn(),
  SafeFetchError: class SafeFetchError extends Error {
    phase?: string
    constructor(message: string, phase?: string) {
      super(message)
      this.name = 'SafeFetchError'
      this.phase = phase
    }
  }
}))

import { weatherTool } from '../src/main/tools/weather'
import { SafeFetchError, safeFetch } from '../src/main/net/safe-fetch'

const mockSafeFetch = vi.mocked(safeFetch)

function mockGeocode(hit: { name: string; latitude: number; longitude: number; country?: string; admin1?: string } | null, status = 200): void {
  mockSafeFetch.mockImplementationOnce(async (url: string) => {
    if (String(url).includes('geocoding-api.open-meteo.com')) {
      const body = hit ? JSON.stringify({ results: [hit] }) : JSON.stringify({ results: [] })
      return { status, body: Buffer.from(body, 'utf8') } as any
    }
    throw new Error('unexpected geocode call')
  })
}

function mockForecast(data: unknown, status = 200): void {
  mockSafeFetch.mockImplementationOnce(async (url: string) => {
    if (String(url).includes('api.open-meteo.com')) {
      return { status, body: Buffer.from(JSON.stringify(data), 'utf8') } as any
    }
    throw new Error('unexpected forecast call')
  })
}

function mockGeocodeRaw(body: string, status = 200): void {
  mockSafeFetch.mockImplementationOnce(async () => ({ status, body: Buffer.from(body, 'utf8') } as any))
}

beforeEach(() => {
  vi.clearAllMocks()
})

// ── location 校验 ───────────────────────────────────────

describe('weatherTool.execute location 校验', () => {
  it('空 location → 抛 location 不能为空', async () => {
    await expect(weatherTool.execute({})).rejects.toThrow('location 不能为空')
    await expect(weatherTool.execute({ location: '   ' })).rejects.toThrow('location 不能为空')
  })
})

// ── days clamp ───────────────────────────────────────────

describe('weatherTool.execute days 合法性校验', () => {
  it('days < 1 / > 3 → 明确报错，不发网络请求', async () => {
    await expect(weatherTool.execute({ location: '北京', days: 0 })).rejects.toThrow('days 必须是 1-3 的整数')
    await expect(weatherTool.execute({ location: '北京', days: 10 })).rejects.toThrow('days 必须是 1-3 的整数')
    expect(mockSafeFetch).not.toHaveBeenCalled()
  })

  it('days 非整数 / 非数字 → 明确报错', async () => {
    await expect(weatherTool.execute({ location: '北京', days: 2.5 })).rejects.toThrow('days 必须是 1-3 的整数')
    await expect(weatherTool.execute({ location: '北京', days: 'abc' })).rejects.toThrow('days 必须是 1-3 的整数')
    expect(mockSafeFetch).not.toHaveBeenCalled()
  })

  it('days 1-3 → 透传', async () => {
    mockGeocode({ name: '北京', latitude: 39.9, longitude: 116.4 })
    mockForecast({ current: null, daily: {} })
    await weatherTool.execute({ location: '北京', days: 2 })
    expect(String(mockSafeFetch.mock.calls[1]![0]!)).toContain('forecast_days=2')
  })

  it('days 缺省 → 1', async () => {
    mockGeocode({ name: '北京', latitude: 39.9, longitude: 116.4 })
    mockForecast({ current: null, daily: {} })
    await weatherTool.execute({ location: '北京' })
    expect(String(mockSafeFetch.mock.calls[1]![0]!)).toContain('forecast_days=1')
  })
})

// ── geocode 错误分支 ─────────────────────────────────────

describe('weatherTool.execute geocode 错误分支', () => {
  it('geocode 非 200 → 抛 地理编码服务返回 HTTP', async () => {
    mockGeocodeRaw('{}', 500)
    await expect(weatherTool.execute({ location: 'x' })).rejects.toThrow('地理编码服务返回 HTTP 500')
  })

  it('geocode 无效 JSON → 抛 地理编码服务返回了无效的 JSON', async () => {
    mockGeocodeRaw('not-json{')
    await expect(weatherTool.execute({ location: 'x' })).rejects.toThrow('地理编码服务返回了无效的 JSON')
  })

  it('geocode results 空 → 抛 未找到地点', async () => {
    mockGeocodeRaw(JSON.stringify({ results: [] }))
    await expect(weatherTool.execute({ location: '不存在地' })).rejects.toThrow('未找到地点「不存在地」')
  })

  it('网络层超时（带阶段）→ 可行动文案并标注地理编码阶段', async () => {
    mockSafeFetch.mockImplementationOnce(async () => {
      throw new SafeFetchError('SafeFetch 请求超时（连接）', 'connect')
    })
    await expect(weatherTool.execute({ location: '开封' })).rejects.toThrow(
      /天气服务不可用（地理编码阶段，open-meteo\.com）：SafeFetch 请求超时（连接）/
    )
  })

  it('连接被重置 → 外层不重复「连接失败」，原因只出现一次', async () => {
    mockSafeFetch.mockImplementationOnce(async () => {
      throw new SafeFetchError('SafeFetch 连接被重置（read ECONNRESET）', 'ttfb')
    })
    const err = await weatherTool
      .execute({ location: '开封' })
      .then(() => null)
      .catch((e: Error) => e)
    expect(err?.message).toBe(
      '天气服务不可用（地理编码阶段，open-meteo.com）：SafeFetch 连接被重置（read ECONNRESET）。请检查网络或代理设置后重试'
    )
    expect(err?.message).not.toContain('连接失败')
  })
})

// ── forecast 错误分支 ─────────────────────────────────────

describe('weatherTool.execute forecast 错误分支', () => {
  it('forecast 非 200 → 抛 天气服务返回 HTTP', async () => {
    mockGeocode({ name: '北京', latitude: 39.9, longitude: 116.4 })
    mockGeocodeRaw('not-json{', 500) // 第二次 safeFetch 调用 forecast
    await expect(weatherTool.execute({ location: '北京' })).rejects.toThrow('天气服务返回 HTTP 500')
  })

  it('forecast 无效 JSON → 抛 天气服务返回了无效的 JSON', async () => {
    mockGeocode({ name: '北京', latitude: 39.9, longitude: 116.4 })
    mockGeocodeRaw('not-json{') // status 默认 200，但 body 非法
    await expect(weatherTool.execute({ location: '北京' })).rejects.toThrow('天气服务返回了无效的 JSON')
  })
})

// ── 正常流程与输出结构 ───────────────────────────────────

describe('weatherTool.execute 正常流程', () => {
  it('完整 current + daily → 输出 location/current/daily/unit', async () => {
    mockGeocode({ name: '北京', latitude: 39.9, longitude: 116.4, country: '中国', admin1: '北京市' })
    mockForecast({
      current: {
        temperature_2m: 20.5,
        apparent_temperature: 18,
        relative_humidity_2m: 45,
        weather_code: 0,
        wind_speed_10m: 3.2,
        precipitation: 0
      },
      daily: {
        time: ['2026-09-28', '2026-09-29'],
        weather_code: [0, 45],
        temperature_2m_max: [22, 19],
        temperature_2m_min: [10, 9],
        precipitation_sum: [0, 0.5]
      }
    })
    const out = JSON.parse(await weatherTool.execute({ location: '北京', days: 2 }))
    expect(out.location).toEqual({ name: '北京', admin1: '北京市', country: '中国' })
    expect(out.unit).toBe('°C')
    expect(out.current).toEqual({
      temperature: 20.5,
      feelsLike: 18,
      humidity: 45,
      windSpeed: 3.2,
      precipMm: 0,
      weather: '晴', // WMO 0
      observedAt: null
    })
    expect(out.daily).toHaveLength(2)
    expect(out.daily[0]).toEqual({
      date: '2026-09-28',
      weather: '晴',
      maxTemp: 22,
      minTemp: 10,
      precipMm: 0
    })
    expect(out.daily[1].weather).toBe('雾') // WMO 45
  })

  it('current 缺失 → current: null', async () => {
    mockGeocode({ name: 'x', latitude: 1, longitude: 2 })
    mockForecast({ daily: { time: [], weather_code: [], temperature_2m_max: [], temperature_2m_min: [], precipitation_sum: [] } })
    const out = JSON.parse(await weatherTool.execute({ location: 'x' }))
    expect(out.current).toBeNull()
  })

  it('daily 缺失 → daily: []', async () => {
    mockGeocode({ name: 'x', latitude: 1, longitude: 2 })
    mockForecast({ current: { temperature_2m: 5 } })
    const out = JSON.parse(await weatherTool.execute({ location: 'x' }))
    expect(out.daily).toEqual([])
  })

  it('未知 WMO 码 → "未知天气码(XXX)"', async () => {
    mockGeocode({ name: 'x', latitude: 1, longitude: 2 })
    mockForecast({ current: { weather_code: 999 } })
    const out = JSON.parse(await weatherTool.execute({ location: 'x' }))
    expect(out.current.weather).toBe('未知天气码(999)')
  })

  it('WMO 码非数字 → "未知"', async () => {
    mockGeocode({ name: 'x', latitude: 1, longitude: 2 })
    mockForecast({ current: {} }) // weather_code 缺失 → undefined
    const out = JSON.parse(await weatherTool.execute({ location: 'x' }))
    expect(out.current.weather).toBe('未知')
  })

  it('country/admin1 缺失 → null', async () => {
    mockGeocode({ name: 'x', latitude: 1, longitude: 2 })
    mockForecast({ current: { weather_code: 95 } })
    const out = JSON.parse(await weatherTool.execute({ location: 'x' }))
    expect(out.location.country).toBeNull()
    expect(out.location.admin1).toBeNull()
    expect(out.current.weather).toBe('雷阵雨') // WMO 95
  })
})

// ── 中止后不再重试候选 ───────────────────────────────────

describe('weatherTool.execute 中止', () => {
  it('geocode 首个候选进行中被中止 → 不再发后续候选请求，抛 AbortError', async () => {
    const ctrl = new AbortController()
    // 「郑州市」会展开成多个候选（郑州市 / 郑州 / Zhengzhou）；首个请求时中止
    let callCount = 0
    mockSafeFetch.mockImplementation(async () => {
      callCount++
      ctrl.abort()
      const e = new Error('aborted')
      e.name = 'AbortError'
      throw e
    })

    const err = await weatherTool
      .execute({ location: '郑州市' }, { signal: ctrl.signal })
      .then(() => null)
      .catch((e: Error) => e)

    // 中止后不再尝试后续候选（改前会继续发至少第二个候选）
    expect(callCount).toBe(1)
    expect(err).not.toBeNull()
    expect(err!.name).toBe('AbortError')
  })

  it('进入 geocode 前已中止 → 一个请求都不发', async () => {
    const ctrl = new AbortController()
    ctrl.abort()
    mockSafeFetch.mockImplementation(async () => {
      throw new Error('不应发出请求')
    })

    await expect(
      weatherTool.execute({ location: '郑州市' }, { signal: ctrl.signal })
    ).rejects.toThrow('天气查询已中止')
    expect(mockSafeFetch).not.toHaveBeenCalled()
  })
})
