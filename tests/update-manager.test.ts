// update-manager 更新管理器测试
//
// 覆盖 src/main/update-manager.ts 的 UpdateManager：
// - init：dev 环境读开关并置 unavailable
// - check：busy 互斥 / dev 拒绝 / linux 无 APPIMAGE / win32 便携（P2-1：只查 Releases 拿版本与下载页） / 上游抛错收敛
// - download：状态门 / dev 拒绝 / busy 互斥 / 增量补丁成功 / 回退全量 / 抛错 + keep-awake 释放
//   §312：打补丁之前先 clearPendingPatch（上一轮的暂存不能留着）
// - quitAndInstall：状态门 / 补丁待应用重启 / NSIS 安装
//   §312：两条支路都把「这次要装的目标版本」交给补丁侧对账
//   §313：补丁支必须在拉起脚本之前关掉「退出时自动装」（否则 NSIS 与延迟脚本两条链同时写 resources/）
// - setAutoUpdate：持久化 / 失败收敛 / dev 开启不触发 check
// - getInfo / getStatusSnapshot
//
// 策略：vi.mock electron / electron-updater / keep-awake / app-config / asar-patcher /
// portable / safe-handle / safe-fetch；autoUpdater 用 listener Map 可触发事件。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import { createHash } from 'node:crypto'
import {
  updateManager,
  initUpdateManager,
  parsePortableAsset,
  parseTrustedPortableUrl,
  portableUpdateScript,
  resolvePowerShellExe,
  sha256File
} from '../src/main/update-manager'

const mocks = vi.hoisted(() => ({
  isPackaged: false,
  isPortable: false,
  autoEnabled: false,
  /** 许可证更新期是否已结束（停更不停用） */
  updatesExpired: false,
  /** 便携版下载：故意写坏内容以触发 SHA-256 校验失败 */
  corruptPortable: false,
  stagedFiles: [] as string[],
  setAutoEnabledCalls: [] as boolean[],
  setAutoEnabledThrows: false,
  // autoUpdater 事件回调表（init 时注册）
  listeners: new Map<string, (info: unknown) => void>(),
  checkForUpdatesError: null as Error | null,
  checkCalls: 0,
  downloadUpdateError: null as Error | null,
  downloadCalls: 0,
  quitInstallCalls: [] as unknown[][],
  // asar-patcher
  patchResult: null as { ok: boolean; patchBytes?: number; newSize?: number } | null,
  patchThrows: false,
  patchPending: false,
  restartCalls: 0,
  restartThrows: false,
  // §313：electron-updater 的「退出时自动装」标志——补丁支必须在拉起脚本**之前**关掉它
  installOnQuit: true,
  installOnQuitWrites: [] as boolean[],
  installOnQuitAtRestart: null as boolean | null,
  // §312：对账要的「这次要装的目标版本」是否真传给了补丁那侧，以及暂存清理的先后
  pendingArgs: [] as string[],
  restartArgs: [] as string[],
  clearCalls: 0,
  patchSeq: [] as string[],
  // P2-1：便携版只能查 GitHub Releases（不下载），检查结果的版本号与下载页来自这里
  releaseTag: 'v1.2.7',
  releaseUrl: 'https://github.com/yyygzy/PocketAI/releases/tag/v1.2.7',
  // keep-awake 调用顺序
  keepAwakeCalls: [] as string[],
  reset() {
    this.isPackaged = false
    this.isPortable = false
    this.autoEnabled = false
    this.updatesExpired = false
    this.corruptPortable = false
    this.stagedFiles = []
    this.releaseTag = 'v1.2.7'
    this.releaseUrl = 'https://github.com/yyygzy/PocketAI/releases/tag/v1.2.7'
    this.setAutoEnabledCalls = []
    this.setAutoEnabledThrows = false
    this.listeners = new Map()
    this.checkForUpdatesError = null
    this.checkCalls = 0
    this.downloadUpdateError = null
    this.downloadCalls = 0
    this.quitInstallCalls = []
    this.patchResult = null
    this.patchThrows = false
    this.patchPending = false
    this.restartCalls = 0
    this.restartThrows = false
    this.installOnQuit = true
    this.installOnQuitWrites = []
    this.installOnQuitAtRestart = null
    this.pendingArgs = []
    this.restartArgs = []
    this.clearCalls = 0
    this.patchSeq = []
    this.keepAwakeCalls = []
  }
}))

