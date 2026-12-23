// .mcpb 安装服务测试（U-06 批次①）：真实 zip 解包 + zip-slip / 资源闸 / 落库收口。
// 测试自建 store 模式（不压缩）的最小 zip 写入器——可控构造恶意 entry（../ 越界），
// unzipper 只负责读。mcpServerRepo / portable 用内存与临时目录替身。
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { readPreloadSource } from './helpers/preload-source'
import os from 'node:os'

// 临时 bundles 根（vi.hoisted 里只能用全局 process）
const dirs = vi.hoisted(() => ({
  root: process.cwd().replace(/\\/g, '/') + '/tmp-mcpb-install-test/bundles'
}))

// logger（经 mcpb-install 间接引入）顶层读 electron.app；与 mcp-manager.test 同款桩
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => process.cwd(), getAppPath: () => process.cwd() }
}))

vi.mock('../src/main/portable', () => ({
  MCP_EXTENSIONS_DIR: dirs.root
}))

const repoMock = vi.hoisted(() => ({
  records: [] as Array<Record<string, unknown>>
}))

vi.mock('../src/main/db/repositories/mcp-server.repo', () => ({
  mcpServerRepo: {
    list: () => repoMock.records.slice(),
    get: (id: string) => repoMock.records.find((r) => r.id === id) ?? null,
    save: (input: Record<string, unknown>) => {
      const rec = { ...input, id: `srv-${repoMock.records.length + 1}` }
      repoMock.records.push(rec)
      return rec
    }
  }
}))

// 信任库落 app_config（批次③验签链经 catalog-trust 读它）：内存替身
const configStore = vi.hoisted(() => new Map<string, string>())
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: (k: string) => configStore.get(k) ?? null,
    set: (k: string, v: string) => {
      configStore.set(k, v)
    }
  }
}))

import { inspectMcpbFile, installMcpbFile } from '../src/main/mcp/mcpb-install'
import { buildZip, signEntries, generateEd25519PemPair, type ZipInput } from './helpers/minizip'
import { importTrustKey } from '../src/main/mcp/catalog-trust'
import { MCPB_SIGNATURE_FILE } from '../src/shared/mcpb-signature'

const MANIFEST = {
  manifest_version: '0.4',
  name: 'hello-bundle',
  display_name: 'Hello Bundle',
  version: '1.0.0',
  description: '测试包',
  author: { name: 'Tester' },
  server: {
    type: 'node',
    entry_point: 'server/index.js',
    mcp_config: {
      command: 'node',
      args: ['${__dirname}/server/index.js'],
      env: { API_KEY: '${user_config.apiKey}', HOME_DIR: '${HOME}' }
    }
  },
  user_config: {
    apiKey: { type: 'string', title: 'API Key', description: 'd', sensitive: true, required: true }
  },
  tools: [{ name: 'get_x', description: 'x' }],
  compatibility: { platforms: ['win32', 'darwin', 'linux'] }
}

function manifestBuffer(over: Record<string, unknown> = {}): Buffer {
  return Buffer.from(JSON.stringify({ ...MANIFEST, ...over }), 'utf8')
}

const tmpRoot = process.cwd().replace(/\\/g, '/') + '/tmp-mcpb-install-test'
let tmpDir = ''

beforeAll(() => {
  fs.mkdirSync(dirs.root, { recursive: true })
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpb-pkg-'))
})

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

async function writePkg(name: string, entries: ZipInput[]): Promise<string> {
  const p = path.join(tmpDir, name)
  fs.writeFileSync(p, buildZip(entries))
  return p
}

describe('inspectMcpbFile', () => {
  it('读 manifest → 预览含默认值代入的启动命令与自申报工具', async () => {
    const p = await writePkg('hello.mcpb', [
      { name: 'manifest.json', data: manifestBuffer() },
      { name: 'server/index.js', data: Buffer.from('console.log(1)') }
    ])
    const r = await inspectMcpbFile(p)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.manifest.displayName).toBe('Hello Bundle')
    expect(r.platformSupported).toBe(true)
    // 预览只含命令行+args（env 不进命令行展示）；apiKey 只在 env 里
    expect(r.previewLaunch).toContain('node')
    expect(r.previewLaunch).toContain('server/index.js')
  })

  it('缺 manifest.json / 坏 JSON / 非法字段分别给出可读错误', async () => {
    const noManifest = await writePkg('no-manifest.mcpb', [
      { name: 'server/index.js', data: Buffer.from('x') }
    ])
    const a = await inspectMcpbFile(noManifest)
    if (a.ok) throw new Error('应该失败')
    expect(a.error).toMatch(/manifest\.json/)

    const badJson = await writePkg('bad-json.mcpb', [
      { name: 'manifest.json', data: Buffer.from('{oops') }
    ])
    const b = await inspectMcpbFile(badJson)
    if (b.ok) throw new Error('应该失败')
    expect(b.error).toMatch(/JSON/)

    const badType = await writePkg('uv.mcpb', [
      { name: 'manifest.json', data: manifestBuffer({ server: { ...MANIFEST.server, type: 'uv' } }) }
    ])
    const c = await inspectMcpbFile(badType)
    if (c.ok) throw new Error('应该失败')
    expect(c.error).toMatch(/uv/)
  })
})

