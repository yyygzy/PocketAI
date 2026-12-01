// .mcpb 安装服务测试（U-06 批次①）：真实 zip 解包 + zip-slip / 资源闸 / 落库收口。
// 测试自建 store 模式（不压缩）的最小 zip 写入器——可控构造恶意 entry（../ 越界），
// unzipper 只负责读。mcpServerRepo / portable 用内存与临时目录替身。
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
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

import { inspectMcpbFile, installMcpbFile } from '../src/main/mcp/mcpb-install'

// ---- 最小 ZIP 写入器（store 模式） ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

interface ZipInput {
  name: string
  data: Buffer
}

/** store 模式 ZIP：本地头 + 数据 + 中央目录 + EOCD（名字可含 ../，供恶意用例用） */
function buildZip(entries: ZipInput[]): Buffer {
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
    local.writeUInt16LE(0, 8) // store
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
