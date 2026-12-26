// 双向合并服务：从云端备份合并到本地 DB（行级 LWW + 冲突人工选择）
//
// 与 restoreFromWebDAV 的区别：
// - restore：云端 DB 整体替换本地 DB（本地新增会丢失）
// - merge：逐行合并，保留两侧新增，冲突行按用户策略取舍
//
// 合并策略：
//   用户内容表（conversations/messages/notes/images/translations/
//              translation_glossary/sandbox_files）：行级合并
//   知识库表（knowledge_bases/kb_documents/kb_chunks）：行级合并（SEC-16-10）
//   配置类表（assistants/providers/skills/mcp_servers）：云端覆盖
//   仅追加表（security_events）：只补本机没有的 id，不覆盖本机既有记录
//   本地保留表（app_config/field_keys/license_records/schema_migrations）：不动
//
// 冲突：同 id 两边都存在且内容/时间戳不同。用户可选 local/cloud/newer。
//
// SEC-16-10：kb_* 三张表原先走整表覆盖，(a) 本地独有文档直接丢失；(b) kb_vec_map 不在
// 覆盖清单，覆盖后 chunk 表与向量映射错位（检索命中错位/漏召回）。改为行级合并后，在
// 合并事务末尾做一次向量一致性收口（reconcileKbVecAfterMerge）：云端库的 vec 行不可搬运
// （kb_vec_map.vec_rowid 只对云端自己的 kb_vec_<dim> 虚表有意义，rowid 空间/维度都可能
// 对不上），所以按「宁可漏召回不可错召回」收敛——删失配/孤儿映射、统计需重建索引的
// 文档数进摘要，重建走既有 reindexDocs 链路（数据健康面板的 missing-vec 探测）。

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3-multiple-ciphers'
import { dbService } from '../db/database'
import { masterKeyManager } from '../crypto/master-key'
import {
  type WebDAVConfig,
  type IncrementalIndex,
  isEncryptedBlob,
  ENC_PREFIX,
  ENC_PREFIX_V1,
  ENC_PREFIX_V2,
  decryptBackup,
  deriveBackupDbKey,
  BackupDecryptError,
  toCreds,
  assertBackupZipEntriesSafe,
  containsSymlink,
  collectFilesRecursive,
  isSafeImageRelName
} from './backup-service'
import { downloadFile, downloadRemoteFile } from './webdav-client'
import { createLogger } from '../logger'
import { errMsg } from '../error'
import type { MergeStrategy, MergeConflictReport, MergeTableConflict as TableConflict } from '../../shared/types'

const log = createLogger('merge')

/** 单表冲突统计（复用 shared 类型别名） */
export type { TableConflict }

/** 合并解密选项：backupPassword 为制作备份时的主密码（异机合并） */
export interface MergeOpts {
  backupPassword?: string
}

/** 合并结果的密码三态（与 BackupRestoreResult.code 同语义） */
export type MergeResultCode = 'needBackupPassword' | 'badPassword' | 'legacyNoCross'

/** 合并路径统一解密：salt 内嵌偏移对 PKBK1/PKBK2 一致；错误原样冒泡由调用方映射 */
function decryptMergeBlob(blob: Buffer, opts: MergeOpts): Buffer {
  const salt = blob.subarray(ENC_PREFIX.length + 12, ENC_PREFIX.length + 12 + 16)
  return decryptBackup(blob, salt, opts.backupPassword ? { password: opts.backupPassword } : undefined)
}

/** 异机合并时从加密信封派生备份库（只读云库）的 SQLCipher key；同机回退当前会话密钥 */
function cloudKeyFor(blob: Buffer, opts: MergeOpts): Buffer | null {
  if (opts.backupPassword) return deriveBackupDbKey(blob, opts.backupPassword)
  return masterKeyManager.getDbKey()
}

/** 把备份解密错误映射为合并结果 code（非解密错误返回 undefined） */
function mapDecryptCode(e: unknown): MergeResultCode | undefined {
  if (!(e instanceof BackupDecryptError)) return undefined
  if (e.code === 'badPassword') return 'badPassword'
  if (e.code === 'legacyNoCross') return 'legacyNoCross'
  if (e.code === 'needPassword') return 'needBackupPassword'
  return undefined
}

// ─── 表分类配置 ───────────────────────────────────────────────────

/** 行级合并的用户内容表：主键 + 时间戳列（用于冲突检测与 newer 策略） */
const ROW_MERGE_TABLES: Array<{ table: string; tsCol: string | null }> = [
  { table: 'conversations', tsCol: 'updated_at' },
  { table: 'messages', tsCol: 'created_at' },
  { table: 'notes', tsCol: 'updated_at' },
  { table: 'images', tsCol: 'created_at' },
  { table: 'translations', tsCol: 'created_at' },
  { table: 'translation_glossary', tsCol: 'created_at' },
  { table: 'sandbox_files', tsCol: 'created_at' },
  // 知识库三表（SEC-16-10，按 FK 依赖顺序排列：kb → doc → chunk）。
  // 为什么 knowledge_bases 也必须离开覆盖清单：foreign_keys = ON 且 kb_documents/kb_chunks
  // 对 knowledge_bases 声明了 ON DELETE CASCADE，覆盖清单里 DELETE FROM knowledge_bases
  // 会级联清空两行合并保下来的本地文档/分块——三张表必须成组走行级合并，缺一不可。
  // 时间戳列按表结构定：knowledge_bases/kb_chunks 只有 created_at；kb_documents 的
  // updated_at 由 setStatus 维护（旧备份可能没有该列，mergeTable 交集后按「缺列 → 云端
  // 时间戳为 0」保本地，不会误判）。
  { table: 'knowledge_bases', tsCol: 'created_at' },
  { table: 'kb_documents', tsCol: 'updated_at' },
  { table: 'kb_chunks', tsCol: 'created_at' }
]

