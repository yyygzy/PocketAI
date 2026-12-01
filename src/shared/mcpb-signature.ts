// .mcpb 包级签名信封（U-06 批次③，B 档：PockeAI 自建签名信封）。
//
// 形态：包内伴随文件 `pocketai-signature.json`，覆盖 manifest 规范 JSON +
// 全部包内文件的 SHA-256 清单 —— 单文件拖入的安装体验不变，签名随包走。
// 钥匙与验签复用连接器目录那套 Ed25519 信任库（catalog-trust / catalog-trust-keys）：
//  · 信任库默认空，用户导入发布者公钥后才能验签通过；
//  · 验签语义 fail-closed：信封损坏 / manifest 与信封不一致 / 包内文件与签名清单
//    不一致 / 签名不符 ⇒ 一律按 invalid 拒装；
//  · keyId 不在信任库但信封自洽 ⇒ untrusted（按未验证来源处理，可安装但界面明示）；
//  · 无信封 ⇒ unsigned（与批次①行为完全一致，未知来源警告照旧）。
//
// 发布侧签名工具见 scripts/sign-mcpb.mjs（规范 JSON 必须与本文件 canonicalJson 同源）。
import { z } from 'zod'
import { canonicalJson } from './mcp-catalog-trust'

export const MCPB_SIGNATURE_FILE = 'pocketai-signature.json'
export const MCPB_SIGNATURE_FORMAT = 'pocketai-mcpb-signature/1'

const KEY_ID_PATTERN = /^[A-Za-z0-9_-]+$/

/** 签名清单里的单个文件（路径为归一化后的包内相对路径） */
export const mcpbSignedFileInfoSchema = z.object({
  path: z.string().min(1).max(512),
  sha256: z.string().regex(/^[0-9a-f]{64}$/)
})

/**
 * 信封结构（验签前只做形状校验，字段一律按不可信数据）。
 * `payload.manifest` 保持 unknown：必须与包内 manifest.json 的规范 JSON 逐字一致才算自洽。
 */
export const mcpbSignatureEnvelopeSchema = z.object({
  format: z.literal(MCPB_SIGNATURE_FORMAT),
  keyId: z.string().min(1).max(64).regex(KEY_ID_PATTERN),
  payload: z.object({
    manifest: z.unknown(),
    files: z.array(mcpbSignedFileInfoSchema).max(20000)
  }),
  /** Ed25519 签名：64 字节 → base64url 86 字符（无填充），与目录信封同款 */
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/)
})

export interface McpbSignedFileInfo {
  path: string
  sha256: string
}

export interface McpbSignatureEnvelope {
  format: typeof MCPB_SIGNATURE_FORMAT
  keyId: string
  payload: { manifest: unknown; files: McpbSignedFileInfo[] }
  signature: string
}

/** 签名覆盖的字节：信封去掉 signature 后的规范 JSON（递归键排序，与目录信封同一套规则） */
export function mcpbSignatureSigningInput(envelope: Omit<McpbSignatureEnvelope, 'signature'>): string {
  return canonicalJson({
    format: envelope.format,
    keyId: envelope.keyId,
    payload: envelope.payload
  })
}

/**
 * zip entry 名归一后做 zip-slip / 绝对路径 / 盘符检查；违规直接抛错。
 * 验签器与安装器共用同一把尺（签名清单里的 path 也是归一化形态）。
 */
export function safeZipEntryRelPath(rawName: string): string {
  const name = rawName.replace(/\\/g, '/')
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.startsWith('//')) {
    throw new Error(`包内出现绝对路径 entry，已拒绝: ${rawName}`)
  }
  const segments = name.split('/')
  if (segments.some((s) => s === '..')) {
    throw new Error(`包内出现 .. 路径段，已拒绝: ${rawName}`)
  }
  return segments.filter((s) => s !== '').join('/')
}
