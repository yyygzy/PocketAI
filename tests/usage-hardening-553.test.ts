// V4-Iter-553：用量模块加固定向回归
// ① parseUsageJson 只认有限非负 JSON 数字（拒 null/布尔/字符串数字/空串/数组——Number() 宽松转换会把脏数据当有效用量）
// ② aggregateUsage 日桶补零按本地日历日倒推（跨夏令时切换日不缺日/不重日；旧实现 now - i*24h 在纽约 2026-03-09 会缺 03-08）
// ③ 查询窗口起点 usageWindowStart 对齐日桶首日（最老天是整日，不再是从此刻倒推 N*24h 的半截）
// ④ listDistinctModels 非有限 limit 回退默认值，不外泄 NaN 给 SQL LIMIT
// ⑤ 已删会话的 usage_events 行按 NULL conversation_id 输出，聚合归入「(未知会话)」（真 sqlite 跑真 SQL）
import { describe, it, expect, vi, beforeEach } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'

const h = vi.hoisted(() => ({
  mode: 'capture' as 'capture' | 'sqlite',
  captured: [] as unknown[][],
  rows: [] as unknown[],
  sqlite: null as unknown as Database.Database
}))

vi.mock('../src/main/db/database', () => ({
  dbService: {
    getHandle: () => {
      if (h.mode === 'sqlite') return h.sqlite
      return {
        prepare: (sql: string) => ({
          all: (...args: unknown[]) => {
            h.captured.push(args)
            return h.rows
          },
          get: () => (sql.includes('COUNT(*)') ? { n: 0, maxRowid: 0 } : undefined),
          run: () => {}
        })
      }
    }
  }
}))

// 计价/预算配置走独立模块（import 链会触达 electron），与 usage-service.test.ts 同口径打桩
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: () => undefined,
    getUsageBudgetDaily: () => null,
    getUsageBudgetMonthly: () => null,
    isUsageBudgetHardBlockEnabled: () => false,
    isUsageBudgetWarnEnabled: () => false,
    isBudgetWarned: () => false,
    markBudgetWarned: () => {},
    isRouteBudgetDivertEnabled: () => true,
    getRouteBudgetDivertThresholdPercent: () => 80,
    isRouteOfflineFallbackEnabled: () => true,
    isRoutePrivacyLocalEnabled: () => false
  }
}))

import {
  parseUsageJson,
  aggregateUsage,
  aggregateConversationUsage,
  localDateKey,
  recentLocalDateKeys,
  usageWindowStart,
  usageService,
  type UsageRow
} from '../src/main/usage/usage-service'
import { usageEventRepo } from '../src/main/db/repositories/usage-event.repo'

const usageRow = (created_at: number, over: Partial<UsageRow> = {}): UsageRow => ({
  provider: 'openai',
  model: 'gpt-4o',
  usage: JSON.stringify({ promptTokens: 100, completionTokens: 50, totalTokens: 150 }),
  created_at,
  ...over
})

/**
 * 进程级切换 process.env.TZ 在 Windows worker_threads 里不生效（实测 vitest 池里仍是东八区），
 * 所以用「按纽约 2026 年夏令时规则换算的假 Date」替换全局 Date 来复现 DST 短日：
 * 3/8 07:00 UTC 起 EDT(-4h)，11/1 06:00 UTC 起 EST(-5h)。
 * 旧实现 now.getTime() - i*24h 在 3/9 00:10 往前推会落到 3/7 23:10，直接跳过 3/8。
 */
function withNyFakeDate<T>(fn: (NyDate: typeof Date) => T): T {
  const RealDate = Date
  const DST_START = RealDate.UTC(2026, 2, 8, 7, 0, 0)
  const DST_END = RealDate.UTC(2026, 10, 1, 6, 0, 0)
  const offsetHoursAt = (utc: number): number => (utc >= DST_START && utc < DST_END ? -4 : -5)
  class NyDate {
    private t: number
    constructor(...args: unknown[]) {
      if (args.length === 0) {
        this.t = RealDate.now()
      } else if (args.length === 1) {
        this.t = args[0] instanceof NyDate ? args[0].t : Number(args[0])
      } else {
        const [y, mo, d, h = 0, mi = 0, s = 0, ms = 0] = args as number[]
        const localAsUtc = RealDate.UTC(y!, mo!, d!, h, mi, s, ms)
        let guess = localAsUtc - offsetHoursAt(localAsUtc) * 3600_000
        guess = localAsUtc - offsetHoursAt(guess) * 3600_000
        this.t = guess
      }
    }
    private local(): Date {
      return new RealDate(this.t + offsetHoursAt(this.t) * 3600_000)
    }
    getTime(): number {
      return this.t
    }
    getFullYear(): number {
      return this.local().getUTCFullYear()
    }
    getMonth(): number {
      return this.local().getUTCMonth()
    }
    getDate(): number {
      return this.local().getUTCDate()
    }
    getHours(): number {
      return this.local().getUTCHours()
    }
    getMinutes(): number {
      return this.local().getUTCMinutes()
    }
    getTimezoneOffset(): number {
      return -offsetHoursAt(this.t) * 60
    }
    toString(): string {
      return new RealDate(this.t).toISOString()
    }
  }
  const Fake = NyDate as unknown as typeof Date
  const orig = globalThis.Date
  globalThis.Date = Fake
  try {
    return fn(Fake)
  } finally {
    globalThis.Date = orig
  }
}

