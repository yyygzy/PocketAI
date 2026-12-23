// V4-Iter-541：产物临时文件写入失败时清理 .tmp 并归一错误（不绕过 2GB 配额）
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const P = vi.hoisted(() => {
  const path = require('node:path') as typeof import('node:path')
  const os = require('node:os') as typeof import('node:os')
  return { dir: path.join(os.tmpdir(), 'pai-artifact-541-' + process.pid) }
})
vi.mock('../src/main/portable', () => ({ DATA_DIR: P.dir }))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../src/main/db/repositories/artifacts.repo', () => ({
  artifactsRepo: {
    sumSize: () => 0,
    insert: () => {},
    findByRunStep: () => null,
    list: () => [],
    get: () => null,
    delete: () => {}
  }
}))

import { ARTIFACTS_DIR, saveArtifact } from '../src/main/artifacts/artifact-service'

beforeEach(() => {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true })
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(P.dir, { recursive: true, force: true })
})

describe('saveArtifact 临时文件写失败清理（V4-Iter-541）', () => {
  it('写 .tmp 抛 ENOSPC：归一为 [ARTIFACT_WRITE_FAILED] 且产物目录无 .tmp 残留', () => {
    const orig = fs.writeFileSync
    vi.spyOn(fs, 'writeFileSync').mockImplementation(((...args: any[]) => {
      if (String(args[0]).endsWith('.tmp')) {
        throw Object.assign(new Error('no space left'), { code: 'ENOSPC' })
      }
      return orig.apply(fs, args as any)
    }) as typeof fs.writeFileSync)

    expect(() => saveArtifact({ kind: 'md', title: '报告', bytes: Buffer.from('hello') }))
      .toThrow(/\[ARTIFACT_WRITE_FAILED\]/)
    expect(fs.readdirSync(ARTIFACTS_DIR).filter((f) => f.endsWith('.tmp'))).toEqual([])
    expect(fs.readdirSync(ARTIFACTS_DIR)).toEqual([])
  })

  it('正常写入仍落位且无 .tmp 残留', () => {
    const meta = saveArtifact({ kind: 'md', title: '报告', bytes: Buffer.from('hello 541') })
    expect(meta.fileName).toBe('报告.md')
    expect(fs.readFileSync(path.join(ARTIFACTS_DIR, meta.fileName), 'utf8')).toBe('hello 541')
    expect(fs.readdirSync(ARTIFACTS_DIR).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })
})