/**
 * 云端覆盖的配置类表：纯配置语义、无行级历史、无向量依赖
 * （凭据列按 CREDENTIAL_COLUMNS 保留本机值）。知识库三表已移入 ROW_MERGE_TABLES（SEC-16-10）。
 */
const CLOUD_OVERWRITE_TABLES = ['assistants', 'providers', 'skills', 'mcp_servers']

/**
 * 仅追加表（审计类）：跨机恢复只补齐另一台机器的记录，**不覆盖本机既有行**。
 *
 * 为什么不能放进 ROW_MERGE_TABLES：那张表按 strategy 处理同 id 冲突，
 * `cloud` / `newer` 会改写本机行；而安全审计是「本机发生过什么」的历史证据，
 * 一份旧备份即可抹掉降级留痕。审计记录天然只增不改，同 id 重复写入无意义。
 */
const APPEND_ONLY_TABLES = ['security_events']

/**
 * 配置表里的凭据列（字段级密文）：跨机合并时云端那份用源机主密钥加密，目标机
 * decryptSecret/decryptApiKeys 一律 fail-closed 返回空 → 表现为「Key 凭空丢失」。
 * 合并策略对这些列改为「本机已有行保留本机密文」，并在结果里明确告知不搬运凭据。
 */
const CREDENTIAL_COLUMNS: Record<string, string[]> = {
  providers: ['api_key_encrypted'],
  mcp_servers: ['env', 'headers']
}

/** 本地保留不动的表（不参与合并） */
const LOCAL_KEEP_TABLES = [
  'app_config', 'field_keys', 'license_records', 'schema_migrations'
]
void LOCAL_KEEP_TABLES

// ─── 工具函数 ────────────────────────────────────────────────────

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

/** 获取表的所有列名（仅用于受信本地库；云库列名必须过 safeMergeColumns） */
function getColumns(db: Database.Database, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return rows.map((r) => r.name)
}

/** SQL 标识符白名单：列名会拼进 INSERT/UPDATE 文本，只接受普通标识符 */
const SQL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * 合并写库列名收口：云库来自不可信备份，其 PRAGMA 声明的列名可能是
 * `x) VALUES (...);--` 之类的畸形标识符。只允许「本地表真实存在」且标识符合法的列，
 * 以本地 schema 为白名单取交集，杜绝经恶意备份库 DDL 的 SQL 注入。
 */
function safeMergeColumns(localDb: Database.Database, cloudDb: Database.Database, table: string): string[] {
  const localCols = new Set(getColumns(localDb, table))
  return getColumns(cloudDb, table).filter((c) => SQL_IDENTIFIER_RE.test(c) && localCols.has(c))
}

/** 增量索引附件条目上限（防畸形索引驱动海量 existsSync/下载循环 DoS） */
const MAX_INDEX_ATTACHMENTS = 10000
const MAX_ATTACH_NAME_CHARS = 255
const MAX_BLOB_PATH_CHARS = 512
const HEX64_RE = /^[0-9a-f]{64}$/i

/**
 * 解析并校验增量备份索引。
 * 索引虽经解密（防篡改），但异机合并/账号被入侵场景下来源不等于可信，
 * 只 JSON.parse 后直接 cast 会让畸形附件项进入下载/落盘循环，这里逐字段收紧。
 */
export function parseIncrementalIndex(buf: Buffer): IncrementalIndex {
  let raw: unknown
  try {
    raw = JSON.parse(buf.toString('utf8'))
  } catch {
    throw new Error('增量备份索引不是有效 JSON')
  }
  const o = (raw && typeof raw === 'object' ? raw : null) as Record<string, unknown> | null
  if (!o || o.kind !== 'pocketai-incremental') {
    throw new Error('不是有效的增量备份索引')
  }
  const db = (o.db && typeof o.db === 'object' ? o.db : null) as Record<string, unknown> | null
  if (!db || typeof db.blob !== 'string' || !db.blob || typeof db.sha256 !== 'string' || !HEX64_RE.test(db.sha256)) {
    throw new Error('增量备份索引 db 字段非法（缺少 blob 或 sha256 不合法）')
  }
  if (db.blob.length > MAX_BLOB_PATH_CHARS) throw new Error('增量备份索引 db.blob 路径超长')

  const attachments: IncrementalIndex['attachments'] = []
  if (o.attachments != null) {
    if (!Array.isArray(o.attachments)) throw new Error('增量备份索引 attachments 格式非法')
    if (o.attachments.length > MAX_INDEX_ATTACHMENTS) {
      throw new Error(`增量备份附件数超过上限 ${MAX_INDEX_ATTACHMENTS}`)
    }
    for (const item of o.attachments) {
      const a = (item && typeof item === 'object' ? item : null) as Record<string, unknown> | null
      if (!a || typeof a.name !== 'string' || typeof a.sha256 !== 'string' || typeof a.blob !== 'string') {
        throw new Error('增量备份索引存在字段缺失的附件条目')
      }
      if (a.name.length === 0 || a.name.length > MAX_ATTACH_NAME_CHARS) throw new Error('附件名长度非法')
      if (!HEX64_RE.test(a.sha256)) throw new Error('附件 sha256 非法')
      if (a.blob.length === 0 || a.blob.length > MAX_BLOB_PATH_CHARS) throw new Error('附件 blob 路径长度非法')
      attachments.push({
        name: a.name,
        sha256: a.sha256.toLowerCase(),
        size: typeof a.size === 'number' && Number.isFinite(a.size) ? a.size : 0,
        blob: a.blob
      })
    }
  }

  // 图片条目：允许 yyyy-MM/xxx.png 与 .thumbs 子路径，但必须落在 images 目录内
  const images: NonNullable<IncrementalIndex['images']> = []
  if (o.images != null) {
    if (!Array.isArray(o.images)) throw new Error('增量备份索引 images 格式非法')
    if (o.images.length > MAX_INDEX_ATTACHMENTS) {
      throw new Error(`增量备份图片数超过上限 ${MAX_INDEX_ATTACHMENTS}`)
    }
    for (const item of o.images) {
      const a = (item && typeof item === 'object' ? item : null) as Record<string, unknown> | null
      if (!a || typeof a.name !== 'string' || typeof a.sha256 !== 'string' || typeof a.blob !== 'string') {
        throw new Error('增量备份索引存在字段缺失的图片条目')
      }
      if (!isSafeImageRelName(a.name)) throw new Error('图片路径非法')
      if (!HEX64_RE.test(a.sha256)) throw new Error('图片 sha256 非法')
      if (a.blob.length === 0 || a.blob.length > MAX_BLOB_PATH_CHARS) throw new Error('图片 blob 路径长度非法')
      images.push({
        name: a.name,
        sha256: a.sha256.toLowerCase(),
        size: typeof a.size === 'number' && Number.isFinite(a.size) ? a.size : 0,
        blob: a.blob
      })
    }
  }

  return {
    kind: 'pocketai-incremental',
    version: 1,
    createdAt: typeof o.createdAt === 'string' ? o.createdAt : '',
    encrypted: o.encrypted === true,
    dbEncrypted: o.dbEncrypted === true,
    db: { blob: db.blob, sha256: db.sha256.toLowerCase(), size: typeof db.size === 'number' ? db.size : 0 },
    attachments,
    images
  }
}

