// C1 / B9 规则层：2^17 档源机做加密备份 → 另一把主密码的机器恢复并合并，凭据不失效
//
// 真·异机（两台物理机 + 真 U 盘）仍属外部条件；这里闭合的是规则层：真 KDF 派生两把不同主密钥、
// 真 PKBK2 信封逐档解密、真 overwriteTable 合并，验证「备份做得出来也解得开，合并后本机 Key 仍在」。
// 不 mock KDF / 信封 / field-encrypt / merge-service，只替远程 IO 与配置读写。
import { describe, it, expect, vi } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() },
  BrowserWindow: class {},
  ipcMain: { handle: () => {}, on: () => {} },
  ipcRenderer: {},
  contextBridge: { exposeInMainWorld: () => {} }
}))
vi.mock('archiver', () => ({ default: () => ({}) }))
vi.mock('unzipper', () => ({ default: {} }))
vi.mock('../src/main/db/database', () => ({
  dbService: { getHandle: () => ({ prepare: () => ({ all: () => [], get: () => undefined, run: () => {} }) }) }
}))
vi.mock('../src/main/portable', () => ({ DB_PATH: '', ATTACHMENTS_DIR: '' }))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: { get: () => null, set: () => {}, delete: () => {} },
  clearAppConfigCache: () => {}
}))
vi.mock('../src/main/backup/webdav-client', () => ({
  testConnection: async () => true,
  uploadBuffer: async () => ({}),
  downloadFile: async () => Buffer.alloc(0),
  listFiles: async () => [],
  deleteFile: async () => {},
  remoteExists: async () => 'absent',
  uploadRemoteBuffer: async () => ({}),
  downloadRemoteFile: async () => Buffer.alloc(0)
}))

import { decryptBackup, deriveBackupDbKey, ENC_PREFIX_V2 } from '../src/main/backup/backup-service'
import { deriveKeySync, KDF_CURRENT, KDF_LEGACY } from '../src/main/crypto/index'
import { masterKeyManager } from '../src/main/crypto/master-key'
import { encryptApiKeys, decryptApiKeys } from '../src/main/crypto/field-encrypt'
import { overwriteTable } from '../src/main/backup/merge-service'

const PW_A = 'machine-a-passphrase'
const PW_B = 'machine-b-different-pass'
const HEAVY_TIMEOUT = 30_000
const SCHEMA = `CREATE TABLE providers (id TEXT PRIMARY KEY, name TEXT, base_url TEXT, api_key_encrypted TEXT);`

/** 按 encryptBackup 的 v2 信封布局自造，档位可控 */
function envelope(password: string, plain: Buffer) {
  const masterSalt = randomBytes(16)
  const backupSalt = randomBytes(16)
  const baseKey = deriveKeySync(password, masterSalt, KDF_CURRENT).key
  const encKey = createHash('sha256').update(baseKey).update(backupSalt).digest()
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', encKey, iv)
  const ct = Buffer.concat([c.update(plain), c.final()])
  return {
    masterSalt,
    backupSalt,
    blob: Buffer.concat([Buffer.from(ENC_PREFIX_V2), iv, backupSalt, masterSalt, c.getAuthTag(), ct])
  }
}

function asMachine(key: Buffer, encrypt: (k: string[]) => string): string {
  masterKeyManager.setRawKey(key)
  return encrypt(['machine-key'])
}

describe('C1/B9 2^17 备份跨机恢复 + 合并凭据规则层', () => {
  it('2^17 信封可异机解密，恢复出的 DB key 与源机一致', () => {
    const env = envelope(PW_A, Buffer.from('manifest'))
    expect(decryptBackup(env.blob, env.backupSalt, { password: PW_A }).toString()).toBe('manifest')
    const recovered = deriveBackupDbKey(env.blob, PW_A)
    expect(recovered.equals(deriveKeySync(PW_A, env.masterSalt, KDF_CURRENT).key)).toBe(true)
  }, HEAVY_TIMEOUT)

  it('A 机 2^17 备份恢复出的密钥 + B 机不同主密钥：合并保留本机密文', () => {
    // A 机：从信封恢复出的 DB key（真 2^17 派生）；B 机：另一个密码 + 历史档派生的另一把密钥
    const envA = envelope(PW_A, Buffer.from('manifest'))
    const keyA = deriveBackupDbKey(envA.blob, PW_A)
    const keyB = deriveKeySync(PW_B, randomBytes(16), KDF_LEGACY).key
    expect(keyA.equals(keyB)).toBe(false)

    const localCipher = asMachine(keyA, encryptApiKeys)
    const cloudSharedCipher = asMachine(keyB, encryptApiKeys)
    const cloudOnlyCipher = asMachine(keyB, encryptApiKeys)

    const local = new Database(':memory:')
    local.exec(SCHEMA)
    local.prepare('INSERT INTO providers VALUES (?,?,?,?)').run('P1', '本机名', 'https://a', localCipher)
    const cloud = new Database(':memory:')
    cloud.exec(SCHEMA)
    cloud.prepare('INSERT INTO providers VALUES (?,?,?,?)').run('P1', '云端名', 'https://b', cloudSharedCipher)
    cloud.prepare('INSERT INTO providers VALUES (?,?,?,?)').run('P2', '云端独有', 'https://c', cloudOnlyCipher)

    // 以 A 机身份合并：本机已有行的凭据列必须留下，云端独有行照旧落云端密文
    masterKeyManager.setRawKey(keyA)
    overwriteTable(local, cloud, 'providers', { preserveColumns: ['api_key_encrypted'] })
    const shared = local.prepare('SELECT * FROM providers WHERE id=?').get('P1') as { api_key_encrypted: string }
    const only = local.prepare('SELECT * FROM providers WHERE id=?').get('P2') as { api_key_encrypted: string }
    masterKeyManager.setRawKey(keyA)
    expect(decryptApiKeys(shared.api_key_encrypted)).toEqual(['machine-key'])
    expect(decryptApiKeys(only.api_key_encrypted)).toEqual([])
    masterKeyManager.setRawKey(keyB)
    expect(decryptApiKeys(only.api_key_encrypted)).toEqual(['machine-key'])

    local.close()
    cloud.close()
  }, HEAVY_TIMEOUT)
})
