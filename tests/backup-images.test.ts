// 备份纳入 images/ 目录：全量 zip、manifest、恢复对齐与增量索引/恢复
//
// 策略：真跑 backup-service（真打包/真解压/真 sha256），只把 SQLite、主密钥、
// WebDAV 网络层与便携目录换成临时目录桩；images 目录与 attachments 同级，
// 由 ATTACHMENTS_DIR 推导，与生产口径一致。
// @vitest-environment node
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import {
  mkdirSync, rmSync, writeFileSync, readFileSync, existsSync
} from 'node:fs'
import { join } from 'node:path'
import unzipper from 'unzipper'

const H = vi.hoisted(() => {
  const root = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp'
  const base = `${root}/pocketai-backup-images-${process.pid}-${Date.now()}`
  return {
    base,
    db: `${base}/app.db`,
    att: `${base}/attachments`,
    out: `${base}/out`,
    remote: new Map<string, Buffer>(),
    uploadedNames: [] as string[]
  }
})

vi.mock('../src/main/portable', () => ({
  DATA_DIR: H.base,
  DB_PATH: H.db,
  ATTACHMENTS_DIR: H.att
}))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../src/main/db/database', () => {
  const handle = {
    pragma: () => undefined,
    exec: () => undefined,
    prepare: () => ({ all: () => [] })
  }
  return {
    dbService: {
      getHandle: () => handle,
      close: () => {},
      open: () => {},
      runMigrations: () => {}
    }
  }
})
vi.mock('../src/main/crypto/master-key', () => ({
  masterKeyManager: {
    getDbKey: () => null,
    getFieldKey: () => Buffer.alloc(32, 1),
    isDbEncrypted: () => false,
    hasKey: () => false,
    setKey: () => {},
    setRawKey: () => {}
  }
}))
vi.mock('../src/main/crypto/field-encrypt', () => ({
  encryptApiKeys: (v: string) => v,
  decryptApiKeys: (v: string) => v,
  isCipherText: () => false,
  hasUndecryptableCipher: () => false
}))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: { get: () => null, set: () => {}, delete: () => {}, getMasterPasswordSalt: () => null },
  clearAppConfigCache: () => {}
}))
vi.mock('../src/main/agent/cold-data', () => ({
  purgeConversationColdData: async () => {},
  removedConversationIds: () => []
}))
vi.mock('../src/main/backup/webdav-client', () => ({
  testConnection: async () => true,
  uploadBuffer: async (_c: unknown, data: Buffer, name: string) => {
    H.remote.set(name, Buffer.from(data))
    H.uploadedNames.push(name)
  },
  downloadFile: async (_c: unknown, name: string) => {
    const b = H.remote.get(name)
    if (!b) throw new Error(`远端没有这个文件：${name}`)
    return Buffer.from(b)
  },
  listFiles: async () => [],
  deleteFile: async () => {},
  remoteExists: async () => 'absent',
  uploadRemoteBuffer: async (_c: unknown, data: Buffer, rel: string) => {
    H.remote.set(rel, Buffer.from(data))
    H.uploadedNames.push(rel)
  },
  downloadRemoteFile: async (_c: unknown, rel: string) => {
    const b = H.remote.get(rel)
    if (!b) throw new Error(`远端没有这个 blob：${rel}`)
    return Buffer.from(b)
  }
}))

import {
  collectFilesRecursive,
  isSafeImageRelName,
  sha256Hex,
  createLocalBackup,
  restoreFromLocalFile,
  createWebDAVIncrementalBackup,
  restoreIncrementalFromWebDAV
} from '../src/main/backup/backup-service'

const CFG = {
  url: 'https://dav.example.com/remote.php/dav/files/me',
  username: 'me',
  passwordCipher: 'plain-password',
  directory: 'pocketai'
}

const PNG_BYTES = Buffer.from('synthetic-png-content')
const THUMB_BYTES = Buffer.from('synthetic-thumb-content')
const WEBP_BYTES = Buffer.from('synthetic-webp-content')
const IMG_DIR = join(H.base, 'images')

function resetImages(): void {
  rmSync(IMG_DIR, { recursive: true, force: true })
  mkdirSync(join(IMG_DIR, '2026-12', '.thumbs'), { recursive: true })
  mkdirSync(join(IMG_DIR, '2026-11'), { recursive: true })
  writeFileSync(join(IMG_DIR, '2026-12', 'pic.png'), PNG_BYTES)
  writeFileSync(join(IMG_DIR, '2026-12', '.thumbs', 'pic.jpg'), THUMB_BYTES)
  writeFileSync(join(IMG_DIR, '2026-11', 'other.webp'), WEBP_BYTES)
}

