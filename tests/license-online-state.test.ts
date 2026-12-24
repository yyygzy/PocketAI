// U-11 重做：在线状态票的签发、验签与断网宽限判定
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => process.cwd() }
}))
import { generateKeyPairSync } from 'node:crypto'
import { evaluateAttestation, verifyAttestation } from '../src/main/license/online-state'

const ISSUE = require('../scripts/lib/issue-license.cjs') as {
  signOnlineAttestation: (payload: Record<string, unknown>) => string
}

const LICENSE_ID = 'LIC-TEST-0001'
const FP = 'aaaabbbbccccdddd'
let savedKey: string | undefined
let publicKeyB64: string

beforeAll(() => {
  savedKey = process.env.POCKETAI_LICENSE_PRIVATE_KEY
  delete process.env.POCKETAI_LICENSE_PRIVATE_KEY_PATH
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  process.env.POCKETAI_LICENSE_PRIVATE_KEY = String(privateKey.export({ type: 'pkcs8', format: 'pem' }))
  publicKeyB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
})

afterAll(() => {
  if (savedKey === undefined) delete process.env.POCKETAI_LICENSE_PRIVATE_KEY
  else process.env.POCKETAI_LICENSE_PRIVATE_KEY = savedKey
})

function sign(overrides: Record<string, unknown> = {}): string {
  const now = Date.now()
  return ISSUE.signOnlineAttestation({
    v: 1,
    license_id: LICENSE_ID,
    fingerprint: FP,
    seats: 3,
    seat_index: 1,
    grace_until: now + 20_000,
    issued_at: now,
    valid_until: now + 10_000,
    nonce: 'nonce-1',
    ...overrides
  })
}

describe('在线状态票（U-11）', () => {
  it('签发 → 验签通过，字段完整', () => {
    const token = sign()
    const parsed = verifyAttestation(token, publicKeyB64)
    expect(parsed).not.toBeNull()
    expect(parsed?.license_id).toBe(LICENSE_ID)
    expect(parsed?.fingerprint).toBe(FP)
    expect(parsed?.seats).toBe('3')
  })

  it('有效票 → active；篡改票 → blocked', () => {
    const token = sign()
    expect(evaluateAttestation(token, LICENSE_ID, FP, publicKeyB64).status).toBe('active')
    const tampered = token.slice(0, -2) + 'AA'
    expect(evaluateAttestation(tampered, LICENSE_ID, FP, publicKeyB64).status).toBe('blocked')
  })

  it('票过期但仍在宽限期 → grace；超出宽限 → blocked', () => {
    const now = Date.now()
    const grace = sign({ valid_until: now - 1000, grace_until: now + 5000 })
    expect(evaluateAttestation(grace, LICENSE_ID, FP, publicKeyB64).status).toBe('grace')
    const expired = sign({ valid_until: now - 10000, grace_until: now - 5000 })
    expect(evaluateAttestation(expired, LICENSE_ID, FP, publicKeyB64).status).toBe('blocked')
  })

  it('license_id / 指纹不匹配 → blocked', () => {
    const token = sign()
    expect(evaluateAttestation(token, 'LIC-OTHER', FP, publicKeyB64).status).toBe('blocked')
    expect(evaluateAttestation(token, LICENSE_ID, 'ffffffffffffffff', publicKeyB64).status).toBe('blocked')
  })

  it('在线复核指定期望 nonce 时，旧状态票重放 → blocked', () => {
    const token = sign({ nonce: 'old-nonce' })
    expect(evaluateAttestation(token, LICENSE_ID, FP, publicKeyB64, 'old-nonce').status).toBe('active')
    expect(evaluateAttestation(token, LICENSE_ID, FP, publicKeyB64, 'fresh-nonce').status).toBe('blocked')
  })

  it('valid_until 缺失或非数字 → blocked，不因 now > NaN 恒 false 放行 active（V4-Iter-578）', () => {
    const missing = sign({ valid_until: undefined })
    expect(evaluateAttestation(missing, LICENSE_ID, FP, publicKeyB64).status).toBe('blocked')
    const junk = sign({ valid_until: 'not-a-number' })
    expect(evaluateAttestation(junk, LICENSE_ID, FP, publicKeyB64).status).toBe('blocked')
  })

  it('grace_until 非有限 → blocked，不让过期票永久宽限（V4-Iter-578）', () => {
    const now = Date.now()
    const bad = sign({ valid_until: now - 10_000, grace_until: 'Infinity' })
    expect(evaluateAttestation(bad, LICENSE_ID, FP, publicKeyB64).status).toBe('blocked')
  })
})
