// P2-2 渲染面：数据健康面板里「维护任务」那一格开放开关与间隔。
//
// 钉住四件事：
// 1. 控件按主进程目录回的值摆（kb 6h／备份校验 24h），不把值画成第一档
// 2. 取消勾选 / 改间隔都只发这两粒参数，且以主进程回执为准（回执说什么屏上就是什么）
// 3. 主进程拒了（非法间隔）⇒ 屏上不跟着变，并把原因说出来（不许静默装作保存成功）
// 4. 设置读失败 ⇒ 出那句原因，且两行「上次执行」照旧在（读不到节奏 ≠ 这一格空白）
// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { mountWithProviders, stubPocketai, pocketaiCalls } from './helpers/renderer'
import { DataHealthPanel } from '../src/renderer/src/modules/settings/DataHealthPanel'
import { zh } from '../src/renderer/src/i18n/zh'
import type {
  DataHealthReport,
  KbSourceSyncScanResult,
  MaintenanceTaskSchedule
} from '../src/shared/types'

const L = (key: string): string => (zh as unknown as Record<string, string>)[key]!

const zeroSizes: DataHealthReport['sizes'] = {
  userDataBytes: 1024,
  dbBytes: 1024,
  attachmentsBytes: 0,
  extensionsBytes: 0,
  logsBytes: 0,
  coldOffloadBytes: 0,
  coldOffloadFiles: 0,
  coldSnapshotBytes: 0,
  coldSnapshotFiles: 0,
  otherBytes: 0,
  browserCacheBytes: 0,
  browserCacheFiles: 0
}

const reportOf: DataHealthReport = {
  sizes: zeroSizes,
  approvals: { rows: 0, writeFailures: 0 },
  toolLoadStats: [],
  kb: {
    total: 0,
    errorDocs: [],
    integrity: { orphanVectors: 0, orphanChunks: 0, brokenDocs: [], duplicates: [], providerIssues: [] },
    vectorIndex: { count: 0, dims: [] }
  },
  backup: {
    configured: false, passwordUndecryptable: false, configUnreadable: false,
    enabled: false, intervalHours: 6, lastRunAt: null, lastOkAt: null, lastError: null
  },
  tasks: {
    kbHealthCheckLastRunAt: null,
    kbHealthCheckLastOk: null,
    backupVerifyLastRunAt: null,
    backupVerifyLastOk: null
  }
}

const kbSchedule: MaintenanceTaskSchedule = { key: 'kb_health_check', enabled: true, intervalHours: 6, lastRunAt: null, lastOk: null }
const verifySchedule: MaintenanceTaskSchedule = { key: 'backup_verify', enabled: true, intervalHours: 24, lastRunAt: null, lastOk: null }
const sourceSyncSchedule: MaintenanceTaskSchedule = { key: 'kb_source_sync', enabled: true, intervalHours: 6, lastRunAt: null, lastOk: null }

/** 面板挂载即读的那几发（缺一发桩就当场抛，见 helper 顶部说明） */
function baseImpls(over: Record<string, (...args: any[]) => unknown> = {}): Record<string, (...args: any[]) => unknown> {
  return {
    getDataHealth: () => reportOf,
    openDataFolder: () => ({ ok: true }),
    cleanKbOrphans: () => ({ removedVectors: 0, removedChunks: 0 }),
    reindexKbDocs: () => ({ enqueued: 0 }),
    deduplicateKbDocs: () => ({ removed: 0 }),
    listTaskSchedules: () => [kbSchedule, verifySchedule, sourceSyncSchedule],
    setTaskSchedule: (key: string, patch: { enabled?: boolean; intervalHours?: number }) => ({
      ok: true,
      task: {
        ...(key === 'kb_health_check'
          ? kbSchedule
          : key === 'backup_verify'
            ? verifySchedule
            : sourceSyncSchedule),
        ...patch
      }
    }),
    ...over
  }
}

/** 间隔下拉现在是自绘组件：data-testid 落在触发器（button role=combobox）上，当前档＝它的文本 */
const selectOf = (testId: string): HTMLButtonElement => screen.getByTestId(testId) as HTMLButtonElement
const checkboxOf = (testId: string): HTMLInputElement => screen.getByTestId(testId) as HTMLInputElement
/** 那一档的文案（来自 t('dh.task.hours')＝「{n} 小时」，不写死数字格式） */
const intervalText = (hours: number): string => L('dh.task.hours').replace('{n}', String(hours))
/** 点开间隔下拉 → 点那一档（选项只在展开时渲染） */
const pickInterval = (testId: string, hours: number): void => {
  fireEvent.click(selectOf(testId))
  fireEvent.click(screen.getByRole('option', { name: intervalText(hours) }))
}

describe('① 目录回什么就摆什么', () => {
  it('两条任务的开关与间隔按回值渲染（6h / 24h，不是一律第一档）', async () => {
    stubPocketai(baseImpls())
    mountWithProviders(<DataHealthPanel />)

    const kb = (await screen.findByTestId('dh-task-interval-kb_health_check')) as HTMLButtonElement
    const verify = selectOf('dh-task-interval-backup_verify')
    expect(kb.textContent).toContain(intervalText(6))
    expect(verify.textContent).toContain(intervalText(24))
    expect(checkboxOf('dh-task-enabled-kb_health_check').checked).toBe(true)
    expect(checkboxOf('dh-task-enabled-backup_verify').checked).toBe(true)
    // 两行「上次执行」照旧在（关掉控件不等于关掉这一格的信息）
    expect(screen.queryByText(L('dh.task.kbHealthCheck'))).not.toBeNull()
    expect(screen.queryByText(L('dh.task.backupVerify'))).not.toBeNull()
    // 读成功时不出那行失败提示
    expect(screen.queryByTestId('dh-tasks-config-fail')).toBeNull()
  })
})

