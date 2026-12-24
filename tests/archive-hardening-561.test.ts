// @vitest-environment node
// V4-Iter-561：zip slip 判定不误伤 '..notes.txt' / staging 不删用户同名目录 / 非 .zip 输入不覆盖源包
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createZip, extractZip } from '../src/main/tools/archive-process'

let root = ''

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-archive-561-'))
})

afterAll(() => {
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

describe('extractZip — 合法文件名以 ".." 开头不再被误判 zip slip（V4-Iter-561）', () => {
  it('顶层条目 ..notes.txt 正常解压', async () => {
    const src = path.join(root, 'dotdot', '..notes.txt')
    fs.mkdirSync(path.dirname(src), { recursive: true })
    fs.writeFileSync(src, 'dotdot-content', 'utf8')
    const zip = path.join(root, 'dotdot.zip')
    const created = await createZip({ inputs: [src], output: zip })
    expect(created.ok).toBe(true)

    const out = path.join(root, 'dotdot-out')
    const res = await extractZip({ input: zip, outputDir: out })
    expect(res.ok).toBe(true)
    expect(fs.readFileSync(path.join(out, '..notes.txt'), 'utf8')).toBe('dotdot-content')
  })
})

describe('extractZip — staging 不再删除用户同名的 <out>.staging 目录（V4-Iter-561）', () => {
  it('用户已有的 out.staging 目录与文件保持原样', async () => {
    const src = path.join(root, 'stage-src', 'a.txt')
    fs.mkdirSync(path.dirname(src), { recursive: true })
    fs.writeFileSync(src, 'hello', 'utf8')
    const zip = path.join(root, 'stage.zip')
    expect((await createZip({ inputs: [src], output: zip })).ok).toBe(true)

    const out = path.join(root, 'stage-out')
    const userStaging = `${out}.staging`
    fs.mkdirSync(userStaging, { recursive: true })
    fs.writeFileSync(path.join(userStaging, 'keep.txt'), 'keep', 'utf8')

    const res = await extractZip({ input: zip, outputDir: out })
    expect(res.ok).toBe(true)
    expect(fs.existsSync(path.join(userStaging, 'keep.txt'))).toBe(true)
    expect(fs.existsSync(path.join(out, 'a.txt'))).toBe(true)
  })
})

describe('extractZip — 非 .zip 命名输入默认输出到 _extracted，不删源包（V4-Iter-561）', () => {
  it('overwrite=true 时源包仍存在，内容解到 <input>_extracted', async () => {
    const src = path.join(root, 'raw-src', 'b.txt')
    fs.mkdirSync(path.dirname(src), { recursive: true })
    fs.writeFileSync(src, 'raw', 'utf8')
    const pack = path.join(root, 'pack.dat')
    expect((await createZip({ inputs: [src], output: pack })).ok).toBe(true)
    const packSize = fs.statSync(pack).size

    const res = await extractZip({ input: pack, overwrite: true })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.outputDir).toBe(`${pack}_extracted`)
    expect(fs.statSync(pack).isFile()).toBe(true)
    expect(fs.statSync(pack).size).toBe(packSize)
    expect(fs.readFileSync(path.join(`${pack}_extracted`, 'b.txt'), 'utf8')).toBe('raw')
  })
})
