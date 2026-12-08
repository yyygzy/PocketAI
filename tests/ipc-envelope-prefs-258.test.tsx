// V4-Iter-258：管家页那三发裸值通道改信封（Agent 面板那两发写失败上屏随 P4 批次 2 删壳退场）。
//
// 为什么不是"再补一句提示"就完事：这三发在 preload 里类型标成裸值（原 `src/preload/index.ts:116/122/1204`），
// 而 `safeHandle` 的失败是一个**解析出来的** `{ok:false,error}`（`src/main/ipc/safe-handle.ts:181`）⇒
// 失败对象既过得了类型、又过得了 `if (hw) setHardware(hw)`。探针实测的三种谎法（本批的立项依据）：
//  · 硬件画像 ⇒ render 当场 TypeError（`hardware.os.platform`），根层 AppErrorBoundary 接住＝**整站**变崩溃屏；
//  · 数据库完整性 ⇒ 「integrity_check ❌ undefined」——把"没读到"演成"库坏了"（`integrityCheck()` 自己的形状就是 `{ok,details}`，撞车）；
//  · 数据健康报告 ⇒ 三个计数 undefined、孤儿消息／向量块反而显示「✅ 0」（把没读到演成健康）。
// 所以这一批走的是**根治形状**：main 侧包信封、preload 类型诚实化 ⇒ 调用点不判就编译期红。
// 界面那一档按既有那两张脸：失败时整块换成「读不到：原因」（§222），且必须与"检查真的失败"分辨开。
// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import fs from 'node:fs'
import path from 'node:path'
import { readPreloadSource } from './helpers/preload-source'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { StewardModule } from '../src/renderer/src/modules/steward/StewardModule'
import { zh } from '../src/renderer/src/i18n/zh'
import type {
  HardwareInfo,
  HealthReport,
  ModelRecommendation
} from '../src/shared/types'

const L = (key: string): string => (zh as unknown as Record<string, string>)[key]!
const FAILED = (msg: string): string => L('common.loadFailed').replace('{msg}', msg)
const alerts = (): string[] => screen.queryAllByRole('alert').map((e) => (e.textContent ?? '').trim())
const bodyText = (): string => (document.body.textContent ?? '')

// 桩按返回类型写死（§255 那条教训）：缺字段编译期就红，而不是运行期 TypeError 或假绿
const HW: HardwareInfo = {
  os: { platform: 'win32', release: '10.0', arch: 'x64', hostname: 'BOX' },
  cpu: { model: 'X', cores: 8 },
  memory: { total: 16 * 1024 ** 3, free: 8 * 1024 ** 3 },
  gpus: [],
  disk: {
    type: 'ssd', removable: false, drive: 'C:', volumeLabel: null, filesystem: 'NTFS',
    totalSpace: 512 * 1024 ** 3, freeSpace: 1024 ** 3, mediumType: 'SSD', busType: 'NVMe'
  }
}
const HEALTH: HealthReport = {
  dbIntegrity: { ok: true, details: 'ok' },
  orphanMessages: 0,
  orphanChunks: 0,
  kbCount: 1,
  totalMessages: 12,
  totalConversations: 3,
  totalAttachmentsBytes: 0
}
const RECOMMEND: ModelRecommendation = {
  tier: 'entry',
  summary: 'cpu_high',
  summaryParams: {},
  localPicks: [],
  onlineHint: 'low_end',
  ollamaLiveness: 'up',
  installedModels: [],
  warnings: []
}

type Impl = (...a: unknown[]) => unknown
/** 三发默认给"读到"，各用例只改自己那一发 */
const stewardStubs = (over: Record<string, Impl> = {}): Record<string, Impl> => ({
  getHardwareInfo: () => ({ ok: true, data: HW }),
  checkIntegrity: () => ({ ok: true, data: { ok: true, details: 'ok' } }),
  getHealthReport: () => ({ ok: true, data: HEALTH }),
  getDataHealth: () => ({ sizes: { coldOffloadBytes: 0, coldOffloadFiles: 0, coldSnapshotBytes: 0, coldSnapshotFiles: 0 }, approvals: { rows: 0 } }),
  recommendModels: () => ({ ok: true, data: RECOMMEND }),
  getUpdateInfo: () => ({ isPackaged: false, currentVersion: '0.9.9', autoUpdateEnabled: false }),
  onOllamaPullEvent: () => () => {},
  ...over
})

