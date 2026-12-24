// 备份服务：本地 + WebDAV
//
// 备份内容：
// - app.db（SQLite3MultipleCiphers，明文或加密都支持）
// - attachments/ 目录（用户上传的文档等）
// - images/ 目录（绘图模块生成的原图与缩略图）
// - 备份清单 manifest.json（版本、时间、加密状态）
//
// 安全保障：
// 1. WAL checkpoint 后才复制文件（避免不一致）
// 2. 有 masterKeyManager 密钥时，备份包用 AES-256-GCM 加密
// 3. 无密钥时备份包明文但 manifest 里标记 encrypted=false
// 4. 文件名时间戳，永不覆盖旧备份

import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto'
import { withBackupRuntime } from './backup-runtime'
import { sha256Hex } from '../fs/hash'
import { sha256File } from '../hash-file'
import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, statSync, readdirSync, rmSync, unlinkSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { writeFileAtomicSync } from '../files/atomic-write'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
// archiver 是 CJS 模块（module.exports = function），@types 未声明 default 导出，
// 用 require 避免 esbuild 将命名空间导入包装为不可调用对象
import type { Archiver, ArchiverOptions } from 'archiver'
const archiver = require('archiver') as (format: string, options?: ArchiverOptions) => Archiver
import unzipper from 'unzipper'
import { dbService } from '../db/database'
import { purgeConversationColdData, removedConversationIds } from '../agent/cold-data'
import { masterKeyManager } from '../crypto/master-key'
import { deriveKeySync, KDF_LEGACY, KDF_CURRENT, type KdfParams } from '../crypto/index'
import { DB_PATH, ATTACHMENTS_DIR } from '../portable'
import { encryptApiKeys, decryptApiKeys, isCipherText, hasUndecryptableCipher } from '../crypto/field-encrypt'
import type { MaskedWebDAVConfig } from '../../shared/types'
import { isMaskedSecret, maskSecret } from '../../shared/secret-mask'
import { appConfigRepo, clearAppConfigCache } from '../db/repositories/app-config.repo'
import { clearTokenCalibrationCache } from '../agent/token-calibration'
import {
  testConnection, uploadBuffer, downloadFile, listFiles, deleteFile,
  remoteExists, uploadRemoteBuffer, downloadRemoteFile,
  type WebDAVCredentials, type BackupFile
} from './webdav-client'
import { createLogger } from '../logger'
import { errMsg } from '../error'
import { webdavConfigSchema, backupFilenameSchema } from '../../shared/schemas/backup'
import { z } from 'zod'

const log = createLogger('backup')

export { type WebDAVCredentials, type BackupFile }

/** v1 包：PKBK1 + iv(12) + backupSalt(16) + tag(16) + ct —— 仅同机（当前主密码）可解 */
export const ENC_PREFIX_V1 = 'PKBK1' // PocketAI Backup v1
/**
 * v2 包：PKBK2 + iv(12) + backupSalt(16) + masterSalt(16) + tag(16) + ct
 * masterSalt 即主密码 scrypt salt（非秘密，设计上可公开），随包携带后，
 * 在其他设备上仅凭「备份时主密码」即可派生出 DB key 解密并打开备份库。
 */
export const ENC_PREFIX_V2 = 'PKBK2'
/** 历史导出名（v1）；外部以 前缀.length+12 取 backupSalt 的偏移对 v1/v2 均成立，保留 */
export const ENC_PREFIX = ENC_PREFIX_V1

/** 备份解密失败原因（供恢复/合并 UI 区分：弹密码框 / 密码错误重试 / 旧包不支持异机） */
export type BackupDecryptCode = 'badPassword' | 'needPassword' | 'legacyNoCross' | 'unavailable'

export class BackupDecryptError extends Error {
  code: BackupDecryptCode
  constructor(code: BackupDecryptCode, message: string) {
    super(message)
    this.name = 'BackupDecryptError'
    this.code = code
  }
}

interface BackupEnvelope {
  version: 1 | 2
  iv: Buffer
  backupSalt: Buffer
  masterSalt: Buffer | null
  tag: Buffer
  ct: Buffer
}

/** 截断包：iv/salt/tag 长度不符会在 createDecipheriv/setAuthTag 抛原始 RangeError，
 * 破坏调用方按 BackupDecryptError.code（unavailable / needPassword）归类的契约 */
function assertEnvelopeShape(env: BackupEnvelope): void {
  if (
    env.iv.length !== 12 ||
    env.backupSalt.length !== 16 ||
    env.tag.length !== 16 ||
    (env.version === 2 && (!env.masterSalt || env.masterSalt.length !== 16))
  ) {
    throw new BackupDecryptError('unavailable', '备份文件格式无效（信封字段长度不符）')
  }
}

/** 解析加密备份包信封（v1/v2 自适应）；格式不符抛错 */
function parseBackupEnvelope(blob: Buffer): BackupEnvelope {
  const head = blob.subarray(0, 5).toString('latin1')
  if (head === ENC_PREFIX_V2) {
    let o = 5
    const iv = blob.subarray(o, o + 12); o += 12
    const backupSalt = blob.subarray(o, o + 16); o += 16
    const masterSalt = blob.subarray(o, o + 16); o += 16
    const tag = blob.subarray(o, o + 16); o += 16
    const ct = blob.subarray(o)
    const env: BackupEnvelope = { version: 2, iv, backupSalt, masterSalt, tag, ct }
    assertEnvelopeShape(env)
    return env
  }
  if (head === ENC_PREFIX_V1) {
    let o = 5
    const iv = blob.subarray(o, o + 12); o += 12
    const backupSalt = blob.subarray(o, o + 16); o += 16
    const tag = blob.subarray(o, o + 16); o += 16
    const ct = blob.subarray(o)
    const env: BackupEnvelope = { version: 1, iv, backupSalt, masterSalt: null, tag, ct }
    assertEnvelopeShape(env)
    return env
  }
  throw new BackupDecryptError('unavailable', '备份文件格式无效')
}

/**
 * 异机恢复用的 baseKey 候选档位（SEC-32②）
 *
 * 信封 PKBK2 里没有档位字段，而 baseKey 必须等于**源机当时的 DB key**，
 * DB key 又由主密码档位决定 ⇒ 主密码升到 2^17 后，只按历史档派生会得到错的密钥，
 * 表现为「备份做得出来、异机恢复说备份密码错」。这里按已知档位逐个试，
 * 并用信封自身的 GCM tag 判定哪一档对（密码错时全部失败 ⇒ 仍报 badPassword）。
 *
 * 只记忆「哪个 masterSalt 用过哪一档且验证通过」，**不缓存密钥**：
 * 每次调用仍实打实派生 + 认证（密码校验不被绕过），
 * 只是省掉同一备份后续 blob 那次注定失败的旧档尝试（约 164ms/份附件）。
 */
const verifiedTierBySalt = new Map<string, KdfParams>()
const VERIFIED_TIER_MAX = 8

function candidateTiers(masterSalt: Buffer): KdfParams[] {
  const known = verifiedTierBySalt.get(masterSalt.toString('hex'))
  // 历史档优先：升档功能上线前的所有备份都用它（命中即一次成功）
  const ordered: KdfParams[] = [KDF_LEGACY, KDF_CURRENT]
  return known ? [known, ...ordered.filter((t) => t.N !== known.N)] : ordered
}

function rememberTier(masterSalt: Buffer, tier: KdfParams): void {
  if (verifiedTierBySalt.size >= VERIFIED_TIER_MAX) verifiedTierBySalt.clear()
  verifiedTierBySalt.set(masterSalt.toString('hex'), tier)
}

/** 逐档派生并用信封自身的 GCM tag 认证；全部失败返回 null（调用方按「备份密码错误」处理） */
function openEnvelopeWithPassword(
  env: BackupEnvelope,
  password: string
): { baseKey: Buffer; plain: Buffer } | null {
  if (!env.masterSalt) return null
  for (const tier of candidateTiers(env.masterSalt)) {
    const baseKey = deriveKeySync(password, env.masterSalt, tier).key
    try {
      const encKey = createHash('sha256').update(baseKey).update(env.backupSalt).digest()
      const d = createDecipheriv('aes-256-gcm', encKey, env.iv)
      d.setAuthTag(env.tag)
      // 认证与解密是同一次操作：把明文一并带出，调用方不必再解第二遍
      const plain = Buffer.concat([d.update(env.ct), d.final()])
      rememberTier(env.masterSalt, tier)
      return { baseKey, plain }
    } catch {
      // 这一档不对（或密码确实错），试下一档
    }
  }
  return null
}

/**
 * 从 v2 备份包与备份密码派生备份库的 DB key：scrypt(password, masterSalt)。
 * 异机恢复时用于解密外层包并打开还原后的 SQLCipher 库。
 */
