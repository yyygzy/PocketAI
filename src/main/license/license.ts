// License 离线验签模块（M4.3 买断制授权）
//
// license.lic 文件格式：
// {
//   "version": 1,
//   "license_id": "LIC-xxxxxxxxxxxx",
//   "owner": "用户名或组织",
//   "issued_at": 1735689600000,
//   "expires_at": 1767225600000, // 使用截止（到期后不再提供付费能力）
//   "updates_until": 1767225600000, // 更新截止（v2 起参与签名；缺失时回退 expires_at）
//   "plan": "pro",              // free / pro / enterprise
//   "features": ["mcp", "agent", "backup", "encryption", "multi-runtime"],
//   "disk_fingerprint": "",     // 硬盘指纹（SHA-256 前 16 位 hex）；空串 = 不绑定设备
//   "signature": "ed25519:<base64(Ed25519 签名)>"  // 新证；历史证为裸 base64(RSA-SHA256)
// }
//
// 验签流程：
// 1. 解析 license JSON，提取除 signature 外的所有字段（含 disk_fingerprint）
// 2. 按 key 字典序拼接规范化字符串（与应用内 SIGN_FIELDS、发行侧 issue-license.js 一致）
// 3. 按签名字段前缀分流：ed25519: → Ed25519 公钥；无前缀 → 历史 RSA-SHA256 公钥。
//    这是**签名算法版本**，与 payload.version / updates_until 的「许可证格式版本」无关。
// 4. 检查 expires_at、plan、features
// 5. disk_fingerprint 非空时与 getDiskFingerprint()（APP_ROOT 所在硬盘）比对

import { createPrivateKey, createPublicKey, createSign, createVerify, sign, verify } from 'node:crypto'
import { ED25519_PUBLIC_KEY_B64, PUBLIC_KEY_DER_B64 } from './public-key'
import { getDiskFingerprint, getDiskFingerprintAsync } from '../steward/hardware'
import { effectiveUpdatesUntil, raiseUpdatesWatermark } from './updates-watermark'
import { errMsg } from '../error'

export type LicensePlan = 'free' | 'pro' | 'enterprise'

/**
 * 更新截止：v2 取签名内的 updates_until；历史许可证回退为 expires_at（不追溯收紧）。
 * 发行侧 issue-license.js 的同名逻辑必须与此保持一致。
 */
export function updatesUntilOf(payload: LicensePayload): number {
  return typeof payload.updates_until === 'number' ? payload.updates_until : payload.expires_at
}

export interface LicensePayload {
  version: number
  license_id: string
  owner: string
  issued_at: number
  /** 使用截止：到点后付费能力失效（数量上限回落免费版等） */
  expires_at: number
  /**
   * 更新截止（v2 起写入并参与签名）。
   * 缺失 = 历史许可证：语义回退为 expires_at（不追溯收紧老用户的更新权益）。
   */
  updates_until?: number
  plan: LicensePlan
  features: string[]
  /**
   * 硬盘指纹绑定（可选，SHA-256 前 16 位 hex）。
   * - 有值：必须与 APP_ROOT 所在物理硬盘序列号的哈希匹配才 valid
   *   （同一硬盘插任意电脑都能通过，符合便携定位；复制到别的硬盘则拒绝）
   * - 无值 / 空串：不绑定设备（向后兼容旧 license）
   */
  disk_fingerprint?: string
}

export interface LicenseFile extends LicensePayload {
  signature: string
}

export interface LicenseOnlineStatus {
  status: 'active' | 'grace' | 'blocked' | 'unknown'
  reason?: string
  seats?: number
  seatIndex?: number
  validUntil?: number
  graceUntil?: number
  checkedAt?: number
}

export interface LicenseStatus {
  /** 是否有有效 License */
  valid: boolean
  /** License 信息（valid=true 时完整，valid=false 时可能不完整） */
  payload?: LicensePayload
  /** 失败原因（valid=false 时有值） */
  error?: string
  /** 签名是否通过 */
  signatureOk: boolean
  /** 使用截止是否已过 */
  expired: boolean
  /** 更新期是否已结束（有效更新期 = max(许可证, 本机高水位)；两者都没有时恒 false） */
  updatesExpired: boolean
  /** 有效更新截止（许可证自带值与本机高水位取较晚者；历史许可证回退为 expires_at） */
  updatesUntil?: number
  /** 服务端在线复核状态（U-11） */
  online?: LicenseOnlineStatus
}