vi.mock('electron', () => ({
  app: {
    get isPackaged() { return mocks.isPackaged },
    getVersion: () => '1.2.7'
  },
  webContents: { getAllWebContents: () => [] },
  quit: () => {}
}))

vi.mock('electron-updater', () => ({
  autoUpdater: {
    on: (ev: string, cb: (info: unknown) => void) => { mocks.listeners.set(ev, cb) },
    autoDownload: false,
    // §313：这面镜子要能照出"谁在什么时候改过它"（真实现里 applyAutoUpdateFlags 每次 init 都写 true）
    get autoInstallOnAppQuit() { return mocks.installOnQuit },
    set autoInstallOnAppQuit(v: boolean) {
      mocks.installOnQuit = v
      mocks.installOnQuitWrites.push(v)
    },
    checkForUpdates: async () => {
      mocks.checkCalls++
      if (mocks.checkForUpdatesError) throw mocks.checkForUpdatesError
    },
    downloadUpdate: async () => {
      mocks.downloadCalls++
      if (mocks.downloadUpdateError) throw mocks.downloadUpdateError
    },
    quitAndInstall: (...a: unknown[]) => { mocks.quitInstallCalls.push(a) }
  }
}))

vi.mock('../src/main/keep-awake', () => ({
  acquireKeepAwake: () => { mocks.keepAwakeCalls.push('acquire') },
  releaseKeepAwake: () => { mocks.keepAwakeCalls.push('release') }
}))

vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    isAutoUpdateEnabled: () => mocks.autoEnabled,
    setAutoUpdateEnabled: (v: boolean) => {
      if (mocks.setAutoEnabledThrows) throw new Error('配置写入失败')
      mocks.setAutoEnabledCalls.push(v)
    }
  }
}))

vi.mock('../src/main/update/asar-patcher', () => ({
  downloadAsarPatch: async () => {
    mocks.patchSeq.push('patch')
    if (mocks.patchThrows) throw new Error('补丁下载失败')
    return mocks.patchResult ?? { ok: false }
  },
  restartToApplyPatch: (targetVersion: string) => {
    if (mocks.restartThrows) throw new Error('重启失败')
    mocks.restartArgs.push(targetVersion)
    // §313：抓「脚本被拉起那一刻」的标志值——把它挪到 restart 之后就该抓到 true
    mocks.installOnQuitAtRestart = mocks.installOnQuit
    mocks.restartCalls++
  },
  isPatchPending: (targetVersion: string) => {
    mocks.pendingArgs.push(targetVersion)
    return mocks.patchPending
  },
  clearPendingPatch: () => {
    mocks.clearCalls++
    mocks.patchSeq.push('clear')
  }
}))

vi.mock('../src/main/portable', () => ({
  isPortableRuntime: () => mocks.isPortable,
  DATA_DIR: `${process.env.TEMP ?? process.env.TMP ?? '/tmp'}/mock-pocketai-data-${process.pid}-${Date.now()}`
}))

vi.mock('../src/main/license/license', () => ({
  licenseService: {
    getStatus: () => ({ valid: true, expired: false, signatureOk: true, updatesExpired: mocks.updatesExpired })
  }
}))

vi.mock('../src/main/ipc/safe-handle', () => ({
  safeHandle: () => {},
  argsSchema: (s: unknown) => s,
  z: { boolean: () => ({}) }
}))

