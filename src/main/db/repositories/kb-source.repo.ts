// 知识库文件夹来源数据访问（v97 起）
// 一条来源＝「这个库导入过哪个文件夹 + 上次扫描到什么时候」，增量刷新据此只看新变更的文件。
import { randomUUID } from 'node:crypto'
import { dbService } from '../database'
import { mustGet } from '../must-get'
import { resolveSharedPath, serializeSharedPath } from '../../portable-paths'
import type { KbSource } from '../../../shared/types'

interface KbSourceRow {
  id: string
  kb_id: string
  path: string | null
  kind: string
  last_scanned_at: number | null
  created_at: number
}

function rowToRecord(row: KbSourceRow): KbSource {
  return {
    id: row.id,
    kbId: row.kb_id,
    path: resolveSharedPath(row.path) ?? '',
    kind: 'folder',
    lastScannedAt: row.last_scanned_at,
    createdAt: row.created_at
  }
}

export const kbSourceRepo = {
  listByKb(kbId: string): KbSource[] {
    const rows = dbService
      .getHandle()
      .prepare('SELECT * FROM kb_sources WHERE kb_id=? ORDER BY created_at ASC')
      .all(kbId) as KbSourceRow[]
    return rows.map(rowToRecord)
  },

  /** 全部来源（后台增量刷新用） */
  listAll(): KbSource[] {
    const rows = dbService
      .getHandle()
      .prepare('SELECT * FROM kb_sources ORDER BY created_at ASC')
      .all() as KbSourceRow[]
    return rows.map(rowToRecord)
  },

  get(id: string): KbSource | null {
    const row = dbService
      .getHandle()
      .prepare('SELECT * FROM kb_sources WHERE id=?')
      .get(id) as KbSourceRow | undefined
    return row ? rowToRecord(row) : null
  },

  /**
   * 登记/更新一个文件夹来源。同一 (kb_id, path) 只有一行：再次导入同一文件夹时
   * 只把 last_scanned_at 推到本次扫描时刻（增量刷新的水位线）。
   */
  upsert(kbId: string, path: string, scannedAt: number = Date.now()): KbSource {
    const encoded = serializeSharedPath(path) ?? path
    dbService
      .getHandle()
      .prepare(
        `INSERT INTO kb_sources (id, kb_id, path, kind, last_scanned_at, created_at)
         VALUES (?, ?, ?, 'folder', ?, ?)
         ON CONFLICT(kb_id, path) DO UPDATE SET last_scanned_at=excluded.last_scanned_at`
      )
      .run(randomUUID(), kbId, encoded, scannedAt, Date.now())
    const row = dbService
      .getHandle()
      .prepare(
        'SELECT * FROM kb_sources WHERE kb_id=? AND path IN (?,?) ORDER BY created_at ASC LIMIT 1'
      )
      .get(kbId, path, encoded) as KbSourceRow | undefined
    return mustGet(() => (row ? rowToRecord(row) : null), '文件夹来源')
  },

  /** 推进水位线（增量刷新完成时调用） */
  touch(id: string, at: number = Date.now()): void {
    dbService.getHandle().prepare('UPDATE kb_sources SET last_scanned_at=? WHERE id=?').run(at, id)
  },

  remove(id: string): void {
    dbService.getHandle().prepare('DELETE FROM kb_sources WHERE id=?').run(id)
  }
}
