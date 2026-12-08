// U-11 重做：服务端 /v1/verify 在线复核与短期状态票
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => process.cwd() }
}))
import { createRequire } from 'node:module'
import { generateKeyPairSync } from 'node:crypto'
import { verifyAttestation } from '../src/main/license/online-state'

const requireScript = createRequire(import.meta.url)
const SERVER = requireScript('../license-server/server.cjs') as {
  handleVerify: (
    req: unknown,
    ip: string,
    deps: { rateLimit?: () => boolean; readBody?: () => Promise<string>; loadData?: () => Record<string, unknown> }
  ) => Promise<{ status: number; body: Record<string, unknown> }>
  seatInfo: (rec: Record<string, unknown>) => { seats: number; list: string[] }
}

const CODE = 'PA-2345-6CDE-FGHJ'
const LICENSE_ID = 'LIC-ONLINE-1'
const FP = 'aaaabbbbccccdddd'
const OTHER_FP = 'ffffffffffffffff'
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

function ledger(rec: Record<string, unknown> = {}) {
  return {
    codes: {
      [CODE]: {
        status: 'bound',
        owner: '张三',
        plan: 'pro',
        fingerprint: FP,
        license_id: LICENSE_ID,
        license_json: JSON.stringify({ expires_at: Date.now() + 86400_000 }),
        seats: 1,
        seat_fingerprints: [FP],
        ...rec
      }
    }
  }
}

function deps(data: Record<string, unknown>, body: Record<string, unknown>) {
  return {
    rateLimit: () => true,
    readBody: async () => JSON.stringify(body),
    loadData: () => data
  }
}

const reqBody = {
  license_id: LICENSE_ID,
  fingerprint: FP,
  nonce: 'nonce-abc'
}

describe('服务端在线复核 /v1/verify（U-11）', () => {
  it('合法席位返回状态票，客户端验签通过', async () => {
    const r = await SERVER.handleVerify({}, '127.0.0.1', deps(ledger(), reqBody))
    expect(r.status).toBe(200)
    expect(r.body.ok).toBe(true)
    const token = r.body.attestation as string
    expect(token.startsWith('online:')).toBe(true)
    const parsed = verifyAttestation(token, publicKeyB64)
    expect(parsed?.license_id).toBe(LICENSE_ID)
    expect(parsed?.fingerprint).toBe(FP)
    expect(parsed?.seats).toBe('1')
  })

  it('吊销的授权 → 403 REVOKED', async () => {
    const r = await SERVER.handleVerify({}, '127.0.0.1', deps(ledger({ revoked: true }), reqBody))
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('REVOKED')
  })

  it('指纹不属于席位且席位已满 → SEAT_FULL', async () => {
    const r = await SERVER.handleVerify({}, '127.0.0.1', deps(ledger(), { ...reqBody, fingerprint: OTHER_FP }))
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('SEAT_FULL')
  })

  it('seatInfo 兼容老台账：无 seats 字段默认 1 席', () => {
    expect(SERVER.seatInfo({ status: 'bound', fingerprint: FP })).toEqual({ seats: 1, list: [FP] })
  })
})