/** 计算行内容哈希（仅哈希交集列、排除 id 列；否则本地多一列迁移字段就会让相同行全判冲突） */
function rowHash(row: Record<string, unknown>, columns: string[], idCol = 'id'): string {
  const keys = columns.filter((k) => k !== idCol).sort()
  const parts = keys.map((k) => `${k}=${row[k] === null ? '∅' : String(row[k])}`)
  return sha256Hex(Buffer.from(parts.join('|'), 'utf8'))
}

// ─── 下载并准备云端 DB ───────────────────────────────────────────

/**
 * 从云端备份中提取 app.db 到临时文件，并（全量备份时）解压附件到临时目录。
 * 支持全量 zip 包和增量索引两种格式。
 * 返回临时 DB 文件路径、附件目录路径（增量备份为 null）及清理函数。
 */
async function extractCloudDb(
  cfg: WebDAVConfig,
  filename: string,
  opts: MergeOpts = {}
): Promise<{ dbPath: string; attachmentsDir: string | null; imagesDir: string | null; cloudDbKey: Buffer | null; cleanup: () => void }> {
  const creds = toCreds(cfg)
  // M6：随机独占目录，避免可预测路径被本地其他进程抢占
  const tmp = mkdtempSync(join(tmpdir(), 'pocketai-merge-'))

  const cleanup = () => {
    try { rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  try {
    if (filename.startsWith('pocketai-inc-')) {
      // 增量索引：下载索引 → 取 DB blob → 下载 blob → 解密 → 落盘
      const indexRaw = await downloadFile(creds, filename)
      let indexBuf = indexRaw
      if (isEncryptedBlob(indexRaw, filename)) {
        indexBuf = decryptMergeBlob(indexRaw, opts)
      }
      // 云库 key：密码路径从索引信封派生，同机路径用当前会话密钥
      const cloudDbKey = isEncryptedBlob(indexRaw, filename) ? cloudKeyFor(indexRaw, opts) : null
      const index = parseIncrementalIndex(indexBuf)

      const blobRaw = await downloadRemoteFile(creds, index.db.blob)
      let dbBuf = blobRaw
      if (index.encrypted || isEncryptedBlob(blobRaw, index.db.blob)) {
        dbBuf = decryptMergeBlob(blobRaw, opts)
      }
      // 校验 sha256
      if (sha256Hex(dbBuf) !== index.db.sha256) {
        throw new Error('DB blob 校验失败（sha256 不匹配）')
      }
      const dbPath = join(tmp, 'cloud.db')
      writeFileSync(dbPath, dbBuf)
      // 增量备份的附件与图片按需单独下载，这里不解压
      return { dbPath, attachmentsDir: null, imagesDir: null, cloudDbKey, cleanup }
    }

    // 全量 zip 包：下载 → 解密 → 解压 → 取 app.db + attachments/
    const blob = await downloadFile(creds, filename)
    // 加密判定看扩展名 + 信封魔数（WebDA 文件被改名也不漏解密）
    const head = blob.subarray(0, 5).toString('latin1')
    const isEncrypted = filename.endsWith('.enc.zip') || head === ENC_PREFIX_V1 || head === ENC_PREFIX_V2
    let zipBuf = blob
    if (isEncrypted) {
      zipBuf = decryptMergeBlob(blob, opts)
    }
    const cloudDbKey = isEncrypted ? cloudKeyFor(blob, opts) : null

    // 解压前先读中央目录预校验所有条目（路径 + 解压体积 + 条目数，与 restore 同一规则）：
    // 云备份可被 WebDAV 账号入侵/异机分享污染，zip-slip 与压缩炸弹都必须先校验再解压
    const unzipper = await import('unzipper')
    const archive = await unzipper.Open.buffer(zipBuf).catch(() => null)
    if (!archive) throw new Error('备份包损坏：无法读取 ZIP 目录')
    assertBackupZipEntriesSafe(archive.files)

    await new Promise<void>((resolve, reject) => {
      const { Readable } = require('node:stream')
      Readable.from(zipBuf)
        .pipe(unzipper.Extract({ path: tmp }))
        .on('close', resolve)
        .on('error', reject)
    })

    // 符号链接条目会让后续附件复制跟着链接读写宿主任意文件
    if (containsSymlink(tmp)) {
      throw new Error('备份包含符号链接条目，已中止合并')
    }

    const dbPath = join(tmp, 'app.db')
    if (!existsSync(dbPath)) throw new Error('备份包缺少 app.db')

    // 附件目录（全量备份可能包含）
    const attDir = join(tmp, 'attachments')
    const attachmentsDir = existsSync(attDir) ? attDir : null
    // 绘图图片目录（新版全量备份可能包含；旧备份为 null）
    const imgDir = join(tmp, 'images')
    const imagesDir = existsSync(imgDir) ? imgDir : null

    return { dbPath, attachmentsDir, imagesDir, cloudDbKey, cleanup }
  } catch (e) {
    cleanup()
    throw e
  }
}

/**
 * 打开临时云端 DB（只读）处理 sqlcipher 加密。
 * explicitKey 为异机合并时从备份信封派生的云库 key；不传则用当前会话密钥（同机）。
 * 注意：不切换全局 masterKeyManager——本地库仍以原密钥打开，合并只写本地库。
 */
function openCloudDb(dbPath: string, explicitKey?: Buffer | null): Database.Database {
  const db = new Database(dbPath, { readonly: true })
  const dbKey = explicitKey !== undefined ? explicitKey : masterKeyManager.getDbKey()
  if (dbKey) {
    db.pragma('cipher = sqlcipher')
    db.pragma('legacy = 0')
    db.pragma(`key = "x'${dbKey.toString('hex')}'"`)
  }
  // 验证可读取
  try {
    db.prepare('SELECT count(*) FROM sqlite_master').get()
  } catch {
    db.close()
    throw new Error('云端备份 DB 无法打开：加密密钥不匹配或文件损坏')
  }
  return db
}

// ─── 冲突扫描 ────────────────────────────────────────────────────

/** 扫描单表的冲突情况 */
export function scanTableConflicts(localDb: Database.Database, cloudDb: Database.Database, table: string, _tsCol: string | null): TableConflict {
  const result: TableConflict = { table, cloudOnly: 0, localOnly: 0, both: 0 }

  // 检查表是否在云端存在
  const cloudTbl = cloudDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)
  if (!cloudTbl) return result
  // 与 mergeTable 同口径：列名取两边交集，排除本地迁移新增的列参与内容比较
  const columns = safeMergeColumns(localDb, cloudDb, table)
  if (columns.length < 2 || !columns.includes('id')) return result

  const localRows = localDb.prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>
  const cloudRows = cloudDb.prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>

  const localMap = new Map<string, Record<string, unknown>>()
  for (const r of localRows) localMap.set(String(r.id), r)

  const cloudMap = new Map<string, Record<string, unknown>>()
  for (const r of cloudRows) cloudMap.set(String(r.id), r)

  for (const [id, cloudRow] of cloudMap) {
    const localRow = localMap.get(id)
    if (!localRow) {
      result.cloudOnly++
    } else {
      // 两边都有：比较内容
      const localHash = rowHash(localRow, columns)
      const cloudHash = rowHash(cloudRow, columns)
      if (localHash !== cloudHash) result.both++
    }
  }

  for (const id of localMap.keys()) {
    if (!cloudMap.has(id)) result.localOnly++
  }

  return result
}

/** 扫描所有表的冲突，返回报告 */
export async function scanMergeConflicts(
  cfg: WebDAVConfig,
  filename: string,
  opts: MergeOpts = {}
): Promise<MergeConflictReport> {
  let cloudDb: Database.Database | null = null
  let cleanup: (() => void) | null = null

  try {
    const extracted = await extractCloudDb(cfg, filename, opts)
    cleanup = extracted.cleanup
    cloudDb = openCloudDb(extracted.dbPath, extracted.cloudDbKey)

    const localDb = dbService.getHandle()
    const tables: TableConflict[] = []

    for (const { table, tsCol } of ROW_MERGE_TABLES) {
      tables.push(scanTableConflicts(localDb, cloudDb, table, tsCol))
    }

    // 附件与图片统计：云端有但本地没有的数量
    let attachmentsToAdd = 0
    let imagesToAdd = 0
    const { ATTACHMENTS_DIR, IMAGES_DIR } = await import('../portable')
    // 旧测试/旧环境可能只模拟 ATTACHMENTS_DIR；图片目录与 attachments 同级
    const imagesDir = IMAGES_DIR || (ATTACHMENTS_DIR ? join(dirname(ATTACHMENTS_DIR), 'images') : '')

    if (filename.startsWith('pocketai-inc-')) {
      // 增量索引：解析附件/图片列表，统计本地不存在的
      const creds = toCreds(cfg)
      const indexRaw = await downloadFile(creds, filename)
      let indexBuf = indexRaw
      if (isEncryptedBlob(indexRaw, filename)) {
        indexBuf = decryptMergeBlob(indexRaw, opts)
      }
      const index = parseIncrementalIndex(indexBuf)
      for (const a of index.attachments) {
        const local = join(ATTACHMENTS_DIR, a.name)
        if (!existsSync(local)) attachmentsToAdd++
      }
      if (imagesDir) {
        for (const img of index.images ?? []) {
          const local = join(imagesDir, ...img.name.split('/'))
          if (!existsSync(local)) imagesToAdd++
        }
      }
    } else {
      // 全量备份：遍历临时附件/图片目录，统计本地不存在的
      if (extracted.attachmentsDir) {
        const { readdirSync, statSync } = await import('node:fs')
        for (const name of readdirSync(extracted.attachmentsDir)) {
          const src = join(extracted.attachmentsDir, name)
          try {
            if (!statSync(src).isFile()) continue
            const local = join(ATTACHMENTS_DIR, name)
            if (!existsSync(local)) attachmentsToAdd++
          } catch { /* skip */ }
        }
      }
      if (extracted.imagesDir && imagesDir) {
        for (const f of collectFilesRecursive(extracted.imagesDir)) {
          if (!isSafeImageRelName(f.name)) continue
          const local = join(imagesDir, ...f.name.split('/'))
          if (!existsSync(local)) imagesToAdd++
        }
      }
    }

    return { ok: true, tables, attachmentsToAdd, imagesToAdd }
  } catch (e) {
    const code = mapDecryptCode(e)
    return {
      ok: false,
      code,
      error: errMsg(e, code ? '' : '扫描冲突失败'),
      tables: [],
      attachmentsToAdd: 0,
      imagesToAdd: 0
    }
  } finally {
    if (cloudDb) {
      try { cloudDb.close() } catch { /* ignore */ }
    }
    if (cleanup) cleanup()
  }
}

// ─── 执行合并 ────────────────────────────────────────────────────

/** 合并单表（行级合并） */
export function mergeTable(
  localDb: Database.Database,
  cloudDb: Database.Database,
  table: string,
  tsCol: string | null,
  strategy: MergeStrategy,
  opts: { trackTouched?: boolean } = {}
): { inserted: number; updated: number; skipped: number; touchedIds?: string[] } {
  const cloudTbl = cloudDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)
  if (!cloudTbl) return { inserted: 0, updated: 0, skipped: 0 }

  // 列名以本地 schema 为白名单取交集（防恶意云库畸形列名注入 SQL）；
  // 交集为空或缺 id、或只剩 id（UPDATE 会拼出空 SET）时整表跳过
  const columns = safeMergeColumns(localDb, cloudDb, table)
  if (columns.length < 2 || !columns.includes('id')) {
    return { inserted: 0, updated: 0, skipped: 0 }
  }

  const cloudRows = cloudDb.prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>
  const localRows = localDb.prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>
  const localMap = new Map<string, Record<string, unknown>>()
  for (const r of localRows) localMap.set(String(r.id), r)

  const placeholders = columns.map(() => '?').join(', ')
  const colList = columns.join(', ')
  const insertStmt = localDb.prepare(`INSERT OR IGNORE INTO ${table} (${colList}) VALUES (${placeholders})`)
  const updateSets = columns.filter((c) => c !== 'id').map((c) => `${c}=?`).join(', ')
  const updateStmt = localDb.prepare(`UPDATE ${table} SET ${updateSets} WHERE id=?`)

  let inserted = 0
  let updated = 0
  let skipped = 0
  // 被本合并写入（插入/更新）的行 id。调用方按需开启（目前只有 kb_chunks 用，
  // 见 reconcileKbVecAfterMerge），避免 conversations 这类大表白白收集一份 id 列表。
  const touchedIds = opts.trackTouched ? [] as string[] : undefined

  const tx = localDb.transaction(() => {
    for (const cloudRow of cloudRows) {
      const id = String(cloudRow.id)
      const localRow = localMap.get(id)

      if (!localRow) {
        // 仅云端有：直接插入
        const vals = columns.map((c) => cloudRow[c] ?? null)
        // V4-Iter-607：INSERT OR IGNORE 可能因外键/唯一约束静默忽略，
        // 必须用 changes 判定，否则计数虚高且会把未写入的 id 误送进 touchedIds 清理向量映射
        if (insertStmt.run(...vals).changes > 0) {
          inserted++
          touchedIds?.push(id)
        }
        continue
      }

      // 两边都有：比较内容
      const localHash = rowHash(localRow, columns)
      const cloudHash = rowHash(cloudRow, columns)
      if (localHash === cloudHash) {
        skipped++
        continue
      }

      // 冲突：按策略处理
      let useCloud = false
      if (strategy === 'cloud') {
        useCloud = true
      } else if (strategy === 'local') {
        useCloud = false
      } else {
        // newer：有时间戳列则比较，否则默认云端
        if (tsCol) {
          const localTs = Number(localRow[tsCol] ?? 0)
          const cloudTs = Number(cloudRow[tsCol] ?? 0)
          useCloud = cloudTs > localTs
        } else {
          useCloud = true
        }
      }

      if (useCloud) {
        const vals = columns.filter((c) => c !== 'id').map((c) => cloudRow[c] ?? null)
        updateStmt.run(...vals, id)
        updated++
        touchedIds?.push(id)
      } else {
        skipped++
      }
    }
  })

  tx()
  return touchedIds ? { inserted, updated, skipped, touchedIds } : { inserted, updated, skipped }
}

