// 测试专用：最小 ZIP 写入器（store 模式）+ .mcpb 包级签名 helper。
// 与 src/main/mcp/mcpb-signature.ts、scripts/sign-mcpb.mjs 用同一套规范 JSON 口径。
import crypto from 'node:crypto'
import { MCPB_SIGNATURE_FILE, MCPB_SIGNATURE_FORMAT, safeZipEntryRelPath } from '../../src/shared/mcpb-signature'
import { canonicalJson } from '../../src/shared/mcp-catalog-trust'

export interface ZipInput {
  name: string
  data: Buffer
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** store 模式 ZIP：本地头 + 数据 + 中央目录 + EOCD（名字可含 ../，供恶意用例用） */
export function buildZip(entries: ZipInput[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const nameBytes = Buffer.from(e.name, 'utf8')
    const crc = crc32(e.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(e.data.length, 18)
    local.writeUInt32LE(e.data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, nameBytes, e.data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(e.data.length, 20)
    central.writeUInt32LE(e.data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBytes)
    offset += 30 + nameBytes.length + e.data.length
  }
  const centralStart = offset
  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(centralStart, 16)
  return Buffer.concat([...locals, centralBuf, eocd])
}

export interface SignOptions {
  /** 覆盖签名信封 payload 里的 manifest（默认取包内 manifest.json 原文）——构造「签名与包内容不一致」用例 */
  envelopeManifest?: unknown
  /** 只签 manifest 不写文件清单（构造清单缺失用例） */
  omitFiles?: boolean
}

/** 给 entries 追加 pocketai-signature.json（Ed25519，base64url 86 字符） */
export function signEntries(
  entries: ZipInput[],
  keyId: string,
  privateKeyPem: string,
  opts: SignOptions = {}
): ZipInput[] {
  const manifestEntry = entries.find((e) => e.name.replace(/\\/g, '/') === 'manifest.json')
  if (!manifestEntry) throw new Error('entries 缺少 manifest.json')
  const manifest = JSON.parse(manifestEntry.data.toString('utf8'))
  const files = opts.omitFiles
    ? []
    : entries
        .filter((e) => e.name.replace(/\\/g, '/') !== MCPB_SIGNATURE_FILE)
        .map((e) => ({ path: safeZipEntryRelPath(e.name), sha256: crypto.createHash('sha256').update(e.data).digest('hex') }))
  const payload = { manifest: opts.envelopeManifest ?? manifest, files }
  const input = canonicalJson({ format: MCPB_SIGNATURE_FORMAT, keyId, payload })
  const signature = crypto
    .sign(null, Buffer.from(input, 'utf8'), crypto.createPrivateKey(privateKeyPem))
    .toString('base64url')
  return [
    ...entries,
    { name: MCPB_SIGNATURE_FILE, data: Buffer.from(JSON.stringify({ format: MCPB_SIGNATURE_FORMAT, keyId, payload, signature }), 'utf8') }
  ]
}

/** 生成 Ed25519 密钥对（PEM），测试自签自验用 */
export function generateEd25519PemPair(): { privateKeyPem: string; publicKeyBase64: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  return {
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    publicKeyBase64: publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  }
}