beforeAll(() => {
  mkdirSync(H.att, { recursive: true })
  writeFileSync(H.db, Buffer.from('synthetic-db-bytes'))
  writeFileSync(join(H.att, 'a.txt'), 'attachment')
  resetImages()
})

afterAll(() => {
  rmSync(H.base, { recursive: true, force: true })
})

beforeEach(() => {
  H.remote.clear()
  H.uploadedNames.length = 0
  writeFileSync(H.db, Buffer.from('synthetic-db-bytes'))
  resetImages()
})

describe('图片备份辅助函数', () => {
  it('isSafeImageRelName 只允许 images 目录内的相对子路径', () => {
    expect(isSafeImageRelName('2026-12/pic.png')).toBe(true)
    expect(isSafeImageRelName('2026-12/.thumbs/pic.jpg')).toBe(true)
    expect(isSafeImageRelName('../escape.png')).toBe(false)
    expect(isSafeImageRelName('a/../b.png')).toBe(false)
    expect(isSafeImageRelName('/abs.png')).toBe(false)
    expect(isSafeImageRelName('C:/x.png')).toBe(false)
    expect(isSafeImageRelName('a\\b.png')).toBe(false)
    expect(isSafeImageRelName('a//b.png')).toBe(false)
    expect(isSafeImageRelName('')).toBe(false)
  })

  it('collectFilesRecursive 递归列出普通文件且用 / 分隔，缺失目录返回空', () => {
    const files = collectFilesRecursive(IMG_DIR).map((f) => f.name).sort()
    expect(files).toEqual([
      '2026-11/other.webp',
      '2026-12/.thumbs/pic.jpg',
      '2026-12/pic.png'
    ])
    expect(collectFilesRecursive(join(H.base, 'no-such-dir'))).toEqual([])
  })
})