// 需要签名的字段（按 key 字典序）
// v1 = 历史许可证字段集（无 updates_until），v2 = 多一个更新截止。
// 以「文件里是否带 updates_until」决定用哪套字段集：
// - 给 v1 件补字段 ⇒ 签名串不一致，验签失败
// - 从 v2 件删字段 ⇒ 签名串不一致，验签失败
// 因此不能靠「新字段必填」兼容历史件，也不能让删字段回退成永久更新。
const SIGN_FIELDS_V1: (keyof LicensePayload)[] = [
  'disk_fingerprint',
  'expires_at',
  'features',
  'issued_at',
  'license_id',
  'owner',
  'plan',
  'version'
]

const SIGN_FIELDS_V2: (keyof LicensePayload)[] = [
  'disk_fingerprint',
  'expires_at',
  'features',
  'issued_at',
  'license_id',
  'owner',
  'plan',
  'updates_until',
  'version'
]

function signFieldsOf(payload: LicensePayload): (keyof LicensePayload)[] {
  return payload.updates_until === undefined ? SIGN_FIELDS_V1 : SIGN_FIELDS_V2
}

/** 把 License 载荷规范化为可签名字符串 */
function canonicalize(payload: LicensePayload): string {
  const parts: string[] = []
  for (const key of signFieldsOf(payload)) {
    const v = payload[key]
    if (Array.isArray(v)) {
      parts.push(`${key}=${JSON.stringify(v.slice().sort())}`)
    } else {
      parts.push(`${key}=${String(v)}`)
    }
  }
  return parts.join('&')
}

/**
 * 新证签名前缀。base64 字符集不含冒号，历史 RSA 裸签名不可能误入 Ed25519 分支；
 * 反之给 RSA 签名硬加前缀也会在 Ed25519 验签处失败——两版互不串门。
 */
export const ED25519_SIGNATURE_PREFIX = 'ed25519:'

/** 按签名版本分流验签：新证 Ed25519（显式前缀），历史证 RSA-SHA256（裸 base64） */
function verifySignature(signedData: string, signatureB64: string): boolean {
  try {
    if (typeof signatureB64 !== 'string') return false
    if (signatureB64.startsWith(ED25519_SIGNATURE_PREFIX)) {
      // 运维尚未轮换/填入公钥时，新证一律 fail-closed，不悄悄回退到旧 RSA 公钥
      if (!ED25519_PUBLIC_KEY_B64) return false
      const pubKey = createPublicKey({
        key: Buffer.from(ED25519_PUBLIC_KEY_B64, 'base64'),
        format: 'der',
        type: 'spki'
      })
      if (pubKey.asymmetricKeyType !== 'ed25519') return false
      return verify(
        null,
        Buffer.from(signedData, 'utf8'),
        pubKey,
        Buffer.from(signatureB64.slice(ED25519_SIGNATURE_PREFIX.length), 'base64')
      )
    }

    const pubKey = `-----BEGIN PUBLIC KEY-----\n${PUBLIC_KEY_DER_B64}\n-----END PUBLIC KEY-----`
    const rsaVerify = createVerify('RSA-SHA256')
    rsaVerify.update(signedData)
    rsaVerify.end()
    return rsaVerify.verify(pubKey, Buffer.from(signatureB64, 'base64'))
  } catch {
    return false
  }
}

export class LicenseService {
  /**
   * @param watermarkPath 本机更新期高水位文件路径。
   *   缺省 = app.getPath('userData')；测试可传临时目录，避免写真实应用数据。
   */
  constructor(private readonly watermarkPath?: string | null) {}

  private current: LicensePayload | null = null
  /**
   * 最近一次「签名通过但已过使用截止」的许可证。
   * 保留它只为让重启后仍能显示「已过期（日期）」而不是「未激活」；
   * 不得用于 hasFeature / 数量门控等任何授权判定。
   */
  private expiredPayload: LicensePayload | null = null
  private lastError: string | null = null
  /** U-11 服务端在线复核状态；由 online-state 模块在启动/复核后注入 */
  private onlineState: LicenseOnlineStatus | null = null

  setOnlineState(state: LicenseOnlineStatus | null): void {
    this.onlineState = state
  }

  getOnlineState(): LicenseOnlineStatus | null {
    return this.onlineState
  }