export function deriveBackupDbKey(blob: Buffer, password: string): Buffer {
  const env = parseBackupEnvelope(blob)
  if (env.version !== 2 || !env.masterSalt) {
    throw new BackupDecryptError('legacyNoCross', '旧版加密备份不携带主密码盐，无法在其他设备凭密码恢复')
  }
  const opened = openEnvelopeWithPassword(env, password)
  if (!opened) throw new BackupDecryptError('badPassword', '备份密码错误')
  return opened.baseKey
}

export interface BackupManifest {
  version: 1
  appVersion: string
  createdAt: string          // ISO 8601
  encrypted: boolean         // 备份包是否 AES-256-GCM 加密
  dbEncrypted: boolean       // 原库是否加密（便于恢复时自动判断）
  dbCipher: string           // sqlcipher
  masterKeySaltB64?: string  // 加密备份时用的 salt（解密时需要）
  attachmentsCount: number
  attachmentsBytes: number
  // 旧版备份没有 images 字段；新包写入图片数量与总字节数，便于恢复前展示/校验
  imagesCount?: number
  imagesBytes?: number
  dbSize: number
}

export interface WebDAVConfig {
  url: string
  username: string
  passwordCipher: string     // 密文，经字段加密层 encryptApiKeys 加密（密钥随加密模式：db 模式=主密码派生密钥，none 模式=固定混淆密钥）
  directory: string
}

// ─── 本地备份 ───────────────────────────────────────────────────

function checkpointDB(): void {
  // WAL checkpoint + 切 DELETE journal_mode → 确保 DB 文件自包含一致
  const db = dbService.getHandle()
  try {
    db.pragma('wal_checkpoint(TRUNCATE)')
  } catch { /* ignore */ }
  try {
    db.pragma('journal_mode = DELETE')
  } catch { /* ignore */ }
}

function restoreJournalMode(): void {
  const db = dbService.getHandle()
  try { db.pragma('journal_mode = WAL') } catch { /* ignore */ }
}

/**
 * 在写锁保护下执行 DB 快照读取/复制（全量、增量备份共用）。
 *
 * checkpoint + 切 DELETE journal_mode 之后仍存在并发写入窗口：其他连接/进程可写入；
 * 若 journal_mode 切换失败仍处 WAL，别的写者触发的自动 checkpoint 也会改主库文件。
 * 直接 copy/read 可能拷到「写了一半」的页。这里用 IMMEDIATE 事务拿住写锁挡住一切写入，
 * 复制完成后立即提交释放。
 */
function withDbSnapshotLock<T>(fn: () => T): T {
  const db = dbService.getHandle()
  let locked = false
  try {
    db.exec('BEGIN IMMEDIATE')
    locked = true
  } catch (e) {
    // 拿不到写锁（如其他连接长事务占锁）时退化为无锁读取：留痕但不阻断备份
    log.warn('备份快照未能取得写锁，退化为无锁读取:', errMsg(e))
  }
  try {
    return fn()
  } finally {
    if (locked) {
      try { db.exec('COMMIT') } catch (e) { log.warn('备份快照释放写锁失败:', errMsg(e)) }
    }
  }
}

function collectAttachmentFiles(): { file: string; name: string }[] {
  const files: { file: string; name: string }[] = []
  if (!existsSync(ATTACHMENTS_DIR)) return files
  for (const name of readdirSync(ATTACHMENTS_DIR)) {
    const p = join(ATTACHMENTS_DIR, name)
    try { if (statSync(p).isFile()) files.push({ file: p, name }) } catch { /* skip */ }
  }
  return files
}

/**
 * 递归列出 root 下所有普通文件，name 统一用 `/` 分隔的相对路径（供 zip 条目与增量索引使用）。
 * 跳过符号链接：备份不应跟随链接把数据目录外的文件打进包里。
 */
export function collectFilesRecursive(root: string): { file: string; name: string }[] {
  const files: { file: string; name: string }[] = []
  if (!root || !existsSync(root)) return files
  const walk = (dir: string, rel: string): void => {
    try {
      const entries = readdirSync(dir, { withFileTypes: true })
      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue
        const abs = join(dir, ent.name)
        const name = rel ? `${rel}/${ent.name}` : ent.name
        if (ent.isDirectory()) walk(abs, name)
        else if (ent.isFile()) files.push({ file: abs, name })
      }
    } catch { /* 目录读失败跳过该项，不阻断整包备份 */ }
  }
  walk(root, '')
  return files
}

function collectImageFiles(): { file: string; name: string }[] {
  return collectFilesRecursive(imagesDirPath())
}

/**
 * 图片目录与 attachments 同级（DATA_DIR/images）。
 * 从 ATTACHMENTS_DIR 推导而不是直接 import IMAGES_DIR：测试里的 portable mock 只提供旧导出。
 */
function imagesDirPath(): string {
  return ATTACHMENTS_DIR ? join(dirname(ATTACHMENTS_DIR), 'images') : ''
}

/** 增量索引里的图片相对名必须落在 images 目录内（允许 yyyy-MM/xxx.png 与 yyyy-MM/.thumbs/xxx.jpg 这类子路径） */
export function isSafeImageRelName(raw: string): boolean {
  const name = String(raw ?? '')
  if (!name || name.length > 260) return false
  if (name.includes('\\') || name.startsWith('/') || /^[a-zA-Z]:/.test(name)) return false
  return name.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..')
}

/** 递归复制目录（跳过符号链接；目标目录不存在时自动创建） */
export function copyDirRecursive(src: string, dst: string): void {
  mkdirSync(dst, { recursive: true })
  for (const ent of readdirSync(src, { withFileTypes: true })) {
    if (ent.isSymbolicLink()) continue
    const s = join(src, ent.name)
    const d = join(dst, ent.name)
    if (ent.isDirectory()) copyDirRecursive(s, d)
    else if (ent.isFile()) copyFileSync(s, d)
  }
}

async function createZipBuffer(): Promise<{ zip: Buffer; manifest: BackupManifest }> {
  // 1. 先 checkpoint
  checkpointDB()
  // 整份 app.db 的副本落在宿主机临时目录，SEC-8：无论成功失败都必须在 finally 销毁
  // （便携场景下把库留在 %TEMP% 等于把数据遗留在宿主机上）
  // M6：独占创建随机目录，避免同秒并发互相踩踏 / 预测路径抢占
  const tmp = mkdtempSync(join(tmpdir(), 'pocketai-backup-'))
  try {

    // 2. 复制 DB 到临时目录（避免打包锁住文件）；写锁内复制，保证副本是一致快照
    const dbFile = join(tmp, 'app.db')
    withDbSnapshotLock(() => copyFileSync(DB_PATH, dbFile))

    // 3. 数 attachments 与 images
    const atts = collectAttachmentFiles()
    let attBytes = 0
    for (const a of atts) {
      try { attBytes += statSync(a.file).size } catch { /* ignore */ }
    }
    const imgs = collectImageFiles()
    let imgBytes = 0
    for (const img of imgs) {
      try { imgBytes += statSync(img.file).size } catch { /* ignore */ }
    }

    // 4. manifest
    const manifest: BackupManifest = {
      version: 1,
      appVersion: '0.1.0',
      createdAt: new Date().toISOString(),
      encrypted: false,
      dbEncrypted: masterKeyManager.isDbEncrypted(),
      dbCipher: 'sqlcipher',
      attachmentsCount: atts.length,
      attachmentsBytes: attBytes,
      imagesCount: imgs.length,
      imagesBytes: imgBytes,
      // 以副本为准：manifest 描述的是包内这份 app.db，不能受复制后主库继续写入影响
      dbSize: statSync(dbFile).size
    }
    writeFileSync(join(tmp, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')

    // 5. 打包 zip
    const chunks: Buffer[] = []
    const archive = archiver('zip', { zlib: { level: 6 } })
    archive.on('data', (chunk: Buffer) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))

    // 先加 manifest
    archive.append(Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'), { name: 'manifest.json' })
    // 再加 DB
    archive.append(readFileSync(dbFile), { name: 'app.db' })
    // attachments 用子目录
    if (atts.length > 0) {
      for (const a of atts) {
        archive.append(readFileSync(a.file), { name: `attachments/${a.name}` })
      }
    }
    // images 保留月目录与 .thumbs 层级
    if (imgs.length > 0) {
      for (const img of imgs) {
        archive.append(readFileSync(img.file), { name: `images/${img.name}` })
      }
    }

    await archive.finalize()
    const zip = Buffer.concat(chunks)

    restoreJournalMode()
    return { zip, manifest }
  } catch (e) {
    restoreJournalMode()
    throw e
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true })
    } catch (e) {
      // 清理失败不毁掉已完成的备份，但必须留痕：残留副本正是本项要消除的问题
      log.warn(`备份临时目录清理失败（残留 DB 副本）: ${tmp}:`, errMsg(e))
    }
  }
}

