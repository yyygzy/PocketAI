// .mcpb 包级验签（U-06 批次③，B 档）。复用连接器目录的 Ed25519 信任库。
//
// 语义（fail-closed，见 shared/mcpb-signature.ts）：
//  · unsigned  —— 包内没有签名信封，与批次①行为完全一致；
//  · invalid   —— 信封损坏 / manifest 与信封不一致 / 包内文件与签名清单不一致 /
//                 签名不符 ⇒ 安装器必须拒装；
//  · untrusted —— 信封自洽但 keyId 不在本地信任库 ⇒ 安装器按未验证来源处理并明示；
//  · verified  —— 信任库命中且 Ed25519 验签通过 ⇒ 安装页展示「已验证发布者」。
//
// install 不信任 inspect：安装器对同一 fileBytes 重跑本函数，解包循环再按
// signedFiles 逐 entry 复核 SHA-256（写盘前最后一道）。
import * as unzipper from 'unzipper'
import { createHash, verify as cryptoVerify } from 'node:crypto'
import {
  MCPB_SIGNATURE_FILE,
  MCPB_SIGNATURE_FORMAT,
  assertNoCaseInsensitiveZipCollisions,
  mcpbSignatureEnvelopeSchema,
  mcpbSignatureSigningInput,
  safeZipEntryRelPath
} from '../../shared/mcpb-signature'
import { findTrustedKeyPem } from './catalog-trust'
import { readEntryBounded } from './zip-entry'

/** 单 entry 读取上限（与 mcpb-install 的解压炸弹闸同量级） */
const MAX_ENTRY_BYTES = 128 * 1024 * 1024
/** 签名信封 JSON 本体上限 */
const MAX_SIGNATURE_JSON_BYTES = 1024 * 1024

export interface McpbSignatureResult {
  status: 'unsigned' | 'verified' | 'untrusted' | 'invalid'
  /** verified/untrusted 时的签名者 keyId */
  keyId?: string
  /** verified 时的公钥指纹（SHA-256(SPKI DER)，界面人工核对用） */
  fingerprint?: string
  /** invalid 时的人话原因（直接进 IPC 失败面/界面） */
  reason?: string
  /**
   * 信封声明的文件清单（path → sha256）。
   * verified/untrusted 都带：解包循环按它逐 entry 复核（untrusted 时清单未被
   * 信任根认证，但与实际包内文件不一致仍按 invalid 拒装——包自相矛盾）。
   */
  signedFiles?: Map<string, string>
}

function invalid(reason: string): McpbSignatureResult {
  return { status: 'invalid', reason: `包级签名无效，已拒绝安装：${reason}` }
}

/**
 * 对整个 .mcpb 文件字节做包级验签。
 * 独立重开 zip：调用方（inspect/install）拿到的是同一份 fileBytes，这里不信任
 * 任何上游的解析结论（两段式口径与 mcpb-install 一致）。
 */
