// V4-Iter-540：License 加载失败必须清掉上一次的有效授权（fail-closed）
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() },
  BrowserWindow: class {},
  ipcMain: { handle: () => {}, on: () => {} },
  ipcRenderer: {},
  contextBridge: { exposeInMainWorld: () => {} }
}))

vi.mock('../src/main/license/public-key', async () => {
  const { generateKeyPairSync } = await import('node:crypto')
  const kp = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  })
  const der = (kp.publicKey as string).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')
  return { PUBLIC_KEY_DER_B64: der, __TEST_PRIVATE_KEY_PEM: kp.privateKey }
})

vi.mock('../src/main/steward/hardware', () => ({
  getDiskFingerprint: vi.fn(() => 'aaaabbbbccccdddd'),
  getDiskFingerprintAsync: vi.fn(async () => 'aaaabbbbccccdddd')
}))

import { LicenseService, type LicensePayload } from '../src/main/license/license'
import * as keyModule from '../src/main/license/public-key'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const privPem = (keyModule as any).__TEST_PRIVATE_KEY_PEM as string

function basePayload(over: Partial<LicensePayload> = {}): LicensePayload {
  return {
    version: 1,
    license_id: 'LIC-540-0001',
    owner: 'tester',
    issued_at: Date.now() - 86_400_000,
    expires_at: Date.now() + 365 * 86_400_000,
    plan: 'pro',
    features: ['agent', 'mcp'],
    disk_fingerprint: '',
    ...over
  }
}
const sign = (p: LicensePayload): string => LicenseService.generateLicense(privPem, p)

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pocketai-lic-540-'))
})
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

describe('License 加载失败 fail-closed（V4-Iter-540）', () => {
  it('P1：有效证之后导入篡改签名证，返回 invalid 且 hasFeature/getStatus 不再按旧证放行', async () => {
    const svc = new LicenseService(join(dir, 'wm.json'))
    expect((await svc.loadFromStringAsync(sign(basePayload()))).valid).toBe(true)
    expect(svc.hasFeature('mcp')).toBe(true)

    const tampered = JSON.parse(sign(basePayload())) as Record<string, unknown>
    tampered.owner = 'cracker'
    const st = await svc.loadFromStringAsync(JSON.stringify(tampered))
    expect(st.valid).toBe(false)
    expect(st.signatureOk).toBe(false)
    expect(st.payload).toBeUndefined()
    expect(svc.hasFeature('mcp')).toBe(false)
    expect(svc.getStatus().valid).toBe(false)
    expect(svc.getStatus().expired).toBe(false)
    expect(svc.getStatus().payload).toBeUndefined()
  })

  it('P1：有效证之后读坏 JSON / 缺字段 / updates_until 非法，均清掉旧授权', () => {
    const svc = new LicenseService(join(dir, 'wm2.json'))
    expect(svc.loadFromString(sign(basePayload())).valid).toBe(true)
    expect(svc.hasFeature('agent')).toBe(true)

    const badContents = [
      '{ not json',
      JSON.stringify({ ...basePayload(), signature: 'x' }),
      JSON.stringify({ ...JSON.parse(sign(basePayload())), updates_until: 'forever' })
    ]
    for (const bad of badContents) {
      svc.loadFromString(sign(basePayload()))
      expect(svc.loadFromString(bad).valid).toBe(false)
      expect(svc.hasFeature('agent')).toBe(false)
      expect(svc.getStatus().valid).toBe(false)
    }
  })

  it('P1：sync/async 文件读取失败都清掉旧授权，且不清除本机更新期高水位', async () => {
    const wm = join(dir, 'wm3.json')
    const svc = new LicenseService(wm)
    expect(svc.loadFromString(sign(basePayload())).valid).toBe(true)
    expect(svc.hasFeature('mcp')).toBe(true)

    const missing = join(dir, 'missing.lic')
    expect(svc.loadFromFile(missing).valid).toBe(false)
    expect(svc.hasFeature('mcp')).toBe(false)
    expect(svc.getStatus().valid).toBe(false)
    expect(svc.getStatus().updatesUntil).toBeDefined()

    svc.loadFromString(sign(basePayload()))
    expect(await svc.loadFromFileAsync(missing)).toMatchObject({ valid: false, signatureOk: false })
    expect(svc.hasFeature('mcp')).toBe(false)
    // 高水位仍在：加载失败不能把曾经获得的更新期抹掉
    expect(new LicenseService(wm).getStatus().updatesUntil).toBeDefined()
  })

  it('有效证之后再次导入有效证仍正常放行（非误伤）', () => {
    const svc = new LicenseService(join(dir, 'wm4.json'))
    writeFileSync(join(dir, 'a.lic'), sign(basePayload({ owner: 'alice' })), 'utf8')
    writeFileSync(join(dir, 'b.lic'), sign(basePayload({ owner: 'bob' })), 'utf8')
    expect(svc.loadFromFile(join(dir, 'a.lic')).payload?.owner).toBe('alice')
    expect(svc.loadFromFile(join(dir, 'b.lic')).payload?.owner).toBe('bob')
    expect(svc.hasFeature('mcp')).toBe(true)
    expect(svc.getStatus().valid).toBe(true)
  })
})