beforeEach(() => {
  h.mode = 'capture'
  h.captured = []
  h.rows = []
  h.sqlite = null as unknown as Database.Database
})

describe('① parseUsageJson：只认有限非负 JSON 数字', () => {
  it('null 字段一律拒（旧实现 Number(null)=0 会把整条脏行算成一次 0 token 请求）', () => {
    expect(parseUsageJson('{"promptTokens":null,"completionTokens":null,"totalTokens":null}')).toBeNull()
  })

  it('布尔 / 字符串数字 / 空串 / 单元素数组一律拒', () => {
    expect(parseUsageJson('{"promptTokens":true,"completionTokens":false,"totalTokens":1}')).toBeNull()
    expect(parseUsageJson('{"promptTokens":"10","completionTokens":5,"totalTokens":15}')).toBeNull()
    expect(parseUsageJson('{"promptTokens":"","completionTokens":5,"totalTokens":5}')).toBeNull()
    expect(parseUsageJson('{"promptTokens":[10],"completionTokens":5,"totalTokens":15}')).toBeNull()
    expect(parseUsageJson('[1,2,3]')).toBeNull()
  })

  it('合法 0 值数字照常解析（收紧类型不误伤真实零用量）', () => {
    expect(parseUsageJson('{"promptTokens":0,"completionTokens":0,"totalTokens":0}')).toEqual({
      promptTokens: 0, completionTokens: 0, totalTokens: 0
    })
  })

  it('cachedTokens 非数字不采用，只有有限数字 > 0 才保留', () => {
    const base = { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
    expect(parseUsageJson(JSON.stringify({ ...base, cachedTokens: true }))).not.toHaveProperty('cachedTokens')
    expect(parseUsageJson(JSON.stringify({ ...base, cachedTokens: '5' }))).not.toHaveProperty('cachedTokens')
    expect(parseUsageJson(JSON.stringify({ ...base, cachedTokens: null }))).not.toHaveProperty('cachedTokens')
    expect(parseUsageJson(JSON.stringify({ ...base, cachedTokens: 3 }))?.cachedTokens).toBe(3)
  })
})

describe('② 日桶补零：本地日历日倒推（跨夏令时不缺日）', () => {
  it('纽约 2026-03-09（春季夏令时切换次日）往前 5 天 → 连续 5 天且含 03-08', () => {
    withNyFakeDate((D) => {
      const now = new D(2026, 2, 9, 0, 10)
      // 读法自证：假 Date 确实按纽约规则换算（不是把断言数空气）
      expect(now.getHours()).toBe(0)
      expect(now.getTimezoneOffset()).toBe(240)
      expect(recentLocalDateKeys(5, now)).toEqual([
        '2026-03-05', '2026-03-06', '2026-03-07', '2026-03-08', '2026-03-09'
      ])
    })
  })

  it('aggregateUsage 用注入的 now 补零：5 根日期柱连续，03-08 不缺席', () => {
    withNyFakeDate((D) => {
      const s = aggregateUsage([], 5, {}, [], new D(2026, 2, 9, 0, 10))
      expect(s.daily.map((d) => d.date)).toEqual([
        '2026-03-05', '2026-03-06', '2026-03-07', '2026-03-08', '2026-03-09'
      ])
    })
  })

  it('夏令时切换前一天的行落入 03-08 日桶并计入总额', () => {
    withNyFakeDate((D) => {
      const at = new D(2026, 2, 8, 12, 0).getTime()
      const s = aggregateUsage([usageRow(at)], 5, {}, [], new D(2026, 2, 9, 0, 10))
      expect(s.daily.find((d) => d.date === '2026-03-08')?.totalTokens).toBe(150)
      expect(s.totals.requests).toBe(1)
    })
  })

  it('跨月 / 跨年按日历日归一（构造器天然回退到上月/去年）', () => {
    withNyFakeDate((D) => {
      expect(recentLocalDateKeys(4, new D(2026, 2, 2, 8, 0))).toEqual([
        '2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02'
      ])
      expect(recentLocalDateKeys(3, new D(2026, 0, 1, 8, 0))).toEqual([
        '2025-12-30', '2025-12-31', '2026-01-01'
      ])
    })
  })
})

describe('③ usageWindowStart：查询窗口起点与日桶首日对齐', () => {
  it('days=1 → 今日本地 0 点；days=5 → 4 天前本地 0 点', () => {
    withNyFakeDate((D) => {
      const now = new D(2026, 2, 9, 15, 30)
      expect(now.getHours()).toBe(15)
      expect(usageWindowStart(1, now.getTime())).toBe(new D(2026, 2, 9).getTime())
      expect(usageWindowStart(5, now.getTime())).toBe(new D(2026, 2, 5).getTime())
      expect(localDateKey(usageWindowStart(5, now.getTime()))).toBe(recentLocalDateKeys(5, now)[0])
    })
  })

  it('跨年：2026-01-01 往前 3 天起点为 2025-12-30 0 点', () => {
    withNyFakeDate((D) => {
      expect(usageWindowStart(3, new D(2026, 0, 1, 10, 0).getTime())).toBe(new D(2025, 11, 30).getTime())
    })
  })

  it('getSummary / 会话排行 / 助手排行 / 明细的 SQL since 参数均等于 usageWindowStart(days)', () => {
    const days = 7
    const expected = usageWindowStart(days)

    h.captured = []
    usageService.getSummary(days)
    expect(h.captured.length).toBe(2) // messages + usage_events
    expect(h.captured.every((args) => args[0] === expected)).toBe(true)

    h.captured = []
    usageService.listConversationUsage(days)
    expect(h.captured.length).toBe(2)
    expect(h.captured.every((args) => args[0] === expected)).toBe(true)

    h.captured = []
    usageService.listAssistantUsage(days)
    expect(h.captured.length).toBe(2)
    expect(h.captured.every((args) => args[0] === expected)).toBe(true)

    h.captured = []
    usageService.listUsageDetail(days)
    expect(h.captured.length).toBe(2)
    expect(h.captured.every((args) => args[0] === expected)).toBe(true)
  })
})

describe('④ listDistinctModels：非有限 limit 回退默认 200', () => {
  it('NaN / Infinity 不把 NaN 传给 SQL LIMIT；超大值仍夹到 500', () => {
    h.captured = []
    usageService.listDistinctModels(Number.NaN)
    expect(h.captured[0]).toEqual([200])

    h.captured = []
    usageService.listDistinctModels(Number.POSITIVE_INFINITY)
    expect(h.captured[0]).toEqual([200])

    h.captured = []
    usageService.listDistinctModels(9999)
    expect(h.captured[0]).toEqual([500])
  })
})

describe('⑤ 已删会话的 usage_events 行归入「(未知会话)」（真 sqlite 跑真 SQL）', () => {
  it('LEFT JOIN 不中 conversations 时 conversation_id 输出 NULL，聚合只剩真实会话 + (未知会话) 两行', () => {
    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT, assistant_id TEXT);
      CREATE TABLE usage_events (
        id TEXT PRIMARY KEY, conversation_id TEXT, request_id TEXT, step_index INTEGER,
        kind TEXT NOT NULL, provider TEXT, model TEXT, usage TEXT NOT NULL, created_at INTEGER NOT NULL
      );
    `)
    db.prepare('INSERT INTO conversations (id, title, assistant_id) VALUES (?,?,?)').run('c1', '会话一', null)
    const ins = db.prepare(
      'INSERT INTO usage_events (id, conversation_id, kind, provider, model, usage, created_at) VALUES (?,?,?,?,?,?,?)'
    )
    const usage = JSON.stringify({ promptTokens: 10, completionTokens: 5, totalTokens: 15 })
    ins.run('e1', 'c1', 'planning', 'openai', 'gpt-4o', usage, 100)
    ins.run('e2', 'deleted-conv', 'summary', 'openai', 'gpt-4o', usage, 200)
    ins.run('e3', null, 'degrade', 'openai', 'gpt-4o', usage, 300)

    h.mode = 'sqlite'
    h.sqlite = db
    const rows = usageEventRepo.listConversationRowsSince(0)
    expect(rows.map((r) => r.conversation_id)).toEqual(['c1', null, null])

    const agg = aggregateConversationUsage([], {}, rows)
    expect(agg.map((a) => a.conversationId).sort()).toEqual(['(未知会话)', 'c1'])
    expect(agg.find((a) => a.conversationId === '(未知会话)')!.requests).toBe(2)
    expect(agg.find((a) => a.conversationId === 'c1')!.title).toBe('会话一')
    db.close()
  })
})
