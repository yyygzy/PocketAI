// 清单 C2：真文件系统上的符号链接越界拦截（原写法要求「真实 U 盘」，这里用等价的越界符号链接）
//
// 为什么不开 mock：fs-tools.test.ts 用可编程 fs 桩验证了逐段 lstat/readlink 算法，
// 但「真 symlink + 真 readFileSync 会不会跟出去」只有真 fs 能证。这里只替配置读写与 electron 路径，
// node:fs 全真，在工作目录内造一个指向目录外的链接，分别验 fs.read / fs.write 都被挡。
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const S = vi.hoisted(() => {
  const store = new Map<string, string>()
  return { store, appConfigRepo: {
    get: (k: string) => (store.has(k) ? store.get(k)! : null),
    set: (k: string, v: string) => { store.set(k, v) },
    delete: (k: string) => { store.delete(k) }
  } }
})

vi.mock('../src/main/db/repositories/app-config.repo', () => ({ appConfigRepo: S.appConfigRepo }))
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
}))

import { setWorkspaceDir, resolveWorkspacePath, getFsTools } from '../src/main/tools/fs-tools'

const BASE = path.join(process.env.TEMP || process.env.TMP || '/tmp', 'pocketai-fs-symlink-real')
const WS = path.join(BASE, 'workspace')
const OUT = path.join(BASE, 'outside')
const SECRET = path.join(OUT, 'secret.txt')

beforeAll(() => {
  fs.rmSync(BASE, { recursive: true, force: true })
  fs.mkdirSync(WS, { recursive: true })
  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(SECRET, '外部文件不该被读到')
  fs.symlinkSync(SECRET, path.join(WS, 'escape.txt'))
  setWorkspaceDir(WS)
})

afterAll(() => {
  fs.rmSync(BASE, { recursive: true, force: true })
})

describe('C2 真 fs 符号链接越界', () => {
  it('resolveWorkspacePath 直接拒绝指向目录外的链接', () => {
    expect(() => resolveWorkspacePath('escape.txt')).toThrow(/超出工作目录|路径校验失败/)
  })

  it('fs.read 报路径校验失败，不返回外部内容', async () => {
    const read = getFsTools().find((t) => t.schema.id === 'fs.read')!
    await expect(read.execute({ path: 'escape.txt' })).rejects.toThrow(/超出工作目录|路径校验失败/)
  })

  it('fs.write 也不能借链接改到目录外', async () => {
    const write = getFsTools().find((t) => t.schema.id === 'fs.write')!
    await expect(write.execute({ path: 'escape.txt', content: '被篡改' })).rejects.toThrow(/超出工作目录|路径校验失败/)
    expect(fs.readFileSync(SECRET, 'utf8')).toBe('外部文件不该被读到')
  })

  it('工作目录内的普通文件仍可正常读写（反证不是一刀切拒绝）', async () => {
    const write = getFsTools().find((t) => t.schema.id === 'fs.write')!
    const read = getFsTools().find((t) => t.schema.id === 'fs.read')!
    await write.execute({ path: 'inside.txt', content: '内部文件' })
    await expect(read.execute({ path: 'inside.txt' })).resolves.toContain('内部文件')
  })
})
