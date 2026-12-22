// 备份一致性（体检五-2）：DB 副本必须在写锁内复制。
//
// 钉住的语义：
//  · 复制窗口内其他连接拿不到写锁（BEGIN IMMEDIATE 被挡）；
//  · 备份包内 app.db 完整可开（integrity_check=ok）、数据齐全；
//  · manifest.dbSize 与包内 app.db 实际字节数一致（以副本为准）；
//  · 备份结束后主库 journal_mode 恢复 WAL。
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import unzipper from 'unzipper'

const H = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-backup-snapshot'
  return {
    dir,
    db: dir + sep + 'app.db',
    atts: dir + sep + 'attachments',
    out: dir + sep + 'out',
    onDbCopy: null as null | (() => void)
  }
})

vi.mock('../src/main/portable', () => ({
  DATA_DIR: H.dir,
  DB_PATH: H.db,
  ATTACHMENTS_DIR: H.atts
}))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../src/main/crypto/master-key', () => ({
  masterKeyManager: { getDbKey: () => null, isDbEncrypted: () => false }
}))
vi.mock('../src/main/agent/cold-data', () => ({
  purgeConversationColdData: async () => {},
  removedConversationIds: () => []
}))
// 在 copyFileSync 真正复制主库的瞬间插入探针：用第二条连接尝试拿写锁
vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof import('node:fs')>()
  return {
    ...real,
    default: (real as { default?: unknown }).default ?? real,
    copyFileSync: (src: Parameters<typeof real.copyFileSync>[0], dest: Parameters<typeof real.copyFileSync>[1]) => {
      if (H.onDbCopy && String(src) === H.db) H.onDbCopy()
      return real.copyFileSync(src, dest)
    }
  }
})

import { dbService } from '../src/main/db/database'
import { createLocalBackup } from '../src/main/backup/backup-service'

describe('备份 DB 快照：写锁内复制（体检五-2）', () => {
  beforeAll(() => {
    rmSync(H.dir, { recursive: true, force: true })
    mkdirSync(H.dir, { recursive: true })
    dbService.open()
    dbService.runMigrations()
    const db = dbService.getHandle()
    db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?,?,?,?)').run(
      'c-snap',
      '快照测试',
      Date.now(),
      Date.now()
    )
  })

  afterAll(() => {
    try {
      dbService.close()
    } catch {
      /* ignore */
    }
    rmSync(H.dir, { recursive: true, force: true })
  })

  it('复制窗口内其他连接拿不到写锁；备份包内 app.db 完整可开且 journal 恢复 WAL', async () => {
    let secondBlocked: boolean | null = null
    H.onDbCopy = () => {
      const other = new Database(H.db, { timeout: 60 })
      try {
        other.exec('BEGIN IMMEDIATE')
        other.exec('ROLLBACK')
        secondBlocked = false
      } catch (e) {
        secondBlocked = /locked|busy/i.test(String(e))
      } finally {
        other.close()
      }
    }
    try {
      const res = await createLocalBackup(H.out)
      expect(res.encrypted).toBe(false)
      expect(readFileSync(res.path).length).toBe(res.size)

      const zipDir = await unzipper.Open.buffer(readFileSync(res.path))
      const dbEntry = zipDir.files.find((f) => f.path === 'app.db')
      const manifestEntry = zipDir.files.find((f) => f.path === 'manifest.json')
      expect(dbEntry, '包内必须有 app.db').toBeTruthy()
      expect(manifestEntry, '包内必须有 manifest.json').toBeTruthy()

      const dbBytes = await dbEntry!.buffer()
      const manifest = JSON.parse((await manifestEntry!.buffer()).toString('utf8')) as { dbSize: number }
      // 清单尺寸以包内副本为准
      expect(manifest.dbSize).toBe(dbBytes.length)

      // 解出副本单独打开：完整性 + 数据齐全
      const extract = join(H.out, 'extracted-app.db')
      writeFileSync(extract, dbBytes)
      const copy = new Database(extract)
      try {
        expect(copy.pragma('integrity_check', { simple: true })).toBe('ok')
        const row = copy.prepare('SELECT title FROM conversations WHERE id = ?').get('c-snap') as
          | { title: string }
          | undefined
        expect(row?.title).toBe('快照测试')
      } finally {
        copy.close()
      }

      expect(secondBlocked, '复制期间必须持有写锁，挡住并发写者').toBe(true)
      expect(dbService.getHandle().pragma('journal_mode', { simple: true })).toBe('wal')
    } finally {
      H.onDbCopy = null
    }
  })
})