/** 仅追加合并（审计表）：只插入本机没有的 id，从不 UPDATE 本机既有行 */
export function appendOnlyTable(
  localDb: Database.Database,
  cloudDb: Database.Database,
  table: string
): number {
  const cloudTbl = cloudDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)
  if (!cloudTbl) return 0

  // 列名同样以本地 schema 白名单取交集（云端备份不可信，见 safeMergeColumns）
  const columns = safeMergeColumns(localDb, cloudDb, table)
  if (columns.length < 2 || !columns.includes('id')) return 0

  const cloudRows = cloudDb.prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>
  const placeholders = columns.map(() => '?').join(', ')
  const insertStmt = localDb.prepare(
    `INSERT OR IGNORE INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`
  )

  let inserted = 0
  const tx = localDb.transaction(() => {
    for (const row of cloudRows) {
      inserted += insertStmt.run(...columns.map((c) => row[c] ?? null)).changes
    }
  })
  tx()
  return inserted
}

/** mcp_servers 删除会 ON DELETE CASCADE 抹掉 U-02 工具指纹/基线；快照后仅回填仍存在的 server */
const MCP_CHILD_TABLES = ['mcp_tool_definitions', 'mcp_tool_definition_baselines'] as const

function snapshotMcpChildren(
  localDb: Database.Database
): Array<{ table: string; cols: string[]; rows: Array<Record<string, unknown>> }> {
  const snaps: Array<{ table: string; cols: string[]; rows: Array<Record<string, unknown>> }> = []
  for (const table of MCP_CHILD_TABLES) {
    const exists = localDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
    if (!exists) continue
    const cols = (localDb.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
      .map((c) => c.name)
    if (!cols.includes('server_id')) continue
    snaps.push({
      table,
      cols,
      rows: localDb.prepare(`SELECT ${cols.join(', ')} FROM ${table}`).all() as Array<Record<string, unknown>>
    })
  }
  return snaps
}

function restoreMcpChildren(
  localDb: Database.Database,
  snaps: Array<{ table: string; cols: string[]; rows: Array<Record<string, unknown>> }>
): void {
  const alive = localDb.prepare('SELECT 1 FROM mcp_servers WHERE id = ?')
  for (const snap of snaps) {
    if (snap.rows.length === 0) continue
    const insert = localDb.prepare(
      `INSERT INTO ${snap.table} (${snap.cols.join(', ')}) VALUES (${snap.cols.map(() => '?').join(', ')})`
    )
    for (const row of snap.rows) {
      if (!alive.get(row.server_id)) continue
      insert.run(...snap.cols.map((c) => row[c] ?? null))
    }
  }
}

/** 云端覆盖配置类表 */
export function overwriteTable(
  localDb: Database.Database,
  cloudDb: Database.Database,
  table: string,
  opts: { preserveColumns?: string[] } = {}
): number {
  const cloudTbl = cloudDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)
  if (!cloudTbl) return 0

  // 列名以本地 schema 为白名单取交集（防恶意云库畸形列名注入 SQL）；
  // 交集退化（空/缺 id/只剩 id）时整表跳过，避免清空本地后写入残行
  const columns = safeMergeColumns(localDb, cloudDb, table)
  if (columns.length < 2 || !columns.includes('id')) return 0

  const cloudRows = cloudDb.prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>
  const placeholders = columns.map(() => '?').join(', ')
  const colList = columns.join(', ')

  // 凭据列（字段密文）跨机不可解：先按 id 快照本机值，覆盖写入时本机已有行保留本机密文
  const preserve = (opts.preserveColumns ?? []).filter((c) => columns.includes(c))
  const localSecrets = new Map<string, unknown[]>()
  if (preserve.length > 0) {
    const snapRows = localDb
      .prepare(`SELECT id, ${preserve.join(', ')} FROM ${table}`)
      .all() as Array<Record<string, unknown>>
    for (const r of snapRows) localSecrets.set(String(r.id), preserve.map((c) => r[c] ?? null))
  }

  let count = 0
  const tx = localDb.transaction(() => {
    const mcpChildren = table === 'mcp_servers' ? snapshotMcpChildren(localDb) : null
    localDb.prepare(`DELETE FROM ${table}`).run()
    if (cloudRows.length > 0) {
      const insertStmt = localDb.prepare(`INSERT INTO ${table} (${colList}) VALUES (${placeholders})`)
      for (const row of cloudRows) {
        const savedSecrets = localSecrets.get(String(row.id))
        const vals = columns.map((c) => {
          const p = preserve.indexOf(c)
          // 本机已有同 id 行：凭据列沿用本机密文（云端那份是用源机主密钥加的，本机解不开）
          if (p < 0) return row[c] ?? null
          return savedSecrets ? savedSecrets[p] : row[c] ?? null
        })
        insertStmt.run(...vals)
        count++
      }
    }
    if (mcpChildren) restoreMcpChildren(localDb, mcpChildren)
  })
  tx()
  return count
}