describe('② 改开关／间隔只发这两粒，并以回执为准', () => {
  it('取消勾选 → 发 {enabled:false}，回执后屏上出「已关闭」', async () => {
    stubPocketai(baseImpls())
    mountWithProviders(<DataHealthPanel />)
    const box = (await screen.findByTestId('dh-task-enabled-kb_health_check')) as HTMLInputElement

    fireEvent.click(box)

    await waitFor(() => {
      const call = pocketaiCalls().find((c) => c.fn === 'setTaskSchedule')
      expect(call?.args).toEqual(['kb_health_check', { enabled: false }])
    })
    await screen.findByTestId('dh-task-off-kb_health_check')
    expect(checkboxOf('dh-task-enabled-kb_health_check').checked).toBe(false)
  })

  it('源文件检测同在可配置闭集：关掉它只发这一粒', async () => {
    stubPocketai(baseImpls())
    mountWithProviders(<DataHealthPanel />)
    const box = (await screen.findByTestId('dh-task-enabled-kb_source_sync')) as HTMLInputElement

    fireEvent.click(box)

    expect(await screen.findByTestId('dh-task-off-kb_source_sync')).toBeTruthy()
    const call = pocketaiCalls().find((c) => c.fn === 'setTaskSchedule')
    expect(call?.args).toEqual(['kb_source_sync', { enabled: false }])
  })

  it('改间隔 → 发 {intervalHours:12}，回执后下拉停在 12', async () => {
    stubPocketai(baseImpls())
    mountWithProviders(<DataHealthPanel />)
    await screen.findByTestId('dh-task-interval-backup_verify')

    pickInterval('dh-task-interval-backup_verify', 12)

    await waitFor(() => {
      const call = pocketaiCalls().find((c) => c.fn === 'setTaskSchedule')
      expect(call?.args).toEqual(['backup_verify', { intervalHours: 12 }])
    })
    await waitFor(() => expect(selectOf('dh-task-interval-backup_verify').textContent).toContain(intervalText(12)))
    // 另一条没被顺手改掉
    expect(selectOf('dh-task-interval-kb_health_check').textContent).toContain(intervalText(6))
  })
})

describe('③ 主进程拒了就如实说，屏上不许跟着变', () => {
  it('非法间隔被拒：下拉退回原值，并弹出原因', async () => {
    stubPocketai(
      baseImpls({
        setTaskSchedule: () => ({ ok: false, code: 'INVALID_INTERVAL', error: '间隔必须是 1–720 小时的整数' })
      })
    )
    mountWithProviders(<DataHealthPanel />)
    await screen.findByTestId('dh-task-interval-kb_health_check')

    pickInterval('dh-task-interval-kb_health_check', 12)

    await screen.findByText(L('dh.task.invalidInterval'))
    await waitFor(() => expect(selectOf('dh-task-interval-kb_health_check').textContent).toContain(intervalText(6)))
  })
})

describe('④ 设置读失败：说原因，但不把「上次执行」一起抹掉', () => {
  it('listTaskSchedules 回 {ok:false} → 出失败行、不出控件，三行 Row 照旧', async () => {
    stubPocketai(baseImpls({ listTaskSchedules: () => ({ ok: false, error: '读不到任务配置' }) }))
    mountWithProviders(<DataHealthPanel />)

    const fail = await screen.findByTestId('dh-tasks-config-fail')
    expect(fail.textContent).toContain('读不到任务配置')
    expect(screen.queryByTestId('dh-task-controls-kb_health_check')).toBeNull()
    // 值位还在（这一格的「上次什么时候跑的」不依赖设置读没读到）：三条任务各一句「从未运行」
    expect(screen.queryAllByText(L('dh.never'))).toHaveLength(3)
  })

  it('反向对照：读成功就不出那行（失败行不是常驻装饰）', async () => {
    stubPocketai(baseImpls())
    mountWithProviders(<DataHealthPanel />)
    await screen.findByTestId('dh-task-controls-kb_health_check')
    expect(screen.queryByTestId('dh-tasks-config-fail')).toBeNull()
  })
})

describe('⑤ 后台源文件扫描摘要上屏', () => {
  it('报告带 sourceSyncScan ⇒ 第三行显示变更数/库数，并给出该任务开关', async () => {
    const scan: KbSourceSyncScanResult = {
      at: 1_764_000_000_000,
      checked: 12,
      scans: [
        { kbId: 'kb1', kbName: '库一', changed: 2, missing: 1 },
        { kbId: 'kb2', kbName: '库二', changed: 0, missing: 0 }
      ]
    }
    stubPocketai(baseImpls({ getDataHealth: () => ({ ...reportOf, sourceSyncScan: scan }) }))
    mountWithProviders(<DataHealthPanel />)

    expect(await screen.findByText(L('dh.task.kbSourceSync'))).toBeTruthy()
    const expected = L('dh.task.sourceChanges').replace('{n}', '3').replace('{m}', '2')
    // 摘要与时间戳拼在同一格里，按子串匹配
    expect(screen.getByText(new RegExp(expected.replace('/', '\\/')))).toBeTruthy()
    expect(screen.getByTestId('dh-task-controls-kb_source_sync')).toBeTruthy()
  })

  it('没有扫描结果 ⇒ 第三行按「从未运行」显示，不编造摘要', async () => {
    stubPocketai(baseImpls())
    mountWithProviders(<DataHealthPanel />)
    await screen.findByText(L('dh.task.kbSourceSync'))
    expect(screen.queryAllByText(L('dh.never'))).toHaveLength(3)
  })
})
