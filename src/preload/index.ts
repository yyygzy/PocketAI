// preload：安全桥，只暴露白名单 API
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { IPC } from '../shared/types'
import type { UiTheme } from '../shared/themes'
import type { LocalJudgementReport } from '../shared/local-judgement'
import type { KbEvalRunResult } from '../shared/kb-eval'
import type { DelegateCapabilityView, DelegateFailure, DelegateProbeResult } from '../shared/delegate-capability'
import type { ToolCapabilityEntry, ToolCapabilityView, ToolProbeResult } from '../shared/tool-capability'
import type { SkillScanResult } from '../shared/skill-scan'
import type { RunbookRecord, RunbookRef } from '../shared/runbook'
import type { McpCatalogView } from '../shared/mcp-catalog'
import type {
  McpCatalogTrustKeyInput,
  McpCatalogTrustKeyView
} from '../shared/mcp-catalog-trust'
import type { McpOauthManualConfig, McpOauthView } from '../shared/mcp-oauth'
import type {
  ArtifactMeta,
  ArtifactPdfExportResult,
  ArtifactPreview,
  ArtifactTextResult,
  AttachmentDocumentParseResult,
  DataRootInfo,
  DataRootPickResult,
  KbSaveResult,
  ProjectPreview
} from '../shared/types'
import type { MainHandshakeReply } from '../shared/ipc-handshake'
import type {
  ProviderRecord,
  AssistantRecord,
  AssistantListScope,
  DuplicatedAssistant,
  SkillRecord,
  SkillVersionRecord,
  UserMemoryRecord,
  ConversationRecord,
  MessageRecord,
  StarredMessageItem,
  ConversationExportPayload,
  ConversationExternalImportResult,
  MessageSearchResult,
  McpCallLogRecord,
  UsageSummary,
  UsageConversationItem,
  UsageAssistantItem,
  UsagePricing,
  UsageModelItem,
  UsageDetailResult,
  DataHealthReport,
  MaintenanceTaskKey,
  MaintenanceTaskPatch,
  MaintenanceTaskSchedule,
  ApprovalAuditPage,
  ApprovalAuditQuery,
  ApprovalExportQuery,
  ApprovalExportResult,
  SendMessagePayload,
  ProjectOpenDirResult,
  ProjectZipAbsResult,
  RegeneratePayload,
  ResendPayload,
  ResumeChatPayload,
  ChatResumeCandidate,
  ChatChunkEvent,
  ChatDoneEvent,
  ChatErrorEvent,
  ChatConversationStateEvent,
  ChatReadStateReport,
  ChatReadStateResult,
  ConversationTitleEvent,
  MessageSource,
  KbAskChunkEvent,
  KbAskDoneEvent,
  KbAskErrorEvent,
  KbAskSessionMeta,
  KbAskRoamItem,
  KbAskRetention,
  KbAskSessionRecord,
  KnowledgeBase,
  KbDocument,
  KbChunk,
  RetrievalResult,
  McpServerRecord,
  McpServerRuntime,
  McpSitePolicy,
  McpServerStatusEvent,
  McpServerLogEvent,
  PythonEnvState,
  PythonEnvInstallEvent,
  PythonPipSource,
  AgentStepEvent,
  AgentChunkEvent,
  AgentDoneEvent,
  AgentSuggestionsEvent,
  AgentErrorEvent,
  AgentRunStats,
  AgentSessionStats,
  AgentTraceRecord,
  AgentRunIndexEntry,
  DryRunReplayResult,
  ToolSchema,
  ToolPolicySnapshot,
  LicenseStatus,
  ActivationResult,
  UnbindOnlineResult,
  UpdateInfo,
  UpdateEvent,
  WebDAVConfig,
  MaskedWebDAVConfig,
  WebDAVBackupFile,
  EncryptionStatus,
  AuthResult,
  AuthLockState,
  LockStatus,
  LockStateEvent,
  ReminderFiredPayload,
  ReminderCreatePayload,
  ReminderRecord,
  OllamaRuntimeStatus,
  OllamaInstallEvent,
  DataMigrationProgress,
  OllamaPullEvent,
  SystemOneRequest,
  SystemOneResponse,
  HealthReport,
  CleanupResult,
  VacuumOutcome,
  ModelRecommendation,
  AuditResult,
  DiagnoseResult,
  WizardState,
  BackupScheduleStatus,
  UiPreferences,
  FileEntry,
  FileReadResult,
  FileOpResult,
  Note,
  PromptSnippetRecord,
  PythonRuntime,
  NodeRuntime,
  HardwareInfo,
  HardwareProbeState,
  TranslateRequestPayload,
  TranslateChunkEvent,
  TranslationRecord,
  GlossaryTerm,
  ShellConfig,
  ToolApprovalRequestEvent,
  ApprovalAuditWarnEvent,
  McpDefinitionAlertEvent,
  McpCallRateAlert,
  WebSearchConfig,
  CalendarConfig,
  IcsFilePickResult,
  CalendarConfigPatch,
  ChannelConfig,
  ChannelStatusEvent,
  ChannelType,
  SandboxFileMeta,
  ImageGeneratePayload,
  ImageResult,
  ImageListItem,
  CredentialProtection
} from '../shared/types'

