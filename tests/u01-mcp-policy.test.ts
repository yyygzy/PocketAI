// @vitest-environment node
// U-01 批次 4 第一步：每 server 文件/网络策略（v89 allowed_dirs / allowed_hosts / network_mode）。
//
// 承重命题只有一个：**默认拒绝的形状必须在库里真实存在**——新记录缺省落 '[]'/'[]'/'deny'，
// 损坏/被篡改的列兜底回默认拒绝而不是变成"未配置即放行"。OS 强制尚未落地，
// 所以策略的可见面（启动确认、审计留痕、表单警示）也用静态闸门一起钉住，防止将来
// enforcement 接线时把"尚未强制"的口径悄悄丢掉。
import { describe, it, expect, vi, beforeEach } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { readFileSync } from 'node:fs'

const mem = new Database(':memory:')

vi.mock('electron', () => ({
  ipcMain: { handle: () => true },
  BrowserWindow: class { static getAllWindows() { return [] } },
  dialog: { showErrorBox: () => {} },
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd(), quit: () => {} }
}))

vi.mock('../src/main/db/database', () => ({
  dbService: { getHandle: () => mem, isOpen: () => true, runMigrations: () => {}, getEncryptionMode: () => 'none' }
}))
// 密钥层是背景：env/headers 的加解密直通即可，这批发测的是策略三列
vi.mock('../src/main/crypto/field-encrypt', () => ({
  encryptSecretMap: (m: Record<string, string>) => JSON.stringify(m),
  decryptSecretMap: (raw: string | null) => {
    if (!raw) return {}
    try { return JSON.parse(raw) as Record<string, string> } catch { return {} }
  },
  isCipherText: () => false,
  hasUndecryptableCipher: () => false
}))
vi.mock('../src/main/crypto/none-mode-gate', () => ({ noneModeSecretBlock: () => null }))
vi.mock('../src/main/portable-paths', () => ({
  resolveSharedPath: (p: string | null) => p,
  resolveSharedPathList: (l: string[]) => l,
  serializeSharedPath: (p: string | null) => p,
  serializeSharedPathList: (l: string[]) => l
}))
vi.mock('../src/main/logger', () => ({ createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }) }))

import { mcpServerRepo } from '../src/main/db/repositories/mcp-server.repo'
import { mcpPolicyHint } from '../src/renderer/src/modules/agent/mcp/mcp-launch'

/** 与 v89 迁移完成后的 mcp_servers 等价（含全部历史列） */
const DDL = `
  CREATE TABLE mcp_servers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, transport TEXT NOT NULL, runtime TEXT,
    command TEXT, args TEXT, env TEXT, url TEXT, created_at INTEGER,
    python_packages TEXT, headers TEXT, trust_read_only INTEGER, auto_connect INTEGER,
    catalog_id TEXT, auth_mode TEXT,
    allowed_dirs TEXT NOT NULL DEFAULT '[]',
    allowed_hosts TEXT NOT NULL DEFAULT '[]',
    network_mode TEXT NOT NULL DEFAULT 'deny',
    interpreter_ref TEXT NOT NULL DEFAULT 'custom'
  )
`

beforeEach(() => {
  mem.exec('DROP TABLE IF EXISTS mcp_servers')
  mem.exec(DDL)
})

const rawRow = (id: string): { allowed_dirs: string; allowed_hosts: string; network_mode: string } | undefined =>
  mem.prepare('SELECT allowed_dirs, allowed_hosts, network_mode FROM mcp_servers WHERE id = ?').get(id) as
    | { allowed_dirs: string; allowed_hosts: string; network_mode: string }
    | undefined

describe('① 默认拒绝的形状真实落库', () => {
  it('新增记录缺省：三列落 []/[]/deny，读回也是空+deny', () => {
    const rec = mcpServerRepo.save({ name: 's1', transport: 'stdio', runtime: 'binary', command: 'node', args: [], env: {} })
    expect(rawRow(rec.id)).toEqual({ allowed_dirs: '[]', allowed_hosts: '[]', network_mode: 'deny' })
    expect(rec.allowedDirs).toEqual([])
    expect(rec.allowedHosts).toEqual([])
    expect(rec.networkMode).toBe('deny')
  })

  it('保存白名单后 round-trip 保留；networkMode 只认 deny/allow', () => {
    const rec = mcpServerRepo.save({
      name: 's2', transport: 'stdio', runtime: 'binary', command: 'node', args: [], env: {},
      allowedDirs: ['D:\\data\\notes', ' /home/me/work '],
      allowedHosts: ['api.example.com'],
      networkMode: 'allow'
    })
    expect(rec.allowedDirs).toEqual(['D:\\data\\notes', '/home/me/work'])
    expect(rec.allowedHosts).toEqual(['api.example.com'])
    expect(rec.networkMode).toBe('allow')
    const again = mcpServerRepo.get(rec.id)
    expect(again?.allowedDirs).toEqual(['D:\\data\\notes', '/home/me/work'])
    expect(again?.networkMode).toBe('allow')
  })

  it('allowedDirs 仅 stdio 有意义：http 记录声明了目录也恒归一化为 []', () => {
    const rec = mcpServerRepo.save({
      name: 'h1', transport: 'http', url: 'https://example.com/mcp', headers: {},
      allowedDirs: ['D:\\should\\not\\survive'], allowedHosts: ['example.com']
    })
    expect(rec.allowedDirs).toEqual([])
    expect(rec.allowedHosts).toEqual(['example.com'])
    expect(rawRow(rec.id)?.allowed_dirs).toBe('[]')
  })
})