function encryptBackup(zip: Buffer): { blob: Buffer; salt: Buffer } {
  // 加密备份必须使用用户主密码派生的密钥。none 模式的字段固定密钥随源码公开，
  // 用它加密等于没加密（旧版本曾回退固定密钥产出 .enc.zip，属安全假象，已禁止）。
  const baseKey = masterKeyManager.getDbKey()
  if (!baseKey) throw new Error('未启用主密码加密，无法生成加密备份')
  // 主密码 scrypt salt：随 v2 包携带（非秘密），使异机可凭备份密码恢复
  const masterSalt = appConfigRepo.getMasterPasswordSalt()
  if (!masterSalt) throw new Error('主密码盐缺失，无法生成可恢复的加密备份')
  const salt = randomBytes(16)
  // 派生实际加密密钥（salt 混入）。baseKey 已是高熵 32 字节密钥
  // （主密码经 scrypt 慢派生的产物），此处用 sha256 混盐做密钥分离即可，
  // 不需要慢哈希；改动此派生公式会让所有已存在的加密备份无法解密，勿动
  const encKey = createHash('sha256').update(baseKey).update(salt).digest()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', encKey, iv)
  const ct = Buffer.concat([cipher.update(zip), cipher.final()])
  const tag = cipher.getAuthTag()
  // 格式: PKBK2(5) + iv(12) + salt(16) + masterSalt(16) + tag(16) + ct
  const blob = Buffer.concat([Buffer.from(ENC_PREFIX_V2), iv, salt, masterSalt, tag, ct])
  return { blob, salt }
}

export function decryptBackup(
  blob: Buffer,
  salt: Buffer,
  opts: { password?: string } = {}
): Buffer {
  const env = parseBackupEnvelope(blob)
  if (opts.password !== undefined) {
    // 异机恢复：凭备份密码 + 包内 masterSalt 派生备份库 DB key。
    // 信封没有档位字段，故逐档试并用 GCM tag 自证（见 openEnvelopeWithPassword）；
    // 只按历史档派生会让主密码升到 2^17 之后产出的备份在异机报「备份密码错误」。
    if (env.version !== 2 || !env.masterSalt) {
      throw new BackupDecryptError('legacyNoCross', '旧版加密备份不携带主密码盐，无法在其他设备凭密码恢复')
    }
    const opened = openEnvelopeWithPassword(env, opts.password)
    if (!opened) throw new BackupDecryptError('badPassword', '备份密码错误')
    return opened.plain
  }
  // 同机恢复：直接使用当前会话 DB key
  let baseKey: Buffer | null = masterKeyManager.getDbKey()
  if (!baseKey) {
    // 仅解密方向保留固定密钥回退：兼容 none 模式下旧版本产出的 .enc.zip
    try {
      baseKey = masterKeyManager.getFieldKey()
    } catch {
      throw new BackupDecryptError('unavailable', '备份解密密钥不可用（应用已锁定）')
    }
  }
  const encKey = createHash('sha256').update(baseKey).update(salt).digest()

  const decipher = createDecipheriv('aes-256-gcm', encKey, env.iv)
  decipher.setAuthTag(env.tag)
  try {
    return Buffer.concat([decipher.update(env.ct), decipher.final()])
  } catch {
    // 无密码（同机会话密钥）路径 GCM 失败：密钥与备份不匹配，调用方应提示输入备份密码
    throw new BackupDecryptError('needPassword', '备份加密密钥与当前主密码不匹配')
  }
}

// ─── 公开 API ───────────────────────────────────────────────────
// 所有真正会 checkpoint/切 journal_mode 的入口都走 withBackupRuntime，
// 保证手动 IPC、定时任务、本地导出不会并发改同一个 DB 连接。
export function createLocalBackup(outDir: string) {
  return withBackupRuntime(() => doCreateLocalBackup(outDir))
}

export function createEncryptedLocalBackup(outDir: string) {
  return withBackupRuntime(() => doCreateEncryptedLocalBackup(outDir))
}

export function createWebDAVBackup(cfg: WebDAVConfig) {
  return withBackupRuntime(() => doCreateWebDAVBackup(cfg))
}

export function createWebDAVIncrementalBackup(cfg: WebDAVConfig) {
  return withBackupRuntime(() => doCreateWebDAVIncrementalBackup(cfg))
}

async function doCreateLocalBackup(outDir: string): Promise<{ path: string; size: number; encrypted: boolean }> {
  z.string().min(1).parse(outDir)
  const { zip } = await createZipBuffer()

  const filename = `pocketai-backup-${new Date().toISOString().replace(/[:.]/g, '')}.zip`
  mkdirSync(outDir, { recursive: true })
  const outPath = join(outDir, filename)
  // 备份包通常几十 MB：直接写会在磁盘满/中断时留下一个"看着像备份、解不开"的半份 zip
  // SEC-16-06：0600 最小权限落盘，与 createEncryptedLocalBackup 口径一致——
  // 未加密包内是明文 app.db + 附件，不能让同机其他用户可读
  writeFileAtomicSync(outPath, zip, { mode: 0o600 })
  log.info(`本地备份: ${outPath} (${zip.length} bytes)`)
  return { path: outPath, size: zip.length, encrypted: false }
}

async function doCreateEncryptedLocalBackup(outDir: string): Promise<{ path: string; size: number; encrypted: boolean; saltB64: string }> {
  z.string().min(1).parse(outDir)
  const { zip } = await createZipBuffer()
  const { blob, salt } = encryptBackup(zip)

  const filename = `pocketai-backup-${new Date().toISOString().replace(/[:.]/g, '')}.enc.zip`
  mkdirSync(outDir, { recursive: true })
  const outPath = join(outDir, filename)
  // 0600：密文备份仍按最小权限落盘（同机其他用户不可读）；仅对新建文件生效
  writeFileAtomicSync(outPath, blob, { mode: 0o600 })
  log.info(`加密本地备份: ${outPath} (${blob.length} bytes, salt=${salt.toString('base64').slice(0,8)}...)`)
  return { path: outPath, size: blob.length, encrypted: true, saltB64: salt.toString('base64') }
}

export function toCreds(cfg: WebDAVConfig): WebDAVCredentials {
  return {
    url: cfg.url,
    username: cfg.username,
    password: cfg.passwordCipher,
    directory: cfg.directory
  }
}

async function doCreateWebDAVBackup(cfg: WebDAVConfig): Promise<{ filename: string; size: number; encrypted: boolean }> {
  webdavConfigSchema.parse(cfg)
  const creds = toCreds(cfg)
  const { zip } = await createZipBuffer()
  // 必须以「存在用户主密码密钥」为准；hasKey() 在 none 模式也为 true（init 即解锁），
  // 用它判断会导致公开固定密钥加密的假加密备份
  const useEncryption = masterKeyManager.getDbKey() !== null
  let blob = zip
  let encrypted = false

  if (useEncryption) {
    const { blob: b } = encryptBackup(zip)
    blob = b
    encrypted = true
  }

  const filename = `pocketai-backup-${new Date().toISOString().replace(/[:.]/g, '')}${encrypted ? '.enc.zip' : '.zip'}`
  await uploadBuffer(creds, blob, filename)
  log.info(`WebDAV 上传: ${filename} (${blob.length} bytes, encrypted=${encrypted})`)
  return { filename, size: blob.length, encrypted }
}

// ─── WebDAV 增量备份 ─────────────────────────────────────────────
//
// 思路：附件是"只增不改"的大对象，按内容 sha256 做内容寻址去重：
//   blobs/db-<sha256>[.enc]    —— DB 快照（SQLite 单文件无法做块增量，每次全量上传）
//   blobs/att-<sha256>[.enc]   —— 附件内容，相同文件永不重复上传
//   pocketai-inc-<ts>.json[.enc] —— 增量索引，记录本备份引用的 DB blob 与每个附件的映射
// 恢复时按索引拉取缺失 blob；本地已有同 sha256 附件则跳过下载。
// 加密模式下每个 blob 独立 AES-256-GCM 加密；blob 名取明文 sha256 + 主密钥指纹，
// 同一明文换主密码后会落到新路径，避免继续引用旧密码加密的对象。

interface IncrementalAttachment {
  name: string
  sha256: string
  size: number
  blob: string
}

export interface IncrementalIndex {
  kind: 'pocketai-incremental'
  version: 1
  createdAt: string
  encrypted: boolean     // blob 与索引是否加密
  dbEncrypted: boolean   // 原库是否加密
  db: {
    blob: string
    sha256: string
    size: number
  }
  attachments: IncrementalAttachment[]
  /** 绘图模块图片（相对 images 目录的路径，含月目录与 .thumbs 缩略图）；旧索引无此字段 */
  images?: IncrementalAttachment[]
}

export { sha256Hex }

/**
 * 加密时的 blob 后缀规则，集中管理避免不一致。
 * keyFp 是主密钥指纹：加密 blob 的密文同时取决于明文和主密码，只按明文 SHA 去重会让
 * 「改主密码后再备份」继续引用旧密码加密的 blob，恢复时解不开。新调用方必须传指纹；
 * 不传时保持历史命名，避免旧索引/旧测试失效。
 */
