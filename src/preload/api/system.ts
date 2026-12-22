// preload IPC bridge：系统与账户数据
import { ipcRenderer } from 'electron'
import type { SkillScanResult } from '../../shared/skill-scan'
import type { RunbookRecord, RunbookRef } from '../../shared/runbook'
import type { DataRootInfo, DataRootPickResult, ProviderRecord, AssistantRecord, AssistantListScope, DuplicatedAssistant, SkillRecord, SkillVersionRecord, UserMemoryRecord, MemoryConflictFinding, HardwareInfo, HardwareProbeState } from '../../shared/types'
import type { MainHandshakeReply } from '../../shared/ipc-handshake'

export function createSystemApi(IPC: typeof import('../../shared/types').IPC) {
  return {
    // ---------- 系统 ----------
    // §258：这三发原来标成裸值（`Promise<HardwareInfo>` 等），可 safeHandle 失败时送来的是 `{ok:false,error}`
    // ⇒ 失败对象过得了类型、过得了 `if (hw)`。改成信封后调用点必须判（同 :1210 的 recommendModels 口径）。
    // `got` 说哪些字段是真采到的（false ＝「没测到」，不是「没有」）；`incomplete/probing` 是同一件事的总判据。
    // `waitMs` 决定这一发最多等多久：缺省 8s（能力页先出「探测中」，后台补完自动更正），
    // 向导传 30000 等真数据（等不到就明说「没测到」，不许拿降级值出模型建议）。
    getHardwareInfo: (opts?: { force?: boolean; waitMs?: number }): Promise<{
      ok: boolean
      data?: HardwareInfo
      got?: HardwareProbeState
      incomplete?: boolean
      probing?: boolean
      error?: string
    }> => ipcRenderer.invoke(IPC.SYSTEM_HARDWARE_INFO, opts),
    getPaths: () => ipcRenderer.invoke(IPC.APP_GET_PATHS),
    // U-13：安装版共享数据目录（设置页手动选择，重启生效）
    getDataRootInfo: (): Promise<DataRootInfo> => ipcRenderer.invoke(IPC.DATA_ROOT_GET),
    pickDataRoot: (): Promise<DataRootPickResult> => ipcRenderer.invoke(IPC.DATA_ROOT_PICK),
    clearDataRoot: (): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke(IPC.DATA_ROOT_CLEAR),
    setAppLanguage: (lang: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.MENU_SET_LANGUAGE, lang),
    runMigrations: () => ipcRenderer.invoke(IPC.DB_RUN_MIGRATIONS),
    // `data` 才是库完整性结论（`{ok,details}`），外层 `ok` 只说"这一发读到了吗"
    checkIntegrity: (): Promise<{ ok: boolean; data?: { ok: boolean; details: string }; error?: string }> =>
      ipcRenderer.invoke(IPC.DB_INTEGRITY_CHECK),
    /**
     * V4-Iter-475：主进程能力握手（通道清单＋构建标识）。
     * 旧主进程没有这个 handler，这一发会 reject（`No handler registered`）——
     * 调用方必须把 reject 演成可见提示，不许当"没对齐"之外的第二层静默。
     */
    mainHandshake: (): Promise<MainHandshakeReply> => ipcRenderer.invoke(IPC.APP_HANDSHAKE),

    // ---------- Provider ----------
    /** 通用 app_config 表读写——renderer 可调用的唯一入口（按 key 取/存字符串或 JSON） */
    getAppConfig: (key: string): Promise<string | null> =>
      ipcRenderer.invoke(IPC.APP_CONFIG_GET, key),
    setAppConfig: (key: string, value: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC.APP_CONFIG_SET, key, value),

    listProviders: (): Promise<ProviderRecord[]> =>
      ipcRenderer.invoke(IPC.PROVIDER_LIST),
    saveProvider: (record: ProviderRecord): Promise<ProviderRecord | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.PROVIDER_SAVE, record),
    /** 按需揭示单个 Provider 的真实密钥（listProviders 为掩码视图） */
    /** SEC-16-11：先 requestProviderRevealToken 取一次性令牌，再带令牌揭示 */
    requestProviderRevealToken: (): Promise<{ ok: boolean; token?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.PROVIDER_REQUEST_REVEAL_TOKEN),
    revealProviderKeys: (id: string, token: string): Promise<{ ok: boolean; apiKeys: string[]; error?: string }> =>
      ipcRenderer.invoke(IPC.PROVIDER_REVEAL_KEYS, id, token),
    deleteProvider: (id: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.PROVIDER_DELETE, id),
    fetchModels: (id: string): Promise<string[]> =>
      ipcRenderer.invoke(IPC.PROVIDER_FETCH_MODELS, id),
    testProvider: (
      id: string
    ): Promise<{ ok: boolean; modelCount?: number; error?: string }> =>
      ipcRenderer.invoke(IPC.PROVIDER_TEST, id),

    // ---------- 助手 ----------
    listAssistants: (scope?: AssistantListScope): Promise<AssistantRecord[]> =>
      ipcRenderer.invoke(IPC.ASSISTANT_LIST, scope),
    getAssistant: (id: string): Promise<AssistantRecord | null | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.ASSISTANT_GET, id),
    saveAssistant: (
      record: Partial<AssistantRecord> & { name: string }
    ): Promise<AssistantRecord | { ok: false; error: string }> => ipcRenderer.invoke(IPC.ASSISTANT_SAVE, record),
    deleteAssistant: (id: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.ASSISTANT_DELETE, id),
    duplicateAssistant: (id: string, displayName?: string): Promise<DuplicatedAssistant | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.ASSISTANT_DUPLICATE, id, displayName),
    setAssistantPinned: (id: string, pinned: boolean): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.ASSISTANT_SET_PINNED, id, pinned),
    setAssistantEnabled: (id: string, enabled: boolean): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.ASSISTANT_SET_ENABLED, id, enabled),
    exportAssistants: (): Promise<
      { ok: true; canceled: true } | { ok: true; path: string; count: number } | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.ASSISTANT_EXPORT),
    importAssistants: (opts?: {
      confirmToken?: string
    }): Promise<
      | { ok: true; canceled: true }
      /** 存在同名覆盖：未写入任何数据，需用 confirmToken 再调一次才会覆盖 */
      | { ok: true; needsConfirm: true; conflicts: string[]; confirmToken: string; skipped: number; droppedTools: number }
      | { ok: true; imported: number; overwritten: number; skipped: number; droppedKb: number; droppedSkills: number; droppedTools: number }
      | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.ASSISTANT_IMPORT, opts),

    // ---------- 流程模板（P1-5） ----------
    // 与助手导入导出区分：这里导出/导入的是一次成功 run 的流程形状，且不含工具授权；
    // 导入后 `toolPermissions` 恒为空，必须由用户在模板面板里重勾。
    listRunbooks: (): Promise<RunbookRecord[] | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.RUNBOOK_LIST),
    createRunbookFromRun: (
      input: { requestId: string; name?: string }
    ): Promise<RunbookRecord | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.RUNBOOK_CREATE_FROM_RUN, input),
    /** P1-5：从当前会话最近一次可成模板的成功 run 生成（找不到就报错，不拿半份 trace 冒充） */
    createRunbookFromConversation: (
      input: { conversationId: string; name?: string }
    ): Promise<RunbookRecord | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.RUNBOOK_CREATE_FROM_CONVERSATION, input),
    updateRunbook: (patch: {
      id: string
      name?: string
      toolPermissions?: string[]
    }): Promise<RunbookRecord | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.RUNBOOK_UPDATE, patch),
    deleteRunbook: (id: string): Promise<{ ok: boolean } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.RUNBOOK_DELETE, id),
    checkRunbook: (id: string): Promise<{ missingRefs: RunbookRef[] } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.RUNBOOK_CHECK, id),
    exportRunbooks: (): Promise<
      { ok: true; canceled: true } | { ok: true; path: string; count: number } | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.RUNBOOK_EXPORT),
    importRunbooks: (): Promise<
      | { ok: true; canceled: true }
      | { ok: true; imported: number; skipped: number; droppedTools: number; droppedRefs: number; ids: string[] }
      | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.RUNBOOK_IMPORT),

    // ---------- 用户记忆 ----------
    // §333：这四条改前只写成功形状 ⇒ safeHandle 折出来的 `{ok:false}` 过不了 tsc 那一关就没人判，
    // 三发写操作于是都演成"成功"（见 UserMemoryPanel）。口径同 §318／§330／§331／§332。
    listMemories: (): Promise<
      UserMemoryRecord[] | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }
    > => ipcRenderer.invoke(IPC.MEMORY_LIST),
    addMemory: (content: string): Promise<
      UserMemoryRecord | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }
    > => ipcRenderer.invoke(IPC.MEMORY_ADD, content),
    updateMemory: (id: string, content: string): Promise<
      UserMemoryRecord | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }
    > => ipcRenderer.invoke(IPC.MEMORY_UPDATE, id, content),
    deleteMemory: (id: string): Promise<
      { ok: true } | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }
    > => ipcRenderer.invoke(IPC.MEMORY_DELETE, id),
    restoreMemory: (id: string): Promise<
      UserMemoryRecord | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }
    > => ipcRenderer.invoke(IPC.MEMORY_RESTORE, id),
    listDeletedMemories: (): Promise<
      UserMemoryRecord[] | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }
    > => ipcRenderer.invoke(IPC.MEMORY_LIST_DELETED),
    // 路线③增量：只读冲突清单；失败信封与其余 memory 通道同形，调用方必须判
    listMemoryConflicts: (): Promise<
      MemoryConflictFinding[] | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }
    > => ipcRenderer.invoke(IPC.MEMORY_LIST_CONFLICTS),
    purgeMemories: (ids: string[]): Promise<
      { ok: true; deleted: number } | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }
    > => ipcRenderer.invoke(IPC.MEMORY_PURGE, ids),

    // ---------- 技能 ----------
    listSkills: (): Promise<SkillRecord[]> => ipcRenderer.invoke(IPC.SKILL_LIST),
    getSkill: (id: string): Promise<SkillRecord | null> =>
      ipcRenderer.invoke(IPC.SKILL_GET, id),
    // §328：类型要带上失败分支——safeHandle 把抛错与 zod 拒绝转成 resolve 的 `{ok:false}`，
    // 只写 `Promise<SkillRecord>` 就是让调用处"看上去判不了"（运行期看得见，只有 tsc 看不见这一面）
    saveSkill: (record: Partial<SkillRecord> & { name: string }): Promise<
      SkillRecord | { ok: false; error: string; ipcCode?: string; ipcArgs?: unknown[] }
    > => ipcRenderer.invoke(IPC.SKILL_SAVE, record),
    deleteSkill: (id: string): Promise<{ ok: boolean; filesRemoved?: boolean }> =>
      ipcRenderer.invoke(IPC.SKILL_DELETE, id),
    exportSkill: (
      id: string
    ): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.SKILL_EXPORT, id),
    importSkill: (): Promise<{
      ok: boolean
      canceled?: boolean
      skill?: SkillRecord
      nameDuplicated?: boolean
      /** 装前静态扫描的候选与事实；none 时通常不展示 */
      scan?: SkillScanResult
      /** verified＝包内校验和一致；absent＝没有校验和，已放行但未校验完整性 */
      checksum?: 'verified' | 'absent'
      /** 上游声明的许可证，仅导入时告知 */
      license?: string
      error?: string
    }> => ipcRenderer.invoke(IPC.SKILL_IMPORT),
    /* §236：目录导入与「这条技能带了哪些文件」。两个返回类型都带失败分支（safeHandle 把抛错转成返回值）。 */
    importSkillFolder: (): Promise<
      | {
          ok: boolean
          canceled?: boolean
          skill?: SkillRecord
          copied?: string[]
          skipped?: Array<{ path: string; reason: string }>
          ignoredKeys?: string[]
          forcedOnDemand?: boolean
          nameDuplicated?: boolean
          /** 装前静态扫描的候选与事实；none 时通常不展示 */
          scan?: SkillScanResult
          /** 上游声明的许可证，仅导入时告知 */
          license?: string
          error?: string
        }
      | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.SKILL_IMPORT_FOLDER),
    listSkillFiles: (id: string): Promise<
      { ok: true; files: Array<{ path: string; size: number }> } | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.SKILL_LIST_FILES, id),
    readSkillFile: (id: string, rel: string): Promise<
      | {
          ok: true
          file: { path: string; content: string; size: number; truncated: boolean; verified: boolean }
        }
      | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.SKILL_READ_FILE, id, rel),
    listSkillVersions: (id: string): Promise<
      { ok: true; versions: SkillVersionRecord[] } | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.SKILL_LIST_VERSIONS, id),
    rollbackSkill: (id: string, versionId: string): Promise<
      { ok: true; skill: SkillRecord } | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.SKILL_ROLLBACK, id, versionId),
    /** removed/retired：内置清单同步时删掉/停用的下线内置技能数（见 assistant/builtin.ts） */
    syncSkills: (): Promise<
      { count: number; removed: number; retired: number; errors: string[] } |
      { ok: false; error: string; ipcCode?: string; ipcArgs?: string }
    > =>
      ipcRenderer.invoke(IPC.SKILL_SYNC),
    fetchSkillIndex: (
      indexUrl: string
    ): Promise<{ ok: boolean; skills?: Array<{ id: string; name: string; description?: string; icon?: string; url: string; hash?: string; manifest?: string }>; error?: string }> =>
      ipcRenderer.invoke(IPC.SKILL_FETCH_INDEX, indexUrl),
    importSkillFromUrl: (
      url: string,
      hash?: string
    ): Promise<{
      ok: boolean
      skill?: SkillRecord
      scan?: SkillScanResult
      /** verified＝包内校验和一致；absent＝没有校验和，已放行但未校验完整性 */
      checksum?: 'verified' | 'absent'
      /** 上游声明的许可证，仅导入时告知 */
      license?: string
      error?: string
    }> => ipcRenderer.invoke(IPC.SKILL_IMPORT_URL, url, hash ?? ''),
    importSkillDir: (
      manifestUrl: string,
      publicKey?: string
    ): Promise<{
      ok: boolean
      skill?: SkillRecord
      scan?: SkillScanResult
      copied?: string[]
      skipped?: Array<{ path: string; reason: string }>
      ignoredKeys?: string[]
      forcedOnDemand?: boolean
      /** 清单里没提供 hash、未逐文件校验的数量 */
      unverified?: number
      /** 上游声明的许可证，仅导入时告知 */
      license?: string
      /** 清单签名是否验过（发布者身份可信） */
      signatureVerified?: boolean
      error?: string
    }> => ipcRenderer.invoke(IPC.SKILL_IMPORT_DIR, manifestUrl, publicKey ?? ''),
    validateSkill: (text: string): Promise<{ ok: boolean; error?: string; warnings: string[]; shape?: { name: string; description: string; icon: string; content: string } }> =>
      ipcRenderer.invoke(IPC.SKILL_VALIDATE, text),
    getSkillTemplates: (): Promise<Array<{ id: string; name: string; description: string; shape: { name: string; description: string; icon: string; content: string } }>> =>
      ipcRenderer.invoke(IPC.SKILL_TEMPLATES),
  }
}