describe('① 管家页：信封化之后，读不到的那一块说的是「读不到」', () => {
  it('三发都回 {ok:false} ⇒ 三块各摆自己的原因，且屏上不许有一个 undefined', async () => {
    stubPocketai(stewardStubs({
      getHardwareInfo: () => ({ ok: false, error: 'HW_PROBE:探测超时' }),
      checkIntegrity: () => ({ ok: false, error: 'DB_BUSY:库被占用' }),
      getHealthReport: () => ({ ok: false, error: 'HEALTH:读不到' })
    }))
    mountWithProviders(<StewardModule />)
    await waitFor(() => expect(alerts()).toEqual([
      FAILED('DB_BUSY:库被占用'),
      FAILED('HW_PROBE:探测超时'),
      FAILED('HEALTH:读不到')
    ]))
    // 三条负向：这三条就是改动前屏上的原话
    expect(bodyText()).not.toContain('undefined')
    expect(bodyText()).not.toContain('❌ undefined')
    expect(bodyText()).not.toContain('✅ 0')
  })

  it('反向对照：三发都读到 ⇒ 一句"读不到"都不许有，屏上是真值', async () => {
    stubPocketai(stewardStubs())
    mountWithProviders(<StewardModule />)
    await waitFor(() => expect(screen.queryByText('integrity_check')).not.toBeNull())
    expect(alerts()).toEqual([])
    // 这几串是 Row 实际渲染出来的值（逐字回读，不按实现猜）
    expect(bodyText()).toContain('win32 10.0')
    expect(bodyText()).toContain('16.0 GB')
    expect(bodyText()).toContain('✅ ok')
    expect(bodyText()).toContain('总会话数3')
  })

  it('库真的不完整（读到了、结论是坏）⇒ 说「❌ 原文」，不换脸成「读不到」', async () => {
    stubPocketai(stewardStubs({
      checkIntegrity: () => ({ ok: true, data: { ok: false, details: 'integrity_check failed: 3 messages' } })
    }))
    mountWithProviders(<StewardModule />)
    await waitFor(() => expect(bodyText()).toContain('❌ integrity_check failed: 3 messages'))
    expect(alerts()).toEqual([])
  })

  it('后来到货 ⇒ 那句「读不到」必须自己收回（不留陈旧谎报）', async () => {
    let hwOk = false
    stubPocketai(stewardStubs({
      // 桩读闭包里的开关：点「重新检测」时只让硬件那一发改成读到的
      getHardwareInfo: () => (hwOk ? { ok: true, data: HW } : { ok: false, error: 'HW_PROBE:探测超时' }),
      checkIntegrity: () => ({ ok: false, error: 'DB_BUSY:库被占用' }),
      getHealthReport: () => ({ ok: false, error: 'HEALTH:读不到' })
    }))
    mountWithProviders(<StewardModule />)
    await waitFor(() => expect(alerts()).toContain(FAILED('HW_PROBE:探测超时')))
    hwOk = true
    fireEvent.click(screen.getByText(L('steward.recheck')))
    await waitFor(() => expect(alerts()).not.toContain(FAILED('HW_PROBE:探测超时')))
    // 收回不是删掉就完事：那一块得真的换上快照
    await waitFor(() => expect(bodyText()).toContain('win32 10.0'))
    // 另两块没重试，那句必须还挂着（不许被一次成功的全清）
    expect(alerts()).toContain(FAILED('DB_BUSY:库被占用'))
    expect(alerts()).toContain(FAILED('HEALTH:读不到'))
  })

  it('reject 面（通道真抛错＝Promise 被拒）⇒ 同一张脸，原因是抛出来的原文', async () => {
    stubPocketai(stewardStubs({
      // 真 IPC 不会同步抛（invoke 返回的是 Promise），所以这里也给它一个 rejected Promise
      getHardwareInfo: () => Promise.reject(new Error('HW 通道炸了'))
    }))
    mountWithProviders(<StewardModule />)
    await waitFor(() => expect(alerts()).toContain(FAILED('HW 通道炸了')))
  })

  it('读到但没带数据（{ok:true}）⇒ 也算读不到，不许演成"这台机器不该有"', async () => {
    stubPocketai(stewardStubs({ getHardwareInfo: () => ({ ok: true }) }))
    mountWithProviders(<StewardModule />)
    await waitFor(() => expect(alerts()).toContain(FAILED(L('common.unknownError'))))
    expect(bodyText()).not.toContain('undefined')
  })
})

