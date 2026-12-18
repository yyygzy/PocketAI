// 流式 SHA256：分块读大文件的结果必须与一次性哈希一致
import { describe, it, expect, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { sha256File } from '../src/main/hash-file'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-hash-'))
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('sha256File', () => {
  it('大文件（跨多个读块）哈希与整段计算一致', async () => {
    const data = Buffer.alloc(3 * 1024 * 1024)
    for (let i = 0; i < data.length; i++) data[i] = (i * 31) & 0xff
    const f = path.join(dir, 'big.bin')
    fs.writeFileSync(f, data)
    const actual = await sha256File(f)
    const expected = createHash('sha256').update(data).digest()
    expect(actual.equals(expected)).toBe(true)
  })

  it('文件不存在 → reject（不吞错）', async () => {
    await expect(sha256File(path.join(dir, 'nope.bin'))).rejects.toThrow()
  })
})