export function blobRelName(prefix: 'db' | 'att', sha: string, encrypted: boolean, keyFp?: string): string {
  const keyPart = encrypted && keyFp ? `-${keyFp}` : ''
  return `blobs/${prefix}-${sha}${keyPart}${encrypted ? '.enc' : '.bin'}`
}

export function isEncryptedBlob(buf: Buffer, name: string): boolean {
  const head = buf.subarray(0, 5).toString('latin1')
  return head === ENC_PREFIX_V1 || head === ENC_PREFIX_V2 || name.endsWith('.enc')
}

async function doCreateWebDAVIncrementalBackup(
  cfg: WebDAVConfig
): Promise<import('../../shared/types').IncrementalBackupResult> {
  webdavConfigSchema.parse(cfg)
  const creds = toCreds(cfg)
  // 同全量备份：以主密码密钥是否存在决定真加密（hasKey() 在 none 模式误报 true）
  const dbKey = masterKeyManager.getDbKey()
  const encrypted = dbKey !== null
  // 加密 blob 的路径按主密钥分桶：改主密码后明文相同的附件必须重新上传，
  // 否则索引继续指向旧密码加密的 blob，恢复时解密失败。指纹只进路径，不进日志。
  const keyFp = encrypted && dbKey
    ? createHash('sha256').update(dbKey).digest('hex').slice(0, 12)
    : undefined

  // 1. checkpoint + 复制 DB（与全量备份一致：写锁内读快照，防并发写入拷到半页）
  checkpointDB()
  let dbBuf: Buffer
  try {
    dbBuf = withDbSnapshotLock(() => readFileSync(DB_PATH))
  } finally {
    restoreJournalMode()
  }
  const dbSha = sha256Hex(dbBuf)

  // 2. 附件按需处理：先流式算 sha256 探测远端，远端确认已有就跳过、不读整块进内存；
  //    多个附件有限并发（4 路），避免把全部附件同时读进内存，也避免逐个串行等网络
  const files = collectAttachmentFiles()
  const imageFiles = collectImageFiles()
  const blobBySha = new Map<string, Promise<string>>()
  const handleFile = async (a: { file: string; name: string }): Promise<IncrementalAttachment> => {
    const sha256 = (await sha256File(a.file)).toString('hex')
    const size = statSync(a.file).size
    let blobPromise = blobBySha.get(sha256)
    if (!blobPromise) {
      blobPromise = (async () => {
        const rel = blobRelName('att', sha256, encrypted, keyFp)
        const state = await remoteExists(creds, rel)
        if (state === 'exists') {
          blobsSkipped += 1
          return rel
        }
        // §381：'unknown' 那一档仍然重传（内容寻址＋overwrite，重传是安全的），但它不许记进 blobsSkipped——
        // 那是「我们没问出来」，不是「远端没有」；界面据此说一句「N 个分片没能确认」。
        if (state === 'unknown') blobsProbeUnknown += 1
        // 只有确认要传时才整块读入内存
        const data = await readFile(a.file)
        const payload = encrypted ? encryptBackup(data).blob : data
        await uploadRemoteBuffer(creds, payload, rel)
        bytesUploaded += payload.length
        blobsUploaded += 1
        return rel
      })()
      blobBySha.set(sha256, blobPromise)
    }
    return { name: a.name, sha256, size, blob: await blobPromise }
  }
  const mapLimit = async <T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
    const out = new Array<R>(items.length)
    let next = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        const i = next++
        if (i >= items.length) return
        out[i] = await fn(items[i]!)
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
    return out
  }
  const atts = files

  let bytesUploaded = 0
  let blobsUploaded = 0
  let blobsSkipped = 0
  let blobsProbeUnknown = 0

  // 上传单个 blob（远端确认已有才跳过；探测没跑成一律按新传处理，并单独计数）
  const uploadBlob = async (sha: string, prefix: 'db' | 'att', data: Buffer): Promise<string> => {
    const rel = blobRelName(prefix, sha, encrypted, keyFp)
    const state = await remoteExists(creds, rel)
    if (state === 'exists') {
      blobsSkipped += 1
      return rel
    }
    // §381：'unknown' 那一档仍然重传（内容寻址＋overwrite，重传是安全的），但它不许记进 blobsSkipped——
    // 那是「我们没问出来」，不是「远端没有」；界面据此说一句「N 个分片没能确认」。
    if (state === 'unknown') blobsProbeUnknown += 1
    const payload = encrypted ? encryptBackup(data).blob : data
    await uploadRemoteBuffer(creds, payload, rel)
    bytesUploaded += payload.length
    blobsUploaded += 1
    return rel
  }

  // 3. DB blob（内容几乎每次都变，一般会新传）
  const dbBlob = await uploadBlob(dbSha, 'db', dbBuf)

  // 4. 附件 blob（相同 sha256 直接命中远端/本次已传的 blob，去重；顺序与索引保持一致）
  const indexAtts = await mapLimit(atts, 4, handleFile)
  // 4.5 图片 blob（与附件共用内容寻址池，相同内容只传一次）
  const indexImages = await mapLimit(imageFiles, 4, handleFile)

  // 5. 组装并上传增量索引
  const index: IncrementalIndex = {
    kind: 'pocketai-incremental',
    version: 1,
    createdAt: new Date().toISOString(),
    encrypted,
    dbEncrypted: masterKeyManager.isDbEncrypted(),
    db: { blob: dbBlob, sha256: dbSha, size: dbBuf.length },
    attachments: indexAtts,
    images: indexImages
  }
  const indexJson = Buffer.from(JSON.stringify(index), 'utf8')
  const ts = new Date().toISOString().replace(/[:.]/g, '')
  const indexName = `pocketai-inc-${ts}.json${encrypted ? '.enc' : ''}`
  const indexPayload = encrypted ? encryptBackup(indexJson).blob : indexJson
  await uploadBuffer(creds, indexPayload, indexName)
  bytesUploaded += indexPayload.length

  log.info(
    `WebDAV 增量备份: ${indexName}（附件 ${atts.length}，图片 ${imageFiles.length}，新传 ${blobsUploaded} blob，跳过 ${blobsSkipped}，探测未确认 ${blobsProbeUnknown}，共 ${bytesUploaded} bytes）`
  )
  return {
    filename: indexName,
    bytesUploaded,
    blobsUploaded,
    blobsSkipped,
    blobsProbeUnknown,
    attachmentsTotal: atts.length,
    encrypted
  }
}

