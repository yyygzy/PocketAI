// U-05：更新清单不能只比 version，必须核对 files[] 的 sha512/size 与本地产物。
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, unlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const SCRIPT = resolve(__dirname, '../scripts/check-update-yml.cjs')
const ROOT = resolve(__dirname, '..')
const ASSET = 'Moxia-1.3.0-x64.exe'

function setup(shaOverride?: string, sizeOverride?: number): { dir: string; sha: string; size: number } {
  const dir = mkdtempSync(join(tmpdir(), 'pocketai-yml-'))
  const data = Buffer.from('fake-asset-bytes')
  const sha = createHash('sha512').update(data).digest('base64')
  writeFileSync(join(dir, ASSET), data)
  writeFileSync(join(dir, 'latest.yml'), [
    'version: 1.3.0',
    'files:',
    `  - url: ${ASSET}`,
    `    sha512: ${shaOverride ?? sha}`,
    `    size: ${sizeOverride ?? data.length}`,
    `path: ${ASSET}`,
    `sha512: ${shaOverride ?? sha}`,
    ''
  ].join('\n'))
  return { dir, sha, size: data.length }
}

function run(dir: string): string {
  return execFileSync(process.execPath, [SCRIPT, dir], { cwd: ROOT, encoding: 'utf8' })
}

describe('check-update-yml — 资产 sha512/size 闸门', () => {
  it('version 与 sha512/size 都一致 → 通过', () => {
    const { dir } = setup()
    try {
      expect(run(dir)).toMatch(/sha512\/size 校验通过/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('sha512 不符 → 失败', () => {
    const { dir, sha } = setup('A'.repeat(88))
    try {
      expect(() => run(dir)).toThrow()
      expect(sha).not.toBe('')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('size 不符 → 失败', () => {
    const { dir } = setup(undefined, 999999)
    try {
      expect(() => run(dir)).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('资产缺失 → 失败', () => {
    const { dir } = setup()
    try {
      unlinkSync(join(dir, ASSET))
      expect(() => run(dir)).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