describe('② 接线计数：旧形状归零，新形状数得出', () => {
  const read = (rel: string): string =>
    fs.readFileSync(path.resolve(__dirname, '../', rel), 'utf-8').replace(/\r\n/g, '\n')
  const STEWARD = read('src/renderer/src/modules/steward/StewardModule.tsx')
  const WIZARD = read('src/renderer/src/modules/wizard/FirstRunWizard.tsx')
  const MAIN_SYS = read('src/main/ipc/handlers/system.ts')
  const MAIN_STEWARD = read('src/main/ipc/handlers/steward.ts')
  const PRELOAD = readPreloadSource()
  const count = (src: string, re: RegExp): number => (src.match(re) ?? []).length

  it('main 侧三发都包了信封，preload 三条签名都带 data', () => {
    expect(count(MAIN_SYS, /ok: true as const,\s*data: probe\.info,/g), '硬件画像包了信封').toBe(1)
    expect(count(MAIN_SYS, /ok: true as const, data: dbService\.integrityCheck\(\)/g), '完整性结论挪进 data').toBe(1)
    expect(count(MAIN_STEWARD, /ok: true as const, data: healthService\.report\(\)/g)).toBe(1)
    expect(count(PRELOAD, /data\?: HardwareInfo/g), 'preload 不再谎报裸值').toBe(1)
    expect(count(PRELOAD, /data\?: \{ ok: boolean; details: string \}/g)).toBe(1)
    expect(count(PRELOAD, /data\?: HealthReport/g)).toBe(1)
  })

  it('管家页：三处「判真值就当数据用」归零，成功支都从 data 取、失败支都留原因', () => {
    expect(count(STEWARD, /if \(hw\) setHardware|if \(integ\) setIntegrity|if \(healthReport\) setHealth/g), '旧形状必须一条不剩').toBe(0)
    expect(count(STEWARD, /setHardware\(hw\.data\)/g)).toBe(1)
    expect(count(STEWARD, /setIntegrity\(integ\.data\)/g)).toBe(1)
    expect(count(STEWARD, /setHealth\(healthReport\.data\)/g)).toBe(1)
    expect(count(STEWARD, /setHwFail\(ipcFailText\(hw, unknown\)\)/g)).toBe(1)
    expect(count(STEWARD, /setIntegFail\(ipcFailText\(integ, unknown\)\)/g)).toBe(1)
    expect(count(STEWARD, /setHealthFail\(ipcFailText\(healthReport, unknown\)\)/g)).toBe(1)
    // 顺带清理那两发也要走 data（不然又把旧快照当刚刷新的）
    expect(count(STEWARD, /setHealth\(report\.data\)/g), '清理后／VACUUM 后那两发').toBe(2)
  })

  it('向导：那句"失败只 return"的空子改成了留原因', () => {
    expect(count(WIZARD, /if \(hasIpcFailed\(hw\)\) return/g), '空子必须归零').toBe(0)
    expect(count(WIZARD, /setHwFail\(hw\)/g)).toBe(1)
    expect(count(WIZARD, /hwFail \? \(/g), '失败档排在读到与"加载中…"之间').toBe(1)
    expect(count(WIZARD, /msg=\{ipcFailText\(hwFail, t\('common\.unknownError'\)\)\}/g), '那句带的是通道原文').toBe(1)
  })
})