/** 从 WebDAV 增量索引恢复（DB 全量替换；附件按 sha256 缺失才下载） */
export async function restoreIncrementalFromWebDAV(
  cfg: WebDAVConfig,
  indexFilename: string,
  opts: { backupPassword?: string } = {}
): Promise<RestoreResult> {
  webdavConfigSchema.parse(cfg)
  backupFilenameSchema.parse(indexFilename)
  const creds = toCreds(cfg)
  const prevDbKey = masterKeyManager.getDbKey()
  const restoreSessionKey = () => {
    if (prevDbKey) masterKeyManager.setRawKey(prevDbKey)
    else masterKeyManager.setKey('')
  }
  const decryptOpts = opts.backupPassword ? { password: opts.backupPassword } : undefined

  // 1. 下载并解密索引
  const indexRaw = await downloadFile(creds, indexFilename)
  let indexBuf = indexRaw
  if (isEncryptedBlob(indexRaw, indexFilename)) {
    const salt = indexRaw.subarray(ENC_PREFIX.length + 12, ENC_PREFIX.length + 12 + 16)
    try {
      indexBuf = decryptBackup(indexRaw, salt, decryptOpts)
    } catch (e) {
      if (e instanceof BackupDecryptError) {
        if (opts.backupPassword) {
          return { ok: false, code: e.code === 'badPassword' ? 'badPassword' : 'legacyNoCross', error: e.message }
        }
        if (e.code === 'unavailable') return { ok: false, error: e.message }
      }
      return { ok: false, code: 'needBackupPassword', error: '增量索引解密失败：加密密钥与当前主密码不匹配，请输入备份密码' }
    }
  }
  let index: IncrementalIndex
  try {
    index = JSON.parse(indexBuf.toString('utf8'))
  } catch {
    return { ok: false, error: '增量索引解析失败：文件可能已损坏' }
  }
  if (index.kind !== 'pocketai-incremental' || !index.db?.blob) {
    return { ok: false, error: '不是有效的增量备份索引' }
  }

  /** 下载 blob → 必要时解密 → 校验 sha256 */
  const fetchBlobVerified = async (
    blobRel: string,
    expectedSha: string
  ): Promise<{ ok: boolean; data?: Buffer; error?: string; code?: RestoreResult['code'] }> => {
    const blobRaw = await downloadRemoteFile(creds, blobRel)
    let data = blobRaw
    if (index.encrypted || isEncryptedBlob(blobRaw, blobRel)) {
      try {
        data = decryptBackup(
          blobRaw,
          blobRaw.subarray(ENC_PREFIX.length + 12, ENC_PREFIX.length + 12 + 16),
          decryptOpts
        )
      } catch (e) {
        if (e instanceof BackupDecryptError && opts.backupPassword) {
          return { ok: false, code: e.code === 'badPassword' ? 'badPassword' : 'legacyNoCross', error: e.message }
        }
        if (e instanceof BackupDecryptError && e.code === 'needPassword') {
          return { ok: false, code: 'needBackupPassword', error: `blob 解密密钥不匹配：${blobRel}` }
        }
        return { ok: false, error: `blob 解密失败：${blobRel}` }
      }
    }
    if (sha256Hex(data) !== expectedSha) {
      return { ok: false, error: `blob 校验失败（sha256 不匹配）：${blobRel}` }
    }
    return { ok: true, data }
  }

  // 2. DB blob（必须下载）
  const dbRes = await fetchBlobVerified(index.db.blob, index.db.sha256)
  if (!dbRes.ok || !dbRes.data) return { ok: false, code: dbRes.code, error: dbRes.error }

  // 异机恢复：外层解密通过即密码正确，用同一密码 + 包内 masterSalt 派生备份库 DB key
  if (opts.backupPassword && isEncryptedBlob(indexRaw, indexFilename)) {
    try {
      masterKeyManager.setRawKey(deriveBackupDbKey(indexRaw, opts.backupPassword))
    } catch (e) {
      restoreSessionKey()
      if (e instanceof BackupDecryptError) {
        return { ok: false, code: 'legacyNoCross', error: e.message }
      }
      return { ok: false, error: '备份密码派生失败' }
    }
  }

  // §323：从这里起内存主密钥可能已被上面的异机支路换成备份库那份（setRawKey），而库还没换——
  // 这一段里任何一处抛出（下载抖动、写盘被锁）都必须按「库换没换」收尾，否则应用会带着
  // 与磁盘不一致的密钥继续服务。全量那份 restoreBackupBlob 的 catch 写的正是这套，增量这份漏了。
  // 旧库保护副本路径先声明在外层：替换在 try 内做，副本清理在 try 外的成功出口做（体检-2026-12）。
  let incrementalBak = DB_PATH + '.pre-restore.bak'
  let dbReplaced = false
  // 附件先按备份覆盖、DB 后换：任何一步在换库前失败都要把原附件还回去，
  // 否则就是「附件已是备份、DB 还是原库」的半截状态。快照只记将被改写的目标。
  const attachmentBackups: Array<{ path: string; original: Buffer | null }> = []
  const restoreAttachmentSnapshots = () => {
    for (let i = attachmentBackups.length - 1; i >= 0; i--) {
      const entry = attachmentBackups[i]
      if (!entry) continue
      const { path, original } = entry
      try {
        if (original === null) rmSync(path, { force: true })
        else writeFileSync(path, original)
      } catch { /* 单份回滚失败不顶掉原始错误，留给日志/用户 */ }
    }
    attachmentBackups.length = 0
  }
  // 破坏前预检必须早于附件写盘：否则密钥不可用时早退，本地附件已被覆盖而 DB 原样不动。
  if (index.dbEncrypted && !masterKeyManager.getDbKey()) {
    restoreSessionKey()
    return { ok: false, error: '该增量备份来自加密库，但当前会话未解锁主密码，请先解锁后再恢复' }
  }
  try {
    // 3. 附件：本地已有同 sha256 文件则跳过，否则下载
    mkdirSync(ATTACHMENTS_DIR, { recursive: true })
    for (const a of index.attachments) {
      // 防路径穿越：索引中的附件名只能是裸文件名
      if (a.name.includes('/') || a.name.includes('\\') || a.name.includes('..')) {
        if (!dbReplaced) restoreAttachmentSnapshots()
        restoreSessionKey()
        return { ok: false, error: `非法的附件名：${a.name}` }
      }
      const local = join(ATTACHMENTS_DIR, a.name)
      let original: Buffer | null = null
      if (existsSync(local)) {
        try {
          const cur = readFileSync(local)
          if (sha256Hex(cur) === a.sha256) continue
          original = cur
        } catch {
          /* 读取失败则按「原本没有」处理，回滚时删掉这份可能已写坏的附件 */
        }
      }
      const res = await fetchBlobVerified(a.blob, a.sha256)
      if (!res.ok || !res.data) {
        if (!dbReplaced) restoreAttachmentSnapshots()
        restoreSessionKey()
        return { ok: false, code: res.code, error: res.error }
      }
      attachmentBackups.push({ path: local, original })
      writeFileSync(local, res.data)
    }

    // 3.5 图片：保留 yyyy-MM 与 .thumbs 子目录层级；旧索引无 images 字段则跳过
    const indexImages = index.images ?? []
    const imagesDir = imagesDirPath()
    if (indexImages.length > 0 && !imagesDir) {
      if (!dbReplaced) restoreAttachmentSnapshots()
      restoreSessionKey()
      return { ok: false, error: '图片目录不可用，无法恢复备份中的图片' }
    }
    for (const img of indexImages) {
      if (!isSafeImageRelName(img.name)) {
        if (!dbReplaced) restoreAttachmentSnapshots()
        restoreSessionKey()
        return { ok: false, error: `非法的图片路径：${img.name}` }
      }
      const local = join(imagesDir, ...img.name.split('/'))
      let original: Buffer | null = null
      if (existsSync(local)) {
        try {
          const cur = readFileSync(local)
          if (sha256Hex(cur) === img.sha256) continue
          original = cur
        } catch {
          /* 同附件：读取失败按「原本没有」处理 */
        }
      }
      const res = await fetchBlobVerified(img.blob, img.sha256)
      if (!res.ok || !res.data) {
        if (!dbReplaced) restoreAttachmentSnapshots()
        restoreSessionKey()
        return { ok: false, code: res.code, error: res.error }
      }
      attachmentBackups.push({ path: local, original })
      mkdirSync(dirname(local), { recursive: true })
      writeFileSync(local, res.data)
    }

    // 4. 关闭 DB → 替换 → 以正确密钥重开 + 迁移（与全量恢复一致）
    dbService.close()
    removeStaleSidecars(DB_PATH)
    incrementalBak = preserveOldDbForRestore()
    writeFileSync(DB_PATH, dbRes.data)
    dbReplaced = true
    // 与全量恢复 restoreBackupBlob 同口径：DB 整体替换后 app_config 表已换成备份那份，
    // 进程级读缓存必须失效，否则 has_master_password / webdav_config / 预算 / workspace_dir
    // 仍读到旧库值，直到重启（曾只在全量路径调用，增量漏掉）。
    clearAppConfigCache()
    clearTokenCalibrationCache()
  } catch (e) {
    // 换库前失败：原附件 + 原会话密钥 + 原库都要还原；换库后失败：保留与磁盘一致的备份库密钥。
    if (!dbReplaced) {
      restoreAttachmentSnapshots()
      restoreSessionKey()
    }
    try {
      const k = masterKeyManager.getDbKey()
      if (!k) dbService.open()
      else dbService.open(k)
    } catch { /* 原库本身也无法打开，交给用户重启 */ }
    log.error(`增量恢复中途失败: ${errMsg(e)}`)
    return { ok: false, error: `增量恢复失败：${errMsg(e)}` }
  }
  const dbKey = masterKeyManager.getDbKey()
  try {
    if (index.dbEncrypted && dbKey) {
      dbService.open(dbKey)
    } else {
      dbService.open()
    }
    dbService.runMigrations()
  } catch (e) {
    // 替换后用备份库密钥打不开：磁盘已是备份库，不能恢复原会话密钥，交给用户重启
    log.error(`增量恢复后重开 DB 失败: ${errMsg(e)}`)
    return { ok: false, error: '备份库已还原但无法打开，请重启应用并使用备份密码解锁' }
  }

  log.info(`增量恢复完成: ${indexFilename} (异机密码=${!!opts.backupPassword})`)
  dropRestoreBackupCopy(incrementalBak)
  return opts.backupPassword ? { ok: true, passwordChanged: true } : { ok: true }
}

export async function listWebDAVBackups(cfg: WebDAVConfig): Promise<BackupFile[]> {
  return listFiles(toCreds(cfg))
}

export async function testWebDAV(cfg: WebDAVConfig): Promise<{ ok: boolean; message?: string }> {
  webdavConfigSchema.parse(cfg)
  return testConnection(toCreds(cfg))
}

export async function deleteWebDAVBackup(cfg: WebDAVConfig, filename: string): Promise<void> {
  webdavConfigSchema.parse(cfg)
  backupFilenameSchema.parse(filename)
  await deleteFile(toCreds(cfg), filename)
}