describe('installMcpbFile', () => {
  it('端到端：解包落盘 + user_config 代入 env + 落库（trustReadOnly 强制 false）', async () => {
    const p = await writePkg('ok.mcpb', [
      { name: 'manifest.json', data: manifestBuffer() },
      { name: 'server/index.js', data: Buffer.from('console.log(1)') }
    ])
    const r = await installMcpbFile(p, { apiKey: 'sk-secret-1' })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.serverName).toBe('Hello Bundle')
    expect(r.launch.env.API_KEY).toBe('sk-secret-1')
    // args 里的 ${__dirname} 指向 bundles 目录，文件真的落了盘（分隔符按平台归一）
    expect(r.launch.args[0]).toMatch(/bundles[/\\]hello-bundle-1\.0\.0-.+[/\\]server[/\\]index\.js/)
    expect(fs.existsSync(r.launch.args[0]!)).toBe(true)
    const rec = repoMock.records[0]!
    expect(rec.trustReadOnly).toBe(false)
    expect(rec.runtime).toBe('node')
  })

  it('zip-slip：.. 越界 entry 拒绝，且不写出解包目录', async () => {
    const p = await writePkg('evil.mcpb', [
      { name: 'manifest.json', data: manifestBuffer({ name: 'evil-bundle' }) },
      { name: '../evil.txt', data: Buffer.from('pwn') }
    ])
    const r = await installMcpbFile(p, { apiKey: 'x' })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toMatch(/\.\./)
    expect(fs.existsSync(path.resolve(dirs.root, '../evil.txt'))).toBe(false)
  })

  it('大小写同名 entry 拒绝：哈希对账会双双通过，但 Windows 上后写的会覆盖先写的', async () => {
    const p = await writePkg('case-collision.mcpb', [
      { name: 'manifest.json', data: manifestBuffer({ name: 'case-bundle' }) },
      { name: 'server/index.js', data: Buffer.from('first') },
      { name: 'server/INDEX.JS', data: Buffer.from('second') }
    ])
    const r = await installMcpbFile(p, { apiKey: 'x' })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toMatch(/大小写|重复路径/)
  })

  it('command 越出解包目录拒绝（${__dirname}/../ 形态）', async () => {
    const p = await writePkg('escape.mcpb', [
      {
        name: 'manifest.json',
        data: manifestBuffer({
          name: 'escape-bundle',
          server: {
            ...MANIFEST.server,
            mcp_config: { command: '${__dirname}/../evil.exe', args: [] }
          }
        })
      },
      { name: 'server/index.js', data: Buffer.from('x') }
    ])
    const r = await installMcpbFile(p, { apiKey: 'x' })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toMatch(/解包目录之外/)
  })

  it('平台白名单不含当前平台 ⇒ 拒装', async () => {
    const other = process.platform === 'win32' ? 'darwin' : 'win32'
    const p = await writePkg('plat.mcpb', [
      { name: 'manifest.json', data: manifestBuffer({ name: 'plat-bundle', compatibility: { platforms: [other] } }) },
      { name: 'server/index.js', data: Buffer.from('x') }
    ])
    const r = await installMcpbFile(p, { apiKey: 'x' })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toMatch(/已拒绝安装/)
  })

  it('required 未填拒装；重装同一包不重复占名（同名加序号并存）', async () => {
    const p = await writePkg('dup.mcpb', [
      { name: 'manifest.json', data: manifestBuffer({ name: 'dup-bundle' }) },
      { name: 'server/index.js', data: Buffer.from('x') }
    ])
    const missing = await installMcpbFile(p, {})
    expect(missing.ok).toBe(false)
    if (missing.ok) return
    expect(missing.error).toMatch(/必填配置项未填写/)

    const first = await installMcpbFile(p, { apiKey: 'x' })
    const second = await installMcpbFile(p, { apiKey: 'x' })
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    if (first.ok && second.ok) {
      // 仓库 mock 的记录跨用例累积，前面的用例可能已占用过这个名字：
      // 只断言「同一包重装不覆盖，而是加序号并存」
      expect(second.serverName).not.toBe(first.serverName)
      expect(second.serverName).toContain('Hello Bundle')
    }
  })
})