export async function verifyMcpbSignature(fileBytes: Buffer): Promise<McpbSignatureResult> {
  const zip = await unzipper.Open.buffer(fileBytes)

  const sigEntry = zip.files.find(
    (f) => f.type !== 'Directory' && safeZipEntryRelPath(f.path) === MCPB_SIGNATURE_FILE
  )
  if (!sigEntry) return { status: 'unsigned' }

  // 带信封的包还要独立复核一次路径唯一性：验签器可能被单独调用，不能只靠安装器的 openMcpb
  try {
    assertNoCaseInsensitiveZipCollisions(
      zip.files.filter((f) => f.type !== 'Directory').map((f) => safeZipEntryRelPath(f.path))
    )
  } catch (e) {
    return invalid(e instanceof Error ? e.message : String(e))
  }

  // 形状校验
  let sigBytes: Buffer
  try {
    sigBytes = await readEntryBounded(sigEntry, MAX_SIGNATURE_JSON_BYTES)
  } catch (e) {
    return invalid(`签名信封读取失败：${e instanceof Error ? e.message : String(e)}`)
  }
  let rawEnvelope: unknown
  try {
    rawEnvelope = JSON.parse(sigBytes.toString('utf8'))
  } catch {
    return invalid('签名信封不是合法 JSON')
  }
  const parsed = mcpbSignatureEnvelopeSchema.safeParse(rawEnvelope)
  if (!parsed.success) {
    return invalid(`签名信封格式不正确（需要 ${MCPB_SIGNATURE_FORMAT} 信封）`)
  }
  const envelope = parsed.data

  // manifest 一致性：信封里声明的 manifest 必须与包内 manifest.json 逐字一致
  const manifestEntry = zip.files.find(
    (f) => f.type !== 'Directory' && safeZipEntryRelPath(f.path) === 'manifest.json'
  )
  if (!manifestEntry) return invalid('包内缺少 manifest.json')
  let manifestBytes: Buffer
  try {
    manifestBytes = await readEntryBounded(manifestEntry, MAX_ENTRY_BYTES)
  } catch (e) {
    return invalid(`manifest.json 读取失败：${e instanceof Error ? e.message : String(e)}`)
  }
  let actualManifest: unknown
  try {
    actualManifest = JSON.parse(manifestBytes.toString('utf8'))
  } catch {
    return invalid('manifest.json 不是合法 JSON')
  }
  if (canonicalJson(actualManifest) !== canonicalJson(envelope.payload.manifest)) {
    return invalid('manifest.json 与签名信封不一致（包内容在签名后被改动）')
  }

  // 文件清单与实际 entries 逐一对账（签名信封自身不计入）
  const actualFiles = new Map<string, string>()
  for (const f of zip.files) {
    if (f.type === 'Directory') continue
    let rel: string
    try {
      rel = safeZipEntryRelPath(f.path)
    } catch (e) {
      return invalid(e instanceof Error ? e.message : String(e))
    }
    if (rel === MCPB_SIGNATURE_FILE) continue
    let data: Buffer
    try {
      data = await readEntryBounded(f, MAX_ENTRY_BYTES)
    } catch (e) {
      return invalid(`包内文件读取失败（${rel}）：${e instanceof Error ? e.message : String(e)}`)
    }
    actualFiles.set(rel, createHash('sha256').update(data).digest('hex'))
  }

  try {
    assertNoCaseInsensitiveZipCollisions(envelope.payload.files.map((f) => f.path))
  } catch (e) {
    return invalid(e instanceof Error ? e.message : String(e))
  }
  const signedFiles = new Map<string, string>()
  for (const item of envelope.payload.files) {
    if (item.path === MCPB_SIGNATURE_FILE || signedFiles.has(item.path)) {
      return invalid('签名清单里的文件路径重复或非法')
    }
    signedFiles.set(item.path, item.sha256)
  }
  if (signedFiles.size !== actualFiles.size) {
    return invalid('包内文件数量与签名清单不一致')
  }
  for (const [rel, hash] of actualFiles) {
    const expected = signedFiles.get(rel)
    if (!expected) return invalid(`包内文件不在签名清单里：${rel}`)
    if (expected !== hash) return invalid(`包内文件与签名清单不一致：${rel}`)
  }

  // 信任库
  const trusted = findTrustedKeyPem(envelope.keyId)
  if (!trusted) {
    return { status: 'untrusted', keyId: envelope.keyId, signedFiles }
  }

  // Ed25519 验签（与目录信封同一套：规范 JSON 字节 + base64url 签名）
  let ok = false
  try {
    ok = cryptoVerify(
      null,
      Buffer.from(mcpbSignatureSigningInput(envelope), 'utf8'),
      trusted.pem,
      Buffer.from(envelope.signature, 'base64url')
    )
  } catch {
    ok = false
  }
  if (!ok) {
    return invalid('签名校验失败：内容与签名不一致')
  }

  return { status: 'verified', keyId: envelope.keyId, fingerprint: trusted.fingerprint, signedFiles }
}

/** 与 shared/mcp-catalog-trust.ts 的 canonicalJson 同源（信封与 manifest 比较都按规范 JSON） */
function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJsonDeep(value)) ?? 'null'
}

function sortJsonDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonDeep)
  if (value && typeof value === 'object') {
    const src = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(src).sort()) out[key] = sortJsonDeep(src[key])
    return out
  }
  return value
}