// ─── 恢复安全校验（防 Zip Slip / symlink 攻击） ───────────────────

/**
 * 校验 zip 条目名是否安全：只允许不含 ".." 分段的相对路径。
 * WebDAV 上的备份包可被服务器/中间人篡改，恶意条目 "../app.db" 之类
 * 会在解压时写到临时目录之外（覆盖任意文件），必须先校验再解压。
 */
export function isSafeZipEntryName(rawName: string): boolean {
  const name = String(rawName ?? '').replace(/\\/g, '/') // zip 规范用 /，容忍 Windows 制包的 \
  if (!name) return false
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) return false // 绝对路径 / 盘符
  return !name.split('/').includes('..')
}

/** 与 tools/archive-process.ts 同档：单条目 200MB、整包 500MB、最多 1 万条目 */
const BACKUP_ZIP_MAX_ENTRY_BYTES = 200 * 1024 * 1024
const BACKUP_ZIP_MAX_TOTAL_BYTES = 500 * 1024 * 1024
const BACKUP_ZIP_MAX_ENTRIES = 10_000

interface BackupZipEntryLike {
  path: string
  type?: string
  uncompressedSize?: number
}

/** C1：解压前既查路径，也查中央目录声明的解压体积；压缩炸弹不能先落盘再发现 */
export function assertBackupZipEntriesSafe(entries: readonly BackupZipEntryLike[]): void {
  if (entries.length > BACKUP_ZIP_MAX_ENTRIES) {
    throw new Error(`备份包条目过多，已中止：${entries.length}（上限 ${BACKUP_ZIP_MAX_ENTRIES}）`)
  }
  let total = 0
  for (const entry of entries) {
    if (!isSafeZipEntryName(entry.path)) {
      throw new Error(`备份包含非法条目路径，已中止：${entry.path}`)
    }
    if (entry.type && entry.type !== 'File' && entry.type !== 'Directory') {
      throw new Error(`备份包含不支持的条目类型，已中止：${entry.type}（${entry.path}）`)
    }
    if (entry.type === 'Directory') continue
    const declared = Number(entry.uncompressedSize ?? 0)
    if (!Number.isFinite(declared) || declared < 0) {
      throw new Error(`备份条目大小不可读，已中止：${entry.path}`)
    }
    if (declared > BACKUP_ZIP_MAX_ENTRY_BYTES) {
      throw new Error(`备份包含超大条目，已中止：${entry.path}（${declared} 字节，上限 ${BACKUP_ZIP_MAX_ENTRY_BYTES}）`)
    }
    total += declared
    if (total > BACKUP_ZIP_MAX_TOTAL_BYTES) {
      throw new Error(`备份解压总量超过上限，已中止：${total} 字节（上限 ${BACKUP_ZIP_MAX_TOTAL_BYTES}）`)
    }
  }
}

/** 递归检查目录中是否存在符号链接（真实链接会使后续复制跟着链接读出任意文件） */
export function containsSymlink(dir: string): boolean {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) return true
    if (entry.isDirectory() && containsSymlink(join(dir, entry.name))) return true
  }
  return false
}

/** 删除旧 DB 的 WAL/SHM 副作用文件：替换主库文件后，陈旧 -wal 可能被 SQLite
 *  按 salt 校验失败而忽略，但跨平台/异常关闭场景下应主动清除，避免脏页重放 */
function removeStaleSidecars(dbPath: string): void {
  for (const suffix of ['-wal', '-shm']) {
    try { if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix) } catch { /* ignore */ }
  }
}

/** 恢复前留旧库保护副本（app.db.pre-restore.bak）。
 *  整库替换是恢复链唯一没有前置保护的写：copyFileSync/writeFileSync 原地覆盖唯一库文件，
 *  复制中途断电/强杀会留下截断损坏的 app.db 且无路可回。留档失败不阻断恢复（原库多半已不可读），但要留痕。 */
function preserveOldDbForRestore(): string {
  const bak = DB_PATH + '.pre-restore.bak'
  if (existsSync(DB_PATH)) {
    try {
      copyFileSync(DB_PATH, bak)
    } catch (e) {
      log.warn(`恢复前旧库留档失败（继续恢复，旧库无保护副本）: ${errMsg(e)}`)
    }
  }
  return bak
}

/** 恢复全程走完（重开+迁移成功）⇒ 保护副本使命结束；中途失败路径留着，交给用户/恢复工具兜底。 */
function dropRestoreBackupCopy(bak: string): void {
  // 从没留过档（原库不存在/替换前已失败）就不必跑清理——也避免空跑给 §323 的 rmCalls 计数添噪
  if (!existsSync(bak)) return
  try {
    rmSync(bak, { force: true })
  } catch (e) {
    log.warn(`旧库保护副本清理失败（残留在 ${bak}）: ${errMsg(e)}`)
  }
}

export interface RestoreResult {
  ok: boolean
  error?: string
  /** needBackupPassword: 当前主密码解不开，需用户输入备份密码；badPassword: 密码错误可重试；legacyNoCross: v1 旧包不支持异机 */
  code?: 'needBackupPassword' | 'badPassword' | 'legacyNoCross'
  /** 使用备份密码异机恢复成功：主密码已变为备份时密码，UI 应提示重启 */
  passwordChanged?: boolean
}

/**
 * 整库替换后，旧库里有哪些会话在新库里已经不存在。
 * 查询失败返回 `null`（不是空数组）：空的会话清单与"库没打开"必须分开，
 * 后者不能拿来当"全部删掉"的依据——宁可少删目录，也不在没有 DB 的情况下误删盘。
 * 冷数据不打包进备份，所以**不能整目录清空**——同机恢复时会话 id 不变，卸载文件仍然有效；
 * 只清「这次恢复后确实没有对应会话行」的目录。
 */
function conversationIdsSafe(): string[] | null {
  try {
    const rows = dbService.getHandle().prepare('SELECT id FROM conversations').all() as { id: string }[]
    return rows.map((r) => r.id)
  } catch {
    return null
  }
}

/**
 * 恢复核心：对已下载/读出的备份包字节执行解密 → 安全校验 → 解压 → 替换 DB/附件 → 重开。
 * WebDAV 与本地文件恢复共用，保证两条路径安全行为一致（Zip Slip/符号链接/密钥回滚）。
 */