// ============ 包级验签接入（U-06 批次③） ============

describe('inspect/install × 包级验签（批次③）', () => {
  const KEY_A = 'install-pub-a'
  const KEY_OTHER = 'install-pub-other'
  let aKeys = { privateKeyPem: '', publicKeyBase64: '' }
  let otherKeys = { privateKeyPem: '', publicKeyBase64: '' }

  beforeAll(() => {
    aKeys = generateEd25519PemPair()
    otherKeys = generateEd25519PemPair()
    importTrustKey({ keyId: KEY_A, publicKey: aKeys.publicKeyBase64, label: 'A' })
  })

  const signedPkg = (manifestOver: Record<string, unknown> = {}, keyId = KEY_A, pem = aKeys.privateKeyPem): ZipInput[] =>
    signEntries(
      [
        { name: 'manifest.json', data: manifestBuffer({ name: 'sig-bundle', ...manifestOver }) },
        { name: 'server/index.js', data: Buffer.from('console.log(1)') }
      ],
      keyId,
      pem
    )

  it('inspect：signed+信任库命中 → signature.status=verified', async () => {
    const p = await writePkg('sig-ok.mcpb', signedPkg())
    const r = await inspectMcpbFile(p)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.signature.status).toBe('verified')
    expect(r.signature.keyId).toBe(KEY_A)
    expect(r.signature.fingerprint).toMatch(/^[0-9a-f]{64}$/)
  })

  it('install：signed+信任库命中 → 落库成功且签名信封不落盘', async () => {
    const p = await writePkg('sig-install.mcpb', signedPkg())
    const r = await installMcpbFile(p, { apiKey: 'k' })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.bundleDir).toMatch(/sig-bundle/)
    expect(fs.existsSync(path.join(r.bundleDir, MCPB_SIGNATURE_FILE))).toBe(false)
    expect(fs.existsSync(path.join(r.bundleDir, 'server', 'index.js'))).toBe(true)
  })

  it('inspect：signed 但 keyId 不在信任库 → untrusted（放行预览，install 警告明示）', async () => {
    const p = await writePkg('sig-untrusted.mcpb', signedPkg({}, KEY_OTHER, otherKeys.privateKeyPem))
    const r = await inspectMcpbFile(p)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.signature.status).toBe('untrusted')
    expect(r.signature.keyId).toBe(KEY_OTHER)

    const inst = await installMcpbFile(p, { apiKey: 'k' })
    expect(inst.ok).toBe(true)
    if (!inst.ok) return
    expect(inst.warnings.join('；')).toMatch(/未验证来源/)
  })

  it('inspect/install：签名后改 manifest → fail-closed 拒装', async () => {
    // 信封按原始 manifest 签，包内 manifest 改掉 name
    const entries: ZipInput[] = [
      { name: 'manifest.json', data: manifestBuffer({ name: 'sig-bundle' }) },
      { name: 'server/index.js', data: Buffer.from('console.log(1)') }
    ]
    const signed = signEntries(entries, KEY_A, aKeys.privateKeyPem)
    const sig = signed.find((e) => e.name === MCPB_SIGNATURE_FILE)!
    const tampered: ZipInput[] = [
      { name: 'manifest.json', data: manifestBuffer({ name: 'sig-bundle', description: '被换掉' }) },
      { name: 'server/index.js', data: Buffer.from('console.log(1)') },
      sig
    ]
    const p = await writePkg('sig-tampered.mcpb', tampered)
    const r = await inspectMcpbFile(p)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toMatch(/包级签名无效/)

    const inst = await installMcpbFile(p, { apiKey: 'k' })
    expect(inst.ok).toBe(false)
    if (inst.ok) return
    expect(inst.error).toMatch(/包级签名无效/)
  })

  it('install：签名后改包内文件 → 解包前拒绝（文件与清单不一致）', async () => {
    const signed = signEntries(
      [
        { name: 'manifest.json', data: manifestBuffer({ name: 'sig-swap' }) },
        { name: 'server/index.js', data: Buffer.from('console.log(1)') }
      ],
      KEY_A,
      aKeys.privateKeyPem
    )
    const sig = signed.find((e) => e.name === MCPB_SIGNATURE_FILE)!
    const tampered: ZipInput[] = [
      ...signed.filter((e) => e.name !== MCPB_SIGNATURE_FILE).map((e) =>
        e.name === 'server/index.js' ? { name: e.name, data: Buffer.from('pwned') } : e
      ),
      sig
    ]
    const p = await writePkg('sig-swap.mcpb', tampered)
    const r = await installMcpbFile(p, { apiKey: 'k' })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toMatch(/签名|清单|不一致/)
  })
})