  private onlineBlockReason(): string | undefined {
    return this.onlineState?.status === 'blocked'
      ? this.onlineState.reason || '在线授权校验未通过'
      : undefined
  }

  /** 加载失败一律清掉上一次的有效授权：状态回 invalid，不能继续按旧证放行 */
  private failInvalid(message: string): { ok: false; status: LicenseStatus } {
    this.current = null
    this.expiredPayload = null
    this.lastError = message
    return { ok: false, status: this.buildStatus(false) }
  }

  /** 从 license.lic 文件加载并验签 */
  loadFromFile(filePath: string): LicenseStatus {
    try {
      const fs = require('node:fs') as typeof import('node:fs')
      const raw = fs.readFileSync(filePath, 'utf8')
      return this.loadFromString(raw)
    } catch (e) {
      return this.failInvalid(`读取文件失败: ${errMsg(e)}`).status
    }
  }

  /**
   * 文件加载的异步版：读盘与硬盘指纹都不再阻塞主线程。
   * 判定顺序、验签口径、绑定比对与同步版完全一致，只是把两步 IO 变成 await。
   */
  async loadFromFileAsync(filePath: string): Promise<LicenseStatus> {
    try {
      const fs = require('node:fs') as typeof import('node:fs')
      const raw = await fs.promises.readFile(filePath, 'utf8')
      return await this.loadFromStringAsync(raw)
    } catch (e) {
      return this.failInvalid(`读取文件失败: ${errMsg(e)}`).status
    }
  }

  /** 从字符串加载并验签 */
  loadFromString(content: string): LicenseStatus {
    const parsed = this.parseAndVerify(content)
    if (!parsed.ok) return parsed.status
    return this.applyVerified(parsed.payload, getDiskFingerprint)
  }

  /**
   * 字符串加载的异步版：只在许可证确实声明了硬盘绑定时才去取指纹（与同步版的惰性时机一致），
   * 取指纹走 getDiskFingerprintAsync()，避免 PowerShell 把主线程钉住。
   */
  async loadFromStringAsync(content: string): Promise<LicenseStatus> {
    const parsed = this.parseAndVerify(content)
    if (!parsed.ok) return parsed.status
    const bound = String(parsed.payload.disk_fingerprint ?? '').trim()
    const localFp = bound ? await getDiskFingerprintAsync() : null
    return this.applyVerified(parsed.payload, () => localFp)
  }

  /** 步骤 1–2：解析、必填字段、签名。不涉及硬件，纯字符串计算 */
  private parseAndVerify(
    content: string
  ): { ok: true; payload: LicensePayload } | { ok: false; status: LicenseStatus } {
    let file: LicenseFile
    try {
      file = JSON.parse(content) as LicenseFile
    } catch (e) {
      return this.failInvalid(`JSON 解析失败: ${errMsg(e)}`)
    }
    // JSON.parse('null') 合法但后续字段检查会抛 TypeError，须按 fail-closed 返回 invalid
    if (file === null || typeof file !== 'object' || Array.isArray(file)) {
      return this.failInvalid('License 文件内容不是对象')
    }

    // 1. 必填字段检查（v1 字段集始终必填；updates_until 可选，存在则必须合法）
    const missing = SIGN_FIELDS_V1.filter((k) => (file as unknown as Record<string, unknown>)[k] === undefined)
    if (missing.length > 0) {
      return this.failInvalid(`License 缺少字段: ${missing.join(', ')}`)
    }
    if (
      file.updates_until !== undefined &&
      !(typeof file.updates_until === 'number' && Number.isFinite(file.updates_until))
    ) {
      return this.failInvalid('License 的 updates_until 字段无效（应为时间戳）')
    }

    const payload: LicensePayload = {
      version: file.version,
      license_id: file.license_id,
      owner: file.owner,
      issued_at: file.issued_at,
      expires_at: file.expires_at,
      ...(file.updates_until !== undefined ? { updates_until: file.updates_until } : {}),
      plan: file.plan,
      features: file.features,
      // 必须参与规范化签名（SIGN_FIELDS_V1/V2 都含此字段）；缺省按空串处理 = 不绑定设备
      disk_fingerprint: String(file.disk_fingerprint ?? '')
    }

    // 2. 签名验证
    const signedData = canonicalize(payload)
    const signatureOk = verifySignature(signedData, file.signature)
    if (!signatureOk) {
      return this.failInvalid('License 签名校验失败（文件可能被篡改或公钥不匹配）')
    }

    return { ok: true, payload }
  }

