// node-runtime 测试（U-06 批次②：便携 Node 运行时）
//
// 覆盖 src/main/node-runtime.ts：
// - NODE_PINNED_SHA256：钉版表完整性（6 平台键、64 位十六进制）
// - nodeDownloadUrl：URL 形态（win=zip / unix=tar.gz、平台资产名、不支持平台 null）
// - verifyNodeArchiveHash：SHA256 钉版校验（匹配/不匹配/平台缺失）
// - safeZipEntryRelPath：zip-slip / 绝对路径 / 盘符 / .. 段拒绝
// - getPortableNodeInfo / portableNodeBinDir：便携版存在性
// - downloadPortableNode：不支持平台快速失败
//
// 策略照 python-runtime.test.ts：vi.hoisted 集中 spawn/safeFetch impl；
// 纯函数直接 import；fs 用 vi.spyOn 按用例局部覆盖。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  NODE_VERSION,
  NODE_PINNED_SHA256,
  nodeDownloadUrl,
  verifyNodeArchiveHash,
  getPortableNodeInfo,
  downloadPortableNode
} from '../src/main/node-runtime'
import { safeZipEntryRelPath } from '../src/shared/mcpb-signature'

const mocks = vi.hoisted(() => {
  let spawnImpl: ((cmd: string, args: string[]) => unknown) | null = null
  let fetchImpl: ((url: string, opts: unknown) => Promise<unknown>) | null = null
  return {
    getSpawn: () => spawnImpl,
    setSpawn: (fn: typeof spawnImpl) => { spawnImpl = fn },
    getFetch: () => fetchImpl,
    setFetch: (fn: typeof fetchImpl) => { fetchImpl = fn },
    reset: () => { spawnImpl = null; fetchImpl = null }
  }
})

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => '/fake/exe',
    getAppPath: () => '/fake/app'
  }
}))

vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, debug: () => {}, error: () => {} })
}))

vi.mock('node:child_process', () => ({
  spawn: (cmd: string, args: string[]) => {
    const impl = mocks.getSpawn()
    if (!impl) throw new Error('spawn impl 未设置')
    return impl(cmd, args)
  }
}))

vi.mock('../src/main/net/safe-fetch', () => ({
  safeFetch: (url: string, opts: unknown) => {
    const impl = mocks.getFetch()
    if (!impl) throw new Error('fetch impl 未设置')
    return impl(url, opts)
  }
}))

beforeEach(() => mocks.reset())
afterEach(() => vi.restoreAllMocks())

// 辅助：临时切 platform/arch（照 python-runtime.test 的 defineProperty 手法）
function withPlatform(platform: string, arch: string, fn: () => void | Promise<void>): void | Promise<void> {
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  const origArch = Object.getOwnPropertyDescriptor(process, 'arch')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  Object.defineProperty(process, 'arch', { value: arch, configurable: true })
  const restore = () => {
    if (origPlatform) Object.defineProperty(process, 'platform', origPlatform)
    if (origArch) Object.defineProperty(process, 'arch', origArch)
  }
  let result: void | Promise<void> | undefined = undefined
  try {
    result = fn()
  } finally {
    if (!(result instanceof Promise)) restore()
  }
  if (result instanceof Promise) return result.finally(restore)
}

// ============ NODE_PINNED_SHA256 钉版表 ============