describe('体检-2026-12：MCPB_INSTALL 只认 inspect 签发的一次性路径令牌（SEC-6）', () => {
  const read = (p: string) => fs.readFileSync(path.resolve(process.cwd(), p), 'utf8')

  it('IPC handler 不再接收裸 path：install 走 peekPathToken，inspect 走 issuePathToken', () => {
    const src = read('src/main/ipc/handlers/mcp.ts')
    expect(src).toMatch(/pathToken: z\.string\(\)\.uuid\(\)/)
    expect(src).toMatch(/peekPathToken\(payload\.pathToken, 'mcpb\.install'\)/)
    expect(src).toMatch(/issuePathToken\(filePaths\[0\]!, 'mcpb\.install'\)/)
    expect(src).not.toMatch(/installMcpbFile\(payload\.path/)
    expect(src).toMatch(/dropPathToken\(payload\.pathToken\)/)
  })

  it('preload 与渲染端都不再传绝对路径', () => {
    const preload = readPreloadSource()
    expect(preload).toMatch(/ipcRenderer\.invoke\(IPC\.MCP_MCPB_INSTALL, \{ pathToken, values \}\)/)
    expect(preload).not.toMatch(/MCP_MCPB_INSTALL, \{ path, values \}/)
    const modal = read('src/renderer/src/modules/agent/mcp/McpMcpbModal.tsx')
    expect(modal).toMatch(/installMcpb\(inspected\.pathToken, values\)/)
    expect(modal).not.toMatch(/installMcpb\(inspected\.path, values\)/)
  })
})

describe('体检-2026-12：包内同名/仅大小写不同条目拒绝（Windows 落盘互相覆盖）', () => {
  it('bin/a.dll 与 bin/A.dll 同时存在 ⇒ 拒装且不落库', async () => {
    const p = await writePkg('case-collision.mcpb', [
      { name: 'manifest.json', data: manifestBuffer() },
      { name: 'server/index.js', data: Buffer.from('console.log(1)') },
      { name: 'bin/a.dll', data: Buffer.from('first') },
      { name: 'bin/A.dll', data: Buffer.from('second') }
    ])
    const before = repoMock.records.length
    const r = await installMcpbFile(p, { apiKey: 'k' })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toMatch(/同名|大小写/)
    expect(repoMock.records.length).toBe(before)
  })

  it('目录名仅大小写不同（Server/index.js vs server/index.js）同样拒装', async () => {
    const p = await writePkg('case-dir-collision.mcpb', [
      { name: 'manifest.json', data: manifestBuffer() },
      { name: 'server/index.js', data: Buffer.from('console.log(1)') },
      { name: 'Server/index.js', data: Buffer.from('console.log(2)') }
    ])
    const r = await installMcpbFile(p, { apiKey: 'k' })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toMatch(/同名|大小写/)
  })

  it('完全重复的同名条目也拒装（既有开包层已拒「重复路径」）', async () => {
    const p = await writePkg('dup-entry.mcpb', [
      { name: 'manifest.json', data: manifestBuffer() },
      { name: 'server/index.js', data: Buffer.from('console.log(1)') },
      { name: 'server/index.js', data: Buffer.from('console.log(2)') }
    ])
    const r = await installMcpbFile(p, { apiKey: 'k' })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toMatch(/重复路径|同名|大小写/)
  })

  it('反向对照：正常不冲突的包照常安装落库', async () => {
    const p = await writePkg('case-ok.mcpb', [
      { name: 'manifest.json', data: manifestBuffer() },
      { name: 'server/index.js', data: Buffer.from('console.log(1)') },
      { name: 'server/helper.js', data: Buffer.from('export {}') }
    ])
    const r = await installMcpbFile(p, { apiKey: 'k' })
    expect(r.ok).toBe(true)
  })
})