vi.mock('../src/main/net/safe-fetch', () => ({
  safeFetch: async (url: string, opts: { sinkFile?: string; onProgress?: (r: number, t: number | null) => void } = {}) => {
    // 便携版查新版本 / 解析资产：GitHub Releases latest（同一接口，assets 里带 digest）
    if (String(url).includes('/releases/latest')) {
      const tag = mocks.releaseTag
      const version = tag.replace(/^v/i, '')
      return {
        status: 200,
        body: Buffer.from(JSON.stringify({
          tag_name: tag,
          html_url: mocks.releaseUrl,
          assets: [{
            name: `Moxia-${version}-Portable-x64.exe`,
            size: Buffer.byteLength('fake-portable-pkg'),
            digest: `sha256:${createHash('sha256').update('fake-portable-pkg').digest('hex')}`,
            browser_download_url: `https://github.com/yyygzy/PocketAI/releases/download/${tag}/Moxia-${version}-Portable-x64.exe`
          }]
        }))
      }
    }
    // 便携版下载：把假包写进 sinkFile，走完真实的 sha256File 校验路径。
    // 全量并发时 Windows 对新建文件偶发 EPERM（杀软/句柄竞争），短重试即可消掉抖动。
    if (String(url).includes('/releases/download/')) {
      if (opts.sinkFile) {
        mocks.stagedFiles.push(opts.sinkFile)
        let lastErr: unknown
        for (let i = 0; i < 5; i++) {
          try {
            fs.writeFileSync(opts.sinkFile, mocks.corruptPortable ? 'fake-portable-pkq' : 'fake-portable-pkg')
            lastErr = undefined
            break
          } catch (e) {
            lastErr = e
            await new Promise((r) => setTimeout(r, 10 * (i + 1)))
          }
        }
        if (lastErr) throw lastErr
      }
      opts.onProgress?.(17, 17)
      return { status: 200, body: Buffer.alloc(0) }
    }
    return { status: 200, body: Buffer.from('[]') }
  }
}))

vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, debug: () => {}, error: () => {} })
}))

function emit(ev: string, info: unknown = {}): void {
  mocks.listeners.get(ev)?.(info)
}

function goPackaged(): void {
  mocks.isPackaged = true
  updateManager.init() // 注册 autoUpdater 事件回调
}

beforeEach(() => mocks.reset())

afterEach(() => {
  // 释放可能残留的 busy 锁：unavailable 属解锁状态且不写 this.error（避免跨用例污染）
  goPackaged()
  emit('update-not-available', { version: '' })
})

// ---------- init / getInfo / snapshot ----------

describe('init 与状态查询', () => {
  it('dev 环境 init：读开关并置 unavailable', () => {
    const seen: unknown[] = []
    updateManager.on('status', (e) => seen.push(e))
    updateManager.init()
    expect(seen[0]).toMatchObject({ status: 'unavailable', error: expect.stringContaining('开发环境') })
  })

  it('getInfo：版本 / 打包态 / 自动更新开关', () => {
    mocks.isPackaged = true
    const info = updateManager.getInfo()
    expect(info).toEqual({
      currentVersion: '1.2.7',
      isPackaged: true,
      isPortable: false,
      autoUpdateEnabled: false,
      updatesExpired: false
    })
  })

  it('getStatusSnapshot：字段结构完整（单例状态跨用例共享，不断言具体 status）', () => {
    const s = updateManager.getStatusSnapshot()
    expect(s).toHaveProperty('status')
    expect(s).toHaveProperty('newVersion')
    expect(typeof s.progress).toBe('number')
    expect(s.error === undefined || typeof s.error === 'string').toBe(true)
  })
})

// ---------- 启动延迟检查的句柄（V4-Iter-200）----------