export async function restoreBackupBlob(
  blob: Buffer,
  encrypted: boolean,
  opts: { backupPassword?: string; displayName?: string } = {}
): Promise<RestoreResult> {
  // 异机恢复会把内存主密钥切换为备份库密钥；失败/取消时必须恢复原会话密钥
  const prevDbKey = masterKeyManager.getDbKey()
  const restoreSessionKey = () => {
    if (prevDbKey) masterKeyManager.setRawKey(prevDbKey)
    else masterKeyManager.setKey('') // 回到 none 模式固定字段密钥
  }
  // 1. 解密（加密包）
  let zip: Buffer
  if (encrypted) {
    const backupSalt = blob.subarray(ENC_PREFIX.length + 12, ENC_PREFIX.length + 12 + 16)
    if (opts.backupPassword) {
      // 异机路径：密码 → 派生备份库 DB key → 解密；成功后切换会话密钥以打开还原库
      try {
        zip = decryptBackup(blob, backupSalt, { password: opts.backupPassword })
        masterKeyManager.setRawKey(deriveBackupDbKey(blob, opts.backupPassword))
      } catch (e) {
        if (e instanceof BackupDecryptError) {
          return { ok: false, code: e.code === 'badPassword' ? 'badPassword' : 'legacyNoCross', error: e.message }
        }
        return { ok: false, error: '解密失败：备份包可能已损坏' }
      }
    } else {
      // 同机路径：先用当前会话密钥尝试；GCM 失败说明备份来自其他密码 → 请用户输入备份密码
      try {
        zip = decryptBackup(blob, backupSalt)
      } catch (e) {
        if (e instanceof BackupDecryptError && e.code === 'unavailable') {
          return { ok: false, error: e.message }
        }
        return { ok: false, code: 'needBackupPassword', error: '备份加密密钥与当前主密码不匹配，请输入制作该备份时使用的主密码' }
      }
    }
  } else {
    zip = blob
  }

  // 3. 解压前先读中央目录校验所有条目（路径 + 解压体积 + 条目数）：
  //    unzipper.Extract 直接落盘，含 "../" 的恶意条目会写到 tmp 之外，
  //    小体积大声明的压缩炸弹会撑爆 tmp 所在磁盘；两者都必须先校验再解压
  const archive = await unzipper.Open.buffer(zip).catch(() => null)
  if (!archive) {
    restoreSessionKey()
    return { ok: false, error: '备份包损坏：无法读取 ZIP 目录' }
  }
  try {
    assertBackupZipEntriesSafe(archive.files)
  } catch (e) {
    restoreSessionKey()
    return { ok: false, error: errMsg(e) }
  }

  // 4. 解压到临时目录；解压及之后的全部处理包在 try/finally 中：
  //    tmp 目录里是备份包解出的明文 app.db（加密备份也已在第 2 步解密），
  //    任何路径退出（含解压失败、符号链接拒绝、manifest 损坏、恢复异常）都必须清除
  // M6：随机独占目录 + 0700 权限，解压前目录不可能被他人预置符号链接
  const tmp = mkdtempSync(join(tmpdir(), 'pocketai-restore-'))
  let result: RestoreResult = { ok: true }
  let dbReplaced = false
  const usedBackupPassword = !!opts.backupPassword && encrypted
  try {
    await new Promise<void>((resolve, reject) => {
      const { Readable } = require('node:stream')
      Readable.from(zip)
        .pipe(unzipper.Extract({ path: tmp }))
        .on('close', resolve)
        .on('error', reject)
    })

    // 符号链接检查：真实链接会让后续复制（跟随链接）读出宿主任意文件
    if (containsSymlink(tmp)) {
      restoreSessionKey()
      result = { ok: false, error: '备份包含符号链接条目，已中止恢复' }
      return result
    }

    // 6. 验证 manifest
    const manifestPath = join(tmp, 'manifest.json')
    if (!existsSync(manifestPath)) {
      restoreSessionKey()
      result = { ok: false, error: '备份包损坏：缺少 manifest.json' }
      return result
    }
    let manifest: BackupManifest
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest
    } catch {
      restoreSessionKey()
      result = { ok: false, error: '备份包损坏：manifest.json 解析失败' }
      return result
    }

    // 6.5 破坏前预检：备份内 DB 加密但当前会话没有主密码密钥时无法重开，
    //     必须在关库/替换文件之前拒绝，否则会把应用留在「库已换但打不开」的砖状态
    if (manifest.dbEncrypted && !masterKeyManager.getDbKey()) {
      restoreSessionKey()
      result = { ok: false, error: '该备份来自加密库，但当前会话未解锁主密码，请先解锁后再恢复' }
      return result
    }

    // 缺 app.db 的 zip（截断/伪造但 manifest 合法）不能当恢复成功，且必须在 close() 之前拦掉：
    // 早退若放在 close() 之后，try 里的 return 不会进 catch，库会停在「已关、WAL/SHM 已删、
    // 文件却没替换」的坏状态，后续 IPC 全撞 Database not opened。merge-service 的全量提取
    // 早有同样断言（'备份包缺少 app.db'），这条路径必须对齐。
    const dbInBackup = join(tmp, 'app.db')
    if (!existsSync(dbInBackup)) {
      // 异机路径可能已在第 1 步切换会话密钥；这里早退必须还原，否则继续操作会用错密钥。
      restoreSessionKey()
      return { ok: false, error: '备份包缺少 app.db，无法恢复' }
    }

    // 7. 关闭当前 DB
    //    先记下旧库的会话 id：整库替换后才知道哪些会话连行带冷数据一起没了。
    const beforeConversationIds = conversationIdsSafe() ?? []
    dbService.close()

    // 8. 删陈旧 WAL/SHM → 替换 DB 文件
    removeStaleSidecars(DB_PATH)
    const fullRestoreBak = preserveOldDbForRestore()
    copyFileSync(dbInBackup, DB_PATH)
    dbReplaced = true
    // DB 文件已被备份内容整体替换（含 app_config 表）：内存读缓存失效，
    // 后续 appConfigRepo.get 重新查库，避免读到替换前的 stale 配置
    clearAppConfigCache()
    clearTokenCalibrationCache()

    // 9. 替换 attachments（如果备份里有）
    const attDir = join(tmp, 'attachments')
    if (existsSync(attDir)) {
      mkdirSync(ATTACHMENTS_DIR, { recursive: true })
      for (const f of readdirSync(attDir)) {
        const src = join(attDir, f)
        if (statSync(src).isFile()) copyFileSync(src, join(ATTACHMENTS_DIR, f))
      }
    }

    // 9.5 替换 images（备份含图片目录时整目录对齐，避免旧图残留；旧备份无此目录则保留本地图片）
    const imagesInBackup = join(tmp, 'images')
    const localImagesDir = imagesDirPath()
    if (localImagesDir && existsSync(imagesInBackup)) {
      rmSync(localImagesDir, { recursive: true, force: true })
      copyDirRecursive(imagesInBackup, localImagesDir)
    }

    // 10. 重新打开 DB（预检保证此处的密钥状态与备份库一致）
    const dbKey2 = masterKeyManager.getDbKey()
    if (manifest.dbEncrypted && dbKey2) {
      dbService.open(dbKey2)
    } else {
      dbService.open()
    }
    dbService.runMigrations()

    // 10.5 恢复后级联：旧库里被这次整库替换抹掉的会话，其卸载目录一起删（含子会话不必再展开——
    //      子会话行同样消失，diff 会一起给出）。删盘以 DB 的既有事实为准，且只在库已成功重开之后。
    if (dbReplaced) {
      const afterIds = conversationIdsSafe()
      // null = 新库清单拿不到（例如加密库未解锁）：不删盘，交给淘汰上限兜底
      if (afterIds) {
        const removedIds = removedConversationIds(beforeConversationIds, afterIds)
        if (removedIds.length > 0) purgeConversationColdData(removedIds)
      }
    }

    log.info(`恢复完成: ${opts.displayName ?? '备份包'} (DB加密=${manifest.dbEncrypted}, 异机密码=${usedBackupPassword})`)
    dropRestoreBackupCopy(fullRestoreBak)
    result = usedBackupPassword ? { ok: true, passwordChanged: true } : { ok: true }
    return result
  } catch (e) {
    // 恢复中途失败：
    // - DB 替换前失败（解压/manifest/预检）：磁盘仍是原库，恢复原会话密钥并重开
    // - DB 替换后失败：保留备份库密钥（与磁盘库一致），交给用户重启处理
    try {
      if (!dbReplaced) {
        restoreSessionKey()
        const k = masterKeyManager.getDbKey()
        if (!k) dbService.open()
        else dbService.open(k)
      } else {
        const k = masterKeyManager.getDbKey()
        if (k) dbService.open(k)
      }
    } catch { /* 原库本身也无法打开，交给用户重启 */ }
    result = { ok: false, error: `恢复失败：${errMsg(e)}` }
    return result
  } finally {
    // §323：清理失败不许顶掉上面已经备好的 return——库换没换、迁移跑没跑，在那两步里就定了；
    // 但也不能咽掉：残留的正是这份 DB 副本（与 createZipBuffer 那份 :269-276 同口径）
    try {
      rmSync(tmp, { recursive: true, force: true })
    } catch (e) {
      log.warn(`恢复临时目录清理失败（残留 DB 副本）: ${tmp}:`, errMsg(e))
    }
  }
}

/** 从 WebDAV 备份恢复（全量 zip；增量索引走 restoreIncrementalFromWebDAV） */
export async function restoreFromWebDAV(
  cfg: WebDAVConfig,
  filename: string,
  opts: { backupPassword?: string } = {}
): Promise<RestoreResult> {
  webdavConfigSchema.parse(cfg)
  backupFilenameSchema.parse(filename)
  const blob = await downloadFile(toCreds(cfg), filename)
  return restoreBackupBlob(blob, filename.endsWith('.enc.zip'), {
    backupPassword: opts.backupPassword,
    displayName: filename
  })
}

/**
 * 从本地备份文件恢复（U 盘换机场景）：读取 .zip/.enc.zip 后走统一恢复核心。
 * 加密判定同时看扩展名与信封魔数，防止改后缀绕过解密路径。
 */
export async function restoreFromLocalFile(
  filePath: string,
  opts: { backupPassword?: string } = {}
): Promise<RestoreResult> {
  z.string().min(1).parse(filePath)
  const blob = readFileSync(filePath)
  const head = blob.subarray(0, 5).toString('latin1')
  const encrypted = filePath.endsWith('.enc.zip') || head === ENC_PREFIX_V1 || head === ENC_PREFIX_V2
  const displayName = filePath.split(/[\\/]/).pop() || filePath
  return restoreBackupBlob(blob, encrypted, { backupPassword: opts.backupPassword, displayName })
}

// ─── WebDAV 配置存取 ─────────────────────────────────────────────

const CFG_KEY = 'webdav_config'

/**
 * 出 IPC 的掩码视图（SEC-35）：备份口令明文只在主进程用于 WebDAV 鉴权，
 * 渲染层拿到的是 `••••`+末 4 位；它回传占位值即表示「未改动」，由 restoreWebDAVPassword 还原。
 *
 * §381：另带一颗 `passwordUndecryptable`——口令栏「有密文却解不开」时，`loadWebDAVConfig`
 * 会把原始密文原样带回（非空＝看起来一切正常），这一档绝不是「没配过」，也不许只在日志里留痕：
 * 设置页这一格正是用户能重填的唯一出口。flag 由 `readWebDAVConfig` 在覆盖之前算好，这里只是搬出去。
 */
