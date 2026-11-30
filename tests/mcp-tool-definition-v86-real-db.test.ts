// U-02：v86 工具定义基线两张表的真库迁移测试
//
// 为什么不能只靠 mcp-manager.test.ts：那份用例把 mcpToolDefinitionRepo 整个 mock 掉了
// （内存 Map），迁移本身写错（版本号撞车、DDL 漏一条、FK 挂错）它一声不响。
// 这里跑真 runMigrations：①全新库路径——表建出来、schema_migrations 记了 v86、repo 往返、
// FK ON DELETE CASCADE 生效；②升级路径——把两张表 drop 掉、删掉迁移登记行，再**从源码里
// 抽出 v86 的 up 原文**重放（不手抄 DDL：手抄对了它就绿，抄错了迁移本身坏了也发现不了）。
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-mcp-def-v86'
  return { dir, db: dir + sep + 'app.db' }
})

vi.mock('../src/main/portable', () => ({
  DATA_DIR: P.dir,
  DB_PATH: P.db
}))

vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

const ROOT = path.resolve(__dirname, '..')
const DATABASE_TS = path.join(ROOT, 'src/main/db/database.ts')

import { dbService } from '../src/main/db/database'
import { mcpToolDefinitionRepo } from '../src/main/db/repositories/mcp-tool-definition.repo'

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

function tableNames(): string[] {
  return (
    dbService
      .getHandle()
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'mcp_tool_definition%'")
      .all() as Array<{ name: string }>
  ).map((r) => r.name)
}

describe('v86 工具定义基线表（全新库路径）', () => {
  /** 基线表有 FK 到 mcp_servers：先插一行最小 server，FK 才放行 */
  function insertServer(id: string): void {
    dbService
      .getHandle()
      .prepare('INSERT INTO mcp_servers (id, name, created_at) VALUES (?, ?, ?)')
      .run(id, `server-${id}`, Date.now())
  }

  it('迁移后两张表都在，schema_migrations 记了 v86，repo 基线往返成立', () => {
    const names = tableNames()
    expect(names).toContain('mcp_tool_definitions')
    expect(names).toContain('mcp_tool_definition_baselines')
    const applied = dbService
      .getHandle()
      .prepare('SELECT 1 AS ok FROM schema_migrations WHERE version = 86')
      .get()
    expect(applied).toBeTruthy()

    // 没基线 ≠ 空指纹：hasBaseline 是独立事实（零工具 server 新增工具也要能报变更）
    expect(mcpToolDefinitionRepo.getBaseline('srv-x').hasBaseline).toBe(false)
    insertServer('srv-x')
    mcpToolDefinitionRepo.replaceBaseline('srv-x', { a: 'sha256:aa', b: 'sha256:bb' })
    const round = mcpToolDefinitionRepo.getBaseline('srv-x')
    expect(round.hasBaseline).toBe(true)
    expect(round.fingerprints).toEqual({ a: 'sha256:aa', b: 'sha256:bb' })
    // 覆盖式写：replaceBaseline 是唯一写入口，第二次写替换第一份
    mcpToolDefinitionRepo.replaceBaseline('srv-x', { a: 'sha256:cc' })
    expect(mcpToolDefinitionRepo.getBaseline('srv-x').fingerprints).toEqual({ a: 'sha256:cc' })
  })

  it('FK ON DELETE CASCADE：删 server 行连带清掉基线，不留孤儿指纹', () => {
    insertServer('srv-cascade')
    mcpToolDefinitionRepo.replaceBaseline('srv-cascade', { t: 'sha256:01' })
    expect(mcpToolDefinitionRepo.getBaseline('srv-cascade').hasBaseline).toBe(true)
    dbService
      .getHandle()
      .prepare('DELETE FROM mcp_servers WHERE id=?')
      .run('srv-cascade')
    expect(mcpToolDefinitionRepo.getBaseline('srv-cascade').hasBaseline).toBe(false)
    expect(mcpToolDefinitionRepo.getBaseline('srv-cascade').fingerprints).toEqual({})
  })
})

describe('v86 升级路径（老库升上来）', () => {
  it('drop 掉两张表、删掉迁移登记行后，重放 v86 的 up 原文能把表原样建回来', () => {
    const db = dbService.getHandle()
    db.exec(
      'DROP TABLE mcp_tool_definitions; DROP TABLE mcp_tool_definition_baselines;' +
        'DELETE FROM schema_migrations WHERE version = 86;'
    )
    expect(tableNames()).toEqual([])

    // 从源码里抽 v86 的 up 串（版本号到下一个迁移之间），重放的是迁移文本本身
    const src = fs.readFileSync(DATABASE_TS, 'utf-8')
    const match = src.match(/version: 86,\s*\n\s*name: '[^']+',\s*\n\s*up: `([\s\S]*?)`/)
    expect(match, 'database.ts 里找不到 v86 的 up 块（迁移被改名/挪走时同步改这条用例）').toBeTruthy()
    db.exec(match![1]!)

    expect(tableNames()).toContain('mcp_tool_definitions')
    expect(tableNames()).toContain('mcp_tool_definition_baselines')
    // 重建后的表照常工作：老库升上来即建基线
    dbService
      .getHandle()
      .prepare('INSERT OR IGNORE INTO mcp_servers (id, name, created_at) VALUES (?, ?, ?)')
      .run('srv-up', 'server-srv-up', Date.now())
    mcpToolDefinitionRepo.replaceBaseline('srv-up', { t: 'sha256:ff' })
    expect(mcpToolDefinitionRepo.getBaseline('srv-up')).toEqual({
      hasBaseline: true,
      fingerprints: { t: 'sha256:ff' }
    })
  })
})
