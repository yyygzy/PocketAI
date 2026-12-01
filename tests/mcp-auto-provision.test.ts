// 便携 Python 自动配置开关测试（v91 P2）
//
// 覆盖 src/main/mcp/python-auto-provision.ts：
// - 默认关：启动路径不隐式联网（manager 调用 autoProvision 也不产生任何副作用）
// - 开启 + portable + 有依赖：解释器缺失自动下载一次 → stale 自动安装 → 复用操作锁
// - 开启 + portable + 无依赖：只确保解释器就位，不查 venv / 不安装
// - ready / installing 不重复安装；custom ref / 非 python 一律 no-op
// - 并发冷启动下载去重（同一进程只下载一次）
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { McpServerRecord } from '../src/shared/types'

const mocks = vi.hoisted(() => ({
  config: new Map<string, string>(),
  portableExists: false,
  downloads: 0,
  manualDownload: false,
  downloadResolve: null as (() => void) | null,
  downloadPromise: null as Promise<void> | null,
  envStatus: 'stale' as string,
  installs: [] as string[],
  withServerOpCalls: [] as string[],
  getEnvCalls: 0
}))

vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: (k: string) => mocks.config.get(k) ?? null,
    set: (k: string, v: string) => mocks.config.set(k, v)
  }
}))

vi.mock('../src/main/python-runtime', () => ({
  getPortablePythonInfo: () => ({ path: 'X:/runtime/python.exe', exists: mocks.portableExists }),
  // 模拟下沉后的 runtime 层 single-flight：自动配置不再自己持有去重状态
  downloadPortablePython: () => {
    if (!mocks.downloadPromise) {
      mocks.downloads++
      mocks.portableExists = true
      mocks.downloadPromise = new Promise<void>((resolve) => {
        if (!mocks.manualDownload) resolve()
        else mocks.downloadResolve = resolve
      }).finally(() => {
        mocks.downloadPromise = null
      })
    }
    return mocks.downloadPromise
  }
}))

vi.mock('../src/main/mcp/python-env', () => ({
  pythonEnvService: {
    getEnvState: async () => {
      mocks.getEnvCalls++
      return { status: mocks.envStatus }
    },
    installForServer: async (record: McpServerRecord) => {
      mocks.installs.push(record.id)
      return { status: 'ready' }
    },
    withServerOp: async (id: string, fn: () => Promise<unknown>) => {
      mocks.withServerOpCalls.push(id)
      return fn()
    }
  }
}))

const {
  autoProvision,
  isAutoProvisionEnabled,
  setAutoProvisionEnabled
} = await import('../src/main/mcp/python-auto-provision')

function record(patch: Partial<McpServerRecord> = {}): McpServerRecord {
  return {
    id: 'srv-1',
    name: 'srv',
    transport: 'stdio',
    runtime: 'python',
    command: 'portable',
    args: [],
    env: {},
    url: null,
    headers: {},
    createdAt: 0,
    pythonPackages: ['mcp-server-time'],
    interpreterRef: 'portable',
    trustReadOnly: false,
    ...patch
  }
}

beforeEach(() => {
  mocks.config.clear()
  mocks.portableExists = false
  mocks.downloads = 0
  mocks.manualDownload = false
  mocks.downloadResolve = null
  mocks.downloadPromise = null
  mocks.envStatus = 'stale'
  mocks.installs = []
  mocks.withServerOpCalls = []
  mocks.getEnvCalls = 0
})

describe('开关语义', () => {
  it('默认关闭（DB 无值）', () => {
    expect(isAutoProvisionEnabled()).toBe(false)
  })

  it('set(true) 持久化，set(false) 关闭', () => {
    setAutoProvisionEnabled(true)
    expect(isAutoProvisionEnabled()).toBe(true)
    expect(mocks.config.get('mcp_python_auto_provision')).toBe('1')
    setAutoProvisionEnabled(false)
    expect(isAutoProvisionEnabled()).toBe(false)
  })
})

describe('autoProvision 分支', () => {
  it('默认关：什么都不做（不联网、不安装、不查状态）', async () => {
    await autoProvision(record())
    expect(mocks.downloads).toBe(0)
    expect(mocks.getEnvCalls).toBe(0)
    expect(mocks.installs).toEqual([])
  })

  it('开启 + portable + 解释器缺失：下载一次并在操作锁内安装', async () => {
    setAutoProvisionEnabled(true)
    await autoProvision(record())
    expect(mocks.downloads).toBe(1)
    expect(mocks.getEnvCalls).toBe(1)
    expect(mocks.withServerOpCalls).toEqual(['srv-1'])
    expect(mocks.installs).toEqual(['srv-1'])
  })

  it('解释器已就位：不下载', async () => {
    mocks.portableExists = true
    setAutoProvisionEnabled(true)
    await autoProvision(record())
    expect(mocks.downloads).toBe(0)
    expect(mocks.installs).toEqual(['srv-1'])
  })

  it('ready / installing 不重复安装', async () => {
    mocks.portableExists = true
    setAutoProvisionEnabled(true)
    for (const status of ['ready', 'installing']) {
      mocks.envStatus = status
      await autoProvision(record())
    }
    expect(mocks.installs).toEqual([])
  })

  it('custom ref / 非 python transport：开关开启也不下载', async () => {
    setAutoProvisionEnabled(true)
    await autoProvision(record({ interpreterRef: 'custom' }))
    await autoProvision(record({ transport: 'http' }))
    await autoProvision(record({ runtime: 'node' }))
    expect(mocks.portableExists).toBe(false)
    expect(mocks.downloads).toBe(0)
    expect(mocks.getEnvCalls).toBe(0)
    expect(mocks.installs).toEqual([])
  })

  it('无依赖 portable：只确保解释器就位，不查 venv / 不安装', async () => {
    setAutoProvisionEnabled(true)
    await autoProvision(record({ pythonPackages: [] }))
    expect(mocks.downloads).toBe(1)
    expect(mocks.getEnvCalls).toBe(0)
    expect(mocks.installs).toEqual([])
  })
})

describe('并发去重', () => {
  it('两个 server 同时冷启动只下载一次（共享进行中的 promise）', async () => {
    setAutoProvisionEnabled(true)
    mocks.manualDownload = true
    const p1 = autoProvision(record({ id: 'srv-1' }))
    const p2 = autoProvision(record({ id: 'srv-2' }))
    expect(mocks.downloads).toBe(1)
    // 下载完成前两个 promise 都挂着；resolve 后都应继续到安装
    mocks.downloadResolve?.()
    await Promise.all([p1, p2])
    expect(mocks.downloads).toBe(1)
    expect(mocks.installs.sort()).toEqual(['srv-1', 'srv-2'])
  })
})