describe('启动延迟检查可撤', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mocks.isPackaged = true
    mocks.autoEnabled = true
  })
  afterEach(() => {
    updateManager.cancelStartupCheck()
    mocks.autoEnabled = false // 别让它在外层 afterEach 的第二次 init 里再排一发
    vi.useRealTimers()
  })

  it('正向对照：打包态＋开关开 ⇒ init 后 5s 到点检查一次', async () => {
    updateManager.init()
    expect(mocks.checkCalls).toBe(0)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(mocks.checkCalls).toBe(1)
  })

  it('5s 内 cancelStartupCheck ⇒ 那一发不再发出（退出链就是靠这条撤掉它）', async () => {
    updateManager.init()
    updateManager.cancelStartupCheck()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(mocks.checkCalls).toBe(0)
  })

  it('5s 内把自动更新关掉 ⇒ 那发延迟检查作废（用户刚明确表过态）', async () => {
    updateManager.init()
    await updateManager.setAutoUpdate(false)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(mocks.checkCalls).toBe(0)
  })

  it('dev 环境 init：根本不排这一发（撤与不撤都不该有检查）', async () => {
    mocks.isPackaged = false
    updateManager.init()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(mocks.checkCalls).toBe(0)
  })
})

// ---------- check ----------

describe('check 检查更新', () => {
  it('busy 互斥：进行中再查返回锁错误', async () => {
    goPackaged()
    const p1 = updateManager.check() // 同步段已置 busy，checkForUpdates 尚未完成
    const r2 = await updateManager.check()
    expect(r2).toEqual({ ok: false, error: '正在进行中的更新流程' })
    await p1
  })

  it('dev 环境：置 unavailable 并返回 ok:true（不触上游）', async () => {
    const r = await updateManager.check()
    expect(r).toEqual({ ok: true })
    expect(updateManager.getStatusSnapshot().status).toBe('unavailable')
    expect(mocks.checkCalls).toBe(0)
  })

  it('linux 无 APPIMAGE：置 unavailable', async () => {
    goPackaged()
    const real = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    delete process.env.APPIMAGE
    try {
      const r = await updateManager.check()
      expect(r).toEqual({ ok: true })
      expect(updateManager.getStatusSnapshot().status).toBe('unavailable')
    } finally {
      Object.defineProperty(process, 'platform', real)
    }
    expect(mocks.checkCalls).toBe(0)
  })

  it('win32 便携形态 + 有新版本：只查 Releases，置 available 并带下载页', async () => {
    goPackaged()
    const real = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    mocks.isPortable = true
    mocks.releaseTag = 'v9.9.9'
    mocks.releaseUrl = 'https://github.com/yyygzy/PocketAI/releases/tag/v9.9.9'
    try {
      const r = await updateManager.check()
      expect(r).toEqual({ ok: true })
      const s = updateManager.getStatusSnapshot()
      expect(s.status).toBe('available')
      expect(s.newVersion).toBe('9.9.9')
      expect(s.downloadUrl).toBe('https://github.com/yyygzy/PocketAI/releases/tag/v9.9.9')
    } finally {
      Object.defineProperty(process, 'platform', real)
    }
    // 便携版没有自动更新通道：只读查询，不许碰 autoUpdater
    expect(mocks.checkCalls).toBe(0)
  })

  it('win32 便携形态 + 已是最新：置 unavailable（不是失败）', async () => {
    goPackaged()
    const real = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    mocks.isPortable = true
    mocks.releaseTag = 'v1.2.7' // 与 app.getVersion() 相同
    try {
      const r = await updateManager.check()
      expect(r).toEqual({ ok: true })
      expect(updateManager.getStatusSnapshot().status).toBe('unavailable')
    } finally {
      Object.defineProperty(process, 'platform', real)
    }
  })

  it('V4-Iter-605：tag_name 带首尾空格先 trim 再去 v，newVersion 不留 v 前缀', async () => {
    goPackaged()
    const real = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    mocks.isPortable = true
    mocks.releaseTag = ' v9.9.9 '
    try {
      const r = await updateManager.check()
      expect(r).toEqual({ ok: true })
      expect(updateManager.getStatusSnapshot().status).toBe('available')
      expect(updateManager.getStatusSnapshot().newVersion).toBe('9.9.9')
    } finally {
      Object.defineProperty(process, 'platform', real)
    }
  })

  it('便携版 available → 下载 Release 资产、校验 SHA-256 后进入 downloaded', async () => {
    goPackaged()
    const real = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    mocks.isPortable = true
    mocks.releaseTag = 'v9.9.9'
    emit('update-available', { version: '9.9.9' })
    try {
      const r = await updateManager.download()
      expect(r).toEqual({ ok: true })
      const s = updateManager.getStatusSnapshot()
      expect(s.status).toBe('downloaded')
      expect(s.newVersion).toBe('9.9.9')
    } finally {
      Object.defineProperty(process, 'platform', real)
    }
    // 便携版绝不走 electron-updater
    expect(mocks.downloadCalls).toBe(0)
  })

  it('便携版校验失败：删掉未验暂存包且不留 pendingPortable', async () => {
    goPackaged()
    const real = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    mocks.isPortable = true
    mocks.corruptPortable = true
    mocks.releaseTag = 'v9.9.9'
    emit('update-available', { version: '9.9.9' })
    try {
      const r = await updateManager.download()
      expect(r.ok).toBe(false)
      expect(r.error).toContain('SHA-256')
      expect(updateManager.getStatusSnapshot().status).toBe('error')
      expect(mocks.stagedFiles).toHaveLength(1)
      expect(fs.existsSync(mocks.stagedFiles[0]!)).toBe(false)
    } finally {
      Object.defineProperty(process, 'platform', real)
    }
  })

  it('打包环境上游抛错：收敛 {ok:false,error} 并置 error 状态', async () => {
    goPackaged()
    mocks.checkForUpdatesError = new Error('网络断开')
    const r = await updateManager.check()
    expect(r).toEqual({ ok: false, error: '网络断开' })
    expect(updateManager.getStatusSnapshot().status).toBe('error')
  })

  it('打包环境成功：ok:true 且收到 update-available 后状态与版本更新', async () => {
    goPackaged()
    const r = await updateManager.check()
    expect(r).toEqual({ ok: true })
    emit('update-available', { version: '1.3.0' })
    const s = updateManager.getStatusSnapshot()
    expect(s.status).toBe('available')
    expect(s.newVersion).toBe('1.3.0')
  })
})

