// U-11：服务端在线复核状态票（与许可证分开存储）。
// 许可证证明身份；状态票证明席位/封禁/宽限期的当前状态。断网时按票面 grace_until 宽限。
import { createPublicKey, verify as cryptoVerify } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DATA_DIR } from '../portable'
import { ACTIVATION_ALLOW_PRIVATE_ORIGIN, ACTIVATION_BASE_URL } from './server-config'
import { ED25519_PUBLIC_KEY_B64 } from './public-key'
import { licenseService, type LicenseOnlineStatus, type LicensePayload } from './license'
import { readTextLimited } from '../net/bounded-read'
import { safeFetchResponse } from '../net/safe-fetch'

const ONLINE_PREFIX = 'online:'
const REQUEST_TIMEOUT_MS = 15_000
const MAX_RESPONSE_BYTES = 64 * 1024
const FIELDS = [
  'v', 'license_id', 'fingerprint', 'seats', 'seat_index',
  'grace_until', 'issued_at', 'valid_until', 'nonce'
] as const

interface Attestation {
  v: number
  license_id: string
  fingerprint: string
  seats: number
  seat_index: number
  grace_until: number
  issued_at: number
  valid_until: number
  nonce: string
}

interface CacheFile {
  attestation?: string
  checkedAt?: number
  status: LicenseOnlineStatus
}

const STATE_PATH = path.join(DATA_DIR, 'license-online.json')

export function verifyAttestation(
  token: string,
  publicKeyB64: string = ED25519_PUBLIC_KEY_B64
): Attestation | null {
  if (typeof token !== 'string' || !token.startsWith(ONLINE_PREFIX)) return null
  const raw = token.slice(ONLINE_PREFIX.length)
  const parts = raw.split('.')
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null
  const [payloadB64, sigB64] = parts as [string, string]
  let text: string
  let parsed: Record<string, unknown>
  try {
    text = Buffer.from(payloadB64, 'base64').toString('utf8')
    parsed = {}
    for (const part of text.split('&')) {
      const i = part.indexOf('=')
      if (i > 0) parsed[part.slice(0, i)] = part.slice(i + 1)
    }
  } catch {
    return null
  }
  const payload = Object.fromEntries(
    FIELDS.map((k) => [k, parsed[k]])
  ) as unknown as Attestation
  try {
    const key = createPublicKey({
      key: Buffer.from(publicKeyB64, 'base64'),
      format: 'der',
      type: 'spki'
    })
    const ok = cryptoVerify(null, Buffer.from(text, 'utf8'), key, Buffer.from(sigB64, 'base64'))
    if (!ok || Number(payload.v) !== 1) return null
    return payload
  } catch {
    return null
  }
}

export function evaluateAttestation(
  token: string | undefined,
  licenseId: string,
  fingerprint: string,
  publicKeyB64?: string,
  expectedNonce?: string
): LicenseOnlineStatus {
  if (!token) return { status: 'unknown' }
  const att = verifyAttestation(token, publicKeyB64)
  if (!att) return { status: 'blocked', reason: '在线状态票验签失败' }
  if (att.license_id !== licenseId || att.fingerprint !== fingerprint) {
    return { status: 'blocked', reason: '在线状态票与本机授权不匹配' }
  }
  // 在线复核时服务端签入本次 nonce 防重放；旧票即便未过期也不能复活封禁/席位变更前的状态
  if (expectedNonce !== undefined && att.nonce !== expectedNonce) {
    return { status: 'blocked', reason: '在线状态票 nonce 与本次请求不匹配' }
  }
  const now = Date.now()
  const validUntil = Number(att.valid_until)
  const graceRaw = att.grace_until === undefined ? 0 : Number(att.grace_until)
  // 拒收缺失/非有限的有效期与宽限期：否则 now > NaN 恒 false，坏票会永久 active 或永远 grace
  if (!Number.isFinite(validUntil) || validUntil <= 0 || !Number.isFinite(graceRaw)) {
    return { status: 'blocked', reason: '在线状态票有效期字段缺失或非法' }
  }
  const graceUntil = Math.max(graceRaw, validUntil)
  if (now > validUntil) {
    return now <= graceUntil
      ? { status: 'grace', reason: '离线宽限中，请尽快联网复核', validUntil, graceUntil, seats: Number(att.seats), seatIndex: Number(att.seat_index) }
      : { status: 'blocked', reason: '在线授权已过期且超出宽限期', validUntil, graceUntil, seats: Number(att.seats), seatIndex: Number(att.seat_index) }
  }
  return { status: 'active', validUntil, graceUntil, seats: Number(att.seats), seatIndex: Number(att.seat_index) }
}

