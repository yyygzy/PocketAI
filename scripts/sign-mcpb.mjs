#!/usr/bin/env node
// .mcpb 包级签名工具（U-06 批次③，B 档：PockeAI 自建签名信封）——发布侧 CLI。
//
// 用法：
//   node scripts/sign-mcpb.mjs <package.mcpb> <keyId> <ed25519-private-key.pem>
//
// 行为：读入 .mcpb（zip），对「manifest 规范 JSON + 全部包内文件的 SHA-256 清单」
// 做 Ed25519 签名，把信封写进包内 `pocketai-signature.json`，重打包（store 模式）覆盖原文件。
// 客户端验签见 src/main/mcp/mcpb-signature.ts；信封结构与规范 JSON 口径见
// src/shared/mcpb-signature.ts —— 本脚本必须与它们用同一套规则（canonicalJson 递归键排序）。
//
// 私钥只在发布机使用，绝不进仓库（scripts/check-no-private-key.cjs 会扫）。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import * as unzipper from 'unzipper'

const MCPB_SIGNATURE_FILE = 'pocketai-signature.json'
const MCPB_SIGNATURE_FORMAT = 'pocketai-mcpb-signature/1'

// ---- canonicalJson：与 shared/mcp-catalog-trust.ts / shared/mcpb-signature.ts 同一套规则 ----
function sortJsonDeep(value) {
  if (Array.isArray(value)) return value.map(sortJsonDeep)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = sortJsonDeep(value[key])
    return out
  }
  return value
}
const canonicalJson = (value) => JSON.stringify(sortJsonDeep(value)) ?? 'null'

// ---- zip entry 路径归一：与 shared/mcpb-signature.ts 的 safeZipEntryRelPath 同一把尺 ----
function safeZipEntryRelPath(rawName) {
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

// ---- 最小 ZIP 写入器（store 模式）：与 tests 的 minizip 同款 ----
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function buildZip(entries) {
  const locals = []
  const centrals = []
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

// ---- 主流程 ----

function die(msg) {
  console.error(`sign-mcpb: ${msg}`)
  process.exit(1)
}

const [, , pkgPath, keyIdArg, privKeyPath] = process.argv
if (!pkgPath || !keyIdArg || !privKeyPath) {
  die('用法：node scripts/sign-mcpb.mjs <package.mcpb> <keyId> <ed25519-private-key.pem>')
}
const keyId = String(keyIdArg).trim()
if (!/^[A-Za-z0-9_-]+$/.test(keyId) || keyId.length > 64) {
  die('keyId 只能包含字母/数字/下划线/短横线，长度 1-64')
}

let fileBytes
try {
  fileBytes = fs.readFileSync(pkgPath)
} catch {
  die(`读不到包文件：${pkgPath}`)
}

let privateKey
try {
  privateKey = crypto.createPrivateKey(fs.readFileSync(privKeyPath, 'utf8'))
} catch {
  die('私钥无法解析（需要 Ed25519 PEM 私钥）')
}
if (privateKey.asymmetricKeyType !== 'ed25519') {
  die(`私钥类型不对（${privateKey.asymmetricKeyType ?? '未知'}）：只接受 Ed25519`)
}

async function main() {
  const zip = await unzipper.Open.buffer(fileBytes)

  // 收集包内文件（换行符归一路径、剔除旧签名 entry），并取 manifest
  const outEntries = []
  const files = []
  let manifestRaw = null
  for (const f of zip.files) {
    if (f.type === 'Directory') continue
    const rel = safeZipEntryRelPath(f.path)
    if (rel === MCPB_SIGNATURE_FILE) continue
    const data = await f.buffer()
    if (rel === 'manifest.json') {
      try {
        manifestRaw = JSON.parse(data.toString('utf8'))
      } catch {
        die('manifest.json 不是合法 JSON——先修好包再签名')
      }
    }
    files.push({ path: rel, sha256: crypto.createHash('sha256').update(data).digest('hex') })
    outEntries.push({ name: rel, data })
  }
  if (!manifestRaw) die('包内缺少 manifest.json——不是合法的 .mcpb')

  const payload = { manifest: manifestRaw, files }
  const envelope = {
    format: MCPB_SIGNATURE_FORMAT,
    keyId,
    payload,
    signature: crypto
      .sign(null, Buffer.from(canonicalJson({ format: MCPB_SIGNATURE_FORMAT, keyId, payload }), 'utf8'), privateKey)
      .toString('base64url')
  }
  outEntries.push({ name: MCPB_SIGNATURE_FILE, data: Buffer.from(JSON.stringify(envelope, null, 2), 'utf8') })

  const signed = buildZip(outEntries)
  // 原地覆盖（保留原文件权限语义：writeFileSync 即可；签名前的字节已在内存里，出错不落盘）
  fs.writeFileSync(pkgPath, signed)
  console.log(
    `sign-mcpb: 已签名 ${path.basename(pkgPath)} → keyId=${keyId}，覆盖 ${files.length} 个文件的清单，信封 ${MCPB_SIGNATURE_FILE}`
  )
}

main().catch((e) => die(e instanceof Error ? e.message : String(e)))