// ---------- download ----------

describe('download 下载更新', () => {
  it('状态门：非 available 返回错误', async () => {
    goPackaged()
    const r = await updateManager.download()
    expect(r.ok).toBe(false)
    expect(r.error).toContain('需要先检查更新')
  })

  it('dev 环境（状态已 available）：拒绝下载', async () => {
    goPackaged()
    emit('update-available', { version: '1.3.0' })
    mocks.isPackaged = false
    const r = await updateManager.download()
    expect(r).toEqual({ ok: false, error: '开发环境不支持下载' })
  })

  it('busy 互斥：下载中再下返回锁错误', async () => {
    goPackaged()
    emit('update-available', { version: '1.3.0' })
    // 挂起第一次：让 downloadUpdate 永不返回前 busy 锁占住
    mocks.downloadUpdateError = new Error('x')
    const p = updateManager.download() // 失败路径但先置 busy
    const r2 = await updateManager.download()
    expect(r2.ok).toBe(false)
    expect(r2.error).toContain('正在进行中的更新流程')
    await p
  })

  it('增量补丁成功：不走全量，置 downloaded，keep-awake 成对调用', async () => {
    goPackaged()
    emit('update-available', { version: '1.3.0' })
    mocks.isPortable = false
    mocks.patchResult = { ok: true, patchBytes: 1024, newSize: 4096 }
    const r = await updateManager.download()
    expect(r).toEqual({ ok: true })
    const s = updateManager.getStatusSnapshot()
    expect(s.status).toBe('downloaded')
    expect(mocks.downloadCalls).toBe(0)
    expect(mocks.keepAwakeCalls).toEqual(['acquire', 'release'])
  })

  it('§312 打这一轮补丁之前先把上一轮的暂存清掉（陈旧那份不能留着被安装误用）', async () => {
    goPackaged()
    emit('update-available', { version: '1.3.0' })
    mocks.patchThrows = true // 这一轮的补丁下载失败 ⇒ 盘上绝不能留着上一轮
    const r = await updateManager.download()
    expect(r).toEqual({ ok: true })
    expect(mocks.clearCalls).toBe(1)
    expect(mocks.patchSeq).toEqual(['clear', 'patch'])
    expect(mocks.downloadCalls).toBe(1)
  })

  it('增量不可用回退全量：downloadUpdate 被调用', async () => {
    goPackaged()
    emit('update-available', { version: '1.3.0' })
    mocks.patchResult = { ok: false }
    const r = await updateManager.download()
    expect(r).toEqual({ ok: true })
    expect(mocks.downloadCalls).toBe(1)
  })

  it('全量也抛错：{ok:false} 且 keep-awake 仍释放', async () => {
    goPackaged()
    emit('update-available', { version: '1.3.0' })
    mocks.downloadUpdateError = new Error('磁盘满')
    const r = await updateManager.download()
    expect(r.ok).toBe(false)
    expect(r.error).toBe('磁盘满')
    expect(mocks.keepAwakeCalls).toEqual(['acquire', 'release'])
  })
})