  /**
   * 步骤 3–4：使用截止与设备绑定，并落 current/expiredPayload。
   * @param resolveLocalFp 本机指纹的取值器。同步路径传 getDiskFingerprint（惰性、有缓存），
   *   异步路径传一个已取好的闭包——两条路的比对与报错口径必须是同一份代码。
   */
  private applyVerified(payload: LicensePayload, resolveLocalFp: () => string | null): LicenseStatus {
    // 3. 使用截止检查
    const now = Date.now()
    const expired = now > payload.expires_at
    if (expired) {
      this.lastError = `License 已于 ${new Date(payload.expires_at).toLocaleString('zh-CN')} 过期`
      // 过期 license 不写入 current：否则 getStatus/hasFeature 会把它当有效授权。
      // 但保留在 expiredPayload 里，重启后仍能向 UI 说明「已过期」而不是「未激活」。
      this.current = null
      this.expiredPayload = payload
      // 已过使用截止但仍在本机合法：把它的更新期记入高水位（设备绑定必须匹配，
      // 避免把别台机器的许可证算到这台头上）。
      if (this.fingerprintMatches(payload, resolveLocalFp)) this.rememberUpdates(payload)
      return this.buildStatus(false, payload, expired)
    }

    // 4. 设备绑定检查：license 声明了硬盘指纹时，必须与 APP_ROOT 所在硬盘一致
    //    （同一 U 盘插任意电脑都通过；复制 license 到别的硬盘则拒绝）
    const bound = String(payload.disk_fingerprint ?? '').trim().toLowerCase()
    if (bound) {
      const localFp = resolveLocalFp()
      if (!localFp || localFp !== bound) {
        this.lastError = `License 与当前硬盘不匹配（本机指纹: ${localFp ?? '无法读取'}），请联系卖家换绑`
        // 同上：绑定不匹配的 license 不得进入 current（避免换盘后仍享授权）
        this.current = null
        this.expiredPayload = null
        return this.buildStatus(false, payload)
      }
    }

    // 全部通过
    this.current = payload
    this.expiredPayload = null
    this.lastError = null
    // 老用户升级到本版本时，用当前许可证初始化本机高水位；之后清除许可证也不会退回免费态。
    this.rememberUpdates(payload)
    return this.buildStatus(true, payload, false)
  }

  /** 返回当前 License 状态（不触发验签）；§393：运行时重判 expires_at */
  getStatus(): LicenseStatus {
    if (this.current && Date.now() > this.current.expires_at) {
      this.expiredPayload = this.current
      this.current = null
      this.lastError = `License 已于 ${new Date(this.expiredPayload.expires_at).toLocaleString('zh-CN')} 过期`
    }
    if (this.current) return this.buildStatus(true, this.current, false)
    if (this.expiredPayload) return this.buildStatus(false, this.expiredPayload, true)
    return this.buildStatus(false, undefined, false)
  }

  /** 清除当前 License */
  clear(): void {
    this.current = null
    this.expiredPayload = null
    this.lastError = null
    // 注意：不清本机更新期高水位——清除许可证不应让人重新获得更新权益。
  }

  private bootLoad: Promise<unknown> | null = null

  /**
   * 登记启动期那次异步加载，让此期间到达的状态查询等它出结果。
   * 为什么需要：绑盘指纹在慢机器上要 20s+，boot 不能等（托盘/隐私锁/提醒都被它拖着），
   * 但「还没验完」不能对 UI 说成「未激活」——查询侧等这一趟即可。
   */
  trackBootLoad(task: Promise<unknown>): void {
    this.bootLoad = task.catch(() => undefined)
  }

  /** 等启动期加载结束（没有在跑的加载就立即返回）；失败不抛，状态由 getStatus 反映 */
  async waitForBootLoad(): Promise<void> {
    const pending = this.bootLoad
    if (!pending) return
    try {
      await pending
    } catch {
      /* 已由 lastError 反映 */
    }
    this.bootLoad = null
  }

  /** 许可证声明的硬盘指纹是否与本机一致（未绑定 = 一致） */
  private fingerprintMatches(payload: LicensePayload, resolveLocalFp: () => string | null): boolean {
    const bound = String(payload.disk_fingerprint ?? '').trim().toLowerCase()
    if (!bound) return true
    const localFp = resolveLocalFp()
    return !!localFp && localFp === bound
  }