const api = {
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

  // ---------- 会话 ----------
  listConversations: (assistantId?: string, isAgent?: boolean, archivedOnly?: boolean): Promise<ConversationRecord[]> =>
    ipcRenderer.invoke(IPC.CONVERSATION_LIST, assistantId, isAgent, archivedOnly),
  getConversation: (id: string): Promise<ConversationRecord | null | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_GET, id),
  listChildConversations: (id: string): Promise<ConversationRecord[] | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_LIST_CHILDREN, id),
  setConversationPinned: (id: string, pinned: boolean): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_SET_PINNED, id, pinned),
  setConversationArchived: (id: string, archived: boolean): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_SET_ARCHIVED, id, archived),
  createConversation: (assistantId?: string | null, title?: string): Promise<ConversationRecord> =>
    ipcRenderer.invoke(IPC.CONVERSATION_CREATE, assistantId, title),
  deleteConversation: (id: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_DELETE, id),
  deleteConversations: (ids: string[]): Promise<{ ok: boolean; deleted: number }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_BATCH_DELETE, ids),
  renameConversation: (id: string, title: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_RENAME, id, title),
  exportConversationMd: (id: string): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_EXPORT_MD, id),
  exportConversationHtml: (id: string, html: string): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_EXPORT_HTML, id, html),
  exportConversationsBatch: (files: Array<{ name: string; content: string }>): Promise<{ ok: boolean; canceled?: boolean; count?: number; dir?: string; failed?: string[]; error?: string }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_EXPORT_BATCH, files),
  exportMessages: (payload: { defaultName: string; content: string }): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_EXPORT_MESSAGES, payload),
  // 导出拖拽：prepare 预写临时文件（pointerdown 异步调），startDrag 在 dragstart 里同步 send
  prepareExportDrag: (payload: { defaultName: string; ext: 'md' | 'png'; content: string }): Promise<{ ok: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke(IPC.EXPORT_PREPARE_DRAG, payload),
  startExportDrag: (path: string): void =>
    ipcRenderer.send(IPC.EXPORT_START_DRAG, { path }),
  exportConversationPdf: (id: string, html: string): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_EXPORT_PDF, id, html),
  exportConversationsPdfBatch: (files: Array<{ name: string; content: string }>): Promise<{ ok: boolean; canceled?: boolean; count?: number; dir?: string; failed?: string[]; error?: string }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_EXPORT_PDF_BATCH, files),
  exportConversationEncrypted: (id: string, password: string): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_EXPORT_ENCRYPTED, id, password),
  importConversationEncrypted: (password: string): Promise<{ ok: boolean; canceled?: boolean; conversationId?: string; messageCount?: number; error?: string }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_IMPORT_ENCRYPTED, password),
  importConversation: (payload: ConversationExportPayload): Promise<{ ok: boolean; conversationId?: string; messageCount?: number; error?: string }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_IMPORT, payload),
  /** 外部平台记录导入（ChatGPT/Claude；渲染端读好文件文本传入，≤10 个文件）；assistantId 指定归属助手，null=自由会话 */
  importExternalConversations: (
    files: Array<{ name: string; text: string }>,
    assistantId?: string | null
  ): Promise<ConversationExternalImportResult> =>
    ipcRenderer.invoke(IPC.CONVERSATION_IMPORT_EXTERNAL, { files, assistantId: assistantId ?? null }),
  getSmartTitleEnabled: (): Promise<boolean> =>
    ipcRenderer.invoke(IPC.CONVERSATION_SMART_TITLE_GET),
  setSmartTitleEnabled: (enabled: boolean): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_SMART_TITLE_SET, enabled),
  getConversationDraft: (id: string): Promise<string> =>
    ipcRenderer.invoke(IPC.CONVERSATION_DRAFT_GET, id),
  setConversationDraft: (id: string, draft: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_DRAFT_SET, id, draft),
  deleteConversationIfEmpty: (id: string): Promise<{ deleted: boolean }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_DELETE_IF_EMPTY, id),
  cleanupEmptyConversations: (): Promise<{ deleted: number }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_CLEANUP_EMPTY),
  listConversationGroups: (assistantId?: string | null): Promise<import('../shared/types').ConversationGroupRecord[]> =>
    ipcRenderer.invoke(IPC.CONVERSATION_GROUP_LIST, assistantId ?? null),
  createConversationGroup: (assistantId: string | null, name: string): Promise<import('../shared/types').ConversationGroupRecord> =>
    ipcRenderer.invoke(IPC.CONVERSATION_GROUP_CREATE, assistantId, name),
  renameConversationGroup: (id: string, name: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_GROUP_RENAME, id, name),
  deleteConversationGroup: (id: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_GROUP_DELETE, id),
  /** 改归属助手（assistantId=null=自由会话）；分组按助手过滤，移动会清组 */
  setConversationAssistant: (
    payload: import('../shared/types').ConversationSetAssistantPayload
  ): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke(IPC.CONVERSATION_SET_ASSISTANT, payload),
    setConversationGroup: (convId: string, groupId: string | null): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_SET_GROUP, convId, groupId),
  setConversationNote: (convId: string, note: string | null): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_SET_NOTE, convId, note),
  setConversationSystemPromptOverride: (convId: string, text: string | null): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_SET_SYSTEM_PROMPT_OVERRIDE, convId, text),
  /** v57：记住本会话的 Agent 模式开关（按会话各自记住，重启/切会话都从这里恢复） */
  setConversationAgentMode: (convId: string, on: boolean): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.CONVERSATION_SET_AGENT_MODE, convId, on),

  // ---------- 窗口行为（开机自启/关窗到托盘） ----------
  getWindowBehavior: (): Promise<import('../shared/types').WindowBehaviorSettings> =>
    ipcRenderer.invoke(IPC.WINDOW_BEHAVIOR_GET),
  setLaunchAtLogin: (enabled: boolean): Promise<import('../shared/types').WindowBehaviorSettings> =>
    ipcRenderer.invoke(IPC.WINDOW_BEHAVIOR_SET_LAUNCH, enabled),
  setCloseToTray: (enabled: boolean): Promise<import('../shared/types').WindowBehaviorSettings> =>
    ipcRenderer.invoke(IPC.WINDOW_BEHAVIOR_SET_CLOSE_TO_TRAY, enabled),

  // ---------- 消息 ----------
  listMessages: (conversationId: string): Promise<MessageRecord[]> =>
    ipcRenderer.invoke(IPC.MESSAGE_LIST, conversationId),
  // PERF-04：游标分页（向更早加载）；hasMore=false 时停止继续请求
  listMessagePage: (
    conversationId: string,
    beforeTs?: number | null,
    limit?: number
  ): Promise<{ messages: MessageRecord[]; hasMore: boolean }> =>
    ipcRenderer.invoke(IPC.MESSAGE_LIST_PAGE, conversationId, beforeTs ?? null, limit),
  deleteMessage: (id: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.MESSAGE_DELETE, id),
  deleteMessagesBatch: (ids: string[]): Promise<{ ok: boolean; deleted: number }> =>
    ipcRenderer.invoke(IPC.MESSAGE_DELETE_BATCH, ids),
  truncateMessagesFrom: (id: string): Promise<{ ok: boolean; deleted: number }> =>
    ipcRenderer.invoke(IPC.MESSAGE_TRUNCATE_FROM, id),
  searchMessages: (
    query: string,
    assistantId?: string | null,
    dateRange?: { from?: number; to?: number },
    offset?: number
  ): Promise<MessageSearchResult[]> =>
    ipcRenderer.invoke(IPC.MESSAGE_SEARCH, query, assistantId, dateRange, offset),
  setMessageStarred: (id: string, starred: boolean): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.MESSAGE_SET_STARRED, id, starred),
  listStarredMessages: (limit?: number): Promise<StarredMessageItem[]> =>
    ipcRenderer.invoke(IPC.MESSAGE_LIST_STARRED, limit),
  setMessagePinned: (id: string, pinned: boolean): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.MESSAGE_SET_PINNED, id, pinned),
  getUsageSummary: (days?: number): Promise<UsageSummary> =>
    ipcRenderer.invoke(IPC.USAGE_GET, days),
  getUsageConversations: (days?: number, limit?: number): Promise<UsageConversationItem[]> =>
    ipcRenderer.invoke(IPC.USAGE_CONVERSATIONS, days, limit),
  getUsageAssistants: (days?: number, limit?: number): Promise<UsageAssistantItem[]> =>
    ipcRenderer.invoke(IPC.USAGE_ASSISTANTS, days, limit),
  getUsagePricing: (): Promise<UsagePricing> =>
    ipcRenderer.invoke(IPC.USAGE_PRICING_GET),
  setUsagePricing: (pricing: UsagePricing): Promise<UsagePricing> =>
    ipcRenderer.invoke(IPC.USAGE_PRICING_SET, pricing),
  listUsageModels: (): Promise<UsageModelItem[]> =>
    ipcRenderer.invoke(IPC.USAGE_MODELS),
  getUsageBudget: (): Promise<import('../shared/types').UsageBudgetStatus> =>
    ipcRenderer.invoke(IPC.USAGE_BUDGET_GET),
  setUsageBudget: (daily: number | null, monthly: number | null, hardBlock?: boolean, warn?: boolean): Promise<import('../shared/types').UsageBudgetStatus> =>
    ipcRenderer.invoke(IPC.USAGE_BUDGET_SET, daily, monthly, hardBlock, warn),
  getUsageDetail: (days?: number, limit?: number, conversationId?: string, assistantId?: string | null): Promise<UsageDetailResult> =>
    ipcRenderer.invoke(IPC.USAGE_DETAIL_GET, days, limit, conversationId, assistantId),
  exportUsageCsv: (
    payload: { days: number; content: string }
  ): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke(IPC.USAGE_EXPORT_CSV, payload),
  // refresh=true：连浏览器缓存那一格也重算（面板那颗「刷新」按钮；平时走进程内缓存，V4-Iter-177）
  getDataHealth: (refresh = false): Promise<DataHealthReport> =>
    ipcRenderer.invoke(IPC.DATA_HEALTH_GET, refresh),
  openDataFolder: (): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.DATA_HEALTH_OPEN_DIR),
  clearBrowserCache: (): Promise<{ ok: boolean; beforeBytes: number; afterBytes: number; error?: string }> =>
    ipcRenderer.invoke(IPC.DATA_HEALTH_CLEAR_CACHE),
  // 清空审批审计账本（P0-2c-1）：显式动作、无入参；返回实际删除行数，失败走 safeHandle 的 {ok:false}
  clearApprovalRecords: (): Promise<{ ok: true; cleared: number } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.DATA_HEALTH_CLEAR_APPROVALS),
  // 审批明细屏（P0-2c-3）：只读分页 + 组合筛选；limit 由主进程 zod 封顶，失败返回 {ok:false}
  listApprovalEvents: (query: ApprovalAuditQuery): Promise<ApprovalAuditPage | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.APPROVALS_LIST, query),
  // 审批明细导出（P0-2c-3）：按当前筛选落 JSON/CSV；取消返回 {ok:true,canceled:true}，失败 {ok:false}
  exportApprovalEvents: (
    query: ApprovalExportQuery
  ): Promise<ApprovalExportResult | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.APPROVALS_EXPORT, query),
  // 本机判据屏（V4-Iter-146）：只读汇总，一次进来会现采一次显存（异步，不占事件循环）
  getLocalJudgement: (): Promise<LocalJudgementReport> =>
    ipcRenderer.invoke(IPC.LOCAL_JUDGEMENT_GET),
  // KB 数据健康修复动作（探测只读随 getDataHealth 返回）
  cleanKbOrphans: (): Promise<{ removedVectors: number; removedChunks: number }> =>
    ipcRenderer.invoke(IPC.DATA_HEALTH_KB_CLEAN),
  deduplicateKbDocs: (keepDocId: string): Promise<{ removed: number }> =>
    ipcRenderer.invoke(IPC.DATA_HEALTH_KB_DEDUP, keepDocId),
  reindexKbDocs: (docIds: string[]): Promise<{ enqueued: number }> =>
    ipcRenderer.invoke(IPC.DATA_HEALTH_KB_REINDEX, docIds),
  // 运行期性能事件上报（fire-and-forget；入慢操作环形缓冲，数据健康面板可见）
  reportPerf: (label: string, ms: number): Promise<void> =>
    ipcRenderer.invoke(IPC.PERF_EVENT, { label, ms }),

  // ---------- 聊天 ----------
  // 成功侧确实没有值（`chatService.send()` 是 `Promise<void>`），但 safeHandle 会把抛错转成
  // `{ok:false,error}` **返回值**：类型只写 `Promise<void>` 就是在教调用方"这个值不用看"
  // ——`ChatModule` 那句 `.then((r) => { void r })` 就是这么写出来的（V4-Iter-196 的漏点，204 才抓到）。
  sendMessage: (payload: SendMessagePayload): Promise<void | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.CHAT_SEND, payload),
  regenerateMessage: (payload: RegeneratePayload): Promise<void | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.CHAT_REGENERATE, payload),
  resendMessage: (payload: ResendPayload): Promise<void | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.CHAT_RESEND, payload),
  /** P1-3a：续跑候选（只读 DB；null=这一轮没有可续的断点）。blocked 时带原因回码 */
  getChatResumeCandidate: (
    conversationId: string
  ): Promise<ChatResumeCandidate | null | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.CHAT_GET_RESUME_CANDIDATE, conversationId),
  /** P1-3a：从检查点续跑（新 requestId；事件走同一套 AGENT_STEP/CHAT_* 通道） */
  resumeChat: (payload: ResumeChatPayload): Promise<void | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.CHAT_RESUME, payload),
  // §265：类型诚实化（照 §258 那三发的写法）——`safeHandle` 会把失败以**已 resolve 的 `{ok:false,error}`** 送回来，
  // 原来标成 `Promise<{ ok: boolean }>` 就是在告诉调用方"不会失败"，于是没人判它，而界面下一句已经改成"已停"。
  abortChat: (requestId: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.CHAT_ABORT, requestId),
  /** B-2：运行态快照（挂载/聚焦对齐；增量走 onChatRuntimeState）。
   *  B-4：快照同时带未读投影（`kind='unread'`），与运行态共用这一发。 */
  getChatRuntimeStates: (): Promise<ChatConversationStateEvent[] | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.CHAT_GET_RUNTIME_STATES),
  /** B-2：用户打开会话时清除「失败/已中断」角标 */
  clearChatRuntimeFailure: (conversationId: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.CHAT_CLEAR_RUNTIME_FAILURE, conversationId),
  /** B-4：读态上报（主进程按「聚焦+可见+未锁屏」决定清不清未读） */
  reportConversationReadState: (
    report: ChatReadStateReport
  ): Promise<ChatReadStateResult | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.CHAT_REPORT_READ_STATE, report),

  onChatChunk: (handler: (e: ChatChunkEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: ChatChunkEvent) => handler(data)
    ipcRenderer.on(IPC.CHAT_CHUNK_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.CHAT_CHUNK_EVENT, listener)
  },
  onChatDone: (handler: (e: ChatDoneEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: ChatDoneEvent) => handler(data)
    ipcRenderer.on(IPC.CHAT_DONE_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.CHAT_DONE_EVENT, listener)
  },
  onChatError: (handler: (e: ChatErrorEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: ChatErrorEvent) => handler(data)
    ipcRenderer.on(IPC.CHAT_ERROR_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.CHAT_ERROR_EVENT, listener)
  },
  onChatRuntimeState: (handler: (e: ChatConversationStateEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: ChatConversationStateEvent) => handler(data)
    ipcRenderer.on(IPC.CHAT_RUNTIME_STATE_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.CHAT_RUNTIME_STATE_EVENT, listener)
  },
  onConversationTitle: (handler: (e: ConversationTitleEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: ConversationTitleEvent) => handler(data)
    ipcRenderer.on(IPC.CONVERSATION_TITLE_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.CONVERSATION_TITLE_EVENT, listener)
  },

  // ---------- KB 问答模式 ----------
  // §318：这一条与下面 createLocalBackup／syncSkills 原本只写成功形状（如 `{ requestId; sources }`），
  // 把 safeHandle 一定会产出的 `{ ok:false }` 从类型里抹掉了 ⇒ 消费侧「解构即数据」编译器不响，
  // 那五面静默闸门也看不见这几根通道。类型诚实之后，判不判信封由 TS 兜着。
  kbAsk: (args: {
    kbIds: string[]
    providerId: string
    model: string
    question: string
    history: { role: 'user' | 'assistant'; content: string }[]
  }): Promise<{ requestId: string; sources: MessageSource[] } | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
    ipcRenderer.invoke(IPC.KB_ASK, args),
  kbAskAbort: (requestId: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.KB_ASK_ABORT, requestId),
  onKbAskChunk: (handler: (e: KbAskChunkEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: KbAskChunkEvent) => handler(data)
    ipcRenderer.on(IPC.KB_ASK_CHUNK_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.KB_ASK_CHUNK_EVENT, listener)
  },
  onKbAskDone: (handler: (e: KbAskDoneEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: KbAskDoneEvent) => handler(data)
    ipcRenderer.on(IPC.KB_ASK_DONE_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.KB_ASK_DONE_EVENT, listener)
  },
  onKbAskError: (handler: (e: KbAskErrorEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: KbAskErrorEvent) => handler(data)
    ipcRenderer.on(IPC.KB_ASK_ERROR_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.KB_ASK_ERROR_EVENT, listener)
  },
  saveKbAskSession: (record: KbAskSessionRecord): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.KB_ASK_SESSION_SAVE, record),
  listKbAskSessions: (kbId: string): Promise<KbAskSessionMeta[]> =>
    ipcRenderer.invoke(IPC.KB_ASK_SESSION_LIST, kbId),
  getKbAskSession: (
    id: string
  ): Promise<
    | KbAskSessionRecord
    | null
    | { ok: false; error: string; ipcCode?: string; ipcArgs?: unknown[] }
  > => ipcRenderer.invoke(IPC.KB_ASK_SESSION_GET, id),
  deleteKbAskSession: (id: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.KB_ASK_SESSION_DELETE, id),
  renameKbAskSession: (id: string, title: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.KB_ASK_SESSION_RENAME, id, title),
  exportKbAskSessionMd: (id: string): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke(IPC.KB_ASK_SESSION_EXPORT_MD, id),
  exportKbAskSessionHtml: (id: string, html: string): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke(IPC.KB_ASK_SESSION_EXPORT_HTML, id, html),
  searchKbAskSessions: (kbId: string, keyword: string): Promise<KbAskSessionMeta[]> =>
    ipcRenderer.invoke(IPC.KB_ASK_SESSION_SEARCH, kbId, keyword),
  listAllKbAskSessions: (limit = 200): Promise<KbAskRoamItem[]> =>
    ipcRenderer.invoke(IPC.KB_ASK_SESSION_LIST_ALL, limit),
  searchAllKbAskSessions: (keyword: string, limit = 200): Promise<KbAskRoamItem[]> =>
    ipcRenderer.invoke(IPC.KB_ASK_SESSION_SEARCH_ALL, keyword, limit),
  getKbAskRetention: (): Promise<KbAskRetention> =>
    ipcRenderer.invoke(IPC.KB_ASK_RETENTION_GET),
  setKbAskRetention: (policy: KbAskRetention): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.KB_ASK_RETENTION_SET, policy),

  // ---------- 知识库 ----------
  listKnowledgeBases: (): Promise<KnowledgeBase[]> => ipcRenderer.invoke(IPC.KB_LIST),
  getKnowledgeBase: (id: string): Promise<KnowledgeBase | null> =>
    ipcRenderer.invoke(IPC.KB_GET, id),
  saveKnowledgeBase: (
    record: Partial<KnowledgeBase> & { name: string }
  ): Promise<KbSaveResult> =>
    ipcRenderer.invoke(IPC.KB_SAVE, record),
  deleteKnowledgeBase: (id: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.KB_DELETE, id),

  listKbDocuments: (kbId: string): Promise<KbDocument[]> =>
    ipcRenderer.invoke(IPC.KB_DOC_LIST, kbId),
  addKbFiles: (
    kbId: string
  ): Promise<{ docs: KbDocument[]; skippedSameSource: number; skippedSameContent: number }> =>
    ipcRenderer.invoke(IPC.KB_DOC_ADD_FILE, kbId),
  addKbFolder: (kbId: string): Promise<{
    docs: KbDocument[]
    skippedCount: number
    truncated: boolean
    skippedSameSource: number
    skippedSameContent: number
  }> => ipcRenderer.invoke(IPC.KB_DOC_ADD_FOLDER, kbId),
  addKbUrl: (kbId: string, url: string, title?: string): Promise<{ doc: KbDocument | null; duplicated: boolean }> =>
    ipcRenderer.invoke(IPC.KB_DOC_ADD_URL, kbId, url, title),
  addKbText: (kbId: string, text: string, title: string): Promise<KbDocument | null> =>
    ipcRenderer.invoke(IPC.KB_DOC_ADD_TEXT, kbId, text, title),
  deleteKbDocument: (docId: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.KB_DOC_DELETE, docId),
  reindexKbDocument: (kbId: string, docId: string): Promise<KbDocument> =>
    ipcRenderer.invoke(IPC.KB_DOC_REINDEX, kbId, docId),
  /** 读取 txt 文档原文供编辑（非 txt/旧版无原文返回 null） */
  getKbDocText: (docId: string): Promise<{ title: string; text: string } | null> =>
    ipcRenderer.invoke(IPC.KB_DOC_GET_TEXT, docId),
  /** 编辑 txt 文档标题+原文（保存后后台自动重建索引） */
  updateKbDocText: (
    docId: string,
    title: string,
    text: string
  ): Promise<KbDocument | { ok: false; error: string; ipcCode?: string; ipcArgs?: unknown[] }> =>
    ipcRenderer.invoke(IPC.KB_DOC_UPDATE_TEXT, docId, title, text),
  /** 重命名文档标题（全部类型，不重建索引） */
  renameKbDocument: (
    docId: string,
    title: string
  ): Promise<KbDocument | { ok: false; error: string; ipcCode?: string; ipcArgs?: unknown[] }> =>
    ipcRenderer.invoke(IPC.KB_DOC_RENAME, docId, title),
  checkKbUpdates: (kbId: string): Promise<{
    checked: number
    unchanged: number
    issues: { docId: string; title: string; source: string; kind: 'changed' | 'missing' }[]
  }> => ipcRenderer.invoke(IPC.KB_SYNC_CHECK, kbId),
  setKbDocEnabled: (kbId: string, docId: string, enabled: boolean): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.KB_DOC_SET_ENABLED, kbId, docId, enabled),
  /** 选一份评测集 JSON；返回主进程签发的路径令牌（SEC-6），渲染层拿不到绝对路径 */
  pickKbEvalSet: (): Promise<{ token: string; fileName: string } | null> =>
    ipcRenderer.invoke(IPC.KB_EVAL_PICK),
  /** 按卷子逐条跑真检索打分；k 不传 = 用该库自己的 topN */
  runKbEval: (kbId: string, token: string, k?: number): Promise<KbEvalRunResult> =>
    ipcRenderer.invoke(IPC.KB_EVAL_RUN, kbId, token, k),

  listKbChunks: (docId: string): Promise<KbChunk[]> =>
    ipcRenderer.invoke(IPC.KB_CHUNK_LIST, docId),
  retrieveKb: (kbIds: string[], query: string): Promise<RetrievalResult> =>
    ipcRenderer.invoke(IPC.KB_RETRIEVE, kbIds, query),
  retrieveKbDebug: (kbIds: string[], query: string): Promise<{ result: RetrievalResult; diagnostics: import('../shared/types').RetrievalDiagnostics }> =>
    ipcRenderer.invoke(IPC.KB_RETRIEVE_DEBUG, kbIds, query),

  // ---------- MCP Server ----------
  listMcpServers: (): Promise<McpServerRecord[]> => ipcRenderer.invoke(IPC.MCP_SERVER_LIST),
  /** 远程 MCP OAuth 视图（只含状态/过期/scope，绝无 token） */
  listMcpOauthViews: (): Promise<{ ok: true; views: McpOauthView[] } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.MCP_OAUTH_LIST),
  beginMcpOauth: (
    id: string,
    manual?: McpOauthManualConfig
  ): Promise<{ ok: true } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.MCP_OAUTH_BEGIN, id, manual),
  cancelMcpOauth: (id: string): Promise<{ ok: true } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.MCP_OAUTH_CANCEL, id),
  clearMcpOauth: (id: string): Promise<{ ok: true } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.MCP_OAUTH_CLEAR, id),
  /** 连接器目录：默认只用本地内置精选清单；远程索引需显式刷新 */
  listMcpCatalog: (): Promise<McpCatalogView | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.MCP_CATALOG_LIST),
  /** 拉取远程目录（url 为空则复用上次保存的地址；默认不联网） */
  refreshMcpCatalog: (
    url?: string | null
  ): Promise<{ ok: true; catalog: McpCatalogView } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.MCP_CATALOG_REFRESH, url ?? null),
  /** 清空远程目录缓存，回到纯内置清单 */
  resetMcpCatalog: (): Promise<{ ok: true; catalog: McpCatalogView } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.MCP_CATALOG_RESET),
  /** 签名信任库：默认空，用户自行导入发布者 Ed25519 公钥 */
  listMcpCatalogTrustKeys: (): Promise<
    { ok: true; keys: McpCatalogTrustKeyView[] } | { ok: false; error: string }
  > => ipcRenderer.invoke(IPC.MCP_CATALOG_TRUST_LIST),
  importMcpCatalogTrustKey: (
    input: McpCatalogTrustKeyInput
  ): Promise<{ ok: true; keys: McpCatalogTrustKeyView[] } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.MCP_CATALOG_TRUST_IMPORT, input),
  removeMcpCatalogTrustKey: (
    keyId: string
  ): Promise<{ ok: true; keys: McpCatalogTrustKeyView[] } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.MCP_CATALOG_TRUST_REMOVE, keyId),
  /** 站点级出网约束（只作用于 MCP HTTP 传输；stdio 子进程拦不到） */
  getMcpSitePolicy: (): Promise<McpSitePolicy | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.MCP_SITE_POLICY_GET),
  /** 保存站点策略；非法 host 由主进程拒绝并返回 { ok:false, error } */
  setMcpSitePolicy: (
    policy: McpSitePolicy
  ): Promise<McpSitePolicy | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.MCP_SITE_POLICY_SET, policy),
  /** 导出全部 MCP 配置（showSaveDialog；敏感值已脱敏；canceled 表示用户取消） */
  exportMcpServers: (): Promise<
    { ok: true; canceled: true } | { ok: true; path: string; count: number; redactedCount: number } | { ok: false; error: string }
  > => ipcRenderer.invoke(IPC.MCP_SERVER_EXPORT),
  /**
   * 导入 MCP 配置包（showOpenDialog）。校验和不一致/算法不认识整包拒绝；
   * 同名自动加序号并存；包内凭据一律清空并在 clearedKeys 里逐项回报。
   */
  importMcpServers: (): Promise<
    | { ok: true; canceled: true }
    | {
        ok: true
        checksum: 'verified' | 'absent'
        imported: Array<{ key: string; name: string }>
        failed: Array<{ key: string; error: string }>
        clearedKeys: string[]
        warnings: string[]
      }
    | { ok: false; error: string }
  > => ipcRenderer.invoke(IPC.MCP_SERVER_IMPORT),
  /**
   * 粘贴导入 MCP 配置：与文件通道共用同一条解析/落库路径；没有文件包，校验和恒为 absent，
   * 界面据此照实提示「未校验完整性」。
   */
  importMcpServersFromText: (text: string): Promise<
    | {
        ok: true
        checksum: 'absent'
        imported: Array<{ key: string; name: string }>
        failed: Array<{ key: string; error: string }>
        clearedKeys: string[]
        warnings: string[]
      }
    | { ok: false; error: string }
  > => ipcRenderer.invoke(IPC.MCP_SERVER_IMPORT_TEXT, text),
  /**
   * U-06 批次①：.mcpb 插件包——inspect（showOpenDialog 选包）读 manifest 给预览页。
   * 校验失败只回 {ok:false,error}，不落任何东西；SEC-6：返回的 pathToken（一次性句柄）
   * 需原样传给 installMcpb，路径本体只留在主进程内存。
   */
  inspectMcpb: (): Promise<
    | { ok: true; canceled: true }
    | {
        ok: true
        pathToken: string
        fileBytes: number
        manifest: import('../shared/mcpb').McpbManifest
        platformSupported: boolean
        previewLaunch: string
        warnings: string[]
        /** U-06 批次③：包级签名验签结论（invalid 在主进程 inspect 阶段就 fail-closed 拒绝） */
        signature: import('../main/mcp/mcpb-signature').McpbSignatureResult
      }
    | { ok: false; error: string }
  > => ipcRenderer.invoke(IPC.MCP_MCPB_INSPECT),
  /**
   * U-06 批次①：.mcpb 安装落库。install 重新开包全量校验（两段之间文件可换）；
   * 同名自动加序号并存；trustReadOnly 强制 false；落库后工具面自动刷新。
   */
  installMcpb: (
    pathToken: string,
    values: Record<string, unknown>
  ): Promise<
    | {
        ok: true
        serverName: string
        bundleDir: string
        launch: { command: string; args: string[]; env: Record<string, string> }
        warnings: string[]
      }
    | { ok: false; error: string }
  > => ipcRenderer.invoke(IPC.MCP_MCPB_INSTALL, { pathToken, values }),
  getMcpServer: (id: string): Promise<McpServerRecord | null> =>
    ipcRenderer.invoke(IPC.MCP_SERVER_GET, id),
  /** 按需揭示单个 Server 的 env/headers 真实值（列表与表单默认为掩码视图） */
  /** SEC-16-11：先 requestMcpRevealToken 取一次性令牌，再带令牌揭示 */
  requestMcpRevealToken: (): Promise<{ ok: boolean; token?: string; error?: string }> =>
    ipcRenderer.invoke(IPC.MCP_SERVER_REQUEST_REVEAL_TOKEN),
  revealMcpSecrets: (
    id: string,
    token: string
  ): Promise<{ ok: boolean; env?: Record<string, string>; headers?: Record<string, string>; error?: string }> =>
    ipcRenderer.invoke(IPC.MCP_SERVER_REVEAL_SECRETS, id, token),
  saveMcpServer: (
    record: Partial<McpServerRecord> & { name: string }
  ): Promise<McpServerRecord | { ok: false; error: string }> => ipcRenderer.invoke(IPC.MCP_SERVER_SAVE, record),
  deleteMcpServer: (
    id: string
  ): Promise<{ ok: boolean; warning?: string; error?: string }> =>
    ipcRenderer.invoke(IPC.MCP_SERVER_DELETE, id),
  startMcpServer: (
    id: string
  ): Promise<{ ok: boolean; runtime?: McpServerRuntime; error?: string }> =>
    ipcRenderer.invoke(IPC.MCP_SERVER_START, id),
  stopMcpServer: (id: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.MCP_SERVER_STOP, id),
  restartMcpServer: (
    id: string
  ): Promise<{ ok: boolean; runtime?: McpServerRuntime; error?: string }> =>
    ipcRenderer.invoke(IPC.MCP_SERVER_RESTART, id),
  listMcpServerTools: (
    id: string
  ): Promise<{ ok: boolean; tools?: ToolSchema[]; error?: string }> =>
    ipcRenderer.invoke(IPC.MCP_SERVER_LIST_TOOLS, id),
  /** U-02：确认当前工具定义，把它固化为新基线；成功后返回最新运行时状态 */
  acknowledgeMcpToolDefinitions: (
    id: string
  ): Promise<{ ok: boolean; runtime?: McpServerRuntime; error?: string }> =>
    ipcRenderer.invoke(IPC.MCP_TOOL_DEFINITIONS_ACK, id),
  // 面板手动试运行：argsJson 为未解析 JSON 字符串，解析在主进程做
  callMcpServerTool: (
    id: string,
    name: string,
    argsJson: string
  ): Promise<{ ok: boolean; content?: string; isError?: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.MCP_SERVER_CALL_TOOL, { serverId: id, toolName: name, argsJson }),
  getMcpRuntimes: (): Promise<McpServerRuntime[]> =>
    ipcRenderer.invoke(IPC.MCP_SERVER_GET_RUNTIMES),
  /** 工具调用记录（跨重启可查）；serverId 省略/null = 全部 */
  listMcpCallLogs: (
    serverId?: string | null,
    limit?: number | null
  ): Promise<{ ok: boolean; logs?: McpCallLogRecord[]; error?: string }> =>
    ipcRenderer.invoke(IPC.MCP_CALL_LOG_LIST, serverId ?? null, limit ?? null),
  clearMcpCallLogs: (
    serverId?: string | null
  ): Promise<{ ok: boolean; removed?: number; error?: string }> =>
    ipcRenderer.invoke(IPC.MCP_CALL_LOG_CLEAR, serverId ?? null),

  onMcpStatus: (handler: (e: McpServerStatusEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: McpServerStatusEvent) => handler(data)
    ipcRenderer.on(IPC.MCP_SERVER_STATUS_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.MCP_SERVER_STATUS_EVENT, listener)
  },
  /** OAuth 状态广播：登录/过期/撤销后界面即时更新，不轮询 */
  onMcpOauthStatus: (handler: (e: McpOauthView | null) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: McpOauthView | null) => handler(data)
    ipcRenderer.on(IPC.MCP_OAUTH_STATUS_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.MCP_OAUTH_STATUS_EVENT, listener)
  },
  onMcpLog: (handler: (e: McpServerLogEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: McpServerLogEvent) => handler(data)
    ipcRenderer.on(IPC.MCP_SERVER_LOG_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.MCP_SERVER_LOG_EVENT, listener)
  },

  // ---------- Python MCP 依赖环境 ----------
  installPythonEnv: (
    serverId: string
  ): Promise<{ ok: boolean; state?: PythonEnvState; error?: string }> =>
    ipcRenderer.invoke(IPC.PYTHON_ENV_INSTALL, serverId),
  getPythonEnvStatus: (
    serverId: string
  ): Promise<{
    ok: boolean
    state?: PythonEnvState
    recentEvents?: PythonEnvInstallEvent[]
    error?: string
  }> => ipcRenderer.invoke(IPC.PYTHON_ENV_STATUS, serverId),
  getPythonPipSource: (): Promise<{ ok: boolean; source?: PythonPipSource; error?: string }> =>
    ipcRenderer.invoke(IPC.PYTHON_PIP_SOURCE_GET),
  setPythonPipSource: (
    source: PythonPipSource
  ): Promise<{ ok: boolean; source?: PythonPipSource; error?: string }> =>
    ipcRenderer.invoke(IPC.PYTHON_PIP_SOURCE_SET, source),
  onPythonEnvEvent: (handler: (e: PythonEnvInstallEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: PythonEnvInstallEvent) => handler(data)
    ipcRenderer.on(IPC.PYTHON_ENV_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.PYTHON_ENV_EVENT, listener)
  },

  // ---------- 笔记 ----------
  // §332：这七条改前的返回类型只写成功形状（`Note[]`／`Note`／`Note | null`／`{ ok: boolean }`）⇒
  // safeHandle 把抛错与 zod 拒绝折成 resolve 的 `{ok:false}` 时，tsc 不会逼调用点判，
  // 失败对象就被当记录用（本批崩屏两条的温床）。口径同 §318／§330／§331。
  listNotes: (): Promise<Note[] | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
    ipcRenderer.invoke(IPC.NOTES_LIST),
  getNote: (
    id: string
  ): Promise<Note | null | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
    ipcRenderer.invoke(IPC.NOTES_GET, id),
  createNote: (input: {
    title?: string
    content?: string
    tags?: string[]
  }): Promise<Note | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
    ipcRenderer.invoke(IPC.NOTES_CREATE, input),
  updateNote: (
    id: string,
    patch: Partial<Pick<Note, 'title' | 'content' | 'pinned'>> & { tags?: string[] }
  ): Promise<Note | null | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
    ipcRenderer.invoke(IPC.NOTES_UPDATE, id, patch),
  deleteNote: (
    id: string
  ): Promise<{ ok: true } | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
    ipcRenderer.invoke(IPC.NOTES_DELETE, id),
  searchNotes: (
    keyword: string
  ): Promise<Note[] | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
    ipcRenderer.invoke(IPC.NOTES_SEARCH, keyword),

  // ---------- 提示词片段 ----------
  listPromptSnippets: (): Promise<PromptSnippetRecord[]> => ipcRenderer.invoke(IPC.SNIPPETS_LIST),
  createPromptSnippet: (input: {
    title: string
    content: string
  }): Promise<PromptSnippetRecord> => ipcRenderer.invoke(IPC.SNIPPETS_CREATE, input),
  updatePromptSnippet: (
    id: string,
    patch: Partial<Pick<PromptSnippetRecord, 'title' | 'content'>>
  ): Promise<PromptSnippetRecord | null> => ipcRenderer.invoke(IPC.SNIPPETS_UPDATE, id, patch),
  deletePromptSnippet: (id: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.SNIPPETS_DELETE, id),
  exportPromptSnippets: (): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke(IPC.SNIPPETS_EXPORT),
  importPromptSnippets: (): Promise<{ ok: boolean; canceled?: boolean; imported?: number; overwritten?: number; skipped?: number; error?: string }> =>
    ipcRenderer.invoke(IPC.SNIPPETS_IMPORT),

  // ---------- Python 运行时 ----------
  listPythonRuntimes: (): Promise<PythonRuntime[]> => ipcRenderer.invoke(IPC.PYTHON_RUNTIME_LIST),
  downloadPortablePython: (): Promise<PythonRuntime> => ipcRenderer.invoke(IPC.PYTHON_RUNTIME_DOWNLOAD),
  // v91 P2：便携 Python 自动配置开关（全局）
  getPythonAutoProvision: (): Promise<boolean | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.PYTHON_AUTO_PROVISION_GET),
  setPythonAutoProvision: (on: boolean): Promise<{ ok: true; enabled: boolean } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.PYTHON_AUTO_PROVISION_SET, on),

  // ---------- Node 运行时（U-06 批次②） ----------
  listNodeRuntimes: (): Promise<NodeRuntime[]> => ipcRenderer.invoke(IPC.NODE_RUNTIME_LIST),
  downloadPortableNode: (): Promise<NodeRuntime> => ipcRenderer.invoke(IPC.NODE_RUNTIME_DOWNLOAD),
  getBuiltinNodeSwitch: (): Promise<boolean | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.NODE_BUILTIN_SWITCH_GET),
  setBuiltinNodeSwitch: (on: boolean): Promise<{ ok: true; enabled: boolean } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.NODE_BUILTIN_SWITCH_SET, on),

  // ---------- 翻译 ----------
  translate: (
    payload: TranslateRequestPayload
  ): Promise<{ ok: true; content: string } | { ok: false; aborted: boolean; error: string }> =>
    ipcRenderer.invoke(IPC.TRANSLATE_RUN, payload),
  abortTranslate: (requestId: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.TRANSLATE_ABORT, requestId),
  onTranslateChunk: (handler: (e: TranslateChunkEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: TranslateChunkEvent) => handler(data)
    ipcRenderer.on(IPC.TRANSLATE_CHUNK_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.TRANSLATE_CHUNK_EVENT, listener)
  },
  listTranslations: (): Promise<TranslationRecord[]> => ipcRenderer.invoke(IPC.TRANSLATION_LIST),
  deleteTranslation: (id: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.TRANSLATION_DELETE, id),
  clearTranslations: (): Promise<{ ok: boolean }> => ipcRenderer.invoke(IPC.TRANSLATION_CLEAR),
  listGlossary: (): Promise<GlossaryTerm[]> => ipcRenderer.invoke(IPC.GLOSSARY_LIST),
  saveGlossaryTerm: (input: {
    sourceTerm: string
    targetTerm: string
  }): Promise<GlossaryTerm | { ok: false; error: string }> => ipcRenderer.invoke(IPC.GLOSSARY_SAVE, input),
  deleteGlossaryTerm: (id: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.GLOSSARY_DELETE, id),

  // ---------- 绘图（图像生成） ----------
  generateImage: (payload: ImageGeneratePayload): Promise<ImageResult> =>
    ipcRenderer.invoke(IPC.IMAGES_GENERATE, payload),
  abortImage: (requestId: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.IMAGES_ABORT, requestId),
  listImages: (): Promise<ImageListItem[]> => ipcRenderer.invoke(IPC.IMAGES_LIST),
  getImageFile: (id: string): Promise<{ ok: boolean; dataUrl?: string; error?: string }> =>
    ipcRenderer.invoke(IPC.IMAGES_GET_FILE, id),
  deleteImage: (id: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.IMAGES_DELETE, id),
  saveImageAs: (id: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.IMAGES_SAVE_AS, id),
  /** 灯箱：复制图片 data URL 到系统剪贴板 */
  writeImageClipboard: (dataUrl: string): Promise<{ ok: true }> =>
    ipcRenderer.invoke(IPC.CLIPBOARD_WRITE_IMAGE, { dataUrl }),
  /** 灯箱：图片 data URL 另存为（用户取消返回 { canceled: true }） */
  saveDataUrlImage: (
    dataUrl: string,
    defaultName?: string
  ): Promise<{ canceled: true } | { path: string }> =>
    ipcRenderer.invoke(IPC.IMAGE_SAVE_DATAURL, { dataUrl, defaultName }),

  // ---------- 工具 ----------
  listAvailableTools: (): Promise<ToolSchema[]> => ipcRenderer.invoke(IPC.TOOL_LIST_AVAILABLE),
  // 只读策略总览（判定值只在主进程 registry 生成，渲染端只渲染）
  getToolPolicy: (assistantId?: string): Promise<ToolPolicySnapshot | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.TOOL_POLICY_SNAPSHOT, assistantId),

  // ---------- Work Agent ----------
  // §265：同 abortChat——类型不许再说"不会失败"（这一发的结果过去连 `.catch` 都没有，界面已经替它说"已停"）
  abortAgent: (requestId: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.AGENT_ABORT, requestId),
  // 运行中插队（V4-Iter-238）：ok:false 表示这轮运行已经收不到（结束/不是主干），
  // 界面据此把消息退回队列而不是当成"发出去了"
  interjectAgent: (payload: {
    requestId: string
    clientRef: string
    text: string
  }): Promise<{ ok: true } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.AGENT_INTERJECT, payload),
  getAgentWorkspaceDir: (): Promise<string> =>
    ipcRenderer.invoke(IPC.AGENT_GET_WORKSPACE_DIR),
  pickAgentWorkspaceDir: (): Promise<string> =>
    ipcRenderer.invoke(IPC.AGENT_PICK_WORKSPACE_DIR),
  getShellConfig: (): Promise<ShellConfig> =>
    ipcRenderer.invoke(IPC.AGENT_GET_SHELL_CONFIG),
  setShellConfig: (patch: Partial<ShellConfig>): Promise<ShellConfig> =>
    ipcRenderer.invoke(IPC.AGENT_SET_SHELL_CONFIG, patch),

  // ---------- 联网搜索配置（web.search；Key 明文不出主进程） ----------
  getWebSearchConfig: (): Promise<WebSearchConfig> =>
    ipcRenderer.invoke(IPC.AGENT_GET_WEBSEARCH_CONFIG),
  setWebSearchConfig: (
    patch: Partial<
      Pick<
        WebSearchConfig,
        'enabled' | 'provider' | 'apiKey' | 'searxngBaseUrl' | 'searxngAllowPrivate' | 'depth'
      >
    >
  ): Promise<WebSearchConfig> => ipcRenderer.invoke(IPC.AGENT_SET_WEBSEARCH_CONFIG, patch),

  // ---------- 本地日历配置（calendar.read） ----------
  getCalendarConfig: (): Promise<CalendarConfig> =>
    ipcRenderer.invoke(IPC.AGENT_GET_CALENDAR_CONFIG),
  // SEC-16-09：paths 收 path token（pickIcsFile 签发），removePaths 收回读的绝对路径
  setCalendarConfig: (patch: CalendarConfigPatch): Promise<CalendarConfig> =>
    ipcRenderer.invoke(IPC.AGENT_SET_CALENDAR_CONFIG, patch),
  // SEC-16-09：绝对路径不出主进程，只回一次性 token + 文件名
  pickIcsFile: (): Promise<IcsFilePickResult> =>
    ipcRenderer.invoke(IPC.AGENT_PICK_ICS_FILE),
  /** 会话最近一次 Agent 运行统计（步数/耗时/token）；无记录返回 null */
  getLatestRunStats: (conversationId: string): Promise<AgentRunStats | null> =>
    ipcRenderer.invoke(IPC.AGENT_GET_LATEST_RUN_STATS, conversationId),
  /**
   * §398：**按这一次运行**（requestId）取统计，与上面那发的问法不同——它不会顺着会话退到上一轮。
   * 零行时回的是三个 0（那是"这一轮账本里就是没步"这个真值），不是 null；库读不出来才回失败对象。
   */
  getRunStats: (requestId: string): Promise<AgentRunStats | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.AGENT_GET_RUN_STATS, requestId),
  /** 会话最近一次 Agent 运行分步明细（step_index 升序）；无记录返回空数组 */
  getLatestRunTraces: (conversationId: string): Promise<AgentTraceRecord[]> =>
    ipcRenderer.invoke(IPC.AGENT_GET_LATEST_RUN_TRACES, conversationId),
  /**
   * §398：**按这一次运行**（requestId）取分步明细，与 `getRunStats` 同一颗身份、同一个问法。
   * 本轮零行时回空数组＝"这一轮确实没有步"（与统计那格的三个 0 自洽），不是"读不到"。
   */
  getRunTraces: (requestId: string): Promise<AgentTraceRecord[] | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.AGENT_GET_RUN_TRACES, requestId),
  /** P0-5 dry-run 回放：只读账本重建，不做任何真实执行；返回报告与前后全等判据 */
  replayTraceDryRun: (requestId: string): Promise<DryRunReplayResult | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.AGENT_REPLAY_DRY_RUN, requestId),
  /** 会话级累计统计（跨全部运行：运行次数/总耗时/总 token）；无记录返回 null */
  getSessionStats: (conversationId: string): Promise<AgentSessionStats | null> =>
    ipcRenderer.invoke(IPC.AGENT_GET_SESSION_STATS, conversationId),
  /**
   * P2：会话全部 run 的索引（只读，按 request_id 聚合）。对话页用它把「本轮记录」挂到对应轮次；
   * 失败分支是 `{ok:false}` 信封（读取失败 ≠ 没有运行）。
   */
  listAgentRuns: (conversationId: string): Promise<AgentRunIndexEntry[] | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.AGENT_LIST_RUNS, conversationId),
  /** 被点名「走文本协议」的模型清单（元素形如 `providerId::model`） */
  getAgentTextProtocol: (): Promise<string[]> =>
    ipcRenderer.invoke(IPC.AGENT_GET_TEXT_PROTOCOL),
  /** 开/关某台模型的文本协议；返回最新清单（以库里为准，调用方不做乐观更新） */
  setAgentTextProtocol: (providerId: string, model: string, on: boolean): Promise<string[]> =>
    ipcRenderer.invoke(IPC.AGENT_SET_TEXT_PROTOCOL, { providerId, model, on }),
  /** 被显式关闭思考模式的模型清单（元素形如 `providerId::model`） */
  getAgentThinkingDisabled: (): Promise<string[]> =>
    ipcRenderer.invoke(IPC.AGENT_GET_THINKING_DISABLED),
  /** 开/关某台模型的思考模式；返回最新清单（以库里为准，调用方不做乐观更新） */
  setAgentThinkingDisabled: (providerId: string, model: string, on: boolean): Promise<string[]> =>
    ipcRenderer.invoke(IPC.AGENT_SET_THINKING_DISABLED, { providerId, model, on }),
  /** 工具面装载模式：grouped=按需装载（默认）/ full=与治理前一致（全局单键） */
  getAgentToolSurface: (): Promise<'grouped' | 'full'> =>
    ipcRenderer.invoke(IPC.AGENT_GET_TOOL_SURFACE),
  /** 切换工具面装载模式；返回库里回读的值（调用方不做乐观更新） */
  setAgentToolSurface: (mode: 'grouped' | 'full'): Promise<'grouped' | 'full'> =>
    ipcRenderer.invoke(IPC.AGENT_SET_TOOL_SURFACE, { mode }),
  /** U-07：精简系统提示词开关（默认关；仅在 grouped 面生效），读取失败由界面上屏 */
  getAgentCompactPrompt: (): Promise<{ ok: boolean; data?: { enabled: boolean }; error?: string }> =>
    ipcRenderer.invoke(IPC.AGENT_GET_COMPACT_PROMPT),
  setAgentCompactPrompt: (enabled: boolean): Promise<{ ok: boolean; data?: { enabled: boolean }; error?: string }> =>
    ipcRenderer.invoke(IPC.AGENT_SET_COMPACT_PROMPT, enabled),
  /** U-07 第三步：工具目录模式开关（默认关；仅 grouped 面生效） */
  getAgentToolCatalog: (): Promise<{ ok: boolean; data?: { enabled: boolean }; error?: string }> =>
    ipcRenderer.invoke(IPC.AGENT_GET_TOOL_CATALOG),
  setAgentToolCatalog: (enabled: boolean): Promise<{ ok: boolean; data?: { enabled: boolean }; error?: string }> =>
    ipcRenderer.invoke(IPC.AGENT_SET_TOOL_CATALOG, enabled),
  /** §234：每台模型声明的上下文窗口（键 `providerId::model`，值为 token 数）。失败分支是 {ok:false} */
  getModelContextWindows: (): Promise<Record<string, number> | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.AGENT_GET_MODEL_WINDOWS),
  /** §234：设/清一台模型的上下文窗口（tokens=null 为清除）；回传最新表＋拒绝码，调用方不做乐观更新 */
  setModelContextWindow: (
    providerId: string,
    model: string,
    tokens: number | null
  ): Promise<{ windows: Record<string, number>; rejected?: string } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.AGENT_SET_MODEL_WINDOW, { providerId, model, tokens }),
  // §237：每台模型的备用 target（`providerId::model` → 一台）。表里没有的那台＝没设过＝一句都不换。
  getFallbackTargets: (): Promise<
    Record<string, { providerId: string; model: string }> | { ok: false; error: string }
  > => ipcRenderer.invoke(IPC.AGENT_GET_FALLBACKS),
  /** 设/清某台模型的备用（target=null 为清除）；回传最新表＋拒绝码，调用方不做乐观更新 */
  setFallbackTarget: (
    providerId: string,
    model: string,
    target: { providerId: string; model: string } | null
  ): Promise<
    | { targets: Record<string, { providerId: string; model: string }>; rejected?: string }
    | { ok: false; error: string }
  > => ipcRenderer.invoke(IPC.AGENT_SET_FALLBACK, { providerId, model, target }),
  /** Jev 语义审核增强配置（默认关）；失败回 {ok:false} 由界面上屏 */
  getJevReviewPrefs: (): Promise<{
    enabled: boolean; model: string; threshold: number
  } | { ok: false; error: string }> => ipcRenderer.invoke(IPC.AGENT_GET_JEV_REVIEW),
  setJevReviewPrefs: (patch: { enabled?: boolean; model?: string; threshold?: number }): Promise<{
    ok: boolean; data?: { enabled: boolean; model: string; threshold: number }; error?: string
  }> => ipcRenderer.invoke(IPC.AGENT_SET_JEV_REVIEW, patch),
  /** 隐私/离线模式（缺省开）：开启后只允许回环地址的本地模型参与对话/委派 */
  getPrivacyMode: (): Promise<{ ok: boolean; data?: { enabled: boolean }; error?: string }> =>
    ipcRenderer.invoke(IPC.AGENT_GET_PRIVACY),
  setPrivacyMode: (enabled: boolean): Promise<{ ok: boolean; data?: { enabled: boolean }; error?: string }> =>
    ipcRenderer.invoke(IPC.AGENT_SET_PRIVACY, enabled),
  /** 编辑后自动验证（缺省关）；读取失败由界面上屏 */
  getPostEditValidation: (): Promise<{ ok: boolean; data?: { enabled: boolean }; error?: string }> =>
    ipcRenderer.invoke(IPC.AGENT_GET_POST_EDIT_VALIDATION),
  setPostEditValidation: (enabled: boolean): Promise<{ ok: boolean; data?: { enabled: boolean }; error?: string }> =>
    ipcRenderer.invoke(IPC.AGENT_SET_POST_EDIT_VALIDATION, enabled),
  /** per-run 工具授权通道开关（缺省关）；读取失败由界面上屏 */
  getPerRunToolGrant: (): Promise<{ ok: boolean; data?: { enabled: boolean }; error?: string }> =>
    ipcRenderer.invoke(IPC.AGENT_GET_PER_RUN_TOOL_GRANT),
  setPerRunToolGrant: (enabled: boolean): Promise<{ ok: boolean; data?: { enabled: boolean }; error?: string }> =>
    ipcRenderer.invoke(IPC.AGENT_SET_PER_RUN_TOOL_GRANT, enabled),
  /** 已判出的"这台模型当得了管控者吗"清单（带 stale：本地镜像换了就该重探） */
  listDelegateCapabilities: (): Promise<DelegateCapabilityView[]> =>
    ipcRenderer.invoke(IPC.AGENT_LIST_DELEGATE_CAPS),
  /** §246 停止正在跑的那一发；`stopped:false` = 这一台此刻没在探（没什么可停） */
  abortDelegateProbe: (
    providerId: string,
    model: string
  ): Promise<{ stopped: boolean } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.AGENT_ABORT_DELEGATE_PROBE, { providerId, model }),
  /** 对一台模型跑一次委派探针（默认 3 发真请求，走原生 tools 路径）；失败原因在 error 里 */
  probeDelegateCapability: (providerId: string, model: string): Promise<DelegateProbeResult> =>
    ipcRenderer.invoke(IPC.AGENT_PROBE_DELEGATE_CAP, { providerId, model }),
  /** 决策③：点名允许/取消某台模型做顺序委派。前置条件在主进程判，拒绝**只回码**（152），句子由界面按语言拼 */
  setAgentDelegateEnabled: (
    providerId: string,
    model: string,
    on: boolean
  ): Promise<{ ok: boolean; error: DelegateFailure | string | null; models: string[] }> =>
    ipcRenderer.invoke(IPC.AGENT_SET_DELEGATE_ENABLED, { providerId, model, on }),
  /** P0-4b：已判出的"这台模型会不会调工具"清单（带 stale：本地镜像换了就该重测） */
  listToolCapabilities: (): Promise<ToolCapabilityView[]> =>
    ipcRenderer.invoke(IPC.AGENT_LIST_TOOL_CAPS),
  /** P0-4b：对一台模型跑一次工具调用探针（3 发真请求，计入你的额度）；失败原因在 error 里 */
  probeToolCapability: (providerId: string, model: string): Promise<ToolProbeResult> =>
    ipcRenderer.invoke(IPC.AGENT_PROBE_TOOL_CAP, { providerId, model }),
  /** P0-4b：停止正在跑的那一发工具探针；`stopped:false` = 这一台此刻没在探 */
  abortToolProbe: (
    providerId: string,
    model: string
  ): Promise<{ stopped: boolean } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.AGENT_ABORT_TOOL_PROBE, { providerId, model }),
  /** P0-4b：跳过自动检测（写 unknown/user_skipped，之后不再自动重复问；仍可在设置页手动测） */
  skipToolProbe: (providerId: string, model: string): Promise<ToolCapabilityEntry> =>
    ipcRenderer.invoke(IPC.AGENT_SKIP_TOOL_PROBE, { providerId, model }),
  /**
   * §231「还原到写入前」：一条写操作一次机会，快照用过即废。
   * 类型带失败分支（与 205 那一族同口径）——写成 `Promise<{path: string}>` 就等于让界面以为它不会失败。
   */
  restoreFileWrite: (
    snapshotId: string
  ): Promise<
    { ok: true; path: string; bytes: number; removed: boolean } | { ok: false; error: string }
  > => ipcRenderer.invoke(IPC.AGENT_RESTORE_FILE_WRITE, snapshotId),
  /**
   * P0-5 第三批：批量判「本机还有没有这几份快照」。
   * 只回存在的 id；调用方在消息列表变化时合并成一次，不按每条消息各查一次。
   */
  snapshotsExist: (snapshotIds: string[]): Promise<{ existing: string[] } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.AGENT_SNAPSHOTS_EXIST, snapshotIds),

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

  // ---------- 独立窗口 ----------
  openDetachedWindow: (moduleId: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.APP_OPEN_DETACHED, moduleId),

  /** 订阅工具审批请求（全局弹窗）；返回退订函数 */
  onToolApprovalRequest: (
    handler: (e: ToolApprovalRequestEvent) => void
  ): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: ToolApprovalRequestEvent) => handler(data)
    ipcRenderer.on(IPC.AGENT_TOOL_APPROVAL_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.AGENT_TOOL_APPROVAL_EVENT, listener)
  },
  /** 应答工具审批弹窗 */
  respondToolApproval: (
    approvalId: string,
    approved: boolean,
    alwaysAllow = false
  ): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.AGENT_TOOL_APPROVE_RESPONSE, { approvalId, approved, alwaysAllow }),

  // ---------- Channels（IM Bot 网关；Token 明文不出主进程） ----------
  getChannelConfig: (type: ChannelType): Promise<ChannelConfig> =>
    ipcRenderer.invoke(IPC.CHANNEL_GET_CONFIG, type),
  setChannelConfig: (
    type: ChannelType,
    patch: Partial<
      Pick<
        ChannelConfig,
        | 'enabled'
        | 'whitelist'
        | 'appId'
        | 'assistantId'
        | 'providerId'
        | 'model'
        | 'agentMode'
      >
    > & { primarySecret?: string; secondarySecret?: string }
  ): Promise<ChannelConfig> => ipcRenderer.invoke(IPC.CHANNEL_SET_CONFIG, type, patch),
  startChannel: (type: ChannelType): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.CHANNEL_START, type),
  stopChannel: (type: ChannelType): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.CHANNEL_STOP, type),
  /** 一次性读取所有网关状态快照（启动后初始化 UI） */
  listChannelStatus: (): Promise<Record<string, { status: string; lastError: string | null }>> =>
    ipcRenderer.invoke(IPC.CHANNEL_LIST_STATUS),
  /** 订阅网关状态变化；返回退订函数 */
  onChannelStatus: (handler: (e: ChannelStatusEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: ChannelStatusEvent) => handler(data)
    ipcRenderer.on(IPC.CHANNEL_STATUS_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.CHANNEL_STATUS_EVENT, listener)
  },

  // ---------- 沙箱（v2 批次八：沙箱基础层） ----------
  // §326：这四条的失败形状写进类型（safeHandle 把抛错／入参拒绝转成 resolve 的 `{ok:false}`，
  // 只挂 .catch 接不住；类型撒谎时 §250／§263 那几面闸门全瞎，tsc 才是那道判据）
  listSandboxFiles: (): Promise<SandboxFileMeta[] | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.SANDBOX_LIST),
  createSandboxFile: (
    name: string,
    html: string,
    opts?: { icon?: string; description?: string; isApp?: boolean }
  ): Promise<SandboxFileMeta | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
    ipcRenderer.invoke(IPC.SANDBOX_CREATE, { name, html, opts }),
  getSandboxFile: (
    id: string
  ): Promise<{ meta: SandboxFileMeta; html: string } | null | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.SANDBOX_GET, id),
  deleteSandboxFile: (id: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.SANDBOX_DELETE, id),
  updateSandboxMeta: (
    id: string,
    patch: { name?: string; icon?: string; description?: string; isApp?: boolean }
  ): Promise<
    SandboxFileMeta | null | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }
  > => ipcRenderer.invoke(IPC.SANDBOX_UPDATE_META, { id, patch }),

  // ---------- 快捷浮窗（快捷问答 / 选区助手） ----------
  hidePopup: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.POPUP_HIDE),
  openSelectionPopup: (
    text: string,
    action: import('../shared/types').SelectionAction
  ): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.POPUP_OPEN_SELECTION, { text, action }),
  getPopupPayload: (): Promise<import('../shared/types').PopupPayload | null> =>
    ipcRenderer.invoke(IPC.POPUP_GET_PAYLOAD),
  getPopupConfig: (): Promise<import('../shared/types').PopupConfig> =>
    ipcRenderer.invoke(IPC.POPUP_GET_CONFIG),
  setPopupConfig: (
    patch: Partial<import('../shared/types').PopupConfig>
  ): Promise<import('../shared/types').PopupSetConfigResult> =>
    ipcRenderer.invoke(IPC.POPUP_SET_CONFIG, patch),
  /** P1-4：浮窗内 📷 入口（窗口 / 整屏 / 区域）；结果含待发附件或可读失败码 */
  captureScreenshot: (
    target: import('../shared/types').ScreenshotTarget,
    rect?: import('../shared/types').ScreenshotRect
  ): Promise<import('../shared/types').ScreenshotCaptureResult> =>
    ipcRenderer.invoke(IPC.SCREENSHOT_CAPTURE, target, rect),
  /** 区域框选：把同一个浮窗临时铺满当前显示器，回传逻辑坐标基准 */
  beginRegionSelect: (): Promise<import('../shared/types').BeginRegionSelectResult> =>
    ipcRenderer.invoke(IPC.POPUP_BEGIN_REGION_SELECT),
  endRegionSelect: (): Promise<{ ok: true }> =>
    ipcRenderer.invoke(IPC.POPUP_END_REGION_SELECT),

  // ---------- 界面偏好 ----------
  getUiPrefs: (): Promise<{ ok: boolean; data?: UiPreferences; error?: string }> =>
    ipcRenderer.invoke(IPC.UI_GET_PREFS),
  setUiPrefs: (
    patch: Partial<UiPreferences>
  ): Promise<{ ok: boolean; data?: UiPreferences; error?: string }> =>
    ipcRenderer.invoke(IPC.UI_SET_PREFS, patch),
  /** A-3：把当前主题同步给主进程（窗口底色 + 下次启动读回）；id 白名单由主进程 IPC 校验 */
  setUiTheme: (theme: UiTheme): Promise<{ ok: boolean; data?: UiTheme; error?: string }> =>
    ipcRenderer.invoke(IPC.UI_SET_THEME, theme),
  /** A-3 回填：KV 有没有主题值（theme=null 表示没有，渲染端会写一次） */
  getUiTheme: (): Promise<{ ok: boolean; data?: { theme: UiTheme | null }; error?: string }> =>
    ipcRenderer.invoke(IPC.UI_GET_THEME),
  /** 首帧主题上报：theme-init.js 在绘制前调用，主进程据此先改窗口底色再显示（首启不闪深色） */
  reportWindowTheme: (theme: UiTheme): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.UI_REPORT_THEME, theme),

  // ---------- 回复完成系统通知 ----------
  getReplyNotifyEnabled: (): Promise<boolean> =>
    ipcRenderer.invoke(IPC.NOTIFY_REPLY_GET),
  setReplyNotifyEnabled: (enabled: boolean): Promise<boolean> =>
    ipcRenderer.invoke(IPC.NOTIFY_REPLY_SET, enabled),
  showReplyNotification: (payload: { title: string; body: string }): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.NOTIFY_REPLY_SHOW, payload),

  // ---------- 网络代理（成功返回规整 URL，''=直连；失败返回 { ok:false, error }） ----------
  getProxyUrl: (): Promise<string> =>
    ipcRenderer.invoke(IPC.NET_PROXY_GET),
  setProxyUrl: (url: string): Promise<string | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.NET_PROXY_SET, url),
  /** 只读出网清单：注册表 + 各条当前真实地址 */
  getOutboundEntries: (): Promise<
    import('../shared/types').OutboundEntryView[] | { ok: false; error: string }
  > => ipcRenderer.invoke(IPC.OUTBOUND_GET),
  /** v2 全局出网 allowlist：默认关闭；开启后仅放行名单内 hostname */
  getOutboundPolicy: (): Promise<
    import('../shared/types').OutboundSitePolicyView | { ok: false; error: string }
  > => ipcRenderer.invoke(IPC.OUTBOUND_POLICY_GET),
  setOutboundPolicy: (
    policy: import('../shared/types').OutboundSitePolicyView
  ): Promise<import('../shared/types').OutboundSitePolicyView | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.OUTBOUND_POLICY_SET, policy),

  // ---------- 侧栏模块顺序与固定 ----------
  getSidebarOrder: (): Promise<{ ok: boolean; data?: import('../shared/types').SidebarModuleId[]; error?: string }> =>
    ipcRenderer.invoke(IPC.SIDEBAR_GET_ORDER),
  setSidebarOrder: (
    order: import('../shared/types').SidebarModuleId[]
  ): Promise<{ ok: boolean; data?: import('../shared/types').SidebarModuleId[]; error?: string }> =>
    ipcRenderer.invoke(IPC.SIDEBAR_SET_ORDER, order),
  getSidebarPinned: (): Promise<{ ok: boolean; data?: import('../shared/types').SidebarModuleId[]; error?: string }> =>
    ipcRenderer.invoke(IPC.SIDEBAR_GET_PINNED),
  setSidebarPinned: (
    list: import('../shared/types').SidebarModuleId[]
  ): Promise<{ ok: boolean; data?: import('../shared/types').SidebarModuleId[]; error?: string }> =>
    ipcRenderer.invoke(IPC.SIDEBAR_SET_PINNED, list),
  onPopupPayload: (handler: (e: import('../shared/types').PopupPayload) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: import('../shared/types').PopupPayload) =>
      handler(data)
    ipcRenderer.on(IPC.POPUP_PAYLOAD_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.POPUP_PAYLOAD_EVENT, listener)
  },

  onAgentStep: (handler: (e: AgentStepEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: AgentStepEvent) => handler(data)
    ipcRenderer.on(IPC.AGENT_STEP_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.AGENT_STEP_EVENT, listener)
  },
  onAgentChunk: (
    handler: (e: AgentChunkEvent) => void
  ): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: AgentChunkEvent) => handler(data)
    ipcRenderer.on(IPC.AGENT_CHUNK_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.AGENT_CHUNK_EVENT, listener)
  },
  onAgentDone: (handler: (e: AgentDoneEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: AgentDoneEvent) => handler(data)
    ipcRenderer.on(IPC.AGENT_DONE_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.AGENT_DONE_EVENT, listener)
  },
  onAgentSuggestions: (handler: (e: AgentSuggestionsEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: AgentSuggestionsEvent) => handler(data)
    ipcRenderer.on(IPC.AGENT_SUGGESTIONS_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.AGENT_SUGGESTIONS_EVENT, listener)
  },
  onAgentError: (handler: (e: AgentErrorEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: AgentErrorEvent) => handler(data)
    ipcRenderer.on(IPC.AGENT_ERROR_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.AGENT_ERROR_EVENT, listener)
  },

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

  // ---------- 备份 ----------
  createLocalBackup: (): Promise<{ path: string; size: number; encrypted: boolean } | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
    ipcRenderer.invoke(IPC.BACKUP_LOCAL),
  createEncryptedLocalBackup: (): Promise<
    { ok: true; path: string; size: number; encrypted: boolean; saltB64: string }
    | { ok: false; error: string }
  > =>
    ipcRenderer.invoke(IPC.BACKUP_LOCAL_ENCRYPTED),
  listLocalBackups: (): Promise<
    import('../shared/types').LocalBackupEntry[] | { ok: false; error: string }
  > => ipcRenderer.invoke(IPC.BACKUP_LOCAL_LIST),
  restoreLocalBackup: (
    payload?: { restoreToken?: string; backupPassword?: string }
  ): Promise<import('../shared/types').BackupRestoreResult> =>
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
    import('../shared/types').IncrementalBackupResult & { ok?: boolean; error?: string }
  > => ipcRenderer.invoke(IPC.BACKUP_WEBDAV_UPLOAD_INCREMENTAL),
  listWebDAVBackups: (): Promise<WebDAVBackupFile[] | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.BACKUP_WEBDAV_LIST),
  restoreWebDAVBackup: (
    filename: string,
    backupPassword?: string
  ): Promise<import('../shared/types').BackupRestoreResult> =>
    ipcRenderer.invoke(IPC.BACKUP_WEBDAV_RESTORE, filename, backupPassword),
  mergeScanWebDAVBackup: (
    filename: string,
    backupPassword?: string
  ): Promise<import('../shared/types').MergeConflictReport> =>
    ipcRenderer.invoke(IPC.BACKUP_WEBDAV_MERGE_SCAN, filename, backupPassword),
  mergeExecuteWebDAVBackup: (
    filename: string,
    strategy: import('../shared/types').MergeStrategy,
    backupPassword?: string
  ): Promise<import('../shared/types').MergeExecuteResult> =>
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
  onUsageBudgetWarning: (handler: (e: import('../shared/types').BudgetWarnBroadcastEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: import('../shared/types').BudgetWarnBroadcastEvent) => handler(data)
    ipcRenderer.on(IPC.USAGE_BUDGET_WARNING_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.USAGE_BUDGET_WARNING_EVENT, listener)
  },
  /** Agent 循环因金额预算触顶而收尾停止（与 80% 软预警独立；每轮最多一次） */
  onUsageBudgetStop: (handler: (e: import('../shared/types').BudgetStopBroadcastEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: import('../shared/types').BudgetStopBroadcastEvent) => handler(data)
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
  /** 取消待发提醒；返回 ok=false 表示已触发/不存在 */
  cancelReminder: (id: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.REMINDER_CANCEL, id),
  /** 重新安排历史提醒（missed/cancelled/fired 行回 pending，可选改循环规则） */
  rescheduleReminder: (
    payload: import('../shared/types').ReminderReschedulePayload
  ): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke(IPC.REMINDER_RESCHEDULE, payload),
  /** 编辑 pending 提醒（改时间/文本/循环规则；repeatRule=null 清除变一次性） */
  updateReminder: (
    payload: import('../shared/types').ReminderUpdatePayload
  ): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke(IPC.REMINDER_UPDATE, payload),
  /** 一键重新安排 missed 循环提醒（按原 rule 重算下次触发回 pending） */
  rescheduleNextReminder: (
    id: string
  ): Promise<{ ok: boolean; fireAt?: number; error?: string }> =>
    ipcRenderer.invoke(IPC.REMINDER_RESCHEDULE_NEXT, id),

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

  // ---------- 聊天附件 ----------
  parseAttachmentDocument: (
    name: string,
    base64: string
  ): Promise<AttachmentDocumentParseResult | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
    ipcRenderer.invoke(IPC.ATTACHMENT_PARSE_DOC, name, base64),

  // ---------- 文件模块 ----------
  listFiles: (relDir: string): Promise<FileEntry[]> =>
    ipcRenderer.invoke(IPC.FILE_LIST, relDir),
  readFile: (relPath: string): Promise<FileReadResult> =>
    ipcRenderer.invoke(IPC.FILE_READ, relPath),
  uploadFile: (relDir: string, name: string, base64: string): Promise<FileOpResult> =>
    ipcRenderer.invoke(IPC.FILE_UPLOAD, relDir, name, base64),
  mkdir: (relDir: string, name: string): Promise<FileOpResult> =>
    ipcRenderer.invoke(IPC.FILE_MKDIR, relDir, name),
  deleteFile: (relPath: string): Promise<FileOpResult> =>
    ipcRenderer.invoke(IPC.FILE_DELETE, relPath),
  saveFileAs: (relPath: string): Promise<FileOpResult> =>
    ipcRenderer.invoke(IPC.FILE_SAVE_AS, relPath),
  openFileLocation: (relPath: string): Promise<FileOpResult> =>
    ipcRenderer.invoke(IPC.FILE_OPEN_LOCATION, relPath),
  openFileExternal: (relPath: string): Promise<FileOpResult> =>
    ipcRenderer.invoke(IPC.FILE_OPEN_EXTERNAL, relPath),

  // ---------- 成品文件（v67）：另存/打开/定位复用上面的文件模块通道 ----------
  listArtifacts: (conversationId?: string | null): Promise<ArtifactMeta[]> =>
    ipcRenderer.invoke(IPC.ARTIFACT_LIST, conversationId ?? null),
  previewArtifact: (id: string): Promise<ArtifactPreview | null> =>
    ipcRenderer.invoke(IPC.ARTIFACT_PREVIEW, id),
  deleteArtifact: (id: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.ARTIFACT_DELETE, id),
  // 导出 PDF：读全文单独一条（file:read 只给 256KB，会静默截断）；导出的 PDF 不入库
  readArtifactText: (id: string): Promise<ArtifactTextResult> =>
    ipcRenderer.invoke(IPC.ARTIFACT_READ_TEXT, id),
  exportArtifactPdf: (id: string, html: string): Promise<ArtifactPdfExportResult> =>
    ipcRenderer.invoke(IPC.ARTIFACT_EXPORT_PDF, id, html),

  // ---------- 多文件项目（v70）：目录形态产物 ----------
  previewProject: (id: string): Promise<ProjectPreview | null> =>
    ipcRenderer.invoke(IPC.PROJECT_PREVIEW, id),
  deleteProject: (id: string): Promise<{ ok: boolean; code?: string; path?: string; message?: string }> =>
    ipcRenderer.invoke(IPC.PROJECT_DELETE, id),
  exportProjectZip: (
    id: string
  ): Promise<{ ok: boolean; fileName?: string; relPath?: string; bytes?: number; code?: string; path?: string; message?: string }> =>
    ipcRenderer.invoke(IPC.PROJECT_EXPORT_ZIP, id),
  // 工作目录项目：只认绝对路径；主进程会重新校验落在 Agent 工作目录内
  openProjectDir: (absPath: string): Promise<ProjectOpenDirResult> =>
    ipcRenderer.invoke(IPC.PROJECT_OPEN_DIR, absPath),
  exportProjectZipAbs: (absPath: string): Promise<ProjectZipAbsResult> =>
    ipcRenderer.invoke(IPC.PROJECT_EXPORT_ZIP_ABS, absPath),

  // ---------- Ollama 便携运行时 ----------
  getOllamaStatus: (): Promise<OllamaRuntimeStatus> =>
    ipcRenderer.invoke(IPC.OLLAMA_GET_STATUS),
  installOllama: (): Promise<OllamaRuntimeStatus> =>
    ipcRenderer.invoke(IPC.OLLAMA_INSTALL),
  startOllama: (): Promise<{ ok: boolean; status?: OllamaRuntimeStatus; error?: string }> =>
    ipcRenderer.invoke(IPC.OLLAMA_START),
  stopOllama: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.OLLAMA_STOP),
  listOllamaModels: (): Promise<string[]> =>
    ipcRenderer.invoke(IPC.OLLAMA_LIST_MODELS),
  pullOllamaModel: (model: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.OLLAMA_PULL, model),
  abortOllamaPull: (): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.OLLAMA_PULL_ABORT),
  onOllamaInstallEvent: (handler: (e: OllamaInstallEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: OllamaInstallEvent) => handler(data)
    ipcRenderer.on(IPC.OLLAMA_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.OLLAMA_EVENT, listener)
  },
  // U-12③：数据目录迁移进度（迁移进度窗消费；主窗口订阅无害）
  onMigrationProgress: (handler: (e: DataMigrationProgress) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: DataMigrationProgress) => handler(data)
    ipcRenderer.on(IPC.MIGRATION_PROGRESS, listener)
    return () => ipcRenderer.removeListener(IPC.MIGRATION_PROGRESS, listener)
  },
  onOllamaPullEvent: (handler: (e: OllamaPullEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: OllamaPullEvent) => handler(data)
    ipcRenderer.on(IPC.OLLAMA_PULL_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.OLLAMA_PULL_EVENT, listener)
  },
  getOllamaMirror: (): Promise<{ ok: boolean; mirror?: string }> =>
    ipcRenderer.invoke(IPC.OLLAMA_MIRROR_GET),
  setOllamaMirror: (prefix: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.OLLAMA_MIRROR_SET, prefix),
  /** Ollama keep_alive：模型驻留时长（prefix cache 命中前提）；空串＝用默认 5 分钟 */
  getOllamaKeepAlive: (): Promise<{ ok: boolean; keepAlive?: string; error?: string }> =>
    ipcRenderer.invoke(IPC.OLLAMA_KEEPALIVE_GET),
  setOllamaKeepAlive: (value: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.OLLAMA_KEEPALIVE_SET, value),
  /** Ollama Jev 决策模型（/v1/systemone，Ollama ≥0.35；模型需先 pull） */
  runOllamaSystemOne: (req: SystemOneRequest): Promise<{ ok: boolean; data?: SystemOneResponse; error?: string }> =>
    ipcRenderer.invoke(IPC.OLLAMA_SYSTEMONE, req),
  /** 从本地基础模型派生一个带大 num_ctx 的版本（native /api/create） */
  createOllamaContextModel: (req: { from: string; model: string; numCtx: number }): Promise<{
    ok: boolean; error?: string; providerId?: string; model?: string; numCtx?: number;
    windows?: Record<string, number>; windowRejected?: string | null
  }> => ipcRenderer.invoke(IPC.OLLAMA_CREATE_CONTEXT_MODEL, req)
}

contextBridge.exposeInMainWorld('pocketai', api)

export type PocketAPI = typeof api
