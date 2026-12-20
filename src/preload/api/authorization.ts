// preload IPC bridge：授权、加密与隐私锁
import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { LicenseStatus, ActivationResult, UnbindOnlineResult, EncryptionStatus, AuthResult, AuthLockState, LockStatus, LockStateEvent, ReminderFiredPayload, ReminderCreatePayload, ReminderRecord, ReminderHistoryPage, ReminderHistoryQuery, ApprovalAuditWarnEvent, McpDefinitionAlertEvent, McpCallRateAlert, CredentialProtection } from '../../shared/types'

export function createAuthorizationApi(IPC: typeof import('../../shared/types').IPC) {
  return {
    // ---------- License 授权 ----------
    activateLicense: (code: string): Promise<LicenseStatus> =>
      ipcRenderer.invoke(IPC.LICENSE_ACTIVATE, code),
    importLicenseFile: (): Promise<{ canceled: boolean; status?: LicenseStatus; pathToken?: string }> =>
      ipcRenderer.invoke(IPC.LICENSE_IMPORT_FILE),
    /** 本机硬盘指纹（16 位 hex）；null = 无法读取 */
    getLicenseFingerprint: (): Promise<string | null> =>
      ipcRenderer.invoke(IPC.LICENSE_GET_FINGERPRINT),
    /** 卡密在线激活：客户端自动附带本机硬盘指纹请求激活服务器；失败返回 { ok:false, code } */
    onlineActivateLicense: (code: string): Promise<ActivationResult> =>
      ipcRenderer.invoke(IPC.LICENSE_ONLINE_ACTIVATE, code),
    /** 卡密自助解绑（U-11）：卡密 + 本机指纹双因子；成功 changed=true 时主进程已同步清除本地授权 */
    onlineUnbindLicense: (code: string): Promise<UnbindOnlineResult> =>
      ipcRenderer.invoke(IPC.LICENSE_ONLINE_UNBIND, code),

    // ---------- License 授权 ----------
    getLicenseStatus: (): Promise<LicenseStatus> =>
      ipcRenderer.invoke(IPC.LICENSE_GET_STATUS),
    /** 只接受 LICENSE_IMPORT_FILE 返回的令牌，绝不传绝对路径（M5） */
    loadLicenseFile: (pathToken: string): Promise<LicenseStatus> =>
      ipcRenderer.invoke(IPC.LICENSE_LOAD_FILE, pathToken),
    loadLicenseString: (content: string): Promise<LicenseStatus> =>
      ipcRenderer.invoke(IPC.LICENSE_LOAD_STRING, content),
    clearLicense: (): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.LICENSE_CLEAR),
    licenseHasFeature: (feature: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC.LICENSE_HAS_FEATURE, feature),

    // ---------- 加密 ----------
    getEncryptionStatus: (): Promise<EncryptionStatus> =>
      ipcRenderer.invoke(IPC.ENCRYPTION_GET_STATUS),
    unlockEncryption: (password: string): Promise<AuthResult> =>
      ipcRenderer.invoke(IPC.ENCRYPTION_UNLOCK, password),
    getAuthLockState: (): Promise<AuthLockState> =>
      ipcRenderer.invoke(IPC.ENCRYPTION_AUTH_STATUS),
    lockEncryption: (): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.ENCRYPTION_LOCK),
    setMasterPassword: (password: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.ENCRYPTION_SET_MASTER_PASSWORD, password),
    changePassword: (
      oldPassword: string,
      newPassword: string
    ): Promise<{ ok: boolean; error?: string; recoveryCode?: string; undecryptableCount?: number }> =>
      ipcRenderer.invoke(IPC.ENCRYPTION_CHANGE_PASSWORD, oldPassword, newPassword),
    disableEncryption: (password: string): Promise<{ ok: boolean; error?: string; undecryptableCount?: number; canceled?: boolean }> =>
      ipcRenderer.invoke(IPC.ENCRYPTION_DISABLE, password),
    enableEncryption: (password: string): Promise<{ ok: boolean; error?: string; undecryptableCount?: number }> =>
      ipcRenderer.invoke(IPC.ENCRYPTION_ENABLE, password),
    setCredentialProtection: (value: CredentialProtection): Promise<{ ok: boolean; error?: string; undecryptableCount?: number }> =>
      ipcRenderer.invoke(IPC.ENCRYPTION_SET_CREDENTIAL_PROTECTION, value),
    // 状态而非布尔：`has`＝有没有这把包；`carriedFrom`＝这把包是从哪份"解析不出来的文件"里
    // 按字段取回的（'config.json' 或某份 config.json.corrupt-* 的名字；null＝来源正常）
    hasRecoveryKey: (): Promise<{ has: boolean; carriedFrom: string | null }> =>
      ipcRenderer.invoke(IPC.ENCRYPTION_HAS_RECOVERY),
    generateRecoveryKey: (): Promise<{ ok: boolean; code?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.ENCRYPTION_GENERATE_RECOVERY),
    disableRecoveryKey: (): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.ENCRYPTION_DISABLE_RECOVERY),
    recoverWithCode: (
      code: string,
      newPassword: string
    ): Promise<AuthResult & { recoveryCode?: string; undecryptableCount?: number }> =>
      ipcRenderer.invoke(IPC.ENCRYPTION_RECOVER, { code, newPassword }),
    saveRecoveryFile: (
      code: string
    ): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.ENCRYPTION_SAVE_RECOVERY_FILE, code),
    copySensitiveToClipboard: (
      text: string,
      ttlMs?: number
    ): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.CLIPBOARD_COPY_SENSITIVE, text, ttlMs),

    // ---------- 隐私锁 ----------
    getLockStatus: (): Promise<LockStatus> =>
      ipcRenderer.invoke(IPC.LOCK_GET_STATUS),
    lock: (): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.LOCK_LOCK),
    unlock: (password?: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.LOCK_UNLOCK, password),
    // §228：这一发现在会真落库 ⇒ 类型带上失败分支（safeHandle 把写失败转成 {ok:false,error}）
    setAutoLockTimeout: (timeoutMs: number): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.LOCK_SET_AUTO_TIMEOUT, timeoutMs),
    markActive: (): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.LOCK_MARK_ACTIVE),
    onLockStateChange: (handler: (e: LockStateEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: LockStateEvent) => handler(data)
      ipcRenderer.on(IPC.LOCK_STATE_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.LOCK_STATE_EVENT, listener)
    },
    onReminderFired: (handler: (e: ReminderFiredPayload) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: ReminderFiredPayload) => handler(data)
      ipcRenderer.on(IPC.REMINDER_FIRED, listener)
      return () => ipcRenderer.removeListener(IPC.REMINDER_FIRED, listener)
    },
    /** 预算 80% 软预警（主进程在每轮 usage 落库后检查，同一日/月周期只推一次） */
    onUsageBudgetWarning: (handler: (e: import('../../shared/types').BudgetWarnBroadcastEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: import('../../shared/types').BudgetWarnBroadcastEvent) => handler(data)
      ipcRenderer.on(IPC.USAGE_BUDGET_WARNING_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.USAGE_BUDGET_WARNING_EVENT, listener)
    },
    /** Agent 循环因金额预算触顶而收尾停止（与 80% 软预警独立；每轮最多一次） */
    onUsageBudgetStop: (handler: (e: import('../../shared/types').BudgetStopBroadcastEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: import('../../shared/types').BudgetStopBroadcastEvent) => handler(data)
      ipcRenderer.on(IPC.USAGE_BUDGET_STOP_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.USAGE_BUDGET_STOP_EVENT, listener)
    },
    /** 审批审计写失败（fail-open）：主进程每进程只广播一次，渲染端弹一条可见提示 */
    onApprovalAuditWarn: (handler: (e: ApprovalAuditWarnEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: ApprovalAuditWarnEvent) => handler(data)
      ipcRenderer.on(IPC.AGENT_APPROVAL_AUDIT_WARN_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.AGENT_APPROVAL_AUDIT_WARN_EVENT, listener)
    },
    /** U-08：工具定义变化告警（事件体只有本地 id 与哈希摘要，没有 server 自报原文） */
    onMcpDefinitionAlert: (handler: (e: McpDefinitionAlertEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: McpDefinitionAlertEvent) => handler(data)
      ipcRenderer.on(IPC.MCP_DEFINITION_ALERT_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.MCP_DEFINITION_ALERT_EVENT, listener)
    },
    /** U-08：调用频率异常告警（只提示不阻断，事件体无 server 自报原文） */
    onMcpCallRateAlert: (handler: (e: McpCallRateAlert) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: McpCallRateAlert) => handler(data)
      ipcRenderer.on(IPC.MCP_CALL_RATE_ALERT_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.MCP_CALL_RATE_ALERT_EVENT, listener)
    },
    /** 消息右键「提醒我」直建一次性提醒 */
    createReminder: (
      payload: ReminderCreatePayload
    ): Promise<
      | { ok: true; id: string; fireAt: number }
      | { ok: false; error: string; ipcCode?: string; ipcArgs?: unknown[] }
    > => ipcRenderer.invoke(IPC.REMINDER_CREATE, payload),
    /** 提醒列表：scope 缺省/pending=待发（按触发时间升序），history=已触发/错过/取消（倒序），上限 50 */
    listReminders: (scope?: 'pending' | 'history'): Promise<ReminderRecord[]> =>
      ipcRenderer.invoke(IPC.REMINDER_LIST, scope),
    /** 历史分页：筛选/翻页都走主进程，TTL 清理在那里先做 */
    listReminderHistory: (query?: ReminderHistoryQuery): Promise<ReminderHistoryPage> =>
      ipcRenderer.invoke(IPC.REMINDER_HISTORY_LIST, query),
    /** 硬删一条历史终态行（pending 不支持） */
    deleteReminderHistory: (id: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.REMINDER_HISTORY_DELETE, id),
    /** 取消待发提醒；返回 ok=false 表示已触发/不存在 */
    cancelReminder: (id: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.REMINDER_CANCEL, id),
    /** 重新安排历史提醒（missed/cancelled/fired 行回 pending，可选改循环规则） */
    rescheduleReminder: (
      payload: import('../../shared/types').ReminderReschedulePayload
    ): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke(IPC.REMINDER_RESCHEDULE, payload),
    /** 编辑 pending 提醒（改时间/文本/循环规则；repeatRule=null 清除变一次性） */
    updateReminder: (
      payload: import('../../shared/types').ReminderUpdatePayload
    ): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke(IPC.REMINDER_UPDATE, payload),
    /** 一键重新安排 missed 循环提醒（按原 rule 重算下次触发回 pending） */
    rescheduleNextReminder: (
      id: string
    ): Promise<{ ok: boolean; fireAt?: number; error?: string }> =>
      ipcRenderer.invoke(IPC.REMINDER_RESCHEDULE_NEXT, id),
  }
}