// ---------- quitAndInstall ----------

describe('quitAndInstall 退出安装', () => {
  it('状态门：非 downloaded 拒绝', async () => {
    goPackaged()
    const r = await updateManager.quitAndInstall()
    expect(r.ok).toBe(false)
    expect(r.error).toContain('需要先下载完成')
  })

  it('补丁待应用：走 restartToApplyPatch 而非 NSIS', async () => {
    goPackaged()
    emit('update-downloaded', { version: '1.3.0' })
    mocks.patchPending = true
    const r = await updateManager.quitAndInstall()
    expect(r).toEqual({ ok: true })
    expect(mocks.restartCalls).toBe(1)
    expect(mocks.quitInstallCalls).toHaveLength(0)
    // §312：对账必须拿到「这次要装的目标版本」，补丁侧才知道那份暂存还相不相干
    expect(mocks.pendingArgs).toEqual(['1.3.0'])
    expect(mocks.restartArgs).toEqual(['1.3.0'])
  })

  it('§313 补丁支：拉起脚本**之前**就把「退出时自动装」关掉（顺序也要钉住）', async () => {
    goPackaged()
    emit('update-downloaded', { version: '1.3.0' })
    mocks.patchPending = true
    // init 那次写的是 true（生产里 applyAutoUpdateFlags 就这么干），本轮必须是 false
    expect(mocks.installOnQuit).toBe(true)
    const r = await updateManager.quitAndInstall()
    expect(r).toEqual({ ok: true })
    expect(mocks.installOnQuitAtRestart, '脚本被拉起那一刻，标志应当已经是 false').toBe(false)
    expect(mocks.installOnQuit).toBe(false)
    expect(mocks.quitInstallCalls).toHaveLength(0)
  })

  it('反向对照：走 NSIS 那支时不许提前关掉它（不然用户下次关窗就没有"退出时自动装"了）', async () => {
    goPackaged()
    emit('update-downloaded', { version: '1.3.0' })
    const r = await updateManager.quitAndInstall()
    expect(r).toEqual({ ok: true })
    expect(mocks.quitInstallCalls).toEqual([[true, true]])
    expect(mocks.installOnQuitWrites, '本轮除 init 那一次外不该有人改过它').toEqual([true])
    expect(mocks.installOnQuit).toBe(true)
  })

  it('常规路径：调 autoUpdater.quitAndInstall(true, true) 静默安装', async () => {
    goPackaged()
    emit('update-downloaded', { version: '1.3.0' })
    const r = await updateManager.quitAndInstall()
    expect(r).toEqual({ ok: true })
    expect(mocks.quitInstallCalls).toEqual([[true, true]])
    expect(mocks.pendingArgs).toEqual(['1.3.0'])
    expect(mocks.restartCalls).toBe(0)
  })
})

// ---------- setAutoUpdate ----------

