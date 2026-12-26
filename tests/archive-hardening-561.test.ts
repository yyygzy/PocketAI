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

describe('createZip — 不同目录下的同名文件去重命名（V4-Iter-579）', () => {
  it('两个 a.txt 不相互覆盖，解压后 a.txt 与 a_2.txt 各留原内容', async () => {
    const d1 = path.join(root, 'collide1', 'a.txt')
    const d2 = path.join(root, 'collide2', 'a.txt')
    fs.mkdirSync(path.dirname(d1), { recursive: true })
    fs.mkdirSync(path.dirname(d2), { recursive: true })
    fs.writeFileSync(d1, 'first', 'utf8')
    fs.writeFileSync(d2, 'second', 'utf8')
    const pack = path.join(root, 'collide.zip')
    const created = await createZip({ inputs: [d1, d2], output: pack })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.totalFiles).toBe(2)

    const out = path.join(root, 'collide-out')
    const res = await extractZip({ input: pack, outputDir: out })
    expect(res.ok).toBe(true)
    expect(fs.readFileSync(path.join(out, 'a.txt'), 'utf8')).toBe('first')
    expect(fs.readFileSync(path.join(out, 'a_2.txt'), 'utf8')).toBe('second')
  })

  it('V4-Iter-607：父目录含点且文件无扩展名时，去重命名留在原目录（a.b/readme_2）', async () => {
    const d1 = path.join(root, 'dot-dir1', 'a.b', 'readme')
    const d2 = path.join(root, 'dot-dir2', 'a.b', 'readme')
    fs.mkdirSync(path.dirname(d1), { recursive: true })
    fs.mkdirSync(path.dirname(d2), { recursive: true })
    fs.writeFileSync(d1, 'first', 'utf8')
    fs.writeFileSync(d2, 'second', 'utf8')
    const pack = path.join(root, 'dot-dir.zip')
    const created = await createZip({ inputs: [path.dirname(d1), path.dirname(d2)], output: pack })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const out = path.join(root, 'dot-dir-out')
    const res = await extractZip({ input: pack, outputDir: out })
    expect(res.ok).toBe(true)
    expect(fs.readFileSync(path.join(out, 'a.b', 'readme'), 'utf8')).toBe('first')
    expect(fs.readFileSync(path.join(out, 'a.b', 'readme_2'), 'utf8')).toBe('second')
    expect(fs.existsSync(path.join(out, 'a_2.b', 'readme'))).toBe(false)
  })
})
