// V4-Iter-541：文件上传以独占创建落位，消除 access→write 同名 TOCTOU 与半份文件
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const P = vi.hoisted(() => {
  const path = require('node:path') as typeof import('node:path')
  const os = require('node:os') as typeof import('node:os')
  return { dir: path.join(os.tmpdir(), 'pai-files-541-' + process.pid) }
})
vi.mock('electron', () => ({
  dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
  shell: { showItemInFolder: vi.fn(), openPath: vi.fn() },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] }
}))
vi.mock('../src/main/portable', () => ({ DATA_DIR: P.dir }))
vi.mock('../src/main/tools/fs-tools', () => ({ assertWithinWorkspaceByRealpath: () => {} }))

import { filesService } from '../src/main/files/files-service'

const b64 = (s: string) => Buffer.from(s).toString('base64')

beforeEach(() => {
  fs.rmSync(P.dir, { recursive: true, force: true })
  fs.mkdirSync(P.dir, { recursive: true })
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(P.dir, { recursive: true, force: true })
})

describe('filesService.upload 独占创建（V4-Iter-541）', () => {
  it('并发同名上传各占一份文件，不互相覆盖', async () => {
    const [r1, r2] = await Promise.all([
      filesService.upload('', 'dup.txt', b64('AAA-AAA')),
      filesService.upload('', 'dup.txt', b64('BBB-BBB'))
    ])
    expect(r1).toEqual({ ok: true })
    expect(r2).toEqual({ ok: true })
    const files = fs.readdirSync(P.dir).sort()
    expect(files).toEqual(['dup (1).txt', 'dup.txt'])
    const contents = files.map((f) => fs.readFileSync(path.join(P.dir, f), 'utf8')).sort()
    expect(contents).toEqual(['AAA-AAA', 'BBB-BBB'])
  })

  it('写失败返回 ok:false 且不留下半份文件', async () => {
    const orig = fs.promises.writeFile
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(((...args: any[]) => {
      if (String(args[0]).endsWith('bad.txt')) {
        return Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }))
      }
      return orig.apply(fs.promises, args as any)
    }) as typeof fs.promises.writeFile)
    const r = await filesService.upload('', 'bad.txt', b64('data'))
    expect(r.ok).toBe(false)
    expect(fs.readdirSync(P.dir)).toEqual([])
  })
})