describe('setAutoUpdate 自动更新开关', () => {
  it('开启：持久化写 true 且 dev 不触发 check', async () => {
    const r = await updateManager.setAutoUpdate(true)
    expect(r).toEqual({ ok: true })
    expect(mocks.setAutoEnabledCalls).toEqual([true])
    expect(mocks.checkCalls).toBe(0)
  })

  it('持久化抛错：收敛 {ok:false,error}', async () => {
    mocks.setAutoEnabledThrows = true
    const r = await updateManager.setAutoUpdate(true)
    expect(r.ok).toBe(false)
    expect(r.error).toContain('配置写入失败')
  })

  it('关闭：写 false，不触发 check', async () => {
    const r = await updateManager.setAutoUpdate(false)
    expect(r).toEqual({ ok: true })
    expect(mocks.setAutoEnabledCalls).toEqual([false])
  })
})

// ---------- 更新期门控（停更不停用）----------

describe('更新期已结束：应用内不再提供/安装新版本', () => {
  it('getInfo 透出 updatesExpired', () => {
    mocks.isPackaged = true
    mocks.updatesExpired = true
    expect(updateManager.getInfo().updatesExpired).toBe(true)
  })

  it('init：不排启动检查，且关掉「退出时自动装」', async () => {
    vi.useFakeTimers()
    try {
      mocks.isPackaged = true
      mocks.autoEnabled = true
      mocks.updatesExpired = true
      updateManager.init()
      expect(mocks.installOnQuit).toBe(false)
      expect(updateManager.getStatusSnapshot().status).toBe('updates-ended')
      await vi.advanceTimersByTimeAsync(5_000)
      expect(mocks.checkCalls).toBe(0)
    } finally {
      updateManager.cancelStartupCheck()
      vi.useRealTimers()
    }
  })

  it('check：直接置 updates-ended，不触上游', async () => {
    goPackaged()
    mocks.updatesExpired = true
    const r = await updateManager.check()
    expect(r.ok).toBe(false)
    expect(r.error).toContain('更新期')
    expect(updateManager.getStatusSnapshot().status).toBe('updates-ended')
    expect(mocks.checkCalls).toBe(0)
  })

  it('download：已在 available 也不许下载（续费前查到的版本不能装）', async () => {
    goPackaged()
    emit('update-available', { version: '1.3.0' })
    mocks.updatesExpired = true
    const r = await updateManager.download()
    expect(r.ok).toBe(false)
    expect(r.error).toContain('更新期')
    expect(mocks.downloadCalls).toBe(0)
    expect(updateManager.getStatusSnapshot().status).toBe('updates-ended')
  })

  it('quitAndInstall：已 downloaded 也不许安装，并关掉退出自动装', async () => {
    goPackaged()
    emit('update-downloaded', { version: '1.3.0' })
    mocks.updatesExpired = true
    const r = await updateManager.quitAndInstall()
    expect(r.ok).toBe(false)
    expect(r.error).toContain('更新期')
    expect(mocks.quitInstallCalls).toHaveLength(0)
    expect(mocks.restartCalls).toBe(0)
    expect(mocks.installOnQuit).toBe(false)
  })

  it('setAutoUpdate(true)：更新期已结束不触发检查，也不重新打开退出时自动安装', async () => {
    goPackaged()
    mocks.updatesExpired = true
    const r = await updateManager.setAutoUpdate(true)
    expect(r).toEqual({ ok: true })
    expect(mocks.setAutoEnabledCalls).toEqual([true])
    expect(mocks.checkCalls).toBe(0)
    expect(mocks.installOnQuit).toBe(false)
  })

  it('quitAndInstall 并发重入：第二次直接拒绝，不派生第二份替换脚本', async () => {
    goPackaged()
    mocks.patchPending = true
    emit('update-downloaded', { version: '1.3.0' })
    const [first, second] = await Promise.all([
      updateManager.quitAndInstall(),
      updateManager.quitAndInstall()
    ])
    expect(first).toEqual({ ok: true })
    expect(second).toEqual({ ok: false, error: '安装已在进行中' })
    expect(mocks.restartCalls).toBe(1)
  })
})

// ---------- initUpdateManager（IPC 注册入口）----------

describe('initUpdateManager', () => {
  it('不抛错即可完成（safeHandle 已 mock，注册逻辑在打包路径外不执行 updater）', () => {
    expect(() => initUpdateManager()).not.toThrow()
  })
})