/**
 * 云端覆盖配置类表（executeMerge 的第 2 步，抽出来是为了能被真库用例直接打到：
 * 「哪张表要保留凭据列」这条映射以前只出现在调用参数里，改错了没有任何测试会红）。
 * 返回要并入 summary 的行文案。
 */
export function overwriteConfigTables(
  localDb: Database.Database,
  cloudDb: Database.Database
): string[] {
  const parts: string[] = []
  for (const table of CLOUD_OVERWRITE_TABLES) {
    const n = overwriteTable(localDb, cloudDb, table, { preserveColumns: CREDENTIAL_COLUMNS[table] })
    if (n > 0) {
      parts.push(
        CREDENTIAL_COLUMNS[table] ? `${table}: ${n} 行(云端，凭据列保留本机)` : `${table}: ${n} 行(云端)`
      )
    }
  }
  return parts
}

// ─── KB 向量一致性收口（SEC-16-10）──────────────────────────────

/**
 * 删除一条 kb_vec_map 映射（连同它指向的 vec 虚表行）。
 * 与 kb-health.cleanOrphans 同款容错形状：vec 扩展未加载 / 虚表不存在时，
 * 残留的 vec 行只会漏召回不会错召回（检索路的 rowid 全部来自 kb_vec_map），
 * 所以 vec 行删除失败不阻断，映射行照删。
 */