  /** 把许可证的更新期抬入本机高水位（只增不减） */
  private rememberUpdates(payload: LicensePayload): void {
    raiseUpdatesWatermark(updatesUntilOf(payload), this.watermarkPath)
  }

  /** 检查某个功能是否解锁；§393：过期即回 false；U-11：在线封禁/席位失效即回 false */
  hasFeature(feature: string): boolean {
    if (!this.current || Date.now() > this.current.expires_at) return false
    if (this.onlineBlockReason()) return false
    return this.current.features.includes(feature) || this.current.plan === 'enterprise'
  }

  /** 功能门控：无 License 时返回 free 级别 */
  private buildStatus(
    valid: boolean,
    payload?: LicensePayload,
    expired = false
  ): LicenseStatus {
    // 有效更新期 = max(许可证自带更新期, 本机高水位)。没有许可证但本机记录过更新期时，
    // 仍按记录判定——这正是「清除许可证/文件丢失后不回到免费更新态」的落点。
    const updatesUntil = effectiveUpdatesUntil(
      payload ? updatesUntilOf(payload) : undefined,
      this.watermarkPath
    )
    const blockReason = this.onlineBlockReason()
    return {
      valid: valid && !blockReason,
      payload,
      error: blockReason ?? (valid ? undefined : this.lastError ?? '未找到有效 License'),
      online: this.onlineState ?? undefined,
      signatureOk: valid || this.lastError?.includes('签名校验失败') !== true && payload !== undefined,
      expired,
      updatesUntil,
      // 停更不停用：更新期只影响更新通道，不参与 hasFeature / 数量门控
      updatesExpired: updatesUntil !== undefined && Date.now() > updatesUntil
      // 注意：此处不能返回 hasFeature 等函数——IPC 结构化克隆无法序列化函数，
      // 会报 “An object could not be cloned”。功能门控走 license:has-feature 通道。
    }
  }

  /**
   * 生成 license.lic（仅发行侧用，私钥不嵌入应用）。
   * 私钥类型决定签名版本：Ed25519 → 带前缀的新格式；其它（历史 RSA）→ 裸 base64 旧格式。
   */
  static generateLicense(
    privateKeyPem: string,
    payload: LicensePayload
  ): string {
    const signedData = canonicalize(payload)
    const privateKey = createPrivateKey(privateKeyPem)
    let signature: string
    if (privateKey.asymmetricKeyType === 'ed25519') {
      signature = ED25519_SIGNATURE_PREFIX +
        sign(null, Buffer.from(signedData, 'utf8'), privateKey).toString('base64')
    } else {
      const rsaSign = createSign('RSA-SHA256')
      rsaSign.update(signedData)
      rsaSign.end()
      signature = rsaSign.sign(privateKeyPem).toString('base64')
    }
    return JSON.stringify({ ...payload, signature }, null, 2)
  }
}

export const licenseService = new LicenseService()

// ---------- 免费版（Lite）数量门控 ----------
// 免费版（无 License 或 plan=free）限制自建资源数量；pro/enterprise 不受限。
// 门控在 IPC 层调用（ASSISTANT_SAVE / ASSISTANT_DUPLICATE / KB_SAVE）。
export const LITE_LIMITS = {
  assistants: 3, // 用户自建助手（内置助手不计）
  knowledgeBases: 1
} as const

function isPaidPlan(): boolean {
  const cur = licenseService.getStatus()
  return !!cur.valid && (cur.payload?.plan === 'pro' || cur.payload?.plan === 'enterprise')
}

export function assertCanCreateAssistant(nonBuiltinCount: number): void {
  if (isPaidPlan()) return
  if (nonBuiltinCount >= LITE_LIMITS.assistants) {
    throw new Error(
      `免费版最多创建 ${LITE_LIMITS.assistants} 个助手，激活专业版后解除限制（设置 → 授权与路径）`
    )
  }
}

export function assertCanCreateKb(count: number): void {
  if (isPaidPlan()) return
  if (count >= LITE_LIMITS.knowledgeBases) {
    throw new Error(
      `免费版最多创建 ${LITE_LIMITS.knowledgeBases} 个知识库，激活专业版后解除限制（设置 → 授权与路径）`
    )
  }
}