describe('② 损坏/篡改兜底：宁可拒绝也不放行', () => {
  it('列被外部工具写坏（非 JSON）→ 读回空数组 + deny，不抛错', () => {
    const rec = mcpServerRepo.save({ name: 's3', transport: 'stdio', runtime: 'binary', command: 'node', args: [], env: {} })
    mem.prepare('UPDATE mcp_servers SET allowed_dirs=?, allowed_hosts=?, network_mode=? WHERE id=?')
      .run('not-json{', ['"x"'], 'maybe', rec.id)
    const r = mcpServerRepo.get(rec.id)
    expect(r?.allowedDirs).toEqual([])
    expect(r?.allowedHosts).toEqual([])
    expect(r?.networkMode).toBe('deny')
  })

  it('network_mode 篡改成任意值 → 一律按 deny 处理', () => {
    const rec = mcpServerRepo.save({
      name: 's4', transport: 'stdio', runtime: 'binary', command: 'node', args: [], env: {}, networkMode: 'allow'
    })
    expect(rec.networkMode).toBe('allow')
    mem.prepare('UPDATE mcp_servers SET network_mode=? WHERE id=?').run('permissive', rec.id)
    expect(mcpServerRepo.get(rec.id)?.networkMode).toBe('deny')
  })
})

describe('③ v89 迁移与可见面静态闸门（口径不许悄悄丢）', () => {
  const dbSrc = readFileSync(new URL('../src/main/db/database.ts', import.meta.url), 'utf8')

  it('v89 迁移：三列都是带默认值的加法 ALTER，默认就是默认拒绝', () => {
    expect(dbSrc).toContain("version: 89")
    expect(dbSrc).toContain("ADD COLUMN allowed_dirs TEXT NOT NULL DEFAULT '[]'")
    expect(dbSrc).toContain("ADD COLUMN allowed_hosts TEXT NOT NULL DEFAULT '[]'")
    expect(dbSrc).toContain("ADD COLUMN network_mode TEXT NOT NULL DEFAULT 'deny'")
  })

  it('审计留痕写明「未由OS强制」，且带 dirs/hosts/network 三个事实', () => {
    const mgrSrc = readFileSync(new URL('../src/main/mcp/manager.ts', import.meta.url), 'utf8')
    expect(mgrSrc).toContain('策略(未由OS强制)')
    expect(mgrSrc).toContain('record.allowedDirs')
    expect(mgrSrc).toContain('record.allowedHosts')
    expect(mgrSrc).toContain('record.networkMode')
  })

  it('表单警示与确认弹窗都在：policyNotEnforced 出现在 McpForm 与四语 i18n', () => {
    const formSrc = readFileSync(new URL('../src/renderer/src/modules/agent/mcp/McpForm.tsx', import.meta.url), 'utf8')
    expect(formSrc).toContain('data-testid="mcp-policy"')
    expect(formSrc).toContain("t('agent.f.policyNotEnforced')")
    for (const lang of ['zh', 'en', 'ja', 'ko']) {
      const src = readFileSync(new URL(`../src/renderer/src/i18n/${lang}.ts`, import.meta.url), 'utf8')
      expect(src).toContain("'agent.f.policyNotEnforced'")
      expect(src).toContain("'agent.startConfirmPolicy'")
    }
  })
})

describe('④ mcpPolicyHint：确认弹窗与审计说同一件事', () => {
  it('默认档照实写：仅 cwd / 默认拒绝 / deny', () => {
    expect(mcpPolicyHint({ transport: 'stdio' })).toBe('dirs: cwd | hosts: deny | net: deny')
  })

  it('声明了白名单就列出来；http 不带出网档位', () => {
    expect(mcpPolicyHint({ transport: 'stdio', allowedDirs: ['D:\\a', 'D:\\b'], allowedHosts: ['x.com'], networkMode: 'allow' }))
      .toBe('dirs: D:\\a, D:\\b | hosts: x.com | net: allow')
    expect(mcpPolicyHint({ transport: 'http', allowedHosts: ['x.com'] })).toBe('dirs: cwd | hosts: x.com')
  })

  it('空记录返回空串（启动确认里不渲染多余一行）', () => {
    expect(mcpPolicyHint(null)).toBe('')
    expect(mcpPolicyHint(undefined)).toBe('')
  })
})