function dropKbVecMapRow(localDb: Database.Database, chunkId: string): boolean {
  const row = localDb
    .prepare('SELECT vec_rowid, dim FROM kb_vec_map WHERE chunk_id=?')
    .get(chunkId) as { vec_rowid: number; dim: number } | undefined
  if (!row) return false
  // dim 会拼进虚表表名，只接受正整数（本地图的 dim 是自己写的，这里纯防御）
  if (Number.isInteger(row.dim) && row.dim > 0) {
    try {
      localDb.prepare(`DELETE FROM kb_vec_${row.dim} WHERE rowid=?`).run(row.vec_rowid)
    } catch { /* vec 虚表缺失/扩展未加载：见函数头注释，映射行照删 */ }
  }
  localDb.prepare('DELETE FROM kb_vec_map WHERE chunk_id=?').run(chunkId)
  return true
}

/**
 * 合并事务内的 KB 向量一致性收口（SEC-16-10）。
 *
 * kb_vec_map / kb_vec_<dim> 不随合并走：云端 map 的 vec_rowid 只对云端库自己的 vec 虚表
 * 有意义（rowid 空间独立、维度可能不同、vec0 虚表行不可跨库复制），把云端映射行搬进本地
 * 反而制造错召回。行级合并后按「宁可漏召回不可错召回」收敛为三步（必须在 runDbMergeTx
 * 的外层事务里调用，任一步失败随整体回滚）：
 *   1) 被合并触碰过的 chunk：若本地已有映射，其指向的本地向量对应的是旧内容 → 删映射；
 *   2) 孤儿映射（chunk 已不存在：删文档历史泄漏 / 覆盖时代遗留）→ 删；
 *   3) chunk 在而映射缺失（云端新合入的 chunk 带着嵌入 BLOB 但没有 vec 索引）：
 *      不伪造向量，只统计受影响文档数进摘要——自动改 status='pending' 而不入队会让
 *      task-scheduler 一小时后误标「索引超时」；数据健康面板既有的 missing-vec 探测
 *      （kb-health.getKbIntegrityReport）会把它们列为需重建文档，用户显式触发 reindexDocs。
 *
 * kb_vec_map 不存在（从未写过向量）时无事可做，返回 null。
 */