describe('NODE_PINNED_SHA256 钉版表完整性', () => {
  it('覆盖 6 个发行平台键，且都是 64 位小写十六进制', () => {
    expect(Object.keys(NODE_PINNED_SHA256).sort()).toEqual(
      ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64']
    )
    for (const [key, hash] of Object.entries(NODE_PINNED_SHA256)) {
      expect(hash, key).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('NODE_VERSION 是合法的三段版本号', () => {
    expect(NODE_VERSION).toMatch(/^\d+\.\d+\.\d+$/)
  })
})

// ============ nodeDownloadUrl ============

describe('nodeDownloadUrl 平台资产名', () => {
  it('win32-x64 → 官方 zip 资产名', () => {
    withPlatform('win32', 'x64', () => {
      expect(nodeDownloadUrl()).toBe(
        `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-win-x64.zip`
      )
    })
  })

  it('darwin-arm64 → 官方 tar.gz 资产名', () => {
    withPlatform('darwin', 'arm64', () => {
      expect(nodeDownloadUrl()).toBe(
        `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-darwin-arm64.tar.gz`
      )
    })
  })

  it('linux-x64 → 官方 tar.gz 资产名', () => {
    withPlatform('linux', 'x64', () => {
      expect(nodeDownloadUrl()).toBe(
        `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.gz`
      )
    })
  })
})

// ============ verifyNodeArchiveHash ============

describe('verifyNodeArchiveHash 钉版校验', { retry: 1 }, () => {
  let tmpFile = ''
  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `node-rt-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  })
  afterEach(() => {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile)
  })

  it('哈希匹配 → 通过（expectedOverride 注入）', async () => {
    const data = Buffer.from('portable node archive')
    fs.writeFileSync(tmpFile, data)
    const hash = createHash('sha256').update(data).digest('hex')
    await expect(verifyNodeArchiveHash(tmpFile, hash)).resolves.toBeUndefined()
  })

  it('哈希不匹配 → 抛错（可能损坏或被篡改）', async () => {
    fs.writeFileSync(tmpFile, 'tampered')
    const expect_ = 'a'.repeat(64)
    await expect(verifyNodeArchiveHash(tmpFile, expect_)).rejects.toThrow(/校验和不匹配/)
  })

  it('平台缺钉版 → 抛配置错误（expectedOverride 也救不了 prod 表缺口）', async () => {
    await withPlatform('sunos', 'x64', async () => {
      await expect(verifyNodeArchiveHash(tmpFile)).rejects.toThrow(/缺少 Node 钉版 SHA256/)
    })
  })
})

// ============ safeZipEntryRelPath（zip-slip 防护） ============

describe('safeZipEntryRelPath zip-slip 防护', () => {
  it('正常相对路径 → 归一返回（反斜杠转正斜杠、去空段）', () => {
    expect(safeZipEntryRelPath('node-v22.23.5-win-x64\\node.exe')).toBe(
      'node-v22.23.5-win-x64/node.exe'
    )
    expect(safeZipEntryRelPath('a//b/c')).toBe('a/b/c')
  })

  it('绝对路径 → 拒绝', () => {
    expect(() => safeZipEntryRelPath('/etc/passwd')).toThrow(/绝对路径/)
  })

  it('盘符路径 → 拒绝', () => {
    expect(() => safeZipEntryRelPath('C:\\Windows\\system32\\evil.exe')).toThrow(/绝对路径/)
  })

  it('.. 段 → 拒绝', () => {
    expect(() => safeZipEntryRelPath('node/../../evil.exe')).toThrow(/\.\./)
  })

  it('双斜杠开头（UNC）→ 拒绝', () => {
    expect(() => safeZipEntryRelPath('//server/share/evil.exe')).toThrow(/绝对路径/)
  })
})

// ============ getPortableNodeInfo / portableNodeBinDir ============

describe('getPortableNodeInfo / portableNodeBinDir', { retry: 1 }, () => {
  it('便携 Node 不存在 → exists:false、binDir:null', () => {
    withPlatform('win32', 'x64', () => {
      const spy = vi.spyOn(fs, 'existsSync').mockReturnValue(false)
      const info = getPortableNodeInfo()
      expect(info.exists).toBe(false)
      expect(info.binDir).toBe(null)
      expect(spy).toHaveBeenCalled()
    })
  })

  it('win32 存在 → binDir 是包根目录（node.exe/npm.cmd 所在层）', () => {
    withPlatform('win32', 'x64', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true)
      const info = getPortableNodeInfo()
      expect(info.exists).toBe(true)
      expect(info.path).toContain(`node-v${NODE_VERSION}-win-x64`)
      expect(info.path.endsWith('node.exe')).toBe(true)
      expect(info.binDir).toContain(`node-v${NODE_VERSION}-win-x64`)
    })
  })

  it('linux 存在 → exe 在 bin/node，binDir 是 bin 目录', () => {
    withPlatform('linux', 'x64', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true)
      const info = getPortableNodeInfo()
      expect(info.path.endsWith(path.join('bin', 'node'))).toBe(true)
      expect(info.binDir!.endsWith('bin')).toBe(true)
    })
  })
})

// ============ downloadPortableNode ============

describe('downloadPortableNode', { retry: 1 }, () => {
  it('不支持的平台 → 快速失败', async () => {
    await withPlatform('sunos', 'x64', async () => {
      await expect(downloadPortableNode()).rejects.toThrow(/不支持的平台/)
    })
  })

  it('下载 + 钉版校验通过 + 坏 zip 解压失败 → 抛「解压失败」', async () => {
    // 钉版哈希与任意测试字节都对不上：本用例临时覆写钉版表项，
    // 让「下载→校验→解压」链走到解压一步（哈希不过的路径由下一用例单独覆盖）
    const zipBytes = Buffer.from('not-a-real-zip')
    const savedHash: string = NODE_PINNED_SHA256['win32-x64'] ?? ''
    NODE_PINNED_SHA256['win32-x64'] = createHash('sha256').update(zipBytes).digest('hex')
    mocks.setFetch(async () => ({ status: 200, body: zipBytes }))
    try {
      await withPlatform('win32', 'x64', async () => {
        await expect(downloadPortableNode()).rejects.toThrow(/便携 Node 解压失败/)
      })
    } finally {
      NODE_PINNED_SHA256['win32-x64'] = savedHash
    }
  })

  it('safeFetch 返回非 2xx → 重试 3 次后抛「下载失败」', async () => {
    let calls = 0
    mocks.setFetch(async () => {
      calls++
      return { status: 500, body: Buffer.alloc(0) }
    })
    await withPlatform('win32', 'x64', async () => {
      await expect(downloadPortableNode()).rejects.toThrow(/便携 Node 下载失败/)
    })
    expect(calls).toBe(3)
    // 产品按 1s/2s/3s 递增退避重试 3 次，默认 5s 用例预算天然不够；这里只放宽预算，不改产品节奏
  }, 15_000)

  it('哈希校验不过 → 不解压、按下载失败重试 3 次', async () => {
    let calls = 0
    const zipBytes = Buffer.from('poisoned-archive')
    mocks.setFetch(async () => {
      calls++
      return { status: 200, body: zipBytes }
    })
    await withPlatform('win32', 'x64', async () => {
      await expect(downloadPortableNode()).rejects.toThrow(/便携 Node 下载失败/)
    })
    expect(calls).toBe(3)
  }, 15_000)
})
