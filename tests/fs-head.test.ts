// 只读文件头部：预览/文本读取最多 256KB，不该先整文件进内存
import { describe, it, expect, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readFileHead } from '../src/main/fs-head'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-head-'))
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('readFileHead', () => {
  it('大文件只读前 maxBytes 字节，不返回全文', async () => {
    const f = path.join(dir, 'big.log')
    fs.writeFileSync(f, 'A'.repeat(1024) + 'B'.repeat(2 * 1024 * 1024))
    const head = await readFileHead(f, 256 * 1024)
    expect(head.length).toBe(256 * 1024)
    expect(head.subarray(0, 1024).every((b) => b === 0x41)).toBe(true)
    expect(head.subarray(1024, 2048).every((b) => b === 0x42)).toBe(true)
  })

  it('文件比 maxBytes 短 ⇒ 返回实际内容（到 EOF 为止）', async () => {
    const f = path.join(dir, 'small.txt')
    fs.writeFileSync(f, '你好 world')
    const head = await readFileHead(f, 256 * 1024)
    expect(head.toString('utf8')).toBe('你好 world')
  })

  it('空文件 / maxBytes=0 ⇒ 空 Buffer', async () => {
    const f = path.join(dir, 'empty.txt')
    fs.writeFileSync(f, '')
    expect((await readFileHead(f, 1024)).length).toBe(0)
    expect((await readFileHead(f, 0)).length).toBe(0)
  })

  it('NUL 嗅探只需读头部即可命中', async () => {
    const f = path.join(dir, 'bin.dat')
    fs.writeFileSync(f, Buffer.concat([Buffer.from('abc'), Buffer.from([0]), Buffer.alloc(1024 * 1024, 1)]))
    const head = await readFileHead(f, 8192)
    expect(head.includes(0)).toBe(true)
  })
})
