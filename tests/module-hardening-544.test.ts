// V4-Iter-544 模块加固回归：
// ① 终端命令审计先脱敏再截断（内联凭据不再明文落 security_events）；
// ② 翻译空响应按失败处理且不写历史（不再把空译文灌进翻译记忆、后续永远返回空）；
// ③ translation.repo 记忆查询忽略历史空译文行；
// ④ KB 问答会话搜索 LIKE 通配符（% _ \）转义为字面量；
// ⑤ cleanProjectName 截断后不残留尾随点/空格（Windows 目录名与 dirName 保持一致）。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const dbState = vi.hoisted(() => ({
  sql: '',
  params: [] as unknown[],
  getResult: undefined as unknown,
  allRows: [] as unknown[]
}))

vi.mock('../src/main/db/database', () => ({
  dbService: {
    getHandle: () => ({
      prepare: (sql: string) => {
        dbState.sql = sql
        return {
          get: (...params: unknown[]) => {
            dbState.params = params
            return dbState.getResult
          },
          all: (...params: unknown[]) => {
            dbState.params = params
            return dbState.allRows
          },
          run: () => ({ changes: 1 })
        }
      }
    })
  }
}))

vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: { get: () => null, set: () => {}, delete: () => {} }
}))
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
}))
const appendSpy = vi.hoisted(() => vi.fn())
vi.mock('../src/main/db/repositories/security-event.repo', () => ({
  securityEventRepo: { append: appendSpy },
  SecurityEventKind: undefined
}))
vi.mock('../src/main/portable', () => ({ APP_ROOT: process.cwd() }))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, debug: () => {}, error: () => {} })
}))

// translate-service 依赖（与 translate-service.test 同款 mock）
const tState = vi.hoisted(() => ({
  adapter: null as null | { streamChat: (messages: unknown, params: unknown, cb: unknown) => Promise<{ content?: string }> },
  histories: [] as unknown[],
  memoryHit: null as null | Record<string, unknown>
}))
vi.mock('../src/main/providers/manager', () => ({
  providerManager: {
    getAdapter: () => tState.adapter,
    getRecord: () => ({ name: 'test', type: 'openai-compatible', baseUrl: 'https://example.invalid/v1' })
  }
}))
vi.mock('../src/main/agent/privacy-divert', () => ({
  resolvePrivacyDivert: () => ({ status: 'none' })
}))
vi.mock('../src/main/agent/model-window-prefs', () => ({
  resolveContextWindow: () => ({ tokens: 16384, source: 'conservative' })
}))
vi.mock('../src/main/db/repositories/translation.repo', () => ({
  translationRepo: {
    glossaryList: () => [],
    historyFindMatch: () => tState.memoryHit,
    historyAdd: (row: unknown) => {
      tState.histories.push(row)
      return {}
    }
  }
}))

import { auditTerminalCommand } from '../src/main/terminal/terminal-service'
import { runTranslate } from '../src/main/translate/translate-service'
import { kbAskSessionRepo } from '../src/main/db/repositories/kb-ask-session.repo'
import { cleanProjectName } from '../src/main/projects/project-target'

beforeEach(() => {
  appendSpy.mockClear()
  dbState.sql = ''
  dbState.params = []
  dbState.getResult = undefined
  dbState.allRows = []
  tState.adapter = null
  tState.histories.length = 0
  tState.memoryHit = null
})

describe('终端审计 — 先脱敏再截断', () => {
  const audit = (cmd: string) => {
    auditTerminalCommand(1, cmd, null)
    return (appendSpy.mock.calls[0]![0] as { message: string }).message
  }

  it('Authorization: Bearer 凭据被替换为 [redacted]，其余命令文本保留', () => {
    const msg = audit('curl -H "Authorization: Bearer sk-live-1234567890abcdef" https://api.example.com')
    expect(msg).toContain('[redacted]')
    expect(msg).not.toContain('sk-live-1234567890abcdef')
    expect(msg).toContain('curl -H')
    expect(msg).toContain('https://api.example.com')
  })

  it('password= / api_key= 内联凭据不再明文入库（含被拦截命令）', () => {
    auditTerminalCommand(2, 'mysql --password=hunter2 --host=db', 'DANGEROUS_OUTSIDE')
    const msg = (appendSpy.mock.calls[0]![0] as { message: string }).message
    expect(msg).toContain('DANGEROUS_OUTSIDE')
    expect(msg).not.toContain('hunter2')
    expect(msg).toContain('[redacted]')
  })

  it('普通命令（无凭据）原样保留，不发生误伤', () => {
    expect(audit('npm run build -- --mode production')).toBe('终端命令：npm run build -- --mode production')
  })
})

