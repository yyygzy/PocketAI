// V4-Iter-542：导入预估篇数应排除 stat 失败的文件（与「实际会导入的篇数」口径一致）
import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { estimateImport } from '../src/main/knowledge/import-estimate'

describe('estimateImport 篇数口径（V4-Iter-542）', () => {
  it('stat 失败的文件不影响篇数、字节与分块预估', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pai-est-542-'))
    try {
      const good = join(dir, 'ok.txt')
      writeFileSync(good, 'A'.repeat(300), 'utf8')
      const missing = join(dir, 'missing.txt')
      const est = estimateImport([good, missing], 100, 20)
      expect(est).toEqual({
        files: 1,
        bytes: 300,
        chars: 100,
        chunks: Math.ceil(100 / 80)
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('全部 stat 失败时 files=0 且其余为 0', () => {
    const est = estimateImport(['/no/such/pocketai-file-542.txt'], 100, 20)
    expect(est).toEqual({ files: 0, bytes: 0, chars: 0, chunks: 0 })
  })
})