export function maskWebDAVConfig(read: WebDAVConfigRead): MaskedWebDAVConfig | null {
  const cfg = read.cfg
  if (!cfg) return null
  return { ...cfg, passwordCipher: maskSecret(cfg.passwordCipher), passwordUndecryptable: read.passwordUndecryptable }
}

/**
 * 入 IPC 的口令回填：掩码占位 → 本机已存的那一份。
 * 是占位却没有已存口令时返回 null——照原样落盘存下的就是 '••••' 这串占位符，
 * 之后每次鉴权都失败且 UI 看不出原因（同 SEC-30 的「掩码写成真实值」陷阱）。
 *
 * §384：带回的不只是配置，还有「这一份到底是明文还是库里那份密文原文」。
 * 解不开那一档（§381）`readWebDAVConfig` 交回的是**原始密文**，调用方若不知情把它直接交给 save，
 * 就会被当明文再包一层信封。这件事只有读侧知道，所以由读侧说清楚，不让写侧猜形状。
 */
export interface RestoredWebDAVPassword {
  cfg: WebDAVConfig
  /** true ⇒ `cfg.passwordCipher` 就是库里那份密文原文（解不开那一档），写回时必须原样保留、绝不二次加密 */
  passwordIsStoredCipher: boolean
}

export function restoreWebDAVPassword(cfg: WebDAVConfig): RestoredWebDAVPassword | null {
  if (!isMaskedSecret(cfg.passwordCipher)) return { cfg, passwordIsStoredCipher: false }
  const read = readWebDAVConfig()
  const stored = read.cfg?.passwordCipher
  if (!stored) return null
  return { cfg: { ...cfg, passwordCipher: stored }, passwordIsStoredCipher: read.passwordUndecryptable }
}

/** save 的第二参＝调用方对「传进来的这一串是什么」的声明（§384：幂等防护不再靠猜形状） */
export interface SaveWebDAVOptions {
  passwordAlreadyCipher?: boolean
}

export function saveWebDAVConfig(raw: WebDAVConfig, opts: SaveWebDAVOptions = {}): void {
  webdavConfigSchema.parse(raw)
  // 幂等防护：只有调用方声明「这一串就是库里那份密文原文」且它确实是一枚信封时才原样保留。
  // 改前只看 isCipherText 的形状 ⇒ 一条恰好像密文的明文会被原样落盘（读侧从此叫它「解不开」），
  // 而 save 的五个调用方里只有掩码回填那一路可能真传密文，其余四处传的都是明文。
  // 反过来也不能一律重包：二次加密后 load 只解一层会得到密文字符串，WebDAV 鉴权永久失败。
  const passwordCipher =
    opts.passwordAlreadyCipher === true && isCipherText(raw.passwordCipher)
      ? raw.passwordCipher
      : encryptApiKeys([raw.passwordCipher])
  const config: WebDAVConfig = { ...raw, passwordCipher }
  appConfigRepo.set(CFG_KEY, JSON.stringify(config))
}

/**
 * §381：配置文件这一读的三种到货，一起带出、不塌成同一档。
 *
 * 「解不开」的判据必须排在把密文覆盖成明文**之前**、对原始那一列做：
 * 覆盖之后再判＝把一条恰好以 `v1:` 开头的可用口令再当密文试一次，误报成"解不开"（本枚自查撞出的假阳）。
 */
export interface WebDAVConfigRead {
  /** null＝没配过，**或**那一行读不出来（§386：两种事实由 `configUnreadable` 分开说，不许共用一句） */
  cfg: WebDAVConfig | null
  /** 有密文、当前字段密钥却解不开＝「配过，但那一份口令用不了」；与上面的 null 不是同一档 */
  passwordUndecryptable: boolean
  /**
   * §386：那一行**存在**却解析不出来（整库恢复把 app_config 整表换成备份里那一份＝唯一入口，
   * 见 `restoreWebDAVBackup` 里那句 `clearAppConfigCache` 注释）。改前它塌成 `cfg: null`＝「没配过」：
   * 设置页摆一张空表单（「保存」正好把那份坏行覆盖掉）、六发动作回「未配置 WebDAV」、
   * 远程清单回 `[]`（＝「没有备份」）、两个调度器静默跳过。
   * 坏行与没配过的处置方式不同（重填并保存 vs 从头配置），所以这一档必须自己说话。
   */
  configUnreadable: boolean
}

export function readWebDAVConfig(): WebDAVConfigRead {
  const raw = appConfigRepo.get(CFG_KEY)
  if (!raw) return { cfg: null, passwordUndecryptable: false, configUnreadable: false }
  try {
    const cfg = JSON.parse(raw) as WebDAVConfig
    const column = cfg.passwordCipher
    const passwordUndecryptable = typeof column === 'string' && hasUndecryptableCipher(column)
    // 解密 password（解不开时保持原样＝调用方拿到的仍是密文，那颗 flag 会说清这是哪一种）
    const pwdArr = decryptApiKeys(column)
    if (pwdArr.length > 0) cfg.passwordCipher = pwdArr[0]!
    return { cfg, passwordUndecryptable, configUnreadable: false }
  } catch {
    // 有行、读不出来＝第三档，绝不与「没配过」共用一个出口
    return { cfg: null, passwordUndecryptable: false, configUnreadable: true }
  }
}

export function loadWebDAVConfig(): WebDAVConfig | null {
  return readWebDAVConfig().cfg
}

/**
 * 第三档那一句（出 IPC 给六发动作与那一读）。**故意不做成 `CODE:说明` 回码**：
 * 备份这一面的报错整面是主进程中文串（§382 同一口径），而渲染层 158 个显示点里有 154 个直接贴
 * `error`——塞一颗新码只会让那几处从中文退化成裸码（§206 那条教训）。
 * （原先数据健康另有一格走四语的 `dh.backupCfgBroken`；那一格已随「设置页备份状态三行」下线，
 *  这一句就是屏上唯一的说法。）
 */
export const WEBDAV_CONFIG_UNREADABLE_MSG =
  'WebDAV 配置那一行读不出来（多半是被旧备份整表覆盖过），请到设置 → 数据与安全 重新填写并保存'

/**
 * §386：动作那几发（全量／增量／清单／恢复／合并扫描／合并执行／删除）的统一取法。
 * 「那一行读不出来」与「没配过」回两条不同的话——前者要的是"去重填"，后者要的是"去配置"；
 * 合成一句「未配置 WebDAV」会把用户支去填一份新配置，而那份坏行就此被覆盖掉。
 */
export function loadWebDAVConfigOrError(): { cfg: WebDAVConfig } | { error: string } {
  const read = readWebDAVConfig()
  if (read.cfg) return { cfg: read.cfg }
  return { error: read.configUnreadable ? WEBDAV_CONFIG_UNREADABLE_MSG : '未配置 WebDAV' }
}

/**
 * 轮换（换字段密钥）那几发共用的出口：**旧钥还在手上时**先读一次，换钥后把那份明文重新落回。
 *
 * §385 现查：这件事此前有四份逐字副本（改密／启用／禁用／恢复码），而第五发——boot 里
 * 「首次设置主密码」（`index.ts` 的 `setPassword` 那支，只搬字段凭据快照）**整行没搬**，
 * 于是那一次的换钥把备份口令留在旧固定密钥下＝从此真解不开。收成这一对，五处同源。
 */
export interface WebDAVRekeyTicket {
  /** 旧钥下解得开的那一份（`passwordCipher` 已是明文）；null＝没配过／那一读抛了／解不开 */
  cfg: WebDAVConfig | null
  /** 有密文却解不开＝本次不进回写（当明文回写＝在新密钥下判死，§381），调用方要如实上报 */
  undecryptable: boolean
}

export function captureWebDAVForRekey(): WebDAVRekeyTicket {
  try {
    const read = readWebDAVConfig()
    if (read.passwordUndecryptable) return { cfg: null, undecryptable: true }
    return { cfg: read.cfg, undecryptable: false }
  } catch {
    // 那一读本身抛了（库已关闭等）：与「没配过」同样跳过，不连累轮换（§381 起的既有口径）
    return { cfg: null, undecryptable: false }
  }
}

/** 换钥**之后**调用：用当前（新）字段密钥把那份明文重新包一层落盘。返回是否真的重写了。 */
export function restoreWebDAVAfterRekey(ticket: WebDAVRekeyTicket): boolean {
  if (!ticket.cfg) return false
  try {
    // 不带 `passwordAlreadyCipher`＝声明"这是明文"，§384 的写侧会在新密钥下重包
    saveWebDAVConfig(ticket.cfg)
    return true
  } catch (e) {
    log.warn('WebDAV 凭据重加密失败:', errMsg(e))
    return false
  }
}

export function clearWebDAVConfig(): void {
  appConfigRepo.delete(CFG_KEY)
}
