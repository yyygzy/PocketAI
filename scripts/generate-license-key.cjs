// 生成 RSA 密钥对，用于 License 离线验签
// 使用方式: node scripts\generate-license-key.js
// 公钥填入 src/main/license/public-key.ts，私钥只在发行侧保存
// U-12 私钥默认写到用户数据目录 ~/.pocketai/license/，绝不进仓库交付树
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
})

// U-12 私钥不再写入仓库内 build/，统一写到用户数据目录
// 发行侧自己保管此文件，绝不入库
const outDir = path.join(os.homedir(), '.pocketai', 'license')
fs.mkdirSync(outDir, { recursive: true, mode: 0o700 })

const privPath = path.join(outDir, 'license-private.pem')
fs.writeFileSync(privPath, privateKey, 'utf8', { mode: 0o600 })

const pubPath = path.join(outDir, 'license-public.pem')
fs.writeFileSync(pubPath, publicKey, 'utf8')

// 提取 PEM 中的 DER 内容，方便嵌入代码
const derB64 = publicKey
  .replace('-----BEGIN PUBLIC KEY-----', '')
  .replace('-----END PUBLIC KEY-----', '')
  .replace(/\s/g, '')

console.log('密钥对已生成:')
console.log(`  ${privPath}  ← 私钥，发行侧保管（mode 0o600，绝不入库）`)
console.log(`  ${pubPath}  ← 公钥，嵌入应用`)
console.log()
console.log('公钥 DER Base64（填入 src/main/license/public-key.ts）:')
console.log(`export const PUBLIC_KEY_DER_B64 = '${derB64}'`)
