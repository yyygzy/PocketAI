// @vitest-environment node
// V4-Iter-585：服务端明确 REVOKED 时清除本地旧在线状态票，避免重启/断网回退旧 attestation 恢复 active
import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const h = vi.hoisted(() => {
  // 必须在静态 import 之前准备好：生产侧在模块初始化时读取 DATA_DIR / ED25519_PUBLIC_KEY_B64
  const { generateKeyPairSync } = require('node:crypto') as typeof import('node:crypto')
  const os = require('node:os') as typeof import('node:os')
  const nodeFs = require('node:fs') as typeof import('node:fs')
  const nodePath = require('node:path') as typeof import('node:path')
  const dataDir: string = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'p585-online-'))
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  process.env.POCKETAI_LICENSE_PRIVATE_KEY = String(privateKey.export({ type: 'pkcs8', format: 'pem' }))
  const publicKeyB64: string = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  return {
    dataDir,
    publicKeyB64,
    safeFetchResponse: (async () => {
      throw new Error('未配置的 safeFetchResponse')
    }) as (...args: unknown[]) => Promise<unknown>
  }
})

vi.mock('../src/main/portable', () => ({ DATA_DIR: h.dataDir, APP_ROOT: h.dataDir }))
vi.mock('../src/main/license/public-key', () => ({ ED25519_PUBLIC_KEY_B64: h.publicKeyB64 }))
vi.mock('../src/main/net/safe-fetch', () => ({ safeFetchResponse: (...args: unknown[]) => h.safeFetchResponse(...args) }))

import {
  adoptAttestation,
  loadCachedOnlineState,
  refreshOnlineState
} from '../src/main/license/online-state'
import type { LicensePayload } from '../src/main/license/license'

const ISSUE = require('../scripts/lib/issue-license.cjs') as {
  signOnlineAttestation: (payload: Record<string, unknown>) => string
}

const LICENSE_ID = 'LIC-TEST-585'
const FP = 'aaaabbbbccccdddd'

function sign(): string {
  const now = Date.now()
  return ISSUE.signOnlineAttestation({
    v: 1,
    license_id: LICENSE_ID,
    fingerprint: FP,
    seats: 3,
    seat_index: 1,
    grace_until: now + 60_000,
    issued_at: now,
    valid_until: now + 30_000,
    nonce: 'nonce-585'
  })
}

afterEach(() => {
  h.safeFetchResponse = (async () => {
    throw new Error('未配置的 safeFetchResponse')
  }) as (...args: unknown[]) => Promise<unknown>
  fs.rmSync(path.join(h.dataDir, 'license-online.json'), { force: true })
})

describe('服务端撤销后清除旧在线状态票（V4-Iter-585）', () => {
  it('REVOKED 返回 blocked 且删除缓存，随后 loadCachedOnlineState 不再复活 active', async () => {
    const token = sign()
    expect(adoptAttestation(token, LICENSE_ID, FP).status).toBe('active')
    expect(loadCachedOnlineState(LICENSE_ID, FP).status).toBe('active')
    expect(fs.existsSync(path.join(h.dataDir, 'license-online.json'))).toBe(true)

    h.safeFetchResponse = (async () => ({
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ ok: false, code: 'REVOKED' })
    })) as (...args: unknown[]) => Promise<unknown>

    const result = await refreshOnlineState({ license_id: LICENSE_ID } as LicensePayload, FP)
    expect(result.status).toBe('blocked')
    expect(result.reason).toBe('REVOKED')
    expect(fs.existsSync(path.join(h.dataDir, 'license-online.json'))).toBe(false)
    expect(loadCachedOnlineState(LICENSE_ID, FP).status).toBe('unknown')
  })
})
