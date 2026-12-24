// @vitest-environment node
// V4-Iter-564 加固回归：
// 1) 审批明细分页 repo：limit/offset 为 NaN/undefined 时不再让 better-sqlite3 抛 datatype mismatch
//    （防御性 clamp 真正兜住，非法 limit 回落单页硬上限，非法 offset 回落 0）；
// 2) 审批导出 CSV：以 = + - @ / 制表 / 回车 开头的字符串加前导单引号按文本落地（CSV 公式注入）；
// 3) 技能目录清单：hash 必须按算法定长（sha256 64 位 / md5 32 位），错长度按未声明处理；
// 4) 编辑后自动验证：路径过滤按 `..` 分段判断，不再误杀 `a..b.ts` 这类合法文件名。
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-approval-hardening-564'
  return { dir, db: dir + sep + 'app.db' }
})

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
}))
vi.mock('../src/main/portable', () => ({ DATA_DIR: P.dir, DB_PATH: P.db, APP_ROOT: P.dir }))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
  setLogLevel: () => {},
  configureLogDir: () => {},
  readLogTail: () => []
}))
vi.mock('../src/main/net/safe-fetch', () => ({ safeFetch: vi.fn() }))
const configState = vi.hoisted(() => ({ store: new Map<string, string>() }))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: (k: string) => configState.store.get(k) ?? null,
    set: (k: string, v: string) => {
      configState.store.set(k, v)
    },
    delete: (k: string) => {
      configState.store.delete(k)
    }
  }
}))

import { dbService } from '../src/main/db/database'
import { APPROVAL_AUDIT_MAX_PAGE, approvalEventRepo } from '../src/main/db/repositories/approval-event.repo'
import { buildApprovalCsv, csvCell, toExportRow } from '../src/main/export/approval-export'
import { parseSkillDirManifest } from '../src/main/skills/skill-remote-dir'
import { collectEditedPaths } from '../src/main/agent/post-edit-validation'
import type { ApprovalAuditQuery } from '../src/shared/types'

const TOTAL_ROWS = APPROVAL_AUDIT_MAX_PAGE + 5

beforeAll(() => {
  fs.rmSync(P.dir, { recursive: true, force: true })
  fs.mkdirSync(P.dir, { recursive: true })
  dbService.open()
  dbService.runMigrations()
  for (let i = 0; i < TOTAL_ROWS; i++) {
    const ok = approvalEventRepo.insert({
      requestId: `r-${i}`,
      conversationId: 'c-1',
      assistantId: null,
      stepIndex: i,
      toolCallId: null,
      toolId: 'shell.exec',
      toolName: 'shell.exec',
      decision: 'user_approve',
      reasonCode: 'USER_APPROVE',
      scope: 'once',
      argsDigest: null,
      argsRedacted: '{}',
      actor: 'local_user',
      requestedAt: 1000 + i,
      decidedAt: 2000 + i
    })
    expect(ok).toBe(true)
  }
})

afterAll(() => {
  dbService.close()
  fs.rmSync(P.dir, { recursive: true, force: true })
})

// ---------- 1) 审批分页 repo：非有限 limit/offset ----------

describe('approvalEventRepo.list 非有限 limit/offset 兜底', () => {
  it('limit=NaN：不再抛 datatype mismatch，回落单页硬上限 100', () => {
    const page = approvalEventRepo.list({ limit: Number.NaN, offset: 0 })
    expect(page.rows).toHaveLength(APPROVAL_AUDIT_MAX_PAGE)
    expect(page.hasMore).toBe(true)
  })

  it('limit/offset 都是 undefined：不抛错，返回首页硬上限', () => {
    const q = { limit: undefined, offset: undefined } as unknown as ApprovalAuditQuery
    const page = approvalEventRepo.list(q)
    expect(page.rows).toHaveLength(APPROVAL_AUDIT_MAX_PAGE)
    expect(page.hasMore).toBe(true)
  })

  it('offset=NaN：回落 0（不是报错也不是空页）', () => {
    const page = approvalEventRepo.list({ limit: 3, offset: Number.NaN })
    expect(page.rows).toHaveLength(3)
    expect(page.hasMore).toBe(true)
    // created_at DESC：最新的一条排最前
    expect(page.rows[0]!.requestedAt).toBe(1000 + TOTAL_ROWS - 1)
  })

  it('limit=0 仍夹到 1；limit 超大仍夹到 100', () => {
    expect(approvalEventRepo.list({ limit: 0, offset: 0 }).rows).toHaveLength(1)
    expect(approvalEventRepo.list({ limit: 9999, offset: 0 }).rows).toHaveLength(APPROVAL_AUDIT_MAX_PAGE)
  })
})

// ---------- 2) CSV 公式注入 ----------