describe('全量备份包含 images 并在恢复时整目录对齐', () => {
  it('createLocalBackup 打包 images 条目，manifest 记录数量与字节数', async () => {
    const res = await createLocalBackup(H.out)
    expect(res.encrypted).toBe(false)
    const zip = await unzipper.Open.buffer(readFileSync(res.path))
    const names = zip.files.map((f) => f.path)
    expect(names).toContain('images/2026-12/pic.png')
    expect(names).toContain('images/2026-12/.thumbs/pic.jpg')
    expect(names).toContain('images/2026-11/other.webp')

    const manifestEntry = zip.files.find((f) => f.path === 'manifest.json')!
    const manifest = JSON.parse((await manifestEntry.buffer()).toString('utf8')) as {
      imagesCount?: number
      imagesBytes?: number
    }
    expect(manifest.imagesCount).toBe(3)
    expect(manifest.imagesBytes).toBe(PNG_BYTES.length + THUMB_BYTES.length + WEBP_BYTES.length)
  })

  it('restoreFromLocalFile 还原图片目录并清掉本地多余旧图', async () => {
    const res = await createLocalBackup(H.out)

    // 破坏本地图片目录：改内容、删文件、塞入备份里没有的旧图
    writeFileSync(join(IMG_DIR, '2026-12', 'pic.png'), 'changed')
    rmSync(join(IMG_DIR, '2026-11', 'other.webp'))
    writeFileSync(join(IMG_DIR, '2026-12', 'stale.png'), 'stale')

    const r = await restoreFromLocalFile(res.path)
    expect(r.ok).toBe(true)
    expect(readFileSync(join(IMG_DIR, '2026-12', 'pic.png')).equals(PNG_BYTES)).toBe(true)
    expect(readFileSync(join(IMG_DIR, '2026-12', '.thumbs', 'pic.jpg')).equals(THUMB_BYTES)).toBe(true)
    expect(readFileSync(join(IMG_DIR, '2026-11', 'other.webp')).equals(WEBP_BYTES)).toBe(true)
    expect(existsSync(join(IMG_DIR, '2026-12', 'stale.png'))).toBe(false)
  })

  it('旧备份（包内无 images 目录）不删除本地图片', async () => {
    const archiver = ((await import('archiver')) as unknown as {
      default: (format: string, opts?: unknown) => import('archiver').Archiver
    }).default
    const dbBytes = readFileSync(H.db)
    const manifest = {
      version: 1,
      appVersion: '0.1.0',
      createdAt: new Date().toISOString(),
      encrypted: false,
      dbEncrypted: false,
      dbCipher: 'sqlcipher',
      attachmentsCount: 0,
      attachmentsBytes: 0,
      dbSize: dbBytes.length
    }
    const chunks: Buffer[] = []
    const archive = archiver('zip')
    archive.on('data', (c: Buffer) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
    archive.append(Buffer.from(JSON.stringify(manifest)), { name: 'manifest.json' })
    archive.append(dbBytes, { name: 'app.db' })
    await archive.finalize()
    const legacyPath = join(H.out, 'pocketai-backup-legacy.zip')
    writeFileSync(legacyPath, Buffer.concat(chunks))

    const marker = join(IMG_DIR, '2026-12', 'keep.png')
    writeFileSync(marker, 'keep-me')
    const r = await restoreFromLocalFile(legacyPath)
    expect(r.ok).toBe(true)
    expect(readFileSync(marker, 'utf8')).toBe('keep-me')
    expect(existsSync(join(IMG_DIR, '2026-12', 'pic.png'))).toBe(true)
  })
})

describe('WebDAV 增量备份/恢复包含 images', () => {
  it('增量索引写入 images（相对路径 + sha256 + blob），并上传对应 blob', async () => {
    const r = await createWebDAVIncrementalBackup(CFG)
    const indexName = r.filename
    const indexBuf = H.remote.get(indexName)
    expect(indexBuf).toBeTruthy()
    const index = JSON.parse(indexBuf!.toString('utf8')) as {
      images?: Array<{ name: string; sha256: string; blob: string }>
    }
    const names = (index.images ?? []).map((i) => i.name).sort()
    expect(names).toEqual([
      '2026-11/other.webp',
      '2026-12/.thumbs/pic.jpg',
      '2026-12/pic.png'
    ])
    const pic = index.images!.find((i) => i.name === '2026-12/pic.png')!
    expect(pic.sha256).toBe(sha256Hex(PNG_BYTES))
    expect(pic.blob).toBe(`blobs/att-${sha256Hex(PNG_BYTES)}.bin`)
    expect(H.remote.has(pic.blob)).toBe(true)
  })

  it('restoreIncrementalFromWebDAV 下载图片 blob 并按子路径落盘', async () => {
    const dbBytes = Buffer.from('backup-db-bytes')
    const imgBytes = Buffer.from('restored-image-bytes')
    const imgSha = sha256Hex(imgBytes)
    const dbSha = sha256Hex(dbBytes)
    H.remote.set('blobs/db-x.bin', dbBytes)
    H.remote.set(`blobs/att-${imgSha}.bin`, imgBytes)
    const indexName = 'pocketai-inc-2026-10-26T000000000000Z.json'
    H.remote.set(
      indexName,
      Buffer.from(
        JSON.stringify({
          kind: 'pocketai-incremental',
          version: 1,
          encrypted: false,
          dbEncrypted: false,
          db: { blob: 'blobs/db-x.bin', sha256: dbSha, size: dbBytes.length },
          attachments: [],
          images: [
            { name: '2026-12/restored.png', sha256: imgSha, blob: `blobs/att-${imgSha}.bin`, size: imgBytes.length }
          ]
        })
      )
    )

    const r = await restoreIncrementalFromWebDAV(CFG, indexName)
    expect(r.ok).toBe(true)
    expect(readFileSync(join(IMG_DIR, '2026-12', 'restored.png')).equals(imgBytes)).toBe(true)
    expect(readFileSync(H.db).equals(dbBytes)).toBe(true)
  })

  it('增量索引含非法图片路径 → 拒绝恢复且不写出 images 目录', async () => {
    const dbBytes = Buffer.from('backup-db-bytes')
    const imgBytes = Buffer.from('evil')
    const imgSha = sha256Hex(imgBytes)
    const dbSha = sha256Hex(dbBytes)
    H.remote.set('blobs/db-x.bin', dbBytes)
    H.remote.set(`blobs/att-${imgSha}.bin`, imgBytes)
    const indexName = 'pocketai-inc-2026-10-27T000000000000Z.json'
    H.remote.set(
      indexName,
      Buffer.from(
        JSON.stringify({
          kind: 'pocketai-incremental',
          version: 1,
          encrypted: false,
          dbEncrypted: false,
          db: { blob: 'blobs/db-x.bin', sha256: dbSha, size: dbBytes.length },
          attachments: [],
          images: [
            { name: '../evil.png', sha256: imgSha, blob: `blobs/att-${imgSha}.bin`, size: imgBytes.length }
          ]
        })
      )
    )

    const r = await restoreIncrementalFromWebDAV(CFG, indexName)
    expect(r.ok).toBe(false)
    expect(r.error).toContain('非法的图片路径')
    expect(existsSync(join(H.base, 'evil.png'))).toBe(false)
  })
})