export function reconcileKbVecAfterMerge(
  localDb: Database.Database,
  touchedChunkIds: ReadonlySet<string>
): { removedMaps: number; docsNeedReindex: number } | null {
  const hasMap = localDb
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kb_vec_map'")
    .get()
  if (!hasMap) return null

  let removedMaps = 0

  // 1) 合并触碰过的 chunk：内容/嵌入已被云端版本改写，本地旧向量映射一律失效
  for (const chunkId of touchedChunkIds) {
    if (dropKbVecMapRow(localDb, chunkId)) removedMaps++
  }

  // 2) 孤儿映射：chunk 已不存在
  const orphanIds = (
    localDb
      .prepare(
        `SELECT m.chunk_id FROM kb_vec_map m
         LEFT JOIN kb_chunks c ON c.id = m.chunk_id WHERE c.id IS NULL`
      )
      .all() as Array<{ chunk_id: string }>
  ).map((r) => r.chunk_id)
  for (const chunkId of orphanIds) {
    if (dropKbVecMapRow(localDb, chunkId)) removedMaps++
  }

  // 3) 缺向量映射的文档数（有嵌入 BLOB 的 chunk 不在 map 里：JS 余弦兜底路仍可用，
  //    vec 快路漏召回，待重建）
  const docs = localDb
    .prepare(
      `SELECT COUNT(DISTINCT c.doc_id) AS n FROM kb_chunks c
       WHERE c.embedding IS NOT NULL
         AND c.id NOT IN (SELECT chunk_id FROM kb_vec_map)`
    )
    .get() as { n: number }

  return { removedMaps, docsNeedReindex: Number(docs.n) || 0 }
}

/**
 * 库内合并（第 1、2、3 步）：行级合并用户内容表（含知识库三表）+ 云端覆盖配置表
 * + 仅追加审计表 + KB 向量一致性收口，
 * 整体包在一个外层事务里。任一表失败整体回滚，不再出现「报失败但已合并一半」的跨表不一致。
 * mergeTable/overwriteTable/appendOnlyTable 内部的 transaction 在嵌套时自动降级为 savepoint
 * （better-sqlite3 语义），单表粒度不变。附件下载是网络 IO，不在这里面。
 * 返回合并摘要行。导出供真库测试直调（绕过 WebDAV 下载）。
 */
export function runDbMergeTx(
  localDb: Database.Database,
  cloudDb: Database.Database,
  strategy: MergeStrategy
): string[] {
  const summaryParts: string[] = []
  let touchedChunkIds: ReadonlySet<string> = new Set()
  const tx = localDb.transaction(() => {
    // 1. 行级合并用户内容表（含知识库三表，见 ROW_MERGE_TABLES 的 SEC-16-10 注释）
    for (const { table, tsCol } of ROW_MERGE_TABLES) {
      const r = mergeTable(
        localDb, cloudDb, table, tsCol, strategy,
        table === 'kb_chunks' ? { trackTouched: true } : {}
      )
      if (r.touchedIds) touchedChunkIds = new Set(r.touchedIds)
      if (r.inserted || r.updated) {
        summaryParts.push(`${table}: +${r.inserted} ~${r.updated}`)
      }
    }

    // 2. 云端覆盖配置类表（凭据列按表保留本机值，见 overwriteConfigTables）
    summaryParts.push(...overwriteConfigTables(localDb, cloudDb))

    // 3. 仅追加表（安全审计）：跨机恢复补齐另一台机器的记录，不动本机既有行
    for (const table of APPEND_ONLY_TABLES) {
      const n = appendOnlyTable(localDb, cloudDb, table)
      if (n > 0) summaryParts.push(`${table}: +${n}(仅追加)`)
    }

    // 4. KB 向量一致性收口（SEC-16-10）：kb_chunks 行合并后，chunk 表与 kb_vec_map 的
    //    一致性必须在本事务内收口，任一步失败随整体回滚，不留半合并状态。
    const rec = reconcileKbVecAfterMerge(localDb, touchedChunkIds)
    if (rec) {
      if (rec.removedMaps > 0) {
        summaryParts.push(`kb向量映射: 清理 ${rec.removedMaps} 条失配/孤儿映射（防错召回）`)
      }
      if (rec.docsNeedReindex > 0) {
        summaryParts.push(`知识库: ${rec.docsNeedReindex} 个文档需重建向量索引（数据健康面板可重建）`)
      }
    }
  })
  tx()
  return summaryParts
}

