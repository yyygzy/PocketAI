// preload IPC bridge：备份、更新与维护
import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { MaintenanceTaskKey, MaintenanceTaskPatch, MaintenanceTaskSchedule, UpdateInfo, UpdateEvent, WebDAVConfig, MaskedWebDAVConfig, WebDAVBackupFile, HealthReport, CleanupResult, VacuumOutcome, ModelRecommendation, AuditResult, DiagnoseResult, WizardState, BackupScheduleStatus } from '../../shared/types'

export function createBackupUpdateApi(IPC: typeof import('../../shared/types').IPC) {
  return {
    // ---------- 网络代理（成功返回规整 URL，''=直连；失败返回 { ok:false, error }） ----------
    getProxyUrl: (): Promise<string> =>
      ipcRenderer.invoke(IPC.NET_PROXY_GET),
    setProxyUrl: (url: string): Promise<string | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.NET_PROXY_SET, url),
    /** 只读出网清单：注册表 + 各条当前真实地址 */
    getOutboundEntries: (): Promise<
      import('../../shared/types').OutboundEntryView[] | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.OUTBOUND_GET),
    /** 把当前出网清单导出为本地 CSV（主进程保存；零网络出口） */
    exportOutboundEntries: (): Promise<
      import('../../shared/types').OutboundExportResult | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.OUTBOUND_EXPORT),
    /** v2 全局出网 allowlist：默认关闭；开启后仅放行名单内 hostname */
    getOutboundPolicy: (): Promise<
      import('../../shared/types').OutboundSitePolicyView | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.OUTBOUND_POLICY_GET),
    setOutboundPolicy: (
      policy: import('../../shared/types').OutboundSitePolicyView
    ): Promise<import('../../shared/types').OutboundSitePolicyView | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.OUTBOUND_POLICY_SET, policy),

    // ---------- 备份 ----------
    createLocalBackup: (): Promise<{ path: string; size: number; encrypted: boolean } | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
      ipcRenderer.invoke(IPC.BACKUP_LOCAL),
    createEncryptedLocalBackup: (): Promise<
      { ok: true; path: string; size: number; encrypted: boolean; saltB64: string }
      | { ok: false; error: string }
    > =>
      ipcRenderer.invoke(IPC.BACKUP_LOCAL_ENCRYPTED),
    listLocalBackups: (): Promise<
      import('../../shared/types').LocalBackupEntry[] | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.BACKUP_LOCAL_LIST),
    restoreLocalBackup: (
      payload?: { restoreToken?: string; backupPassword?: string }
    ): Promise<import('../../shared/types').BackupRestoreResult> =>
      ipcRenderer.invoke(IPC.BACKUP_LOCAL_RESTORE, payload),
    saveWebDAVConfig: (cfg: WebDAVConfig): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.BACKUP_WEBDAV_SAVE_CONFIG, cfg),
    // §386：三种到货——配置、null（真的没配过）、失败信封（那一行存在却读不出来＝BACKUP_CONFIG_UNREADABLE）
    loadWebDAVConfig: (): Promise<MaskedWebDAVConfig | { ok: false; error: string } | null> =>
      ipcRenderer.invoke(IPC.BACKUP_WEBDAV_LOAD_CONFIG),
    testWebDAV: (cfg: WebDAVConfig): Promise<{ ok: boolean; message?: string }> =>
      ipcRenderer.invoke(IPC.BACKUP_WEBDAV_TEST, cfg),
    uploadWebDAVBackup: (): Promise<{ ok?: boolean; filename?: string; size?: number; encrypted?: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.BACKUP_WEBDAV_UPLOAD),
    uploadIncrementalBackup: (): Promise<
      import('../../shared/types').IncrementalBackupResult & { ok?: boolean; error?: string }
    > => ipcRenderer.invoke(IPC.BACKUP_WEBDAV_UPLOAD_INCREMENTAL),
    listWebDAVBackups: (): Promise<WebDAVBackupFile[] | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.BACKUP_WEBDAV_LIST),
    restoreWebDAVBackup: (
      filename: string,
      backupPassword?: string
    ): Promise<import('../../shared/types').BackupRestoreResult> =>
      ipcRenderer.invoke(IPC.BACKUP_WEBDAV_RESTORE, filename, backupPassword),
    mergeScanWebDAVBackup: (
      filename: string,
      backupPassword?: string
    ): Promise<import('../../shared/types').MergeConflictReport> =>
      ipcRenderer.invoke(IPC.BACKUP_WEBDAV_MERGE_SCAN, filename, backupPassword),
    mergeExecuteWebDAVBackup: (
      filename: string,
      strategy: import('../../shared/types').MergeStrategy,
      backupPassword?: string
    ): Promise<import('../../shared/types').MergeExecuteResult> =>
      ipcRenderer.invoke(IPC.BACKUP_WEBDAV_MERGE_EXECUTE, { filename, strategy, backupPassword }),
    deleteWebDAVBackup: (filename: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.BACKUP_WEBDAV_DELETE, filename),
    getBackupSchedule: (): Promise<BackupScheduleStatus> =>
      ipcRenderer.invoke(IPC.BACKUP_SCHEDULE_GET),
    setBackupSchedule: (
      patch: { enabled?: boolean; intervalHours?: number; retentionCount?: number }
    ): Promise<BackupScheduleStatus> =>
      ipcRenderer.invoke(IPC.BACKUP_SCHEDULE_SET, patch),

    // ---------- 自动更新 ----------
    getUpdateInfo: (): Promise<UpdateInfo> =>
      ipcRenderer.invoke(IPC.UPDATE_GET_INFO),
    checkUpdate: (): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.UPDATE_CHECK),
    downloadUpdate: (): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.UPDATE_DOWNLOAD),
    quitAndInstall: (): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.UPDATE_QUIT_INSTALL),
    setAutoUpdate: (enabled: boolean): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.UPDATE_SET_SETTINGS, enabled),
    onUpdateEvent: (callback: (e: UpdateEvent) => void): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, data: UpdateEvent) => callback(data)
      ipcRenderer.on(IPC.UPDATE_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.UPDATE_EVENT, listener)
    },
    fetchChangelog: (): Promise<{
      ok: boolean
      error?: string
      releases?: Array<{ tag: string; name: string; date: string; body: string; url: string; prerelease: boolean }>
    }> => ipcRenderer.invoke(IPC.CHANGELOG_FETCH),

    // ---------- 终端 ----------
    // §320：两条发起通道过去写成 `{ ok: boolean; ... }`——失败形状被类型抹平，消费点也就没人判。
    // 现在写成可判别联合（判完 `ok:false` 那一支，tsc 就接管剩下的一半），startTerminal 另回一个
    // **轮次号 epoch**：同一窗口重开终端时 webContents id 不变，渲染端只有靠它才分得出
    // 「这帧是刚起的那台 shell 的首屏」与「上一台被杀掉的 shell 迟到的退出」——后者会把 running 误置 false。
    startTerminal: (cwd?: string): Promise<{ ok: true; sessionId: number; epoch: number; cwd?: string } | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
      ipcRenderer.invoke(IPC.TERMINAL_START, cwd ? { cwd } : undefined),
    terminalInput: (data: string): Promise<{ ok: true } | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
      ipcRenderer.invoke(IPC.TERMINAL_INPUT, { data }),
    killTerminal: (): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.TERMINAL_KILL),
    onTerminalOutput: (handler: (payload: { sessionId: number; epoch: number; stream: 'stdout' | 'stderr' | 'exit'; data: string }) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: { sessionId: number; epoch: number; stream: 'stdout' | 'stderr' | 'exit'; data: string }) => handler(data)
      ipcRenderer.on(IPC.TERMINAL_OUTPUT, listener)
      return () => ipcRenderer.removeListener(IPC.TERMINAL_OUTPUT, listener)
    },

    // ---------- 平台管家 ----------
    // §258：同 getHardwareInfo／checkIntegrity 改信封
    getHealthReport: (): Promise<{ ok: boolean; data?: HealthReport; error?: string }> =>
      ipcRenderer.invoke(IPC.HEALTH_REPORT),
    runCleanup: (): Promise<CleanupResult> =>
      ipcRenderer.invoke(IPC.HEALTH_CLEANUP),
    runVacuum: (): Promise<VacuumOutcome> =>
      ipcRenderer.invoke(IPC.HEALTH_VACUUM),
    recommendModels: (): Promise<{ ok: boolean; data?: ModelRecommendation; error?: string }> =>
      ipcRenderer.invoke(IPC.STEWARD_MODEL_RECOMMEND),
    runAudit: (): Promise<{ ok: boolean; data?: AuditResult; error?: string }> =>
      ipcRenderer.invoke(IPC.STEWARD_AUDIT),
    runDiagnose: (): Promise<{ ok: boolean; data?: DiagnoseResult; error?: string }> =>
      ipcRenderer.invoke(IPC.STEWARD_DIAGNOSE),
    verifyBackupNow: (): Promise<{
      ok: boolean
      status?: 'passed' | 'failed' | 'skipped'
      reason?: string
      error?: string
    }> => ipcRenderer.invoke(IPC.STEWARD_VERIFY_BACKUP),
    listTaskSchedules: (): Promise<MaintenanceTaskSchedule[]> =>
      ipcRenderer.invoke(IPC.TASK_SCHEDULE_LIST),
    setTaskSchedule: (
      key: MaintenanceTaskKey,
      patch: MaintenanceTaskPatch
    ): Promise<
      { ok: true; task: MaintenanceTaskSchedule } | { ok: false; code?: 'UNKNOWN_TASK' | 'INVALID_INTERVAL'; error?: string }
    > => ipcRenderer.invoke(IPC.TASK_SCHEDULE_SET, { key, patch }),
    exportStewardReport: (
      content: string
    ): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.STEWARD_EXPORT_REPORT, { content }),

    // ---------- 首启向导 ----------
    getWizardState: (): Promise<{ ok: boolean; data?: WizardState; error?: string }> =>
      ipcRenderer.invoke(IPC.WIZARD_GET_STATE),
    completeWizard: (): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.WIZARD_COMPLETE),
    getLastProvider: (): Promise<{ ok: boolean; data?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.WIZARD_GET_LAST_PROVIDER),
    setLastProvider: (providerId: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.WIZARD_SET_LAST_PROVIDER, providerId),
  }
}
