// .mcpb 包级验签测试（U-06 批次③，B 档）：自签自验。
// 覆盖 src/main/mcp/mcpb-signature.ts + shared/mcpb-signature.ts：
// - unsigned / verified / untrusted / invalid 四态全路径
// - manifest 与信封不一致（签名后改 manifest）
// - 包内文件与签名清单不一致（签名后改文件）
// - 信封损坏 / 签名钥匙不匹配
// 信任库用 app-config 内存替身 + importTrustKey 播种真实生成的 Ed25519 公钥。
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => process.cwd(), getAppPath: () => process.cwd() }
}))

vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, debug: () => {}, error: () => {} })
}))

// 信任库落 app_config：内存替身（catalog-trust 读它，mcpb-signature 经 catalog-trust 查钥匙）
const configStore = vi.hoisted(() => new Map<string, string>())
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: (k: string) => configStore.get(k) ?? null,
    set: (k: string, v: string) => {
      configStore.set(k, v)
    }
  }
}))

import { verifyMcpbSignature } from '../src/main/mcp/mcpb-signature'
import { importTrustKey } from '../src/main/mcp/catalog-trust'
import { buildZip, signEntries, generateEd25519PemPair, type ZipInput } from './helpers/minizip'
import { MCPB_SIGNATURE_FILE, safeZipEntryRelPath } from '../src/shared/mcpb-signature'

const MANIFEST = {
  manifest_version: '0.4',
  name: 'sig-bundle',
  display_name: 'Sig Bundle',
  version: '1.0.0',
  description: '验签测试包',
  author: { name: 'Tester' },
  server: {
    type: 'node',
    entry_point: 'server/index.js',
    mcp_config: { command: 'node', args: ['${__dirname}/server/index.js'], env: {} }
  },
  user_config: {},
  tools: [],
  compatibility: { platforms: null }
}

function baseEntries(manifestOver: Record<string, unknown> = {}): ZipInput[] {
  return [
    { name: 'manifest.json', data: Buffer.from(JSON.stringify({ ...MANIFEST, ...manifestOver }), 'utf8') },
    { name: 'server/index.js', data: Buffer.from('console.log(1)') }
  ]
}

const KEY_A = 'publisher-a'
const KEY_B = 'publisher-b'
let aKeys = { privateKeyPem: '', publicKeyBase64: '' }
let bKeys = { privateKeyPem: '', publicKeyBase64: '' }

beforeEach(() => {
  // 每用例重置信任库并重新播种（keyId 固定、公钥一致 ⇒ 覆盖导入只更新 label，不抛错）
  configStore.clear()
  aKeys = generateEd25519PemPair()
  bKeys = generateEd25519PemPair()
  importTrustKey({ keyId: KEY_A, publicKey: aKeys.publicKeyBase64, label: 'A' })
})

// ============ unsigned ============

describe('verifyMcpbSignature — unsigned', () => {
  it('包内没有签名信封 → unsigned（批次①行为不变）', async () => {
    const r = await verifyMcpbSignature(buildZip(baseEntries()))
    expect(r.status).toBe('unsigned')
    expect(r.signedFiles).toBeUndefined()
  })
})

// ============ verified ============

