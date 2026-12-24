// V4-Iter-565 加固回归：
// 1) format-convert fromCsv：未闭合双引号不再静默吞并剩余内容，抛 [CSV_UNTERMINATED_QUOTE]；
// 2) format-convert YAML 空白文档（yaml.load 返回 undefined）不再在 byteLength 处抛原生 TypeError，
//    改为 [FORMAT_EMPTY_DOCUMENT] 友好错误；
// 3) folder-scan maxFiles 为 NaN 时不再返回空列表且 truncated=false，回落默认上限 500。
import { describe, it, expect, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { convertFormat } from '../src/main/tools/format-convert'
import { KB_MAX_FILES_PER_IMPORT, scanFolderFiles } from '../src/main/knowledge/folder-scan'

describe('format-convert fromCsv 未闭合引号', () => {
  it('未闭合引号抛 [CSV_UNTERMINATED_QUOTE]，不再静默把剩余内容并进字段', () => {
    for (const input of ['a,b\n"x,2', 'a,b\n"x', 'a,b\n1,"2,3']) {
      expect(() => convertFormat({ from: 'csv', to: 'json', input })).toThrow(/\[CSV_UNTERMINATED_QUOTE\]/)
    }
  })

  it('csvAsObject=false 同样拦截', () => {
    expect(() => convertFormat({ from: 'csv', to: 'json', input: '"a,b', csvAsObject: false })).toThrow(
      /\[CSV_UNTERMINATED_QUOTE\]/
    )
  })

  it('正常转义引号与跨行引号字段照常解析', () => {
    const out = convertFormat({ from: 'csv', to: 'json', input: 'a,b\n"x""y","line1\nline2"' })
    expect(JSON.parse(out.output)).toEqual([{ a: 'x"y', b: 'line1\nline2' }])
  })
})

describe('format-convert YAML 空白文档', () => {
  it('只有空白的 YAML 抛 [FORMAT_EMPTY_DOCUMENT]（不是原生 TypeError）', () => {
    for (const input of [' ', '   \n']) {
      let err: unknown
      try {
        convertFormat({ from: 'yaml', to: 'json', input })
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(Error)
      expect((err as Error).message).toContain('[FORMAT_EMPTY_DOCUMENT]')
      expect((err as Error).message).not.toContain('byteLength')
      expect((err as Error).message).not.toContain('must be of type string')
    }
  })

  it('只有注释的 YAML（null）仍按原口径输出 null', () => {
    const out = convertFormat({ from: 'yaml', to: 'json', input: '# only comment\n' })
    expect(out.output).toBe('null')
  })
})

describe('folder-scan maxFiles 非有限数兜底', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-folder-scan-565-'))
  for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(dir, `doc${i}.txt`), `content ${i}`)

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('maxFiles=NaN 回落默认上限：返回全部 3 个文件且不标截断', () => {
    const r = scanFolderFiles(dir, true, { maxFiles: Number.NaN })
    expect(r.files).toHaveLength(3)
    expect(r.truncated).toBe(false)
    expect(KB_MAX_FILES_PER_IMPORT).toBeGreaterThanOrEqual(3)
  })

  it('Infinity 仍表示不设上限；2 截断；负数夹到 1', () => {
    expect(scanFolderFiles(dir, true, { maxFiles: Number.POSITIVE_INFINITY }).files).toHaveLength(3)
    const two = scanFolderFiles(dir, true, { maxFiles: 2 })
    expect(two.files).toHaveLength(2)
    expect(two.truncated).toBe(true)
    expect(scanFolderFiles(dir, true, { maxFiles: -5 }).files).toHaveLength(1)
  })
})