/** 执行合并恢复 */
export async function executeMerge(
  cfg: WebDAVConfig,
  filename: string,
  strategy: MergeStrategy,
  opts: MergeOpts = {}
): Promise<{ ok: boolean; error?: string; summary?: string; code?: MergeResultCode; attachmentFailure?: string }> {
  let cloudDb: Database.Database | null = null
  let cleanup: (() => void) | null = null

  try {
    const extracted = await extractCloudDb(cfg, filename, opts)
    cleanup = extracted.cleanup
    cloudDb = openCloudDb(extracted.dbPath, extracted.cloudDbKey)

    const localDb = dbService.getHandle()
    const summaryParts: string[] = []

    // 库内写入（第 1、2 步）一个外层事务，任一表失败整体回滚（见 runDbMergeTx）；
    // 附件下载（第 3 步）是网络 IO，保持在事务外。
    summaryParts.push(...runDbMergeTx(localDb, cloudDb!, strategy))

    summaryParts.push('提示：跨机合并不搬运模型/服务凭据（Key、env、headers 仍是本机值或本机新行的云端密文），目标机请在「设置」重新填写')

    // 3. 附件合并 —— DB 事务已提交，这一步的网络/解密/落盘失败不能再把整体报成失败：
    //    否则用户看到「合并失败」会重试，而重试只会重复合并数据库。收集失败数，如实告知。
    let attachmentFailure: string | undefined
    let attAdded = 0
    let attFailed = 0
    let imgAdded = 0
    let imgFailed = 0
    try {
      const { ATTACHMENTS_DIR, IMAGES_DIR } = await import('../portable')
      mkdirSync(ATTACHMENTS_DIR, { recursive: true })
      const imagesDir = IMAGES_DIR || (ATTACHMENTS_DIR ? join(dirname(ATTACHMENTS_DIR), 'images') : '')
      if (imagesDir) mkdirSync(imagesDir, { recursive: true })

      if (filename.startsWith('pocketai-inc-')) {
        // 增量备份：按 sha256 去重下载缺失附件与图片
        const creds = toCreds(cfg)
        const indexRaw = await downloadFile(creds, filename)
        let indexBuf = indexRaw
        if (isEncryptedBlob(indexRaw, filename)) {
          indexBuf = decryptMergeBlob(indexRaw, opts)
        }
        const index = parseIncrementalIndex(indexBuf)

        for (const a of index.attachments) {
          if (a.name.includes('/') || a.name.includes('\\') || a.name.includes('..')) continue
          const local = join(ATTACHMENTS_DIR, a.name)
          if (existsSync(local)) {
            try {
              if (sha256Hex(readFileSync(local)) === a.sha256) continue
            } catch { /* 下载 */ }
          }
          try {
            const blobRaw = await downloadRemoteFile(creds, a.blob)
            let data = blobRaw
            if (index.encrypted || isEncryptedBlob(blobRaw, a.blob)) {
              data = decryptMergeBlob(blobRaw, opts)
            }
            if (sha256Hex(data) !== a.sha256) { attFailed++; continue }
            writeFileSync(local, data)
            attAdded++
          } catch {
            attFailed++ // 单件失败不拖垮整批，也不吞整体
          }
        }

        // 图片：保留 yyyy-MM 与 .thumbs 子路径；本地已有且 sha 相同则跳过
        for (const img of index.images ?? []) {
          if (!imagesDir || !isSafeImageRelName(img.name)) { imgFailed++; continue }
          const local = join(imagesDir, ...img.name.split('/'))
          if (existsSync(local)) {
            try {
              if (sha256Hex(readFileSync(local)) === img.sha256) continue
            } catch { /* 下载 */ }
          }
          try {
            const blobRaw = await downloadRemoteFile(creds, img.blob)
            let data = blobRaw
            if (index.encrypted || isEncryptedBlob(blobRaw, img.blob)) {
              data = decryptMergeBlob(blobRaw, opts)
            }
            if (sha256Hex(data) !== img.sha256) { imgFailed++; continue }
            mkdirSync(dirname(local), { recursive: true })
            writeFileSync(local, data)
            imgAdded++
          } catch {
            imgFailed++
          }
        }
      } else {
        // 全量备份：从临时附件/图片目录复制缺失文件到本地（按文件名去重）
        if (extracted.attachmentsDir) {
          const { readdirSync, statSync, copyFileSync } = await import('node:fs')
          for (const name of readdirSync(extracted.attachmentsDir)) {
            if (name.includes('/') || name.includes('\\') || name.includes('..')) continue
            const src = join(extracted.attachmentsDir, name)
            try {
              if (!statSync(src).isFile()) continue
              const local = join(ATTACHMENTS_DIR, name)
              // 本地已有同名文件则跳过（不覆盖，避免覆盖本地更新的附件）
              if (existsSync(local)) continue
              copyFileSync(src, local)
              attAdded++
            } catch {
              attFailed++
            }
          }
        }
        if (extracted.imagesDir && imagesDir) {
          for (const f of collectFilesRecursive(extracted.imagesDir)) {
            if (!isSafeImageRelName(f.name)) { imgFailed++; continue }
            const local = join(imagesDir, ...f.name.split('/'))
            try {
              if (existsSync(local)) continue
              mkdirSync(dirname(local), { recursive: true })
              copyFileSync(f.file, local)
              imgAdded++
            } catch {
              imgFailed++
            }
          }
        }
      }
    } catch (e) {
      // 索引/目录读取这一级失败：整批附件/图片没做，但 DB 合并有效
      attFailed++
      attachmentFailure = errMsg(e, '附件合并失败')
      log.warn(`合并恢复的附件阶段失败（DB 已提交）: ${attachmentFailure}`)
    }
    if (attFailed > 0 || imgFailed > 0) {
      const parts: string[] = []
      if (attFailed > 0) parts.push(`${attFailed} 个附件`)
      if (imgFailed > 0) parts.push(`${imgFailed} 张图片`)
      attachmentFailure = attachmentFailure ?? `${parts.join('、')}没能落地，数据库合并已完成`
    }
    if (attAdded > 0) summaryParts.push(`附件: +${attAdded}`)
    if (imgAdded > 0) summaryParts.push(`图片: +${imgAdded}`)

    log.info(`合并完成: ${filename} (${summaryParts.join(', ') || '无变化'})${attachmentFailure ? ' [部分附件失败]' : ''}`)
    return {
      ok: true,
      summary: summaryParts.join('; ') || '无变化',
      ...(attachmentFailure ? { attachmentFailure } : {})
    }
  } catch (e) {
    const code = mapDecryptCode(e)
    return {
      ok: false,
      code,
      error: errMsg(e, code ? '' : '合并失败')
    }
  } finally {
    if (cloudDb) {
      try { cloudDb.close() } catch { /* ignore */ }
    }
    if (cleanup) cleanup()
  }
}