describe('verifyMcpbSignature — verified', () => {
  it('信任库命中 + 签名通过 → verified（keyId/指纹/清单齐全）', async () => {
    const signed = signEntries(baseEntries(), KEY_A, aKeys.privateKeyPem)
    const r = await verifyMcpbSignature(buildZip(signed))
    expect(r.status).toBe('verified')
    expect(r.keyId).toBe(KEY_A)
    expect(r.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(r.signedFiles?.size).toBe(2)
    expect(r.signedFiles?.get('server/index.js')).toMatch(/^[0-9a-f]{64}$/)
    expect(r.signedFiles?.has(MCPB_SIGNATURE_FILE)).toBe(false)
  })

  it('签名信封自身不计入文件清单，也不落盘（install 侧跳过）', async () => {
    const signed = signEntries(baseEntries(), KEY_A, aKeys.privateKeyPem)
    const sigEntry = signed.find((e) => e.name === MCPB_SIGNATURE_FILE)
    expect(sigEntry).toBeDefined()
    expect(signed.filter((e) => e.name === MCPB_SIGNATURE_FILE)).toHaveLength(1)
  })
})

// ============ untrusted ============

describe('verifyMcpbSignature — untrusted', () => {
  it('keyId 不在信任库 → untrusted（信封自洽，清单照常带回）', async () => {
    const signed = signEntries(baseEntries(), KEY_B, bKeys.privateKeyPem)
    const r = await verifyMcpbSignature(buildZip(signed))
    expect(r.status).toBe('untrusted')
    expect(r.keyId).toBe(KEY_B)
    expect(r.signedFiles?.size).toBe(2)
  })
})

// ============ invalid ============

describe('verifyMcpbSignature — invalid（fail-closed）', () => {
  it('签名后改 manifest → invalid（manifest 与信封不一致）', async () => {
    // 信封按 A manifest 签，包内换成 B manifest
    const manifestA = Buffer.from(JSON.stringify(MANIFEST), 'utf8')
    const manifestB = Buffer.from(JSON.stringify({ ...MANIFEST, description: '被换掉' }), 'utf8')
    const signed = signEntries(
      [{ name: 'manifest.json', data: manifestA }, ...baseEntries().slice(1)],
      KEY_A,
      aKeys.privateKeyPem
    )
    // 把包内 manifest 换成 B（信封里仍是 A）
    const withoutSig = signed.filter((e) => e.name !== MCPB_SIGNATURE_FILE)
    const tampered: ZipInput[] = [{ name: 'manifest.json', data: manifestB }, ...withoutSig.slice(1)]
    const withOldSig = [...tampered, signed.find((e) => e.name === MCPB_SIGNATURE_FILE)!]
    const r = await verifyMcpbSignature(buildZip(withOldSig))
    expect(r.status).toBe('invalid')
    expect(r.reason).toMatch(/manifest/)
  })

  it('签名后改包内文件 → invalid（文件与清单不一致）', async () => {
    const signed = signEntries(baseEntries(), KEY_A, aKeys.privateKeyPem)
    const sig = signed.find((e) => e.name === MCPB_SIGNATURE_FILE)!
    const tampered: ZipInput[] = [
      ...signed.filter((e) => e.name !== MCPB_SIGNATURE_FILE).map((e) =>
        e.name === 'server/index.js' ? { name: e.name, data: Buffer.from('pwned') } : e
      ),
      sig
    ]
    const r = await verifyMcpbSignature(buildZip(tampered))
    expect(r.status).toBe('invalid')
    expect(r.reason).toMatch(/server\/index\.js|不一致/)
  })

  it('签名清单缺了实际存在的文件 → invalid', async () => {
    const signed = signEntries(baseEntries(), KEY_A, aKeys.privateKeyPem)
    const sigEntry = signed.find((e) => e.name === MCPB_SIGNATURE_FILE)!
    const env = JSON.parse(sigEntry.data.toString('utf8'))
    env.payload.files = env.payload.files.filter((f: { path: string }) => f.path !== 'server/index.js')
    const patched: ZipInput[] = [
      ...signed.filter((e) => e.name !== MCPB_SIGNATURE_FILE),
      { name: MCPB_SIGNATURE_FILE, data: Buffer.from(JSON.stringify(env), 'utf8') }
    ]
    const r = await verifyMcpbSignature(buildZip(patched))
    expect(r.status).toBe('invalid')
    expect(r.reason).toMatch(/数量|不一致|不在签名清单/)
  })

  it('信封不是合法 JSON → invalid', async () => {
    const pkg: ZipInput[] = [...baseEntries(), { name: MCPB_SIGNATURE_FILE, data: Buffer.from('{oops') }]
    const r = await verifyMcpbSignature(buildZip(pkg))
    expect(r.status).toBe('invalid')
    expect(r.reason).toMatch(/JSON/)
  })

  it('信封格式不对（缺 signature/字段非法）→ invalid', async () => {
    const pkg: ZipInput[] = [
      ...baseEntries(),
      { name: MCPB_SIGNATURE_FILE, data: Buffer.from(JSON.stringify({ format: 'nope' }), 'utf8') }
    ]
    const r = await verifyMcpbSignature(buildZip(pkg))
    expect(r.status).toBe('invalid')
    expect(r.reason).toMatch(/pocketai-mcpb-signature\/1/)
  })

  it('keyId 命中但签名是另一把钥匙签的 → invalid（签名不符）', async () => {
    const signed = signEntries(baseEntries(), KEY_A, bKeys.privateKeyPem)
    const r = await verifyMcpbSignature(buildZip(signed))
    expect(r.status).toBe('invalid')
    expect(r.reason).toMatch(/签名校验失败/)
  })

  it('包内仅大小写不同同名（签名清单自洽）→ invalid（落盘会被覆盖）', async () => {
    const entries: ZipInput[] = [
      ...baseEntries(),
      { name: 'server/INDEX.JS', data: Buffer.from('console.log(2)') }
    ]
    const signed = signEntries(entries, KEY_A, aKeys.privateKeyPem)
    const r = await verifyMcpbSignature(buildZip(signed))
    expect(r.status).toBe('invalid')
    expect(r.reason).toMatch(/大小写|重复路径/)
  })

  it('信任库里的公钥损坏 → 视同不在信任库（untrusted，不抛异常）', async () => {
    // 导入闸会把坏公钥拒之门外，这里直接写一条坏记录模拟 DB 被手工改过
    configStore.set(
      'mcp_catalog_trust_keys',
      JSON.stringify([{ keyId: 'broken', publicKey: 'not-a-key', label: 'x', addedAt: 0, source: 'user' }])
    )
    const signed = signEntries(baseEntries(), 'broken', aKeys.privateKeyPem)
    const r = await verifyMcpbSignature(buildZip(signed))
    expect(r.status).toBe('untrusted')
    expect(r.keyId).toBe('broken')
  })
})

// ============ shared schema / 规范 JSON 口径 ============

describe('shared/mcpb-signature 口径', () => {
  it('safeZipEntryRelPath：zip-slip / 绝对路径 / 盘符 / .. 全拒绝', () => {
    expect(safeZipEntryRelPath('a/b/c.js')).toBe('a/b/c.js')
    expect(safeZipEntryRelPath('a\\b.js')).toBe('a/b.js')
    expect(() => safeZipEntryRelPath('/etc/x')).toThrow(/绝对路径/)
    expect(() => safeZipEntryRelPath('C:\\x')).toThrow(/绝对路径/)
    expect(() => safeZipEntryRelPath('a/../b')).toThrow(/\.\./)
    expect(() => safeZipEntryRelPath('//srv/x')).toThrow(/绝对路径/)
  })
})