// ---------- 便携版自更新：解析 / 替换脚本 / 校验 ----------

describe('便携版自更新纯函数', () => {
  const sha = 'a'.repeat(64)
  const goodAsset = {
    name: 'Moxia-9.9.9-Portable-x64.exe',
    size: 123,
    digest: `sha256:${sha}`,
    browser_download_url: 'https://github.com/yyygzy/PocketAI/releases/download/v9.9.9/Moxia-9.9.9-Portable-x64.exe'
  }

  it('只认精确命名 + sha256 digest + 本仓库域名的资产', () => {
    expect(parsePortableAsset({ assets: [goodAsset] }, '9.9.9')).toEqual({
      name: 'Moxia-9.9.9-Portable-x64.exe',
      url: goodAsset.browser_download_url,
      sha256: sha,
      size: 123
    })
    expect(parsePortableAsset({ assets: [{ ...goodAsset, digest: 'md5:abc' }] }, '9.9.9')).toBeNull()
    expect(parsePortableAsset({ assets: [{ ...goodAsset, browser_download_url: 'https://evil.example/x.exe' }] }, '9.9.9')).toBeNull()
    expect(parsePortableAsset({ assets: [{ ...goodAsset, browser_download_url: 'http://github.com/yyygzy/PocketAI/x.exe' }] }, '9.9.9')).toBeNull()
    expect(parsePortableAsset({ assets: [{ ...goodAsset, browser_download_url: 'https://github.com:8443/x.exe' }] }, '9.9.9')).toBeNull()
    expect(parsePortableAsset({ assets: [goodAsset] }, '1.2.8')).toBeNull()
    expect(parsePortableAsset({}, '9.9.9')).toBeNull()
  })

  it('下载前来源校验：仅 https + 白名单域名 + 标准端口 + 无凭据', () => {
    expect(parseTrustedPortableUrl(goodAsset.browser_download_url)?.hostname).toBe('github.com')
    expect(parseTrustedPortableUrl('https://objects.githubusercontent.com/a.exe')).not.toBeNull()
    expect(parseTrustedPortableUrl('http://github.com/a.exe')).toBeNull()
    expect(parseTrustedPortableUrl('https://github.com.evil.test/a.exe')).toBeNull()
    expect(parseTrustedPortableUrl('https://user:pass@github.com/a.exe')).toBeNull()
    expect(parseTrustedPortableUrl('https://github.com:8443/a.exe')).toBeNull()
    expect(parseTrustedPortableUrl('not a url')).toBeNull()
  })

  it('替换脚本等主进程退出、重试复制、再拉起新 exe', () => {
    const script = portableUpdateScript()
    expect(script).toContain('param([string]$Target, [string]$Staged, [int]$ParentPid)')
    expect(script).toContain('Wait-Process -Id $ParentPid')
    expect(script).toContain('Copy-Item -LiteralPath $Staged -Destination $Target -Force')
    expect(script).toContain('Start-Process -FilePath $Target')
    expect(script).toContain('apply-error.log')
  })

  it('便携更新脚本走 SystemRoot 下的 PowerShell 绝对路径（防 PATH 劫持）', () => {
    const norm = (p: string) => p.replace(/[\\/]+/g, '/').toLowerCase()
    expect(norm(resolvePowerShellExe({ SystemRoot: 'D:\\Win' }))).toBe(
      'd:/win/system32/windowspowershell/v1.0/powershell.exe'
    )
    expect(norm(resolvePowerShellExe({ WINDIR: 'E:\\Win' }))).toBe(
      'e:/win/system32/windowspowershell/v1.0/powershell.exe'
    )
    expect(norm(resolvePowerShellExe({}))).toBe('c:/windows/system32/windowspowershell/v1.0/powershell.exe')
  })

  it('sha256File 与文件内容一致', () => {
    const file = process.cwd().replace(/\\/g, '/') + '/package.json'
    const expected = createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    expect(sha256File(file)).toBe(expected)
  })
})
