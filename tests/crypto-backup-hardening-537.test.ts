// V4-Iter-537：凭据加密密钥生命周期与 WebDAV/MCP 合并基线加固回归
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3-multiple-ciphers'

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() },
  dialog: { showErrorBox: () => {} },
  ipcMain: { handle: () => {} },
  ipcRenderer: {},
  contextBridge: { exposeInMainWorld: () => {} }
}))
vi.mock('../src/main/db/database', () => ({
  dbService: { isOpen: () => false, getHandle: () => ({ prepare: () => ({ get: () => 1 }) }) }
}))
vi.mock('../src/main/backup/webdav-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/backup/webdav-client')>()),
  downloadFile: vi.fn(),
  downloadRemoteFile: vi.fn()
}))
vi.mock('../src/main/backup/backup-service', () => ({
  ENC_PREFIX: 'PKBK1',
  ENC_PREFIX_V1: 'PKBK1',
  ENC_PREFIX_V2: 'PKBK2',
  isEncryptedBlob: () => false,
  decryptBackup: vi.fn(),
  deriveBackupDbKey: vi.fn(),
  toCreds: (cfg: unknown) => cfg,
  isSafeZipEntryName: () => true,
  containsSymlink: () => false,
  assertBackupZipEntriesSafe: () => {},
  collectFilesRecursive: () => [],
  isSafeImageRelName: () => true,
  BackupDecryptError: class extends Error {}
}))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

import { masterKeyManager } from '../src/main/crypto/master-key'
import { remotePath, fullRemotePath } from '../src/main/backup/webdav-client'
import { overwriteTable } from '../src/main/backup/merge-service'

const kcKey = randomBytes(32)
const dbKey = randomBytes(32)

beforeEach(() => {
  masterKeyManager.init('none')
})

describe('WebDAV 路径穿越闸（V4-Iter-537）', () => {
  it('P0：deleteFile / downloadFile / uploadBuffer 共用的 remotePath 拒绝 .. 与编码穿越', () => {
    expect(remotePath('pocketai', 'backup.zip')).toBe('pocketai/backup.zip')
    expect(remotePath('pocketai', 'blobs/abc.enc')).toBe('pocketai/blobs/abc.enc')
    expect(() => remotePath('pocketai', '..')).toThrow(/穿越/)
    expect(() => remotePath('', '..')).toThrow(/穿越/)
    expect(() => remotePath('pocketai', 'sub/../secret')).toThrow(/穿越/)
    expect(() => remotePath('pocketai', '%2e%2e/secret')).toThrow(/编码穿越/)
    expect(() => remotePath('pocketai', '/abs/path')).toThrow(/绝对路径/)
    expect(() => remotePath('pocketai', 'a\\..\\b')).toThrow(/非法路径/)
    // fullRemotePath 仍按既有契约工作
    expect(fullRemotePath({ url: 'https://x', username: 'u', password: 'p', directory: 'pocketai' }, 'blobs/abc.enc'))
      .toBe('pocketai/blobs/abc.enc')
  })
})

describe('masterKeyManager 模式与锁态一致性（V4-Iter-537）', () => {
  it('P1：db 模式下 setKeychainKey 不清 masterKey、不装钥匙串密钥', () => {
    masterKeyManager.setRawKey(dbKey)
    masterKeyManager.setKeychainKey(kcKey)
    expect(masterKeyManager.getDbKey()).toEqual(dbKey)
    expect(masterKeyManager.isDbEncrypted()).toBe(true)
    expect(masterKeyManager.hasKeychainKey()).toBe(false)
    expect(masterKeyManager.getFieldKey()).toEqual(dbKey)
  })

  it('P1：db 模式 lock/clear 后无密钥，不退回 none/keychain 的遗留密钥', () => {
    masterKeyManager.setKeychainKey(kcKey)
    masterKeyManager.init('db')
    expect(masterKeyManager.hasKeychainKey()).toBe(false)
    expect(masterKeyManager.hasKey()).toBe(false)
    expect(() => masterKeyManager.getFieldKey()).toThrow(/锁定/)
    masterKeyManager.setRawKey(dbKey)
    masterKeyManager.clear()
    expect(masterKeyManager.hasKey()).toBe(false)
    expect(masterKeyManager.isDbEncrypted()).toBe(false)
    expect(() => masterKeyManager.getFieldKey()).toThrow(/锁定/)
  })

  it('P1：setKey("") 回 none 模式时清掉钥匙串残留密钥', () => {
    masterKeyManager.setKeychainKey(kcKey)
    masterKeyManager.setKey('')
    expect(masterKeyManager.hasKeychainKey()).toBe(false)
    expect(masterKeyManager.getMode()).toBe('none')
    const fixed = masterKeyManager.getFieldKey()
    masterKeyManager.init('none')
    expect(masterKeyManager.getFieldKey()).toEqual(fixed)
  })
})

describe('mcp_servers 云端覆盖保留 U-02 基线（V4-Iter-537）', () => {
  function makeDb(rows: Array<[string, string]>): Database.Database {
    const db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    db.exec(`
      CREATE TABLE mcp_servers (id TEXT PRIMARY KEY, name TEXT, env TEXT, headers TEXT);
      CREATE TABLE mcp_tool_definitions (
        id TEXT PRIMARY KEY, server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE, name TEXT
      );
      CREATE TABLE mcp_tool_definition_baselines (
        id TEXT PRIMARY KEY, server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE, hash TEXT
      );
    `)
    const ins = db.prepare('INSERT INTO mcp_servers (id, name, env, headers) VALUES (?, ?, ?, ?)')
    for (const [id, name] of rows) ins.run(id, name, '{}', '{}')
    return db
  }

  it('P1：DELETE FROM mcp_servers 的级联删除不再抹掉本机工具定义与防 rug-pull 基线', () => {
    const local = makeDb([['s1', '本地服务A'], ['s2', '本地服务B']])
    const cloud = makeDb([['s1', '云端服务A'], ['s3', '云端服务C']])
    local.prepare('INSERT INTO mcp_tool_definitions VALUES (?, ?, ?)').run('d1', 's1', 'tool_a')
    local.prepare('INSERT INTO mcp_tool_definitions VALUES (?, ?, ?)').run('d2', 's2', 'tool_b')
    local.prepare('INSERT INTO mcp_tool_definition_baselines VALUES (?, ?, ?)').run('b1', 's1', 'hashA')
    local.prepare('INSERT INTO mcp_tool_definition_baselines VALUES (?, ?, ?)').run('b2', 's2', 'hashB')
    try {
      expect(overwriteTable(local, cloud, 'mcp_servers')).toBe(2)
      const defs = local.prepare('SELECT id, server_id FROM mcp_tool_definitions ORDER BY id').all()
      const baselines = local.prepare('SELECT id, server_id FROM mcp_tool_definition_baselines ORDER BY id').all()
      // 仍存在的 s1 保留其定义与基线；已被覆盖抹掉的 s2 不留孤儿（外键安全）
      expect(defs).toEqual([{ id: 'd1', server_id: 's1' }])
      expect(baselines).toEqual([{ id: 'b1', server_id: 's1' }])
    } finally {
      local.close()
      cloud.close()
    }
  })
})