export function loadCachedOnlineState(licenseId: string, fingerprint: string): LicenseOnlineStatus {
  try {
    const cache = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) as CacheFile
    const status = evaluateAttestation(cache.attestation, licenseId, fingerprint)
    return { ...status, checkedAt: cache.checkedAt }
  } catch {
    return { status: 'unknown' }
  }
}

function saveCachedOnlineState(token: string, status: LicenseOnlineStatus): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    const cache: CacheFile = { attestation: token, checkedAt: status.checkedAt, status }
    fs.writeFileSync(STATE_PATH, JSON.stringify(cache), 'utf8')
  } catch {
    // 缓存写失败不影响本次内存状态
  }
}

/** 服务端明确撤销/席位满时清除本地旧票，避免重启或断网回退到旧 attestation 恢复 active */
function clearCachedOnlineState(): void {
  try {
    fs.rmSync(STATE_PATH, { force: true })
  } catch {
    // 缓存删失败不影响本次内存 blocked 状态
  }
}

/** 在线激活成功后立即采用服务端随许可证下发的状态票，不等下一次心跳 */
export function adoptAttestation(token: string, licenseId: string, fingerprint: string): LicenseOnlineStatus {
  const status = evaluateAttestation(token, licenseId, fingerprint)
  const withCheckedAt = { ...status, checkedAt: Date.now() }
  saveCachedOnlineState(token, withCheckedAt)
  licenseService.setOnlineState(withCheckedAt)
  return withCheckedAt
}

export async function refreshOnlineState(
  licensePayload: LicensePayload,
  fingerprint: string
): Promise<LicenseOnlineStatus> {
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2)}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const res = await safeFetchResponse(`${ACTIVATION_BASE_URL}/v1/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        license_id: licensePayload.license_id,
        fingerprint,
        nonce
      }),
      signal: controller.signal,
      // 绝不跟随跳转：3xx 可能把状态票请求转到内网或明文端点
      maxRedirects: 0,
      timeoutMs: REQUEST_TIMEOUT_MS,
      maxBytes: MAX_RESPONSE_BYTES,
      // 与激活/解绑同一口径：只放行显式配置的 origin，跳转仍被 maxRedirects:0 拒绝
      allowPrivateOrigin: ACTIVATION_ALLOW_PRIVATE_ORIGIN,
      useProxy: true
    })
    const raw = await readTextLimited(res, MAX_RESPONSE_BYTES, '在线复核响应')
    const body = JSON.parse(raw) as { ok?: boolean; attestation?: string; code?: string }
    if (!res.ok || !body.ok || typeof body.attestation !== 'string') {
      const code = body.code || 'ONLINE_VERIFY_FAILED'
      if (code === 'REVOKED' || code === 'SEAT_FULL') {
        const blocked: LicenseOnlineStatus = { status: 'blocked', reason: code, checkedAt: Date.now() }
        clearCachedOnlineState()
        licenseService.setOnlineState(blocked)
        return blocked
      }
      const fallback = loadCachedOnlineState(licensePayload.license_id, fingerprint)
      return { ...fallback, checkedAt: Date.now() }
    }
    const status = evaluateAttestation(body.attestation, licensePayload.license_id, fingerprint, undefined, nonce)
    const withCheckedAt = { ...status, checkedAt: Date.now() }
    saveCachedOnlineState(body.attestation, withCheckedAt)
    licenseService.setOnlineState(withCheckedAt)
    return withCheckedAt
  } catch {
    const fallback = loadCachedOnlineState(licensePayload.license_id, fingerprint)
    return { ...fallback, checkedAt: Date.now() }
  } finally {
    clearTimeout(timer)
  }
}
