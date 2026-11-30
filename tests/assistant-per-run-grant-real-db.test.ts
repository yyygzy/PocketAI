// U-04④：助手级 per-run 工具授权三态（迁移 v90）
//
// 为什么跑真库：助手级三态是「老用户升级上来不能变行为」的那类改动——
// 旧行全部 NULL（跟随全局），读出来不能崩、不能变禁用；save/duplicate 的往返
// 用手抄 fixture 钉不住迁移本身（v46 那批 real-db 用例的同一条教训）。
// 另测引擎/policySnapshot 共用的纯判定 `assistantAllowsPerRunGrant`。
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-assistant-per-run-grant'
  return { dir, db: dir + sep + 'app.db' }
})

vi.mock('../src/main/portable', () => ({
  DATA_DIR: P.dir,
  DB_PATH: P.db
}))

vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

import { dbService } from '../src/main/db/database'
import { assistantRepo } from '../src/main/db/repositories/assistant.repo'
import { assistantAllowsPerRunGrant } from '../src/main/agent/run-tool-scope'
import type { AssistantRecord } from '../src/shared/types'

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

describe('迁移 v90 — assistants.per_run_tool_grant', () => {
  it('全新库跑完迁移后列存在，且旧行读出 null（跟随全局，行为不变）', () => {
    const cols = (
      dbService.getHandle().prepare('PRAGMA table_info(assistants)').all() as Array<{ name: string }>
    ).map((c) => c.name)
    expect(cols).toContain('per_run_tool_grant')
    const a = assistantRepo.save({ name: '旧行助手' })
    expect(a.perRunToolGrant).toBeNull()
  })
})

describe('save — 三态往返与"未传保持"', () => {
  it('显式 true / false 原样落库读回', () => {
    const on = assistantRepo.save({ name: '允许逐轮', perRunToolGrant: true })
    expect(on.perRunToolGrant).toBe(true)
    const off = assistantRepo.save({ name: '禁用逐轮', perRunToolGrant: false })
    expect(off.perRunToolGrant).toBe(false)
    const reread = assistantRepo.get(on.id)
    expect(reread?.perRunToolGrant).toBe(true)
  })

  it('保存时不传 perRunToolGrant ⇒ 保持库里原值，不悄悄改行为', () => {
    const a = assistantRepo.save({ name: '保持原值', perRunToolGrant: false })
    expect(a.perRunToolGrant).toBe(false)
    const edited = assistantRepo.save({ id: a.id, name: '改名了' })
    expect(edited.perRunToolGrant).toBe(false)
    // 显式改回 null（跟随全局）也要落得住
    const reset = assistantRepo.save({ id: a.id, name: '改名了', perRunToolGrant: null })
    expect(reset.perRunToolGrant).toBeNull()
  })

  it('duplicate 与 toolPermissions 同口径复制授权偏好', () => {
    const src = assistantRepo.save({ name: '来源助手', perRunToolGrant: false })
    const copy = assistantRepo.duplicate(src.id)
    expect(copy.perRunToolGrant).toBe(false)
    expect(copy.id).not.toBe(src.id)
  })
})

describe('assistantAllowsPerRunGrant — 只认显式 false 为禁用', () => {
  it('null / undefined / 无参 / true 都放行（全局开关是总闸，这里只做收窄）', () => {
    expect(assistantAllowsPerRunGrant(undefined)).toBe(true)
    expect(assistantAllowsPerRunGrant(null)).toBe(true)
    expect(assistantAllowsPerRunGrant({ perRunToolGrant: null })).toBe(true)
    expect(assistantAllowsPerRunGrant({})).toBe(true)
    expect(assistantAllowsPerRunGrant({ perRunToolGrant: true })).toBe(true)
  })

  it('显式 false 拦下（即使全局开着）', () => {
    expect(assistantAllowsPerRunGrant({ perRunToolGrant: false })).toBe(false)
  })

  it('三态判定与真实落库往返一致（record 直接喂判定）', () => {
    const off = assistantRepo.save({ name: '禁用逐轮2', perRunToolGrant: false })
    const reread = assistantRepo.get(off.id) as AssistantRecord
    expect(assistantAllowsPerRunGrant(reread)).toBe(false)
  })
})
