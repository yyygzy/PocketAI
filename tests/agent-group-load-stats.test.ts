// 工具目录模式词表闭环：统计 repo 真库测试（agent_group_load_stats，v92）
// 断言重点：原子自增加总不会丢、漏判子集单独计数、列表口径与排序、统计失败不影响行为。
// @vitest-environment node
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-agent-group-load-stats'
  return { dir, db: dir + sep + 'app.db' }
})

vi.mock('../src/main/portable', () => ({ DATA_DIR: P.dir, DB_PATH: P.db }))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

import { dbService } from '../src/main/db/database'
import { agentGroupLoadStatsRepo } from '../src/main/db/repositories/agent-group-load-stats.repo'

beforeAll(() => {
  fs.rmSync(P.dir, { recursive: true, force: true })
  fs.mkdirSync(P.dir, { recursive: true })
  dbService.open()
  dbService.runMigrations()
})

afterAll(() => {
  try {
    dbService.close()
  } catch {
    /* 已关则忽略 */
  }
  fs.rmSync(P.dir, { recursive: true, force: true })
})

describe('agentGroupLoadStatsRepo — tools_load 按组计数', () => {
  it('v92 迁移建表；无数据时列表为空', () => {
    expect(
      dbService.getHandle().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_group_load_stats'").get()
    ).toBeTruthy()
    expect(agentGroupLoadStatsRepo.list()).toEqual([])
  })

  it('装载组计 self_loads；其中关键词未命中的组另计 self_misses（子集语义）', () => {
    agentGroupLoadStatsRepo.recordSelfLoads(['file', 'skill', 'delegate'], ['skill'])
    const rows = agentGroupLoadStatsRepo.list()
    expect(rows).toHaveLength(3)
    expect(rows.find((r) => r.groupId === 'file')).toMatchObject({ selfLoads: 1, selfMisses: 0 })
    expect(rows.find((r) => r.groupId === 'skill')).toMatchObject({ selfLoads: 1, selfMisses: 1 })
    expect(rows.find((r) => r.groupId === 'delegate')).toMatchObject({ selfLoads: 1, selfMisses: 0 })
  })

  it('重复装载原子自增，累计口径不丢（多 run 并发的读改写竞态由 SQL upsert 消除）', () => {
    agentGroupLoadStatsRepo.recordSelfLoads(['skill', 'file'], ['skill'])
    agentGroupLoadStatsRepo.recordSelfLoads(['skill'], [])
    const skill = agentGroupLoadStatsRepo.list().find((r) => r.groupId === 'skill')
    const file = agentGroupLoadStatsRepo.list().find((r) => r.groupId === 'file')
    expect(skill).toMatchObject({ selfLoads: 3, selfMisses: 2 })
    expect(file).toMatchObject({ selfLoads: 2, selfMisses: 0 })
  })

  it('列表按自取次数倒序，字段是 camelCase（不把 snake_case 漏给 IPC）', () => {
    const rows = agentGroupLoadStatsRepo.list()
    expect(rows[0]).toMatchObject({ groupId: 'skill', selfLoads: 3, selfMisses: 2 })
    expect(rows[0]).not.toHaveProperty('self_loads')
    expect(rows[0]!.updatedAt).toBeGreaterThan(0)
  })

  it('空装载不落行；库关掉时读写都不抛（纯观测 fail-open）', () => {
    agentGroupLoadStatsRepo.recordSelfLoads([], [])
    expect(agentGroupLoadStatsRepo.list()).toHaveLength(3)
    dbService.close()
    expect(() => agentGroupLoadStatsRepo.recordSelfLoads(['net'], ['net'])).not.toThrow()
    expect(agentGroupLoadStatsRepo.list()).toEqual([])
  })
})
