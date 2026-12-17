// U-05：更新清单不能只比 version，必须核对 files[] 的 sha512/size 与本地产物。
// 同时钉住「入口」：check:update-yml / check:release 两条 npm 脚本必须指向对应脚本（能力已实现要够得着）。
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, unlinkSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const SCRIPT = resolve(__dirname, '../scripts/check-update-yml.cjs')
const ROOT = resolve(__dirname, '..')
const ASSET = 'Moxia-1.3.0-x64.exe'

interface Opts {
  name?: string
  version?: string
  path?: string
  shaOverride?: string
  sizeOverride?: number
}
function setup(opts: Opts = {}): { dir: string; sha: string; size: number } {
  const dir = mkdtempSync(join(tmpdir(), 'pocketai-yml-'))
  const data = Buffer.from('fake-asset-bytes')
  const sha = createHash('sha512').update(data).digest('base64')
  writeFileSync(join(dir, ASSET), data)
  writeFileSync(join(dir, opts.name ?? 'latest.yml'), [
    `version: ${opts.version ?? '1.3.0'}`,
    'files:',
    `  - url: ${ASSET}`,
    `    sha512: ${opts.shaOverride ?? sha}`,
    `    size: ${opts.sizeOverride ?? data.length}`,
    `path: ${opts.path ?? ASSET}`,
    `sha512: ${sha}`,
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
    const { dir } = setup({ shaOverride: 'A'.repeat(88) })
    try {
      expect(() => run(dir)).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('size 不符 → 失败', () => {
    const { dir } = setup({ sizeOverride: 999999 })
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

  it('version 与 package.json 不符 → 失败（version 错也必须挡，不能只靠哈希）', () => {
    const { dir } = setup({ version: '9.9.9' })
    try {
      expect(() => run(dir)).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('顶层 path 不在 files[] → 失败（path 指向旧资产不能被 version 掩盖）', () => {
    const { dir } = setup({ path: 'legacy-old.exe' })
    try {
      expect(() => run(dir)).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('latest.yml + latest-linux.yml 逐份核对：任一份坏即整闸失败', () => {
    const { dir } = setup()
    try {
      const yml = readFileSync(join(dir, 'latest.yml'))
      writeFileSync(join(dir, 'latest-linux.yml'), yml)
      expect(run(dir)).toMatch(/校验通过/)
      // 第二份清单 version 坏了，整闸必须红
      writeFileSync(join(dir, 'latest-linux.yml'), 'version: 9.9.9\n')
      expect(() => run(dir)).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('最新.yml 按清单核对并提示 WARN、builder-debug.yml 不参与核对', () => {
    const { dir } = setup()
    try {
      const yml = readFileSync(join(dir, 'latest.yml'))
      writeFileSync(join(dir, '最新.yml'), yml) // 合法中文清单
      writeFileSync(join(dir, 'builder-debug.yml'), 'version: 9.9.9\n') // 构建元数据，不该被当清单核对
      const out = run(dir)
      expect(out).toMatch(/校验通过/)
      expect(out).toMatch(/最新.yml: WARN/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('U-05 入口可达 — npm 脚本钉住', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  it('check:update-yml 指向 check-update-yml.cjs', () => {
    expect(pkg.scripts['check:update-yml']).toMatch(/check-update-yml\.cjs/)
  })
  it('check:release / check:release:quick 指向 release-check.mjs（含 --quick 跳编译）', () => {
    expect(pkg.scripts['check:release']).toBe('node scripts/release-check.mjs')
    expect(pkg.scripts['check:release:quick']).toBe('node scripts/release-check.mjs --quick')
  })
})