describe('csvCell CSV 公式注入防护', () => {
  it('= + - @ 开头的字符串加前导单引号', () => {
    expect(csvCell('=1+1')).toBe("'=1+1")
    expect(csvCell('+SUM(A1:A2)')).toBe("'+SUM(A1:A2)")
    expect(csvCell('-2+3')).toBe("'-2+3")
    expect(csvCell('@cmd')).toBe("'@cmd")
  })

  it('制表/回车开头同样处理；含引号逗号时在加前缀后按 RFC 4180 转义', () => {
    expect(csvCell('\t=1')).toBe("'\t=1")
    expect(csvCell('\r=1')).toBe("\"'\r=1\"")
    expect(csvCell('=HYPERLINK("http://x","y")')).toBe("\"'=HYPERLINK(\"\"http://x\"\",\"\"y\"\")\"")
  })

  it('普通字符串与数字类型不受影响', () => {
    expect(csvCell('shell.exec')).toBe('shell.exec')
    expect(csvCell('{"a":1}')).toBe('"{""a"":1}"')
    expect(csvCell(-5)).toBe('-5')
    expect(csvCell(6)).toBe('6')
  })

  it('buildApprovalCsv：外部可控的 tool_name / args_redacted 以文本落地', () => {
    const row = toExportRow({
      id: 'id-1',
      conversationId: 'c-1',
      assistantId: null,
      stepIndex: 1,
      toolId: 't',
      toolName: '=1+1',
      decision: 'user_approve',
      reasonCode: null,
      scope: 'once',
      argsDigest: null,
      argsRedacted: '=cmd',
      actor: 'local_user',
      requestedAt: 1000,
      decidedAt: 2000,
      createdAt: 2000
    })
    const csv = buildApprovalCsv([row])
    expect(csv).toContain(",'=1+1,")
    expect(csv).toContain(",'=cmd\r\n")
  })
})

// ---------- 3) 技能目录清单 hash 定长 ----------

describe('parseSkillDirManifest hash 按算法定长校验', () => {
  const manifest = (hash: unknown): string =>
    JSON.stringify({
      format: 'pocketai-skill-dir',
      version: 1,
      entry: 'SKILL.md',
      files: [{ path: 'SKILL.md', hash }]
    })

  const parsedHash = (hash: unknown): string | undefined => {
    const r = parseSkillDirManifest(manifest(hash))
    expect(r.ok).toBe(true)
    return r.ok ? r.manifest.files[0]!.hash : undefined
  }

  it('sha256 64 位 / md5 32 位被保留', () => {
    const sha = `sha256:${'a'.repeat(64)}`
    const md5 = `md5:${'b'.repeat(32)}`
    expect(parsedHash(sha)).toBe(sha)
    expect(parsedHash(md5)).toBe(md5)
  })

  it('长度与算法不匹配（md5 64 位 / sha256 32 位 / 短串）按未声明处理', () => {
    expect(parsedHash(`md5:${'a'.repeat(64)}`)).toBeUndefined()
    expect(parsedHash(`sha256:${'a'.repeat(32)}`)).toBeUndefined()
    expect(parsedHash('sha256:abc')).toBeUndefined()
    expect(parsedHash(`md5:${'g'.repeat(32)}`)).toBeUndefined()
  })
})

// ---------- 4) 编辑回执路径过滤 ----------

describe('collectEditedPaths 路径过滤按 .. 分段判断', () => {
  it('含连续点的合法文件名不再被误杀', () => {
    expect(collectEditedPaths('fs_write', JSON.stringify({ path: 'src/a..b.ts' }))).toEqual(['src/a..b.ts'])
    expect(collectEditedPaths('fs_write', JSON.stringify({ path: '..foo.ts' }))).toEqual(['..foo.ts'])
    expect(collectEditedPaths('fs_write', JSON.stringify({ path: 'src\\a..b.ts' }))).toEqual(['src/a..b.ts'])
  })

  it('真正的越界/绝对/盘符路径仍被拒', () => {
    for (const bad of ['../evil.ts', 'a/../b.ts', 'a\\..\\b.ts', '/abs.ts', 'C:/x.ts', '']) {
      expect(collectEditedPaths('fs_write', JSON.stringify({ path: bad }))).toEqual([])
    }
  })

  it('fs_apply_patch 多个文件逐个过滤', () => {
    const content = JSON.stringify({ files: [{ path: 'a..b.ts' }, { path: '../x.ts' }, { path: 'ok/y.ts' }] })
    expect(collectEditedPaths('fs_apply_patch', content)).toEqual(['a..b.ts', 'ok/y.ts'])
  })

  it('非编辑工具一律返回空数组', () => {
    expect(collectEditedPaths('fs_read', JSON.stringify({ path: 'a..b.ts' }))).toEqual([])
  })
})
