// V4-Iter-552 备份 WebDAV 客户端加固回归：
// ① mtimeFromBackupName 拒绝月内不存在的日期（此前 2026-02-31 被 Date.UTC 静默进位成 3 月 3 日）；
// ② uploadBuffer / uploadRemoteBuffer 先校验完整路径再做 createDirectory 远端副作用；
// ③ validateRelPathSegment 补挡任意位置的编码穿越（%2f/%5c、中途 %2e、双编码 %252e）。
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { WebDAVClient } from 'webdav'

const H = vi.hoisted(() => ({
  createDirectory: vi.fn(async (_p: string, _opts?: unknown) => undefined),
  putFileContents: vi.fn(async (_p: string, _data: Buffer, _opts?: unknown) => true),
  getDirectoryContents: vi.fn(async () => [])
}))

vi.mock('webdav', () => ({
  AuthType: { Auto: 'auto', Digest: 'digest', Password: 'password', Token: 'token', None: 'none' },
  createClient: () => H as unknown as WebDAVClient
}))

import {
  mtimeFromBackupName,
  fullRemotePath,
  uploadBuffer,
  uploadRemoteBuffer
} from '../src/main/backup/webdav-client'
import type { WebDAVCredentials } from '../src/main/backup/webdav-client'

const creds: WebDAVCredentials = {
  url: 'https://cloud.example.com/dav',
  username: 'user',
  password: 'pass',
  directory: 'pocketai'
}

beforeEach(() => {
  H.createDirectory.mockClear()
  H.putFileContents.mockClear()
})

describe('mtimeFromBackupName — 月内不存在的日期一律 NaN', () => {
  it('2026-02-31 / 2026-04-31 / 平年 2026-02-29 都不进位成假时间', () => {
    expect(mtimeFromBackupName('pocketai-backup-2026-02-31.zip')).toBeNaN()
    expect(mtimeFromBackupName('pocketai-backup-2026-04-31.zip')).toBeNaN()
    expect(mtimeFromBackupName('pocketai-backup-2026-02-29T031200000Z.zip')).toBeNaN()
  })

  it('闰年 2028-02-29 与正常月底照常解析，既有命名口径不变', () => {
    expect(mtimeFromBackupName('pocketai-backup-2028-02-29.zip')).toBe(Date.UTC(2028, 1, 29))
    expect(mtimeFromBackupName('pocketai-backup-2026-12-31.zip')).toBe(Date.UTC(2026, 11, 31))
    expect(mtimeFromBackupName('pocketai-backup-20260920T032000Z.zip')).toBe(
      Date.UTC(2026, 8, 20, 3, 20, 0)
    )
  })
})

describe('编码穿越补全 — 任意位置 %2f/%5c、双编码 %252e', () => {
  it('段内编码斜杠/反斜杠与双编码点都拒', () => {
    expect(() => fullRemotePath(creds, 'blobs/a%2fb.enc')).toThrow(/编码穿越/)
    expect(() => fullRemotePath(creds, 'blobs/a%5Cb.enc')).toThrow(/编码穿越/)
    expect(() => fullRemotePath(creds, 'blobs/%252e%252e/x')).toThrow(/编码穿越/)
    expect(() => fullRemotePath(creds, 'blobs/%2E%2E/x')).toThrow(/编码穿越/)
  })

  it('正常相对名不受影响', () => {
    expect(fullRemotePath(creds, 'blobs/att-abc.enc')).toBe('pocketai/blobs/att-abc.enc')
  })

  it('V4-Iter-613：归一化折叠前的原始 .. 段一律拒（blobs/../secret 不得越出子目录）', () => {
    expect(() => fullRemotePath(creds, 'blobs/../secret')).toThrow(/穿越/)
    expect(() => fullRemotePath(creds, 'blobs/sub/../../secret')).toThrow(/穿越/)
    expect(fullRemotePath(creds, 'blobs/./att-abc.enc')).toBe('pocketai/blobs/att-abc.enc')
  })
})

describe('写前先校验 —— 非法路径不产生远端建目录副作用', () => {
  it('uploadRemoteBuffer：../ 穿越直接拒，createDirectory / putFileContents 一次都不发', async () => {
    await expect(uploadRemoteBuffer(creds, Buffer.from('x'), '../evil/blob.enc')).rejects.toThrow(/穿越|非法路径/)
    expect(H.createDirectory).not.toHaveBeenCalled()
    expect(H.putFileContents).not.toHaveBeenCalled()
  })

  it('uploadRemoteBuffer：编码穿越同样在副作用前拒掉', async () => {
    await expect(uploadRemoteBuffer(creds, Buffer.from('x'), 'blobs/%2e%2e/blob.enc')).rejects.toThrow(/编码穿越/)
    expect(H.createDirectory).not.toHaveBeenCalled()
    expect(H.putFileContents).not.toHaveBeenCalled()
  })

  it('uploadRemoteBuffer：正常路径逐级建目录后再写（行为不变）', async () => {
    await uploadRemoteBuffer(creds, Buffer.from('hi'), '/blobs/att-1.enc')
    expect(H.createDirectory.mock.calls.map((c) => c[0])).toEqual(['pocketai', 'pocketai/blobs'])
    expect(H.putFileContents.mock.calls[0]?.[0]).toBe('pocketai/blobs/att-1.enc')
  })

  it('uploadBuffer：非法文件名先拒，不建目录也不写', async () => {
    await expect(uploadBuffer(creds, Buffer.from('hi'), '../escape.zip')).rejects.toThrow(/穿越|非法路径/)
    expect(H.createDirectory).not.toHaveBeenCalled()
    expect(H.putFileContents).not.toHaveBeenCalled()
  })

  it('uploadBuffer：正常文件名照常建目录后写（行为不变）', async () => {
    await uploadBuffer(creds, Buffer.from('hi'), 'pocketai-backup-2026-12-23.zip')
    expect(H.createDirectory).toHaveBeenCalledTimes(1)
    expect(H.putFileContents.mock.calls[0]?.[0]).toBe('pocketai/pocketai-backup-2026-12-23.zip')
  })
})