describe('翻译 — 空响应不写历史、不污染翻译记忆', () => {
  const payload = {
    requestId: 'req-empty',
    providerId: 'p-1',
    model: 'm-1',
    sourceLang: 'en' as const,
    targetLang: 'zh' as const,
    style: 'standard' as const,
    text: 'Hello world',
    glossaryEnabled: false,
    reuseMemory: true
  }

  it('模型返回空串 → ok:false 且 historyAdd 不调用', async () => {
    tState.adapter = { streamChat: async () => ({ content: '' }) }
    const r = await runTranslate(payload, () => {})
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error).toContain('未返回译文')
      expect(r.aborted).toBe(false)
    }
    expect(tState.histories).toHaveLength(0)
  })

  it('模型只返回空白 → 同样判空失败，不写历史', async () => {
    tState.adapter = { streamChat: async () => ({ content: '  \n\t ' }) }
    const r = await runTranslate(payload, () => {})
    expect(r.ok).toBe(false)
    expect(tState.histories).toHaveLength(0)
  })

  it('正向对照：正常译文仍写历史并返回 ok:true', async () => {
    tState.adapter = { streamChat: async () => ({ content: '你好，世界' }) }
    const r = await runTranslate(payload, () => {})
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.content).toBe('你好，世界')
    expect(tState.histories).toHaveLength(1)
    expect((tState.histories[0] as { targetText: string }).targetText).toBe('你好，世界')
  })
})

describe('translation.repo — 记忆查询忽略历史空译文行', () => {
  it('historyFindMatch SQL 带非空过滤，空结果返回 null', async () => {
    const actual = await vi.importActual<typeof import('../src/main/db/repositories/translation.repo')>(
      '../src/main/db/repositories/translation.repo'
    )
    const hit = actual.translationRepo.historyFindMatch({
      sourceText: 'hi',
      sourceLang: 'en',
      targetLang: 'zh',
      style: 'standard'
    })
    expect(hit).toBeNull()
    expect(dbState.sql).toContain("TRIM(target_text) <> ''")
    expect(dbState.params).toEqual(['hi', 'en', 'zh', 'standard'])
  })
})

describe('KB 问答会话搜索 — LIKE 通配符按字面匹配', () => {
  it('searchByKb：% _ \\ 全部转义并带 ESCAPE 子句', () => {
    dbState.allRows = []
    kbAskSessionRepo.searchByKb('kb1', '100%_x\\y')
    expect(dbState.sql).toContain("title LIKE ? ESCAPE '\\'")
    expect(dbState.sql).toContain("messages_json LIKE ? ESCAPE '\\'")
    expect(dbState.params).toEqual(['kb1', '%100\\%\\_x\\\\y%', '%100\\%\\_x\\\\y%'])
  })

  it('普通关键词参数不变（既有回归口径）', () => {
    kbAskSessionRepo.searchByKb('kb1', 'RAG')
    expect(dbState.params).toEqual(['kb1', '%RAG%', '%RAG%'])
  })

  it('searchAll：同样转义，LIKE 参数在前 LIMIT 在后', () => {
    kbAskSessionRepo.searchAll('50%', 100)
    expect(dbState.sql).toContain("s.title LIKE ? ESCAPE '\\'")
    expect(dbState.params).toEqual(['%50\\%%', '%50\\%%', 100])
  })
})

describe('cleanProjectName — 截断后不残留尾随点/空格', () => {
  it('截断点落在点/空格上时去掉尾随字符', () => {
    const dot = cleanProjectName(`${'a'.repeat(79)}.tail`)
    expect(dot).toBe('a'.repeat(79))
    const space = cleanProjectName(`${'a'.repeat(79)} tail`)
    expect(space).toBe('a'.repeat(79))
    for (const n of [dot, space]) {
      expect(n.endsWith('.')).toBe(false)
      expect(n.endsWith(' ')).toBe(false)
    }
  })

  it('既有口径不变：保留名加前缀、空名回落、常规名原样', () => {
    expect(cleanProjectName('con')).toBe('_con')
    expect(cleanProjectName('   ')).toBe('未命名项目')
    expect(cleanProjectName('Demo App')).toBe('Demo App')
  })
})
