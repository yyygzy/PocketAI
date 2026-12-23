// 共享类型定义（主进程 / preload / 渲染进程共用）
import type {
  ModelOnlineHintCode,
  ModelPickTagCode,
  ModelReasonCode,
  ModelSummaryCode,
  ModelTierCode,
  ModelWarnCode
} from './model-rec-codes'
import type { ExternalDroppedMessages, ExternalWarning } from './conversation-import-external'
import type { ToolPolicyReasonCode } from './tool-policy-reasons'
import type { RouteReasonCode, RouteEstimatedCost } from './model-route-codes'
import type { ScaffoldingTier } from './scaffolding-tier'
import type { RunbookRef } from './runbook'

// ---------- 硬件信息 ----------
export interface CpuInfo {
  model: string
  cores: number
}

export interface MemoryInfo {
  total: number // bytes
  free: number // bytes
}

export interface GpuInfo {
  name: string
  memory?: number // bytes
  /**
   * 实占显存（bytes）。只有 NVIDIA 且 nvidia-smi 在场时取得到；其他平台/无驱动为 undefined。
   * Mac 的统一内存不是显存，故意留空而不填估算值（V4-Iter-140）。
   */
  usedMemory?: number
  driver?: string // 驱动版本
  cuda: boolean
  mps: boolean
}

export interface DiskInfo {
  type: 'ssd' | 'hdd' | 'usb' | 'unknown'
  removable: boolean
  drive: string | null // 盘符，如 'C:'
  volumeLabel: string | null
  filesystem: string | null
  totalSpace: number | null // bytes
  freeSpace: number | null // bytes
  mediumType: string | null // 'SSD' | 'HDD'
  busType: string | null // 'NVMe' | 'SATA' | 'USB' | ...
}

export interface OsInfo {
  platform: string
  release: string
  arch: string
  hostname?: string
}

export interface HardwareInfo {
  cpu: CpuInfo
  memory: MemoryInfo
  gpus: GpuInfo[]
  disk: DiskInfo
  os: OsInfo
}

/**
 * 硬件探测完成度：`false` 的字段是「这次没采到」（命令失败/超时），**不是**「没有」。
 * 界面必须把 false 画成「没测到/探测中」——把空的 gpus 当「没有独显」会给出错的模型建议。
 */
export interface HardwareProbeState {
  gpus: boolean
  disk: boolean
}

export interface AppPaths {
  appRoot: string
  dataDir: string
  dbPath: string
  configPath: string
  attachmentsDir: string
  extensionsDir: string
}

/** 数据目录的生效来源（设置页要如实告诉用户"这一条规则定的"） */
export type DataDirSource = 'env' | 'marker' | 'ui' | 'appRoot' | 'dev' | 'portable' | 'installed'

/** 设置页「共享数据目录」面板的数据快照 */
export interface DataRootInfo {
  /** 当前实际生效的数据目录 */
  dataDir: string
  source: DataDirSource
  /** 当前运行形态是否支持手动选择（仅打包安装版，且未被 env/标记抢占） */
  selectable: boolean
  /** 设置页写入的指针目录（未设置＝null） */
  pointer: string | null
  /** 安装版本机默认数据目录（appData/Moxia/data） */
  defaultDir: string | null
}

/** 选择共享数据目录的结果（重启生效） */
export interface DataRootPickResult {
  canceled: boolean
  ok?: boolean
  error?: string
  /** 选中的是网络盘（UNC）路径：允许但提示不建议 */
  network?: boolean
  dataDir?: string
}

// ---------- Provider ----------
export type ProviderType = 'openai-compatible' | 'ollama' | 'gemini' | 'anthropic'

export interface ProviderRecord {
  id: string
  type: ProviderType
  name: string
  baseUrl: string
  apiKeys: string[] // 多 Key 轮询（Phase 1 明文，Phase 4 字段级加密）
  models: string[] // 已缓存的模型 ID
  /**
   * 已启用模型白名单（按服务商维度）：
   *  - null / undefined：未配置，全部 models 视为启用（老库升级零感知）
   *  - []：用户明确全部停用
   *  - string[]：只启用这些（读取时与 models 求交集）
   */
  enabledModels?: string[] | null
  enabled: boolean
  createdAt: number
}

export interface ModelOption {
  id: string
  name: string
}

// ---------- 会话 / 消息 ----------
export type MessageRole = 'system' | 'user' | 'assistant' | 'tool'
export type MessageStatus = 'streaming' | 'done' | 'error' | 'aborted'

export interface AssistantRecord {
  id: string
  name: string
  description: string
  avatar: string
  systemPrompt: string
  defaultProviderId: string | null
  defaultModel: string | null
  defaultParams: Record<string, unknown> | null
  toolPermissions: string[]
  skillIds: string[]
  knowledgeBaseIds: string[]
  welcomeMessage: string
  isBuiltin: boolean
  isPinned: boolean
  createdAt: number
  /**
   * U-04④：助手级 per-run 工具授权（逐轮 grant）三态。
   * null/undefined = 跟随全局开关 `agent.perRunToolGrant`（缺省，行为不变）；
   * false = 本助手显式禁用（即使全局开着）；true = 显式允许（全局关时仍关——总闸在全局）。
   * 只收窄不放大，与工具授权/注解同一口径。
   */
  perRunToolGrant?: boolean | null
  /** 仅内置助手在列表返回时填充：是否已被「启用」进我的助手列表 */
  enabled?: boolean
}

/** ASSISTANT_LIST 的取数口径：all=全量（默认，行为不变）；mine=自建＋已启用的内置；market=仅内置 */
export type AssistantListScope = 'all' | 'mine' | 'market'

/** 复制助手的返回：附带被丢弃的失效技能/知识库引用数（仅 duplicate 通道返回） */
export type DuplicatedAssistant = AssistantRecord & {
  droppedSkills: number
  droppedKb: number
}

// ---------- 技能（可复用提示词片段） ----------
export interface SkillRecord {
  id: string
  name: string
  description: string
  icon: string // emoji
  content: string // 注入 SystemPrompt 的提示词片段
  /** 作者写的自由文本分类；'' = 未写（老库/老导出文件读出来也是空串） */
  category: string
  /** 作者写的自由文本标签；[] = 未写（老库/老导出文件读出来也是空数组） */
  tags: string[]
  /** §236：true=正文常驻 system prompt（老行为）；false=只留名字与用途，正文靠 load_skill 按需取 */
  resident: boolean
  enabled: boolean
  isBuiltin: boolean
  createdAt: number
  /** 技能升级阶段 1：作者声明版本（老记录/旧导出为 ''） */
  version?: string
  /** 作者名（老记录为 ''） */
  author?: string
  /** 许可证（老记录为 ''） */
  license?: string
  /** 来源 URL：同来源再次导入视为更新而非新建（手工技能为 ''） */
  sourceUrl?: string
  /** 来源 commit / 版本标识（可空） */
  sourceCommit?: string
  /** 正文+元数据 sha256（复用 skill-package 校验和口径） */
  contentHash?: string
  /** 最近一次导入时刻（老记录为 0） */
  installedAt?: number
}

/** 技能版本历史（回滚用）：一条 = 一次导入/保存前的快照 */
export interface SkillVersionRecord {
  id: string
  skillId: string
  name: string
  description: string
  icon: string
  content: string
  category: string
  tags: string[]
  version: string
  author: string
  license: string
  sourceUrl: string
  sourceCommit: string
  contentHash: string
  importedAt: number
}

// ---------- 用户记忆（长期记忆条目） ----------
/** 记忆写入者：user=设置页手写；agent=Agent 经 memory_save 写入；legacy=v65 之前无法回溯的历史行 */
export type UserMemorySource = 'user' | 'agent' | 'legacy'

export interface UserMemoryRecord {
  id: string
  content: string
  source: UserMemorySource
  /** Agent 写入时所在的会话；用户手写或历史行为 null */
  conversationId: string | null
  /** 软删除时间（毫秒）；null=未删除。物理删除只留给明确的清理动作 */
  deletedAt: number | null
  createdAt: number
  updatedAt: number
}

/** CONVERSATION_SET_ASSISTANT 入参（改归属助手；null=自由会话。分组按助手过滤，移动会清组） */
export interface ConversationSetAssistantPayload {
  id: string
  assistantId: string | null
}

export interface ConversationRecord {
  id: string
  assistantId: string | null
  title: string
  modelLabel: string | null // 本轮实际使用的模型，形如 "providerId:model"（多目标用 " | " 分隔）
  /** v93：用户在顶部手选的目标；与可能被策略路由改写的 modelLabel 分开，缺省 null 表示老会话回退 */
  selectedModelLabel?: string | null
  /**
   * D7：`conversations.status` 是**历史列，已停写**。v60 起运行态的唯一事实源是
   * runtime-registry + `conversation_runs`，侧栏与对话页一律读 `ChatRuntimeStateEvent`（B-2）。
   * 这里保留字段只为读老数据时兼容透传（列表/详情/导出），**任何判断都不得读它**。
   */
  status: string
  createdAt: number
  updatedAt: number
  /** 置顶（列表排序权重，组内仍按更新时间） */
  pinned: boolean
  /** 已归档（主列表隐藏，归档区可找回） */
  archived: boolean
  /** 归档时间戳；未归档为 null */
  archivedAt?: number | null
  /** 标题仍是系统占位（首轮消息可自动命名）；手动改名/自动命名完成后为 false */
  titleDefault: boolean
  /** 列表预览：最新一条消息内容截断（仅 list 查询带出，80 字符内；无消息为 null） */
  lastMessagePreview?: string | null
  /** 列表预览：该会话有未发送草稿（仅 list 查询带出） */
  hasDraft?: boolean
  /** 所属分组文件夹 id；null=未分组（顶层平铺） */
  groupId?: string | null
  /** v38：会话备注；null=无备注 */
  note?: string | null
  /** v39：会话级系统提示词覆盖；null=使用助手默认 */
  systemPromptOverride?: string | null
  /**
   * v48：子代理会话的父会话 id（决策②：子代理用独立会话）。
   * null = 用户自己的会话；非 null 时这条会话是某次委派开出来的。
   */
  parentConversationId?: string | null
  /** v48：这条会话承担的角色（归会话不归 trace——独立会话意味着一会话一角色）；null=无角色 */
  roleKey?: string | null
  /**
   * v57：本会话的 Agent 模式开关（P0-4b-1）。
   * 落库记忆：重启与切会话都按各自会话行恢复。缺省/false＝关闭——包括迁移前的老会话
   * （列是 `NOT NULL DEFAULT 0`，不用 NULL 表达"没设置"）。
   */
  agentMode?: boolean
  /**
   * v101：手动压缩上下文的摘要正文；null/缺省=未压缩。
   * 早于 contextSummaryCoveredIds 的消息不再发给模型，改由这段摘要代表。
   */
  contextSummary?: string | null
  /** v101：被摘要覆盖的消息 id 列表；null/缺省=未压缩 */
  contextSummaryCoveredIds?: string[] | null
  /** v101：最近一次手动压缩时间；null/缺省=未压缩 */
  contextSummaryUpdatedAt?: number | null
}

/** 会话分组文件夹（按助手维度归集） */
export interface ConversationGroupRecord {
  id: string
  assistantId: string | null
  name: string
  createdAt: number
}

/** 窗口行为设置：开机自启（仅打包版生效）/ 关窗最小化到托盘 */
export interface WindowBehaviorSettings {
  launchAtLogin: boolean
  closeToTray: boolean
  /** setLoginItemSettings 是否实际被调用（dev 环境为 false） */
  launchAtLoginApplied: boolean
}

/** 单会话置顶消息上限：顶部横幅常驻消息区，条数必须封顶（主进程校验 + 渲染层前置提示共用） */
export const MAX_PINNED_MESSAGES_PER_CONVERSATION = 20

export interface MessageRecord {
  id: string
  conversationId: string
  role: MessageRole
  content: string
  provider: string | null
  model: string | null
  status: MessageStatus
  parentId: string | null
  createdAt: number
  toolCalls?: string | null
  attachments?: ChatAttachment[]
  /** 同一次生成请求的批次 ID（=requestId）；同 parent 下多个 batch 即多条分支；旧数据为 null */
  batchId?: string | null
  /** 知识库引用来源（RAG 检索命中的 chunk 元信息） */
  sources?: MessageSource[] | null
  /**
   * 本轮知识库检索事实（异步落库时与 sources 同一 envelope 存进 sources 列，不新增列）。
   * 旧消息没有该字段＝没有记录过，界面上不做任何推断。
   */
  retrieval?: MessageRetrieval | null
  /** token 用量（provider 返回，assistant 消息记录；旧数据为 null） */
  usage?: UsageStats | null
  /** 上下文管理 P2：本轮上下文快照（assistant 消息记录；旧数据为 null） */
  contextSnapshot?: ContextSnapshot | null
  /** 引用回复：本条消息引用的同会话另一条消息 id（user 消息记录；未引用为 null） */
  replyToId?: string | null
  /** 收藏星标：用户标记的重要消息（旧数据为 false） */
  starred?: boolean
  /** 会话内置顶：顶部横幅展示（旧数据为 false） */
  pinned?: boolean
}

/** 收藏列表项（精简结构，侧边栏收藏视图预览用；按 createdAt 倒序） */
export interface StarredMessageItem {
  id: string
  conversationId: string
  /** 所属会话标题；会话已删除时为空串 */
  conversationTitle: string
  role: MessageRole
  content: string
  createdAt: number
}

/** 单次生成的 token 用量（provider 流式末尾返回的 usage） */
export interface UsageStats {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** 命中缓存的输入 token 数（Anthropic cache_read / OpenAI cached_tokens） */
  cachedTokens?: number
}

/**
 * 上下文管理 P2：本轮发给模型的上下文构成（估算 token，按类别拆分）。
 * 口径与实际组装同一把尺子（estimateTokens / estimateAdapterMessageTokens），
 * 合计 = 各类别之和，用于界面解释「这一轮到底带了什么、为什么这么多」。
 */
export interface ContextComposition {
  /** 主系统提示词 + 日期/技能/记忆/能力提示等附加 system（不含摘要与知识库） */
  system: number
  /** 本轮下发的工具 schema */
  tools: number
  /** 历史消息正文（不含工具结果与附件正文） */
  history: number
  /** 手动压缩摘要 + 自动历史摘要 */
  summary: number
  /** 知识库注入 */
  knowledge: number
  /** 历史与本轮消息携带的附件（文本正文 + 图片） */
  attachments: number
  /** 工具结果消息（含文本协议下的工具结果） */
  toolResults: number
  /** 以上七项之和 */
  total: number
}

/** 本轮缓存命中观测：hit=null 表示服务端没有回报缓存字段（不是未命中） */
export interface ContextCacheObservation {
  hit: boolean | null
  cachedTokens: number
  promptTokens: number
}

/** 本轮是否发生裁剪/清理及其明细 */
export interface ContextTrimObservation {
  trimmed: boolean
  /** 历史窗口切掉的早期消息条数 */
  windowDroppedMessages: number
  /** 图片硬裁剪（数量/尺寸超限）降级为文本占位的张数 */
  droppedImages: number
  /** 运行中水位治理清理的旧工具结果条数 */
  clearedToolResults: number
  /** 运行中水位治理裁掉的旧轮次数 */
  trimmedTurns: number
  /** 运行中水位治理压缩的附加 system 条数 */
  compressedSystems: number
  /** 是否触发过上下文超长紧急恢复 */
  overflowRecovered: boolean
}

/** 单轮上下文快照（随 assistant 消息落库，供界面展示本轮上下文构成/缓存/裁剪） */
export interface ContextSnapshot {
  composition: ContextComposition
  cache: ContextCacheObservation
  trim: ContextTrimObservation
  /** 窗口口径：declared=按模型窗口规划；default=未声明窗口的旧口径 */
  windowSource: 'declared' | 'default'
  windowTokens: number | null
  budgetTokens: number | null
}

/** 旁路 LLM 调用的计费类别（规划 / 上下文摘要 / 降级收尾；均计入总用量） */
export type UsageSideCallKind = 'planning' | 'summary' | 'degrade'

/** 用量明细的调用类别：主对话一步，或三类旁路调用 */
export type UsageCallKind = 'chat' | UsageSideCallKind

/** 单个旁路类别的汇总量（已并入 UsageSummary.totals） */
export interface UsageSideCallItem {
  kind: UsageSideCallKind
  requests: number
  totalTokens: number
  cost: number
}

/** 用量聚合汇总（按时间范围过滤） */
export interface UsageSummary {
  days: number
  totals: {
    requests: number
    promptTokens: number
    completionTokens: number
    totalTokens: number
    cachedTokens: number
    /** 按本地配置单价估算的总费用（币种见 UsagePricing.currency；未配单价的模型计 0） */
    cost: number
  }
  daily: { date: string; totalTokens: number; cost: number }[]
  byProvider: { provider: string; requests: number; totalTokens: number; cost: number }[]
  byModel: { provider: string; model: string; requests: number; totalTokens: number; cost: number }[]
  /** 三类旁路调用的分项汇总（其数值已包含在 totals/daily/byProvider/byModel 中） */
  sideCalls: UsageSideCallItem[]
}

/** 单个模型的单价（每 100 万 token，币种由 UsagePricing.currency 统一表示） */
export interface ModelPrice {
  /** 未命中缓存的输入 token 单价 */
  input: number
  /** 输出 token 单价 */
  output: number
  /** 命中缓存的输入 token 单价；省略时按输入价计 */
  cache?: number
}

/** 用量计价配置（本地 KV，不上传） */
export interface UsagePricing {
  currency: 'CNY' | 'USD'
  /** key = `${providerId}::${model}` */
  prices: Record<string, ModelPrice>
}

/** 会话维度用量排行项（UsagePanel 会话排行区块） */
export interface UsageConversationItem {
  conversationId: string
  /** 会话已删除/无记录时的标题兜底占位 */
  title: string
  requests: number
  totalTokens: number
  cost: number
  /** 该会话最近一次计费生成时间 */
  lastUsedAt: number
}

/**
 * 助手维度排行里「无法归属到助手」的聚合行哨兵 ID（自由会话/助手已删/旁路无归属）。
 * 以前用的是文案「(未知助手)」——同一字符串既是 ID 判据又是显示文案，渲染端按中文比对；
 * 现在判定走这个稳定常量，显示由 i18n 的 usage.unknownAssistant 承担。
 */
export const USAGE_UNKNOWN_ASSISTANT_ID = '__unknown_assistant__'

/** 助手维度用量排行项（UsagePanel 助手排行区块） */
export interface UsageAssistantItem {
  assistantId: string
  /** 助手已删除/无记录时的名称兜底占位（哨兵行为 USAGE_UNKNOWN_ASSISTANT_ID，显示层再走 i18n） */
  name: string
  requests: number
  totalTokens: number
  cost: number
  /** 该助手最近一次计费生成时间 */
  lastUsedAt: number
}

/** 历史出现过的模型（单价编辑器清单项，覆盖全部时间） */
export interface UsageModelItem {
  provider: string
  model: string
  lastUsedAt: number
}

/** 用量行级明细项（CSV 导出，每轮 assistant 生成一行；按 createdAt 倒序） */
export interface UsageDetailItem {
  createdAt: number
  /** 调用类别：chat=主对话一步；planning/summary/degrade=旁路调用 */
  kind: UsageCallKind
  /** 消息 id（chat 行用于跳回会话内该条消息）；旁路行为 usage_events 行 id，不参与跳转 */
  messageId: string
  conversationId: string
  /** JOIN 不到会话标题时的兜底占位 */
  conversationTitle: string
  /** 自由会话（无助手）或助手已删除时为 null */
  assistantId: string | null
  assistantName: string | null
  provider: string
  model: string
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  totalTokens: number
  /**
   * 该轮估算费用。
   * `null`＝这条 provider/model 没配单价（**算不出**，不是 0）；CSV 导出留空，界面显示「—」。
   * 数值（含 0）＝确实按单价算出的结果。
   */
  cost: number | null
}

/** 行级明细查询结果（超出 limit 时 truncated=true） */
export interface UsageDetailResult {
  items: UsageDetailItem[]
  truncated: boolean
}

/** 用量预算状态：daily/monthly 为预算上限（null=不限制），todayCost/monthCost 为已花估算费用 */
export interface UsageBudgetStatus {
  daily: number | null
  monthly: number | null
  todayCost: number
  monthCost: number
  /** 达到上限是否自动停发（硬阻断开关） */
  hardBlock: boolean
  /** 达到上限 80% 是否 toast 软预警（默认开） */
  warn: boolean
  /** 路线④阶段4：预算压力时是否自动分流到本地 Ollama（缺省开） */
  routeDivertEnabled?: boolean
  /** 路线④阶段4：预警分流阈值百分比（1–99，缺省 80） */
  routeDivertThreshold?: number
  /** 路线④阶段4补充：云端不可达时是否自动回落本地（缺省开） */
  routeOfflineFallbackEnabled?: boolean
  /** 路线④深化：隐私敏感内容是否自动分流本地（缺省关） */
  routePrivacyLocalEnabled?: boolean
}

/** 预算 80% 软预警事件（同一周期只发一次；纯阈值判定结果，不含展示口径） */
export interface BudgetWarnEvent {
  scope: 'daily' | 'monthly'
  /** 当前周期已花估算费用 */
  cost: number
  /** 预算上限 */
  limit: number
  /** cost/limit（0~1+，保留 4 位） */
  ratio: number
}

/**
 * 软预警的**广播**载荷（USAGE_BUDGET_WARNING_EVENT）：在阈值事件上补上这组金额所用的币种。
 * 符号必须跟着它走——渲染端文案里再写死 ¥，用户在设置里换成 USD 后就会读到「$金额」配「¥」的错配。
 */
export interface BudgetWarnBroadcastEvent extends BudgetWarnEvent {
  currency: UsagePricing['currency']
}

/**
 * 金额预算触顶后 Agent 循环收尾的广播载荷（USAGE_BUDGET_STOP_EVENT）。
 * 只在"本轮不再发起新的 LLM 调用、写固定收尾文案"时发一次；与 80% 软预警是两条独立的广播。
 */
export interface BudgetStopBroadcastEvent {
  scope: 'daily' | 'monthly'
  cost: number
  limit: number
  currency: UsagePricing['currency']
}

/** KB 数据健康：缺向量/维度不匹配文档（需重建索引） */
export interface KbBrokenDoc {
  id: string
  kbId: string
  kbName: string
  title: string
  /**
   * missing-vec = 有 embedding 无向量索引（vec 库丢了）；dim-mismatch = 向量维度与知识库配置不一致（换模型未重建）；
   * truncated-embedding = 分块超出 embedding 模型 token 上限，尾部已被静默截断（旧分块参数，需重建）
   */
  reason: 'missing-vec' | 'dim-mismatch' | 'truncated-embedding'
}

/** KB 数据健康：重复文档组（同库同内容 hash） */
export interface KbDuplicateGroup {
  kbId: string
  kbName: string
  hash: string
  /** 同组文档，创建时间升序（最早在前，去重保留它） */
  docs: { id: string; title: string; createdAt: number }[]
}

/** 知识库 provider 引用角色（与 kb-health.ts 的 refs 清单同源） */
export type KbProviderRole = 'embedding' | 'rerank' | 'hyde' | 'multiquery' | 'ocr'

/** KB 数据健康：知识库配置的 provider 引用失效 */
export interface KbProviderIssue {
  kbId: string
  kbName: string
  /** 引用角色 */
  role: KbProviderRole
  /** missing = provider 已删除；disabled = 已禁用；model-missing = 模型不在该 provider 模型列表 */
  issue: 'missing' | 'disabled' | 'model-missing'
}

/** KB 数据健康：完整性探测结果（只读探测 + 可修复项，见 src/main/knowledge/kb-health.ts） */
export interface KbIntegrityReport {
  /** 孤儿向量：kb_vec_map 中 chunk 已不存在的残留行（删文档历史泄漏） */
  orphanVectors: number
  /** 孤儿 chunk：kb_chunks 中所属文档已不存在的残留行 */
  orphanChunks: number
  /** 缺向量/维度不匹配文档（一键重建索引可修） */
  brokenDocs: KbBrokenDoc[]
  /** 重复文档组（保留最早删其余） */
  duplicates: KbDuplicateGroup[]
  /** provider 引用失效清单（不阻断检索，阻断入库/重索引与对应增强能力） */
  providerIssues: KbProviderIssue[]
}

/** 数据健康度报告（Settings「数据健康」面板）：数据体量 / 知识库索引状态 / 备份与维护任务 */
export interface DataHealthReport {
  /**
   * 体量明细（字节）。`userDataBytes` 是**面板上那颗「合计」**：不含浏览器档案树。
   *
   * 为什么要把 `userdata/` + `session/` 摘出去：那是 Electron 自己的 Chromium 档案树
   * （Cache/Code Cache/GPUCache/blob_storage…），本机实测 21,103 个文件 / 801 MB，
   * 而真正的用户数据资产只有几 MB——它们既让"合计"读起来不像"我的数据有多大"，
   * 也是这份报告 cold 2,334ms / warm 592ms 的全部来源（递归 stat 那两棵树 569ms）。
   * 单列一格如实显示，但**不进合计**；面板按「刷新」才会重算那一格（台账 V4-Iter-177）。
   */
  sizes: {
    userDataBytes: number
    dbBytes: number
    attachmentsBytes: number
    extensionsBytes: number
    logsBytes: number
    /** 工具输出卸载文件（`agent-tool-outputs/`）：字节 + 正式 `.txt` 条数（`.part` 只算字节） */
    coldOffloadBytes: number
    coldOffloadFiles: number
    /** 写入快照（`agent-file-snapshots/`）：字节 + 正式 `.json` 份数 */
    coldSnapshotBytes: number
    coldSnapshotFiles: number
    otherBytes: number
    browserCacheBytes: number
    browserCacheFiles: number
  }
  /** 审批审计账本（`approval_events`）：行数 + 本次进程内写失败次数 */
  approvals: { rows: number; writeFailures: number }
  /** 工具目录模式词表闭环（`agent_group_load_stats`）：各组 tools_load 自取次数与其中关键词未命中次数；目录模式没跑过则空 */
  toolLoadStats: { groupId: string; selfLoads: number; selfMisses: number }[]
  /** 知识库文档索引状态 + 失败文档清单（最多 10 条，创建时间倒序） */
  kb: {
    total: number
    errorDocs: { id: string; kbName: string; title: string; error: string | null; createdAt: number }[]
    /** 完整性探测（KB 数据健康，见 src/main/knowledge/kb-health.ts） */
    integrity: KbIntegrityReport
    /** 向量索引真实规模（在主库里，不是独立文件）；dims >1 表示混用过不同 embedding 模型 */
    vectorIndex: { count: number; dims: number[] }
  }
  /** WebDAV 云备份状态 */
  backup: {
    configured: boolean
    /**
     * §382：`configured` 只说「这一栏有东西」——口令用当前主密码解不开时它照样是 true，
     * 而那意味着下一次备份必在鉴权那一步失败。三档要分开摆：没配过／配了但用不了／配了且能用。
     */
    passwordUndecryptable: boolean
    /**
     * §386：app_config 里那一行**存在**却解析不出来（多半是被旧备份整表覆盖过）。
     * 它与 `configured:false` 不是一回事：后者说"你还没配"，前者说"你配过、而本机读不出那份配置"——
     * 处置方式也不同（重填并保存 vs 从头配置）。改前这一档塌进 `configured:false`，
     * 于是设置页摆一张空表单，点「保存」正好把那份坏行覆盖掉。
     */
    configUnreadable: boolean
    enabled: boolean
    intervalHours: number
    lastRunAt: number | null
    lastOkAt: number | null
    lastError: string | null
  }
  /** 内置维护任务（task-scheduler）上次运行时间
   *  §395：`lastOk` 是三档（true 成功／false 失败／null 还没记过），不是布尔——
   *        时间戳只能说明「跑过」，屏上那句必须跟着这一档走，不许把 null 画成成功 */
  tasks: {
    kbHealthCheckLastRunAt: number | null
    kbHealthCheckLastOk: boolean | null
    backupVerifyLastRunAt: number | null
    backupVerifyLastOk: boolean | null
  }
  /** 最近一次后台源文件检测（只检测不重建）。可选：旧夹具/旧报告缺这颗键时面板按「从未运行」显示 */
  sourceSyncScan?: KbSourceSyncScanResult | null
}

/** 运行期慢事件 */
export interface PerfEvent {
  /** 事件标签（≤64 字符） */
  label: string
  /** 耗时毫秒 */
  ms: number
  /** 可选附加信息 */
  detail?: string
  /** 事件产生时刻时间戳 */
  at: number
}

/** MCP 调用来源：Agent 循环，还是用户在 MCP 面板点「试运行」 */
export type McpCallSource = 'agent' | 'manual'

/** MCP 工具调用记录（落库，跨重启可查；预览字段写入前已脱敏+截断） */
export interface McpCallLogRecord {
  id: number
  serverId: string
  tool: string
  /** 这次调用是谁发起的（v62 起落库；更早的历史行统一按 agent 读） */
  source: McpCallSource
  /** 调用是否成功（server 返回业务级错误也算失败） */
  ok: boolean
  durationMs: number
  /** 入参预览（敏感键名替换 + 截断）；无入参时为 null */
  argsPreview: string | null
  /** 结果预览（截断）；失败时为 null */
  resultPreview: string | null
  /** 失败原因（成功为 null） */
  error: string | null
  /** 发起这次调用的 Agent run（U-08 起；同一次 run 的多次调用同值。面板试运行/历史行为 null）。
   * U-08 收尾起值为 W3C trace-id（requestId 的 sha256 派生，32 位 hex）——与发给 http server
   * 的 `traceparent` 首段一致，server 侧日志可直接对账；更早的历史行存的是 requestId 本体。 */
  traceId: string | null
  /** 这次调用所属连接的 MCP 协议版本（U-08 第二步；历史行为 null） */
  protocolVersion: string | null
  createdAt: number
}

/** U-08 第三步：工具定义变化告警（只带本地 serverId 与哈希摘要，绝不含 server 自报的原文） */
export interface McpDefinitionAlertEvent {
  at: number
  /** 本机的 server id（白名单字符集，不是 server 自报名） */
  serverId: string
  /** 变化/新增的工具条数 */
  changedCount: number
  /** 变化工具的定义哈希前 8 位（仅用于排障对账，不写名字/描述/schema 原文） */
  digests: string[]
  /**
   * U-02 残余：基线里有、本次清单**没有**的工具条数（server 删了工具）。
   * 没有对象可降级（它已不在 tools/list 里），处置与变更同口径：告警 + 需要用户确认后
   * 基线才收窄；确认前每次重连重复告警。缺省/0 = 无移除。
   */
  removedCount?: number
}

/** U-08 收尾：MCP 调用频率异常告警（不阻断调用，不含 server 自报原文） */
export interface McpCallRateAlert {
  at: number
  serverId: string
  /** 'volume'=总调用突增；'repeat'=同一工具反复调用 */
  kind: 'volume' | 'repeat'
  windowMs: number
  count: number
  threshold: number
  /** 仅 repeat：被调用工具名字的哈希前 8 位（不是名字原文） */
  toolDigest?: string
}

/** mcpManager 发出的调用事件（字段与落库记录同源，id/createdAt 由主进程补） */
export interface McpCallEvent {
  serverId: string
  tool: string
  /** 来源：Agent 循环（默认）或面板手工试运行 */
  source: McpCallSource
  ok: boolean
  durationMs: number
  argsPreview: string | null
  resultPreview: string | null
  error: string | null
  /** 发起 run 的 requestId（run 异步上下文自动携带；无上下文=null，事件构造方不必关心） */
  traceId?: string | null
  /** server 声明的协议版本（由 manager 从 entry 带入，事件构造方不必关心） */
  protocolVersion?: string | null
}
/** RAG 检索命中的知识库 chunk 引用来源；联网搜索/网页抓取来源复用同一结构 */
export interface MessageSource {
  chunkId: string
  docId: string
  docTitle: string
  content: string
  /** 所属知识库 id（旧数据无此字段，不可跳转原文） */
  kbId?: string
  /** 分块序号（旧数据无此字段，不可跳转原文） */
  seq?: number
  /** 网页来源的可点链接（仅 kind='web'；知识库来源不带） */
  url?: string
  /** 来源类型：缺省＝旧知识库来源（与迁移前落库数据同一口径）；web＝联网搜索/网页抓取 */
  kind?: 'kb' | 'web'
  /**
   * 检索层产出的融合分（RRF：各路排名 1/(60+rank) 之和，典型 0.01–0.05）。
   * 语义：**同一轮检索内**越大越相关（已按它排序）；它既不是余弦相似度、也不是概率，
   * 跨轮次/跨知识库集合/跨阈值策略都不可比。旧消息没有该字段（不显示、不按 0 分处理）。
   */
  score?: number
}

/**
 * 一轮回答的知识库检索事实（P0-2b）。
 * 「检索过但 0 条达标」「整次失败」「压根没启用」以前在界面上完全一样（都靠 sources.length 推断），
 * 现在由检索层如实写下，渲染层只念这份事实。
 * 存储：塞在 messages.sources 那一列的 envelope 里（`{ items, retrieval }`），不新增列、不迁移；
 * 旧行的纯数组形状照旧可读。
 */
export interface MessageRetrieval {
  /** 本轮是否真的发起过知识库检索（false＝未启用知识库/未触发） */
  searched: boolean
  /** 达标条数（searched=true 且未失败时才有意义） */
  hits: number
  /** 整次检索异常/超时：一条都没注入 */
  failed?: boolean
  /** 本次参与检索的知识库数量 */
  kbCount?: number
  /** 路线③增量：本轮记忆注入审计；旧消息没有该字段，optional 保持兼容 */
  memory?: MemoryRecallAudit
}

// ---------- KB 问答模式（知识库详情页内选库即聊，轻量流式） ----------

/**
 * 追问历史最多携带条数（§318：这个数只有出处一份）。
 * 曾经有两个数各管一摊——IPC 入参 schema 卡 50、主进程拼消息时裁到 10，
 * 于是「第 26 轮起发不出去」被 schema 挡死，而主进程本来就会丢掉 11 条以后的：
 * 上限写两处，迟早和实现不一致（与 §154/§266 立的『别把同一件事抄第二遍』同一条）
 * 渲染层发之前按它裁，主进程再兜一次。
 */
export const KB_ASK_MAX_HISTORY = 10
export interface KbAskMessage {
  role: 'user' | 'assistant'
  content: string
  /** 仅 assistant 消息携带：本轮引用来源 */
  sources?: MessageSource[]
}
export interface KbAskChunkEvent {
  requestId: string
  delta: string
}
export interface KbAskDoneEvent {
  requestId: string
  fullContent: string
  sources: MessageSource[]
}
export interface KbAskErrorEvent {
  requestId: string
  error: string
}

/** KB 问答会话落库记录（messages 以 JSON 单列存储，一行一个会话） */
export interface KbAskSessionRecord {
  id: string
  kbId: string
  /** 首问截断生成的会话标题 */
  title: string
  messages: KbAskMessage[]
  providerId: string
  model: string
  createdAt: number
  updatedAt: number
}
/** KB 问答会话列表项（瘦身元数据，不含消息正文） */
export interface KbAskSessionMeta {
  id: string
  kbId: string
  title: string
  messageCount: number
  providerId: string
  model: string
  createdAt: number
  updatedAt: number
}

/** KB 问答历史自动清理策略（双 0 = 关闭，不静默删数据） */
export interface KbAskRetention {
  /** 每库最多保留最近 N 条（0 = 不限） */
  keepCount: number
  /** 保留最近 N 天（0 = 不限） */
  keepDays: number
}

/** 跨库漫游列表项：会话元数据 + 所属库名（库缺失时为空串，UI 兜底显示） */
export interface KbAskRoamItem extends KbAskSessionMeta {
  kbName: string
}

/** 会话导出/导入文件载荷（明文 JSON 与加密 .moxia 内部同构） */
export interface ConversationExportPayload {
  version: number
  exportedAt: number
  conversation: ConversationRecord
  messages: MessageRecord[]
  assistant?: AssistantRecord | null
}

/** 外部记录导入入参：渲染端读好的文件文本（≤10 个，单个 ≤30MB 由 IPC schema 限） */
export interface ConversationExternalImportPayload {
  files: Array<{ name: string; text: string }>
}

/** 外部记录导入结果：单会话失败回滚不中断，整体统计回传 */
export interface ConversationExternalImportResult {
  ok: boolean
  conversationCount: number
  messageCount: number
  skippedConversationCount: number
  /**
   * 消息级丢弃的分类计数（V4-Iter-370）。上面那几个数只算"会话"和"已收下的消息"，
   * 文件里被跳过的行过去哪儿都不说 ⇒ 「导入 800 条」可以比真实消息少几十条而屏上一句没有。
   */
  droppedMessages: ExternalDroppedMessages
  /** 回码＋槽位（句子由渲染层按码取四语，出处在 where） */
  warnings: ExternalWarning[]
  error?: string
}

/** 消息全局搜索结果（FTS 命中与 LIKE 兜底的统一形状） */
export interface MessageSearchResult {
  messageId: string
  conversationId: string
  conversationTitle: string
  role: MessageRole
  content: string
  snippet: string
  createdAt: number
}

// ---------- 知识库 ----------
export type KbDocStatus = 'pending' | 'parsing' | 'indexing' | 'ready' | 'error'
export type KbSourceType = 'pdf' | 'docx' | 'xlsx' | 'csv' | 'html' | 'url' | 'txt' | 'md' | 'image'

export interface KnowledgeBase {
  id: string
  name: string
  description: string
  embeddingProviderId: string | null
  embeddingModel: string | null
  embeddingDim: number | null
  chunkSize: number
  chunkOverlap: number
  topK: number
  topN: number
  /** 相似度阈值（0–1，0=不过滤）：与检索用查询向量的余弦相似度低于它就不注入。
   *  绝对值随 embedding 模型而变，不能横向比较——用「检索测试」面板试出来再定。 */
  minScore: number
  /** RAG 重排序 LLM provider（空则跳过 rerank，仅用 RRF） */
  rerankProviderId: string | null
  rerankModel: string | null
  /** HyDE 查询重写 LLM provider（空则用原 query 做向量检索） */
  hydeProviderId: string | null
  hydeModel: string | null
  /** Multi-Query 多查询扩展 LLM provider（空则只检索原 query） */
  multiQueryProviderId: string | null
  multiQueryModel: string | null
  /** 图片 OCR 视觉模型 provider（空则图片文档不可入库；识别文字后走常规索引） */
  ocrProviderId: string | null
  ocrModel: string | null
  documentCount: number
  chunkCount: number
  createdAt: number
}

/** KB_SAVE 返回：命中配置变更时附带重建提示信息（只提示，不自动重建） */
export interface KbSaveResult extends KnowledgeBase {
  /** 兼容旧字段：Embedding provider/model 变更（且旧库已有向量维度） */
  embeddingChanged?: boolean
  /** 分块大小/重叠变更 */
  chunkingChanged?: boolean
  /** 任一需要重建索引的配置发生变更 */
  needReindex?: boolean
  /** 受影响的已索引文档数 */
  needReindexDocCount?: number
}

/** 渲染层统一重建提示条的数据（按 kbId 归属，切库不串台） */
export interface KbReindexNotice {
  kbId: string
  docCount: number
  embeddingChanged: boolean
  chunkingChanged: boolean
}

export interface KbDocument {
  id: string
  kbId: string
  source: string
  sourceType: KbSourceType
  title: string
  chunkCount: number
  status: KbDocStatus
  error: string | null
  /** file 文档入库时的内容 sha256（增量同步检测用；旧数据/非 file 类型为 null） */
  contentHash: string | null
  /** 文档级检索开关：false 临时排除出检索范围（不删除、不重索引） */
  enabled: boolean
  createdAt: number
  /** §394：最后一次状态变更时间；旧数据（迁移前）或新建时可能缺，健康检查回退到 createdAt */
  updatedAt?: number | null
  /** URL 文档的条件抓取元数据（v97 起）：用于 If-None-Match / If-Modified-Since */
  sourceEtag?: string | null
  sourceLastModified?: string | null
  /** URL 文档最后一次成功抓取的时间（v97 起） */
  fetchedAt?: number | null
}

/** 知识库的文件夹来源（v97 起）：记录路径与上次扫描时间，供增量刷新 */
export interface KbSource {
  id: string
  kbId: string
  path: string
  kind: 'folder'
  lastScannedAt: number | null
  createdAt: number
}

/** 单篇文档的入库阶段进度（渲染层展示「解析中 / 分块中 / 向量化 x/y」） */
export interface KbIngestDocProgress {
  docId: string
  phase: 'parse' | 'chunk' | 'embed'
  done: number
  total: number
}

/** KB_INGEST_STATUS：索引队列快照 + 各文档阶段进度 */
export interface KbIngestStatus {
  queue: {
    pending: number
    active: number
    succeeded: number
    failed: number
    retries: number
    updatedAt: number
  }
  docs: KbIngestDocProgress[]
}

/** 单个文件夹来源的增量刷新回执 */
export interface KbSourceRefreshResult {
  sourceId: string
  path: string
  /** 本次扫描到的可导入文件数（应用水位线过滤前） */
  scanned: number
  /** mtime 晚于上次扫描、需要重新检查的文件数 */
  changed: number
  /** 实际新增进队列的文档数 */
  added: number
  /** 已有文档内容有变化、实际重新入队重建的文档数 */
  updated: number
  skippedSameSource: number
  skippedSameContent: number
}

export interface KbChunk {
  id: string
  docId: string
  kbId: string
  sequence: number
  content: string
  createdAt: number
}

export interface RetrievedChunk {
  chunkId: string
  docId: string
  /** 所属知识库 id（来源跳转原文用） */
  kbId: string
  /** 分块在文档内的序号（来源跳转原文定位用） */
  seq: number
  /**
   * 相邻分块合并后的序号区间上界（含）：仅在 chunk-assembly 合并了多块时出现，
   * 表示本条覆盖 seq..seqEnd；未合并时不带（评测按 seq 命中时据此识别区间）
   */
  seqEnd?: number
  docTitle: string
  content: string
  score: number
  /** 命中来源路：向量检索 / BM25 全文检索（诊断模式才填充；-variant 表示由 Multi-Query 变体命中） */
  sources?: Array<'vector' | 'vector-variant' | 'bm25' | 'bm25-variant'>
  /**
   * 与本次检索所用查询向量的余弦相似度（-1~1）。
   * 只在「检索测试面板（诊断）」或「该库设了相似度阈值」时才算——主链路无阈值时不算，
   * 免得每次检索多读一遍候选向量。没向量或维度不符的候选不带这个字段。
   */
  similarity?: number
}

export interface RetrievalResult {
  query: string
  chunks: RetrievedChunk[]
}

/** 一次检索里没跑成的某一路（A3 可观测性：降级不再全静默） */
export interface RetrievalDegradation {
  /** 哪一路：向量 / BM25 全文 / HyDE / Multi-Query / 重排 / MMR / 整次检索（调用点兜底） */
  stage: 'vector' | 'bm25' | 'hyde' | 'multiQuery' | 'rerank' | 'mmr' | 'threshold' | 'retrieve'
  /** 发生在哪个库（整次检索级缺省） */
  kbId?: string
  /** 人话原因，直接取自错误信息或固定文案 */
  reason: string
}

/** 路线③增量：记忆注入审计（与知识检索审计并列，挂在消息 retrieval 上） */
export interface MemoryRecallAudit {
  candidateCount: number
  injectedCount: number
  /** 注入条数 / 候选条数；空候选取 0 */
  coverageAtK: number
  injectedIds: string[]
  droppedIds: string[]
  /** 被预算裁掉但与本轮查询仍相关的条目 */
  missingSources: Array<{ id: string; relevance: number; updatedAt: number }>
}

/** 路线③增量：只读冲突审计的一条发现；只报 id，不替用户决定怎么处置 */
export interface MemoryConflictFinding {
  leftId: string
  rightId: string
  kind: 'negation-flip' | 'near-duplicate'
  similarity: number
}

/** 检索诊断信息（检索测试面板用，聊天主链路不产出） */
export interface RetrievalDiagnostics {
  hydeUsed: boolean
  queryVariants: string[]
  vectorHits: number
  bm25Hits: number
  rerankUsed: boolean
  /** 重排时实际送入模型的单块字符预算（头部+尾部取样；块长默认 800，只截头部会看不到块尾答案） */
  rerankChunkChars?: number
  candidateCount: number
  /** 相似度阈值（每库 min_score）滤掉了多少条；0 = 没滤过（未配置或无查询向量可比） */
  filteredByThreshold: number
  /** 路线③阶段2：本次检索是否走了本地词面重排兜底（未配 LLM 重排，或 LLM 重排失败/放弃后改用词面重排） */
  lexicalRerankUsed?: boolean
  /** 路线③阶段2：粒度装配阶段合并掉的相邻分块数（同库同文档、seq 相邻、有重叠且合并后不超上限） */
  mergedChunks?: number
  /** 路线③阶段2：粒度装配阶段去掉的同内容重复分块数（同库内去重） */
  dedupedChunks?: number
  /** 路线③阶段3：按默认字符预算装配上下文时是否发生截断（超预算的靠后分块不注入） */
  contextTruncated?: boolean
  /** 路线③阶段3：预算内实际注入的上下文总字符数（含固定提示头） */
  contextChars?: number
  /** 路线③阶段3：预算内实际注入的分块条数 */
  contextInjectedChunks?: number
  /** 本次检索没跑成的路（空数组=一切正常）；主链路不产出，但同样会记一条 WARN 日志 */
  degradations: RetrievalDegradation[]
  /** 各阶段耗时毫秒：hyde/multiQuery/search/rerank/mmr/total */
  timings?: Record<string, number>
}

/** 检索日志来源（谁触发了这次检索） */
export type RetrievalLogSource = 'chat' | 'agent' | 'ask' | 'tool' | 'debug' | 'eval' | 'other'

/** 检索日志环形保留上限（全局） */
export const KEEP_RETRIEVAL_LOGS = 200
/** 检索日志单次查询返回上限 */
export const MAX_RETRIEVAL_LOG_LIMIT = 200

/**
 * 一次检索的持久化摘要（表 kb_retrieval_log）。
 * 隐私口径：不存查询原文与分块正文，只存查询指纹（sha256 前 12 位）+ 字符数；
 * 降级原因/错误摘要写入前先脱敏并截断。
 */
export interface RetrievalLogRecord {
  id: number
  source: RetrievalLogSource
  /** 本次检索涉及的库 id（不含库名/文档标题等内容信息） */
  kbIds: string[]
  /** 查询指纹：sha256(query) 前 12 位 hex；原文不落库也不进 IPC */
  queryDigest: string
  queryChars: number
  ok: boolean
  durationMs: number
  chunkCount: number
  /** 本次命中的最高分（无命中为 null） */
  topScore: number | null
  /** 没跑成的路数（与 degradations.length 一致） */
  degradedCount: number
  /** 脱敏+截断后的降级摘要 */
  degradations: RetrievalDegradation[]
  /** 整次检索失败时的脱敏错误摘要（成功为 null） */
  error: string | null
  createdAt: number
}

/** 写入检索日志的入参（由 rag 服务在每次检索结束时组装） */
export interface RetrievalLogEvent {
  source: RetrievalLogSource
  kbIds: string[]
  queryDigest: string
  queryChars: number
  ok: boolean
  durationMs: number
  chunkCount: number
  topScore: number | null
  degradedCount: number
  degradations: RetrievalDegradation[]
  error: string | null
}

// ---------- 工具 / Function Calling ----------
export interface ToolSchema {
  id: string // 唯一标识，如 'web.fetch' 或 'mcp:<serverId>:<toolName>'
  name: string // 给 LLM 看的函数名（必须符合 ^[a-zA-Z][a-zA-Z0-9_]*$）
  description: string
  parameters: Record<string, unknown> // JSON Schema（宽松类型，避免引入 json-schema 依赖）
  source: 'builtin' | 'mcp'
  permission?: 'auto' | 'confirm' | 'deny'
  mcpServerId?: string // source='mcp' 时所属的 MCP Server
  /**
   * source='mcp' 且 name 被改名时（与内置工具或另一 Server 重名、非法函数字符名）
   * 传给 MCP Server 的原始工具名；未改名时缺省，调用方用 name。
   */
  remoteName?: string
  /**
   * source='mcp'：Server 在 tools/list 里自己声明的注解（原样收回来，不做类型承诺）。
   * 只用来两件事——**不让名字词表把一个自称 destructive 的工具升成 auto**、以及界面显示
   * 「这个 server 说了什么」。规范写明注解不可作为安全依据，所以它**永远不会**单独将工具升到 auto。
   */
  mcpAnnotations?: McpToolAnnotations
  /**
   * 强制逐次确认：命中的工具即使被用户勾过「本次会话总是允许」也必须重新询问，
   * 且审批弹窗不提供「总是允许」。当前只由 MCP 破坏性/开放世界注解或危险关键词置位。
   */
  forceConfirm?: boolean
  /**
   * 仅 source='mcp'：这次 tools/list 返回的工具定义与用户上次确认过的基线不一致
   * （描述 / 参数 schema / 注解任一变化，或这是该 Server 新增的工具）。
   * 它只是把“变了”这件事说出来；真正的安全语义由 permission/forceConfirm 决定——
   * 变更中的工具会被同时降成 confirm + forceConfirm。
   */
  definitionChanged?: boolean
  /**
   * 成本提示档（只声明、只展示）：'high' 表示该工具可能调用外部付费服务，
   * 实际开销取决于用户的服务商／知识库配置。仅用于策略屏与能力中心的提示，
   * 不参与权限判定、不改变审批与执行行为。
   */
  costTier?: 'high'
  timeoutMs?: number // 单工具执行超时（毫秒），未配置时使用默认 30s
}

/** MCP 工具注解（协议里的 annotations，五个布尔 + 一个展示名） */
export interface McpToolAnnotations {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

/** 工具策略屏的一档（只读）：取值全部来自 toolRegistry 的同一处判定，渲染端不另写规则 */
export type ToolPolicyState = 'available' | 'disabled' | 'needs-explicit' | 'denied' | 'not-granted'

export interface ToolPolicyEntry {
  id: string
  name: string
  source: 'builtin' | 'mcp'
  /**
   * 仅 source='mcp' 时填充：这条工具属于哪个 Server（取自 ToolSchema.mcpServerId）。
   * 加它是为了让能力中心按 Server 汇总「已授权 N 个助手」时不必去猜 `mcp:<serverId>:<name>` 前缀。
   * 纯增量字段：既有快照消费方（ToolPolicyDialog 等）只读 id/name/source/state/granted，不受影响。
   */
  mcpServerId?: string
  permission: 'auto' | 'confirm' | 'deny'
  state: ToolPolicyState
  /** 是否有按参数动态判定（当前只有 shell_exec） */
  dynamic: boolean
  /** 静态基线的原因码（如 WRITES_WORKSPACE_FILE）；动态工具见 shell 那一段 */
  reasons: ToolPolicyReasonCode[]
  /** 仅「当前助手」视角：这条工具是否在该助手的授权面内（与 isToolAllowedBy 同一判定） */
  granted?: boolean
  /** 成本提示档，原样取自 ToolSchema.costTier；仅供渲染端展示，不参与任何判定 */
  costTier?: 'high'
}

export interface ShellPolicySnapshot {
  enabled: boolean
  policy: ShellPolicy
  /** 需要批准的原因码，与 classifyCommand 的规则表同源 */
  confirmReasons: string[]
  /** 永不执行的原因码，与 DENY_RULES 同源 */
  denyReasons: string[]
}

/** 传给 policySnapshot 的助手上下文（由 IPC 层用 resolveAgentToolPermissions 解析好） */
export interface ToolPolicyAssistantContext {
  id: string
  name: string
  isBuiltin: boolean
  permissions: string[]
  emptyPermissions: boolean
}

/** 「当前助手」视角：授权列表由 resolveAgentToolPermissions 解析后再交给 isToolAllowedBy */
export interface ToolPolicyAssistantView extends ToolPolicyAssistantContext {
  /** 生效面里是否有 load_skill；没有则按需技能会退化为全文注入 */
  loadSkillAvailable: boolean
  /** 该助手实际生效的工具面（判定值仍来自 isToolAllowedBy） */
  tools: ToolPolicyEntry[]
}

export interface ToolPolicySnapshot {
  /** 注册表全量视角（不随助手变化） */
  tools: ToolPolicyEntry[]
  shell: ShellPolicySnapshot
  /** 当前助手视角；未传 assistantId 或找不到该助手时为 undefined */
  assistant?: ToolPolicyAssistantView
  /** 未启动的 MCP Server 数：它们的工具不在任何一列，屏上单独说明 */
  mcpStoppedServers: number
  /**
   * P1-5：per-run 授权通道开关（`agent.perRunToolGrant`）。
   * 关闭时渲染端不发本轮授权、引擎也不认；打开后确认页勾选的工具才是这一轮的工具面。
   */
  perRunGrantEnabled?: boolean
}

export interface ToolCall {
  id: string // LLM 生成的调用 ID
  type: 'function'
  function: { name: string; arguments: string } // arguments 为 JSON 字符串
}

export interface ToolResult {
  toolCallId: string
  name: string
  arguments?: string // 工具调用参数（JSON 字符串，用于历史回放）
  content: string // 序列化后的工具输出（JSON 字符串或纯文本）
  isError?: boolean
}

// ---------- MCP Server ----------
export type McpTransport = 'stdio' | 'http'
export type McpRuntime = 'node' | 'python' | 'binary'
/**
 * 解释器引用方式（v91 便携 MCP）：
 * - 'portable'：绑定「便携运行时」逻辑身份，启动/安装时按当前平台解析到
 *   RUNTIME_DIR/python-{platform}-{arch}（随盘走，换盘符/换机无需改配置）；command 字段不参与解析；
 * - 'custom'：command 存绝对路径，行为与旧版一致（缺省值，旧行为不受影响）。
 */
export type McpInterpreterRef = 'portable' | 'custom'
export type McpServerStatus = 'stopped' | 'starting' | 'running' | 'error'

/** 远程 MCP 的鉴权方式（v78）：无 / 静态 Headers / OAuth。stdio 恒为 none。 */
export type McpAuthMode = 'none' | 'headers' | 'oauth'

export interface McpServerRecord {
  id: string
  name: string
  transport: McpTransport
  runtime: 'node' | 'python' | 'binary' // stdio 解释器类型，binary=自定义可执行文件（向后兼容）
  command: string | null // stdio: 可执行文件，如 'node' / 'python' 解释器路径
  args: string[] // stdio: 参数数组
  env: Record<string, string> // stdio: 环境变量
  url: string | null // http 传输
  /** http 传输的自定义请求头（如 Authorization: Bearer xxx）；stdio 恒为 {} */
  headers: Record<string, string>
  /** v78：http 鉴权方式；stdio 恒为 none。oauth 时静态 Authorization 头不参与请求 */
  authMode?: McpAuthMode
  createdAt: number
  /**
   * SEC-5：是否信任该 Server 的「只读命名」工具免确认。默认 false ⇒ 该 Server 的全部工具
   * 每次调用都要人工确认（工具名与描述由 Server 自报，名字骗人即可绕过确认）。
   */
  trustReadOnly: boolean
  /**
   * 是否在应用启动时自动恢复连接（v77）。只有在用户显式启用/启动成功后才置 true；
   * 显式停止会清掉。缺省 false（旧记录升级后不会被静默拉起）。
   */
  autoConnect?: boolean
  /** 从连接器目录安装时记录的目录 id（用于列表卡片展示「它能干什么」）；手填配置为空 */
  catalogId?: string | null
  /** runtime=python 时的 pip 依赖描述列表（每行一个，如 mcp-server-fetch==0.1.0）；其他 runtime 恒为 [] */
  pythonPackages: string[]
  /**
   * v91 便携 MCP：解释器引用方式（见 McpInterpreterRef）。
   * 仅 stdio+python 有意义；缺省/其他 runtime 归一化为 'custom'。
   */
  interpreterRef?: McpInterpreterRef
  /** U-01 v89：允许的工作目录（默认 [] = 仅 cwd）；OS 强制未落地，当前只保存 + 启动确认/审计留痕 */
  allowedDirs?: string[]
  /** U-01 v89：允许的网络目标域名（默认 [] = 默认拒绝）；OS 强制未落地，同上只留痕不宣称拦截 */
  allowedHosts?: string[]
  /** U-01 v89：stdio 出网档位 deny（默认）| allow；http 传输不适用 */
  networkMode?: 'deny' | 'allow'
}

/**
 * MCP 出网的站点级约束（全局一条，存 app_config）。
 * 只作用于 **HTTP 传输**：stdio 子进程的网络应用拦不到也数不清（见 mcp/outbound-policy.ts）。
 */
export interface McpSitePolicy {
  /** 允许连接的 host（小写、不含协议/端口/路径）；`allowOtherHosts=false` 时生效 */
  allowedHosts: string[]
  /** true=不限制（默认，保持既有行为）；false=只允许 allowedHosts 内的 host */
  allowOtherHosts: boolean
}

// ---------- Python MCP 虚拟环境 ----------
/** none=未创建；installing=安装进行中；ready=可用且依赖已装；stale=venv 失效（换盘符/换解释器/缺标记） */
export type PythonEnvStatus = 'none' | 'installing' | 'ready' | 'stale'

export interface PythonEnvState {
  serverId: string
  status: PythonEnvStatus
  /** 当前记录里声明的依赖（未清洗） */
  packages: string[]
  /** venv 解释器版本（ready/stale 但可执行时可能有值） */
  pythonVersion: string | null
  /** 所选 base 解释器路径（record.command） */
  basePython: string | null
  /** 安装标记记录的已安装依赖（ready 时有值） */
  installedPackages: string[]
}

/** Python 环境安装过程事件（venv/pip 阶段逐行输出；done/error 为终态） */
export interface PythonEnvInstallEvent {
  serverId: string
  stage: 'venv' | 'pip' | 'done' | 'error'
  /** 逐行输出内容（venv/pip 阶段） */
  line?: string
  /** 终态或阶段性说明（done/error 中文消息） */
  message?: string
  timestamp: number
}

/**
 * pip 源传输形态：
 * 'official' = https://pypi.org/simple，'tuna' = 清华镜像；
 * 其他字符串视为自定义 index URL（调用方负责 http(s) 校验）。
 */
export type PythonPipSource = 'official' | 'tuna' | (string & {})

/** 运行时状态（不持久化，由 manager 维护并随事件推送） */
export interface McpServerRuntime extends McpServerRecord {
  status: McpServerStatus
  /** 已进入工具面的工具（超过 MAX_MCP_TOOLS 的部分不在其中） */
  tools: ToolSchema[]
  /** 这次 tools/list 声明的总数（含被截断的）；未运行时为 0 */
  toolsTotal: number
  /** 因超过 MAX_MCP_TOOLS 而未进入请求的条数（= toolsTotal - tools.length） */
  toolsHeldBack: number
  lastError: string | null
  /** initialize 回包声明的协议版本（U-08 第二步；未握手/回包异常为 null） */
  protocolVersion?: string | null
  /** U-02 残余：基线里有、当前清单没有且**未经用户确认**的移除条数（确认后清零） */
  toolsRemovedAwaitingAck?: number
  pid?: number
}

export interface McpServerStatusEvent {
  serverId: string
  status: McpServerStatus
  tools?: ToolSchema[]
  toolsTotal?: number
  toolsHeldBack?: number
  lastError?: string | null
  pid?: number
}

export interface McpServerLogEvent {
  serverId: string
  stream: 'stdout' | 'stderr'
  line: string
  timestamp: number
}

// ---------- Work Agent ----------
export type AgentStepType =
  | 'thought'
  | 'tool_call'
  | 'tool_result'
  | 'final'
  | 'error'
  | 'todo'
  | 'replan'
  | 'user'
  /** 运行中插队（V4-Iter-238）：引擎在步与步之间收下并落库，渲染端据此把排队项换成用户卡 */
  | 'interject'
  /** 规划阶段产出的结构化计划摘要（P2）：渲染端画计划卡（含 clarification 待确认区） */
  | 'plan'
  /** 规划/局部重规划失败的轻量提示（P2 失败可观测性）：只给异常情况，不落库 */
  | 'plan_notice'

/** 任务清单条目（todo_write 工具维护，渲染端步骤化 checklist 展示） */
export interface TodoItem {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  /** 对应执行计划的步骤 id（P2 步骤与 todo 关联）：模型可在 todo_write 里回填，缺省时按标题匹配 */
  stepId?: string
}

/** 重规划卡片里的一步摘要（渲染端折叠卡片展示，不落库） */
export interface ReplanStepBrief {
  id: string
  title: string
  doneWhen?: string
  /** 该步骤在 todo 清单里的状态（P2 关联；没有对应 todo 项时缺省） */
  todoStatus?: TodoItem['status']
}

/** 计划卡片里的一步摘要（渲染端展示，不落库） */
export interface AgentPlanStepBrief {
  id: string
  title: string
  doneWhen?: string
  deps?: string[]
  tools?: string[]
}

/**
 * 规划阶段产出的结构化计划摘要（type='plan'）。
 * 渲染端画计划卡：目标/约束/假设/成功判据/步骤，clarification 非空时显示「待确认」区。
 */
export interface AgentPlanSummary {
  goal?: string
  constraints?: string[]
  assumptions?: string[]
  successCriteria?: string[]
  /** 关键歧义：非空时卡片突出显示「待确认」，提示用户回复后再继续 */
  clarification?: string
  steps: AgentPlanStepBrief[]
}

/**
 * 规划/局部重规划的结果诊断（P2 失败可观测性）。
 * 写入 trace（stepType='planning'）；失败时随 type='plan_notice' 事件给前端一条轻量提示。
 */
export interface AgentPlanNotice {
  stage: 'plan' | 'replan'
  /** ok=产出计划/调整；legacy=纯文本兜底；none=无需计划/无需调整；failed=调用异常；skipped=未执行 */
  status: 'ok' | 'legacy' | 'none' | 'failed' | 'skipped'
  /** 机器可读原因码：structured / parse_fallback / no_plan / no_adjustment / llm_error / limit_reached / budget_blocked / ... */
  reason: string
  /** 可读细节（已截断），失败时为错误信息 */
  detail?: string
}

/**
 * 局部重规划事件的结构化摘要（type='replan'）。
 * 渲染端据此画折叠卡片（触发原因 + 剩余步骤变化），不再把整段注入提示词铺在聊天区；
 * 旧事件或重规划失败后的兜底文本提示没有这个字段，仍按纯文本提示条展示。
 */
export interface AgentReplanNotice {
  trigger: 'tool_failures' | 'user_interjection' | 'step_budget' | 'user_correction' | 'plan_drift'
  /** 触发细节：工具失败摘要或用户插话原文（已截断） */
  detail?: string
  /** 是否给出结构化步骤（false=模型只回了纯文本建议，没有步骤清单） */
  structured: boolean
  /** 已完成并保留的步骤 */
  completed: ReplanStepBrief[]
  /** 更新后的剩余步骤 */
  remaining: ReplanStepBrief[]
  /** 重规划前未完成的步骤数（无原计划时缺省） */
  previousRemainingCount?: number
  /** 调整说明（结构化时为模型 note；纯文本兜底时为模型原文） */
  note?: string
  /** 被推翻的假设 */
  invalidatedAssumptions?: string[]
}

export interface AgentStepEvent {
  requestId: string
  conversationId: string
  stepIndex: number
  type: AgentStepType
  text?: string // thought/final 的文本
  toolCall?: ToolCall // tool_call 步骤
  toolResult?: ToolResult // tool_result 步骤
  todos?: TodoItem[] // todo 步骤：当前完整任务清单
  replan?: AgentReplanNotice // replan 步骤：局部重规划的结构化摘要（折叠卡片用）
  plan?: AgentPlanSummary // plan 步骤：规划阶段的结构化计划摘要（计划卡用）
  planNotice?: AgentPlanNotice // plan_notice 步骤：规划/重规划失败提示
  error?: string
  messageId?: string // 持久化到 DB 的消息 ID（assistant/tool 消息）
  done?: boolean // 是否为最后一步
  /**
   * 插队事件（type='interject'）专用：渲染层排队项的本地 id。
   * 它不是 DB 字段，只用来把「已落库」这件事对回那条排队中的消息
   * （会话切走了也算对回——归属看 requestId，与卡片显示的两条判据不同）。
   */
  clientRef?: string
}

/**
 * 一次 Agent 运行的汇总统计（DONE 事件携带，渲染层展示本次运行成本）。
 *
 * **口径（V4-Iter-163，用户 2026-10-17 选定）**：`totalTokens` 按**整棵编排树**算（父 + 直接子），
 * `totalDurationMs` 与 `stepCount` 只算**主干**——父那一步 `delegate_task` 的耗时已经包住了整段子运行，
 * 再加一遍会把墙钟虚报；而子的 token 不加上就是少报成本（162 实测：界面 6,736 / 真烧 9,833）。
 * `childRuns` 只在 >0 时给（界面上"含几次子代理"要有依据可说，而子会话的步骤不在这份明细里）。
 */
export interface AgentRunStats {
  totalDurationMs: number
  totalTokens: number
  stepCount: number
  childRuns?: number
}

/** 会话级累计统计（跨该会话全部运行聚合，刷新后仍可恢复）；口径同上：次数与耗时算主干，token 含子 run */
export interface AgentSessionStats {
  runCount: number          // 运行次数 = 主干的 DISTINCT request_id（子 run 不另计一次"运行"）
  totalDurationMs: number   // 主干全部运行耗时之和
  totalTokens: number       // 全部运行 token 之和（含子 run）
  /** 主干全部运行的步数之和（与 `AgentRunStats.stepCount` 同一口径：只算主干） */
  totalSteps?: number
  childRuns?: number
}

/**
 * P2（V4-Iter-459）：会话的一轮运行索引（只读）。
 *
 * 与既有两个接口的区别：`AGENT_GET_LATEST_RUN_STATS` 只回答「最近一次」，`AGENT_GET_RUN_STATS`
 * 要调用方先知道 requestId；这里一次性列出该会话全部 run 并按 `request_id` 聚合，
 * 供对话页把摘要挂到**对应轮次**上（`messages` 没有 requestId 列，映射靠 `agent_traces.message_id`，
 * 缺失时渲染层用 `created_at` 区间兜底）。
 *
 * 口径与 `statsByRequest` 同一条：步数/耗时只算主干，token 含子 run（`childRuns` 仅在 >0 时给）。
 * `changeCount` 也仅在至少一步真的记下变更清单时给；`undefined` ≠ 没有变更。
 */
export interface AgentRunIndexEntry {
  requestId: string
  conversationId: string
  /** 这一轮首条 trace 的写入时间（映射兜底用） */
  startedAt: number
  /** 这一轮最后一条 trace 的写入时间 */
  endedAt: number
  stepCount: number
  totalDurationMs: number
  totalTokens: number
  /** 主干里 status='error' 的步数 */
  errorSteps: number
  /** trace 行上记的 `message_id`（换行/逗号分隔的多值已拆开去重），渲染层据此优先映射轮次 */
  messageIds: string[]
  /** 执行后变更清单里的路径条数（只有记过才给） */
  changeCount?: number
  /** 本轮包含几次子 run（仅 >0 时给，口径同 AgentRunStats） */
  childRuns?: number
  /**
   * 本轮子 run 落在哪些子会话（仅 >0 时给）。
   * 数据源是子 run 的 trace 行 `conversation_id`：每条子 run 在独立子会话里写步骤，
   * 轮次检查器据此提供「进对应子会话」的入口（P2 / V4-Iter-459）。
   */
  childConversationIds?: string[]
}

/** Agent 轨迹回放可用性（P0-5 冷 blob 第一批）：三档互不兜底，判据见 `main/agent/trace-replay.ts` */
export type TraceReplayState =
  /** 卸载文件与对应 `messages` 行都在：可以按 `messageId` 读回全文 */
  | 'replayable'
  /** 有引用记录，但文件或 `messages` 行已不在（文件被淘汰、消息被删/被清扫） */
  | 'expired'
  /** 从未留全文：旧行没有引用列，或内容从未超过截断上限 */
  | 'never_stored'

/** P0-5 dry-run 回放：只读账本重建出的单步摘要（不执行工具、不重跑模型） */
export interface DryRunReplayStepView {
  stepIndex: number
  toolName?: string
  status: string
  missing?: 'messages_missing' | 'never_stored'
}

/** P0-5 dry-run 回放报告：被拦下的工具/MCP 连接正常恒为 0 */
export interface DryRunReplayReportView {
  requestId: string
  steps: DryRunReplayStepView[]
  toolAttemptsBlocked: number
  mcpConnectsBlocked: number
  unavailable?: boolean
}

/** P0-5 dry-run 三组全等判据：文件树／出网／业务表行数 */
export interface DryRunSafetyDiffView {
  fileTreeEqual: boolean
  outboundEqual: boolean
  mcpToolCallsEqual: boolean
  tableDiffs: Array<{ table: string; before: number; after: number }>
}

/** dry-run 回放的 UI 结果：报告本身 + 前后快照全等结论 */
export interface DryRunReplayResult {
  report: DryRunReplayReportView
  safety: DryRunSafetyDiffView
}

/** 执行后变更清单里的单个路径（只记录事实，不承诺可还原） */
export interface WorkspaceChangeEntry {
  /** 相对受保护目录的路径（不落绝对路径） */
  path: string
  kind: 'added' | 'modified' | 'deleted'
  /** 变更后的字节数；删除项用变更前的字节数 */
  size: number
  /**
   * 内容可比对状态：
   * - `hashed`：变更项取过当前文件哈希（只是指纹，**没有变更前内容可对比**）；
   * - `mtime-only`：大小没变、只有 mtime 变了；前扫没有存内容，无法判断内容是否真的变了；
   * - `binary`／`too-large`：未取内容，**不可比对**；
   * - `unreadable`：读取失败；
   * - `not-compared`：删除项，后扫已看不到文件，只能报大小。
   */
  content: 'hashed' | 'mtime-only' | 'binary' | 'too-large' | 'unreadable' | 'not-compared'
  /** 变更后指纹（仅 content='hashed' 时给；它不能用来还原） */
  afterSha?: string
}

/** 变更清单降级原因：任一闸门超限都整次降级，不产出半份清单 */
export type WorkspaceChangeDegradedReason =
  | 'too-many-files'
  | 'too-many-bytes'
  | 'timeout'
  | 'too-many-changes'
  | 'before-scan-failed'
  | 'after-scan-failed'
  /**
   * 本步只执行了**自动放行**的 shell／MCP 调用：它们不做前后扫描（每一步固定两扫的代价
   * 会落到所有步骤上），因此这一档写"未记录"，而不是留 NULL 冒充"没有变更"。
   */
  | 'auto-allowed-not-recorded'

/**
 * 一次 shell／MCP 步骤执行后的工作目录变更清单（v55，只读事实）。
 *
 * **口径**：只回答"改了哪些路径、大小多少"，不回答"内容改成了什么"，
 * 也不提供回滚——回滚只存在于 `fs_write` 的单文件快照（2 MiB／100 份／有失败态）。
 * 超出任一闸门时 `status='degraded'` 且 `entries` 为空，表示**本次未记录变更**，
 * 绝不能把空清单演成"没有变更"。
 */
export interface WorkspaceChangeSet {
  status: 'ok' | 'degraded'
  entries: WorkspaceChangeEntry[]
  counts: { added: number; modified: number; deleted: number }
  /** 前扫 + 后扫的实际耗时（毫秒）；慢盘上撞闸时用于自证 */
  scanMs: number
  /**
   * 降级时实测扫到的文件数（before/after 两扫的较大值；失败那次按 0 计）。
   * 只作诊断展示，不参与任何闸门判定；ok 态不写此字段。
   */
  scannedFiles?: number
  degradedReason?: WorkspaceChangeDegradedReason
}

/** Agent 单步执行轨迹（agent_traces 表一行，渲染层分步明细用） */
export interface AgentTraceRecord {
  id: string
  requestId: string
  conversationId: string
  /**
   * v48：控制器那一次 request。
   * undefined = 这一行属于用户自己发起的运行；非 undefined 时它是某次委派的子运行的一步，
   * 成本/耗时按整棵编排树聚合就靠这一列（角色在 conversations.role_key 上，不在这里重复）。
   */
  parentRequestId?: string | null
  stepIndex: number
  stepType: 'llm' | 'tools' | 'final' | 'degrade' | 'replan' | 'planning'
  toolName?: string
  durationMs?: number
  tokenUsage?: number
  /**
   * 本步输入 token（= 每步重发的上下文：系统提示词 + 工具 schema + 历史）。
   * provider 未上报 usage、或本次改动前的旧 trace 行为 undefined。
   */
  promptTokens?: number
  /** 本步输出 token（思考模型的 reasoning 也计在这里） */
  completionTokens?: number
  status: 'success' | 'error'
  error?: string
  /**
   * v50（V4-Iter-232）：这一步的**入参原文**（多个工具调用时按调用顺序用换行分隔，每段带工具名）。
   * 只在 `stepType='tools'` 那一类步骤上有值；写入端按 `TRACE_TEXT_MAX_CHARS` 截断并留一句"完整 N 字符"，
   * 所以这一列是**可诊断的线索**，不是"存档的副本"——全文按 `messageId` 去 `messages.content` 读，
   * 卸载文件只是缓存（见 v54 的 `messageId`／`coldRef`）。
   */
  toolArgs?: string
  /** v50：这一步的**返回值原文**（同上，截断口径一致；错误结果也照存，那正是最该看的一种） */
  toolResult?: string
  /**
   * v55：这一步执行后工作目录的**变更清单**（JSON 字符串，形状见 `WorkspaceChangeSet`）。
   * 只在含 shell／MCP 调用的 tools 步骤上尽力记录；NULL＝没记录（旧行、无目标工具、前扫失败等），
   * 与"没有变更"不是一回事——渲染层必须分开说。
   */
  changeSet?: string
  /**
   * v54（P0-5 冷 blob 第一批）：这一步被截断的返回值反查 `messages` 的钥匙。
   * 多个工具调用时按调用顺序换行分隔（与 `toolArgs`／`toolResult` 同序同分法），
   * 只收录**长度超过 `TRACE_TEXT_MAX_CHARS`** 的那些调用；NULL＝从未留全文。
   */
  messageId?: string
  /**
   * v54：卸载文件的相对引用（`@outputs/<file>.txt`），与 `messageId` 同序对应，空段表示该调用没落文件。
   * **这是缓存不是权威存储**：读回放一律走 `messages.content`，文件没了不代表原文没了。
   */
  coldRef?: string
  /** v54：被截断返回值的原始长度，口径是 **JS String.length（字符数）**，与"完整 N 字符"一致 */
  resultChars?: number
  /**
   * 回放可用性（主进程按"文件 + `messages` 行是否都在"判定后附上，见 `agent/trace-replay.ts`）。
   * 渲染层拿到的记录可能不带这一颗：不带＝调用方没走判定，不代表可回放。
   */
  replay?: TraceReplayState
  /**
   * v50：跑这一步的那台模型。
   * 为什么不能由会话上那一个 `model` 推出来：跨模型角色（§145／§150）之后子运行可以换模型，
   * 而整棵编排树的成本／耗时聚合（§163）本来就跨多个 request ⇒ "哪一步用了哪台"只能逐步记。
   */
  model?: string
  createdAt: number
}

/**
 * 路线④阶段4：路由来源元数据（Agent DONE 与普通对话 DONE 共用）。
 * 让 assistant 气泡直接告诉用户"这波是云端还是 Ollama 答的"以及为什么这么路由。
 */
export interface ChatRouteMeta {
  providerId: string
  model: string
  strategy: 'cloudOnly' | 'localOnly' | 'cloudPrimary' | 'localPrimary'
  local: boolean
  fromFallback?: boolean
  /** 路线④阶段1：路由决策原因码（机器可读；界面按码映射文案，不比对中文 reason） */
  reasonCode?: RouteReasonCode
  /** 路线④阶段1：路由决策理由原文（日志口径，供诊断快照） */
  reason?: string
  /** 路线④阶段1：路由决策时的预估成本快照（未配价/本地为 0） */
  estimatedCost?: RouteEstimatedCost
  /** 路线④阶段2：本轮是否因云端预算压力（预警/硬停）分流到本地 Ollama */
  budgetDiverted?: boolean
}

export interface AgentDoneEvent {
  requestId: string
  conversationId: string
  finalMessageId: string
  fullContent: string
  stepCount: number
  /**
   * §396：**只在主进程那一发 trace 统计真读到时携带**。读不出来时不带这一颗——
   * 原先失败回一份 `{0,0,0}`，屏上「0 步 · 耗时 0ms · 0 tokens」与"这轮确实一步没跑成"同一个形状，
   * 而旁边就躺着我们知道真值的 `stepCount`。缺这一颗时渲染层走既有的重读那一发＋那颗「读不到」。
   */
  traceStats?: AgentRunStats
  /** 知识库引用来源（RAG 检索命中的 chunk），仅最终回答无 tool_calls 时携带 */
  sources?: MessageSource[]
  /** 本轮知识库检索事实（与 sources 同源；为让 0 命中/失败即时可见，不只等下次重读） */
  retrieval?: MessageRetrieval
  /** 本次运行是否实际调用了工具（用于零调用提示） */
  usedTools?: boolean
  /**
   * 本次因「'*' 只授权内置」而被挡在工具面外的 MCP 工具数（V4-Iter-110 的可观测性）。
   * 只在 >0 时携带；渲染层附在零调用提示里，告诉用户"不是模型懒，是工具没给"。
   */
  mcpHeldBack?: number
  /**
   * 本轮因「按需装载工具」而未进入请求的内置工具数（工具面治理，候选 A）。
   * 只在 >0 时携带。与 `mcpHeldBack` **不是同一个数字**：那个数的是"因 `'*'` 只给内置
   * 而被授权规则挡下的 MCP 工具"，这个数的是"分组没命中而没发 schema 的内置工具"。
   */
  toolGroupsHeldBack?: number
  /**
   * 这一轮的固定开销（system＋工具清单＋技能＋记忆）已经超过这台模型**声明过的**窗口，
   * 历史只带了最近一问（V4-Iter-237 把 §234 那句只进日志的实话搬上屏）。
   * 只在 true 时携带；没声明过窗口的模型永远不带——那把尺子量不了它，猜出来的句子不能说。
   */
  historyTight?: boolean
  /**
   * 本轮实际应答的路由来源——让 assistant 气泡直接告诉用户"这波是云端还是 Ollama 答的"。
   * 四个字段全开：target（ctx.target，即路由决策后的最终模型）/ strategy（用户选的模式）/
   * local（provider 是否本地 Ollama）/ fromFallback（Ollama 未配置预降级，或明确失败后降级来的）。
   */
  routeMeta?: ChatRouteMeta
  /**
   * 产品路线①阶段 4：本轮脚手架自适应快照（护栏与可观测）。
   * 让上层看见这台模型被判成哪一档、吃到的脚手架模板多长、拿到多大执行预算——
   * "strong 精简、standard/small 不缩水"的承诺可被外部核验。
   * 只在能取到档位时携带（setup 阶段失败走 ERROR 事件，不构造 DONE）。
   */
  scaffolding?: {
    tier: ScaffoldingTier
    /** 档位选出的脚手架模板字符数（COMPACT/DEFAULT 或用户自定义 prompt，不含工具清单/知识渲染） */
    promptChars: number
    /** 本轮执行预算快照，来自 resolveScaffoldingBudget(tier) */
    budget: {
      maxSteps: number
      replanExtraSteps: number
      maxPlanSteps: number
      maxLocalReplans: number
      skipPlanningByDefault: boolean
    }
  }
  /**
   * 产品路线②阶段 4：本轮来自模板的能力引用清单（与 scaffolding 同为护栏/可观测快照）。
   * 仅当本轮由模板套用发起（带 grant）且模板有 refs 时携带；普通问答不带这一颗。
   */
  capabilityRefs?: RunbookRef[]
}

/**
 * 跟进推荐事件：done 事件发出后异步生成 2-3 个建议跟进问题。
 * 独立事件（不塞进 done 事件）因为 done 是同步构造的，而 LLM 生成需要几百 ms 到几秒。
 */
export interface AgentSuggestionsEvent {
  requestId: string
  conversationId: string
  /** 这轮最后一条 assistant 消息 id，供 renderer 定位渲染位置 */
  finalMessageId: string
  /** 建议跟进问题（2-3 条，模型生成） */
  suggestions: string[]
}

/** Agent 流式文本增量（逐 token 推送） */
export interface AgentChunkEvent {
  requestId: string
  conversationId: string
  stepIndex: number
  messageId: string
  delta: string
  /** 这一段是思考增量（引擎在 onReasoningDelta 里带 true，正文段不带这个键） */
  reasoning?: boolean
}

export interface AgentErrorEvent {
  requestId: string
  conversationId: string
  error: string
}

// ---------- 终端命令工具（shell_exec） ----------
/** 终端命令策略：confirm=逐条确认；auto-safe=仅危险命令确认（黑名单始终硬拒） */
export type ShellPolicy = 'confirm' | 'auto-safe'

export interface ShellConfig {
  enabled: boolean
  policy: ShellPolicy
}

/** 联网搜索服务商（tavily/bocha 需 Key；searxng 免 Key，需用户自建或可信实例地址） */
export const WEB_SEARCH_PROVIDERS = ['tavily', 'bocha', 'searxng'] as const
export type WebSearchProvider = (typeof WEB_SEARCH_PROVIDERS)[number]

/** 搜索深度（模型可传 / 实际执行）：quick＝单路标题+摘要；deep＝并行 3 路 + 前 3 条补读正文 */
export const WEB_SEARCH_DEPTHS = ['quick', 'deep'] as const
export type WebSearchDepth = (typeof WEB_SEARCH_DEPTHS)[number]

/** 配置档位：auto＝不干预（模型自己选，缺省 quick）；quick/deep＝强制覆盖模型的选择 */
export const WEB_SEARCH_DEPTH_SETTINGS = ['auto', 'quick', 'deep'] as const
export type WebSearchDepthSetting = (typeof WEB_SEARCH_DEPTH_SETTINGS)[number]

export interface WebSearchConfig {
  enabled: boolean
  provider: WebSearchProvider
  /** 渲染端永远拿到空串（Key 不回显明文），是否已配置看 hasKey */
  apiKey: string
  hasKey: boolean
  /** SearXNG 实例基地址（空串=未配置；不内置任何公共实例） */
  searxngBaseUrl: string
  /** 用户显式确认允许该 SearXNG 地址访问本机/内网（仅对此精确 origin 生效） */
  searxngAllowPrivate: boolean
  /** 搜索深度档位：auto＝跟随模型（默认）、quick/deep＝强制覆盖 */
  depth: WebSearchDepthSetting
}

/** 本地日历（calendar.read 工具）：启停 + .ics 文件路径列表（上限 10 个） */
export interface CalendarConfig {
  enabled: boolean
  paths: string[]
}

/** SEC-16-09：AGENT_PICK_ICS_FILE 的回包。绝对路径不出主进程，只给一次性 path token + 文件名 */
export interface IcsFilePickResult {
  canceled: boolean
  /** 主进程签发的路径令牌（dialog-path-token：TTL 10 分钟、容量 20、peek 不消费） */
  token?: string
  /** 仅用于界面展示的文件名（不含目录） */
  fileName?: string
}

/**
 * SEC-16-09：AGENT_SET_CALENDAR_CONFIG 入参。写入通道收紧：
 * - paths 现在是 **path token 数组**（AGENT_PICK_ICS_FILE 签发），不再是绝对路径；
 *   主进程 peek 解析出真实路径后才落库，渲染端伪造的句柄一律被拒。
 * - removePaths 是要移除的文件（传 getCalendarConfig 回读的绝对路径）；
 *   移除不产生任何读取，不受令牌约束。
 */
export interface CalendarConfigPatch {
  enabled?: boolean
  paths?: string[]
  removePaths?: string[]
}

// ---------- Channels（IM Bot 网关：Telegram/飞书/钉钉/Slack/Discord） ----------
export type ChannelType = 'telegram' | 'feishu' | 'dingtalk' | 'slack' | 'discord'
export const CHANNEL_TYPES: readonly ChannelType[] = ['telegram', 'feishu', 'dingtalk', 'slack', 'discord']

export type ChannelStatus = 'stopped' | 'starting' | 'running' | 'error'

/**
 * 网关统一配置（渲染端永远拿到空串密钥，是否已配置看 hasPrimarySecret/hasSecondarySecret）。
 *
 * 凭证字段说明：
 * - Telegram: primary = Bot Token
 * - Discord:  primary = Bot Token
 * - Slack:    primary = Bot Token (xoxb-) ; secondary = App-Level Token (xapp-, Socket Mode)
 * - 飞书:     appId = App ID（非密钥） ; secondary = App Secret
 * - 钉钉:     appId = App Key（非密钥） ; secondary = App Secret
 */
export interface ChannelConfig {
  type: ChannelType
  enabled: boolean
  /** 主凭据是否已配置（Token/App Secret/Bot Token 等） */
  hasPrimarySecret: boolean
  /** 次凭据是否已配置（Slack appToken / 飞书&钉钉 appSecret） */
  hasSecondarySecret: boolean
  /** 飞书 App ID / 钉钉 App Key（非密钥，明文存） */
  appId: string
  /** 逗号分隔的用户/群 ID 白名单（统一字符串，空=拒绝所有，fail closed） */
  whitelist: string
  /** 绑定助手（systemPrompt/技能/知识库来源） */
  assistantId: string
  /** 目标模型；为空时回退绑定助手的默认模型 */
  providerId: string
  model: string
  /** true=远程消息走 Agent ReAct（含工具调用），默认普通问答 */
  agentMode: boolean
}

export interface ChannelStatusEvent {
  type: ChannelType
  status: ChannelStatus
  lastError: string | null
}

// ---------- 沙箱（v2 批次八：沙箱基础层） ----------
export interface SandboxFileMeta {
  id: string
  name: string
  size: number
  createdAt: number
  // v2 批次九（迷你应用）：应用化元数据
  icon: string // emoji，默认 📦
  description: string // 可空
  isApp: boolean // true=迷你应用，false=普通沙箱产物
}

// ---------- 成品文件（v67 artifacts 表；文件本体存 data/generated/） ----------
/**
 * PPTX / DOCX / XLSX / Markdown / PDF
 * - xlsx 由 SheetJS CE 生成（不做单元格样式）
 * - pdf 由 Electron printToPDF 生成（复用 htmlToPdf 队列，A4/带页码）
 */
export type ArtifactKind = 'pptx' | 'docx' | 'xlsx' | 'md' | 'pdf'

export interface ArtifactMeta {
  id: string
  kind: ArtifactKind
  /** 模型给的标题（已清洗，展示用） */
  title: string
  /** 磁盘文件名（含扩展名，落在 DATA_DIR/generated/ 下） */
  fileName: string
  /** 相对 DATA_DIR 的路径（`generated/xxx.pptx`），复用文件模块的另存为/打开/定位 */
  relPath: string
  /** 字节数 */
  size: number
  createdAt: number
  /** 生成它的会话；非 Agent 路径为 null */
  conversationId: string | null
  /** 生成它的运行标识（幂等键之一）；非 Agent 路径为 null */
  requestId: string | null
  stepIndex: number | null
}

export interface ArtifactPptxOutlineSlide {
  title: string
  lines: string[]
}

/** xlsx 预览：SheetJS 读回后的纯文本行数组（首行为表头） */
export interface ArtifactXlsxSheetPreview {
  name: string
  rows: string[][]
  /** 原始行/列数，用于界面提示「仅展示前 N 行 / M 列」 */
  totalRows: number
  totalCols: number
  truncated: boolean
}

/**
 * 产物预览。注意：pptx 只给**文字大纲**——离线环境没有可靠的 .pptx 渲染器，
 * 这里不承诺还原版式（界面文案也不许说"预览成品"）。
 * docx 给 mammoth 转出的**只读 HTML**，渲染端必须放进不带 allow-scripts 的 sandbox iframe。
 * xlsx 给按行列上限截断后的纯文本表格，只用于看内容，不还原列宽/合并/样式。
 */
export interface ArtifactPreview {
  id: string
  kind: ArtifactKind
  /** 磁盘文件已不在（被用户/杀软/清理工具删掉） */
  missing: boolean
  /** pptx：按页提取的文字；顺序与文件中的页序一致 */
  slides?: ArtifactPptxOutlineSlide[]
  /** md：正文 */
  markdown?: string
  /** docx：mammoth 转出的 HTML（空串＝转换失败）；只可放进无脚本沙箱渲染 */
  html?: string
  /** xlsx：工作表内容（最多 10 张、每张最多 200 行 × 30 列） */
  sheets?: ArtifactXlsxSheetPreview[]
  /** 预览读取失败时的可见原因（xlsx 用；界面必须显式展示，不许静默空表） */
  error?: string
  /** 内容过长被截断 */
  truncated?: boolean
}

/**
 * 产物全文读取结果（md 导出 PDF 专用）。
 * 与 `file:read`（256KB 截断）、`artifact:preview`（20 万字符截断）刻意分开：
 * 导出 PDF 时**超限必须拒绝**，绝不能拿截断后的正文去打印——那等于静默丢半篇。
 */
export interface ArtifactTextResult {
  ok: boolean
  error?: string
  /** 全文（utf8）；仅在 ok 时存在 */
  text?: string
}

/** 产物导出 PDF 的结果：取消不是错误（canceled=true），失败才给 error */
export interface ArtifactPdfExportResult {
  ok: boolean
  error?: string
  canceled?: boolean
  /** 用户选择的目标路径；仅成功时存在 */
  path?: string
}

/** 多文件项目（v70）：目录形态产物，不是单个文件 */
export interface ProjectFileEntry {
  /** 项目内相对路径（POSIX 分隔符） */
  path: string
  sha256: string
  size: number
}

export interface ProjectMeta {
  id: string
  name: string
  /** DATA_DIR/generated/projects/ 下的目录名（同名时带 -2/-3） */
  dirName: string
  fileCount: number
  totalBytes: number
  createdAt: number
  /** 相对 DATA_DIR 的定位路径，供 file:open-location 使用 */
  relPath: string
}

/** 项目预览：只承诺清单与入口文本，不承诺整站（css/js/图片无本地静态服务） */
export interface ProjectPreview {
  id: string
  name: string
  dirName: string
  relPath: string
  fileCount: number
  totalBytes: number
  files: Array<{ path: string; size: number }>
  /** 根目录 index.html（≤300KB；超出截断并置 truncated） */
  indexHtml?: string
  /** 根目录 README.md 正文（≤200KB） */
  readme?: string
  truncated?: boolean
}

/** 工具审批弹窗语义化预览字段（构造见 src/shared/tool-preview.ts） */
export interface ApprovalPreviewField {
  /** i18n key 后缀：渲染端映射 agent.approval.field.<key>，缺失回退显示原始值 */
  key: string
  value: string
  /** true=等宽 pre 块展示（代码/命令/长文本） */
  mono?: boolean
  /** 来自工具 inputSchema 的字段标题/描述摘要；存在时优先于 i18n/原始 key 作为标签 */
  label?: string
  /** 来自工具 inputSchema 的完整描述（悬停提示） */
  description?: string
}

/** 工具调用审批请求（主进程 → 渲染端全局弹窗） */
export interface ToolApprovalRequestEvent {
  approvalId: string
  requestId: string
  conversationId: string
  toolName: string
  /** 命令全文（shell_exec）或参数 JSON 摘要（其它 confirm 工具） */
  command: string
  /** 执行目录（shell_exec 时有值） */
  cwd?: string
  /** 风险原因 code，渲染端映射 i18n：agent.approval.reason.<code> */
  reason: string
  /** confirm=需用户确认；deny 不走弹窗（保留字段以备扩展） */
  risk?: 'danger' | 'custom'
  /** 强制逐次确认：会话白名单不生效，弹窗不提供「总是允许」 */
  forceConfirm?: boolean
  /** 语义化预览字段（MCP 等非 shell 工具）；存在时渲染端替代 command 块展示 */
  fields?: ApprovalPreviewField[]
  /** shell 命令危险片段字符区间（对 command 下标），渲染端标红 */
  highlights?: Array<{ start: number; end: number }>
}

export interface ToolApprovalResponsePayload {
  approvalId: string
  approved: boolean
  /** 勾选「本次会话总是允许」：后续同会话同工具名直接放行（不落库） */
  alwaysAllow?: boolean
}

/** 审批落库的判定结果（只用于审计，不参与执行控制） */
export type ApprovalDecision = 'auto_allow' | 'user_approve' | 'user_deny' | 'timeout_deny' | 'policy_deny'
/** 审批范围：单次 / 本次会话白名单（当前没有永久白名单） */
export type ApprovalScope = 'once' | 'session'

/** 审计写入所需的调用上下文（事件本身没有这些字段，由引擎补齐） */
export interface ApprovalAuditContext {
  assistantId?: string | null
  stepIndex?: number
  toolCallId?: string
  toolId?: string
  argsJson?: string | null
  requestedAt?: number
  /**
   * settle 时回写审计账本。由引擎注入 `recordApprovalDecision`，
   * tool-approval 因此不直接 import DB/repo —— 审批单元测试不该被 electron/portable 拉下水。
   */
  record?: (input: ApprovalAuditWriteInput) => void
}

/** createApproval 决定落账时交给引擎回调的载荷（与 approval-audit 的 RecordApprovalInput 同形） */
export interface ApprovalAuditWriteInput {
  requestId: string
  conversationId: string
  toolName: string
  decision: ApprovalDecision
  reasonCode: string
  scope: ApprovalScope
  argsDigest: string
  argsJson: string | null | undefined
  context: Omit<ApprovalAuditContext, 'record'>
  emit: (channel: string, payload: unknown) => void
}

/** approval_events 写入行（repo 内部使用） */
export interface ApprovalEventInput {
  requestId: string
  conversationId: string
  assistantId: string | null
  stepIndex: number | null
  toolCallId: string | null
  toolId: string
  toolName: string
  decision: ApprovalDecision
  reasonCode: string | null
  scope: ApprovalScope
  argsDigest: string | null
  argsRedacted: string | null
  actor: string
  requestedAt: number
  decidedAt: number
}

/**
 * 审批明细屏的查询入参（P0-2c-3）。
 * `limit` 在 IPC 层用 zod 封顶 100——这一屏**永远分页取**，不接受"一次拉全表"；
 * `from`/`to` 是 `created_at` 的毫秒闭区间（渲染端按本地日界换算后传入）。
 */
export interface ApprovalAuditQuery {
  offset: number
  limit: number
  conversationId?: string
  decision?: ApprovalDecision
  from?: number
  to?: number
}

/**
 * 审批明细屏的一行（只含可展示字段）。
 * 没有原始参数、没有工具结果：`argsRedacted` 是唯一参数来源，`argsDigest` 只做短哈希。
 */
export interface ApprovalAuditRow {
  id: string
  conversationId: string
  assistantId: string | null
  stepIndex: number | null
  toolId: string
  toolName: string
  decision: ApprovalDecision
  reasonCode: string | null
  scope: ApprovalScope
  /** 参数指纹（完整哈希）；界面只展示前 10 位，并注明不能还原内容 */
  argsDigest: string | null
  /** 写库前已脱敏的参数摘要；绝不回填/重拼原始参数 */
  argsRedacted: string | null
  actor: string
  requestedAt: number
  decidedAt: number
  /** 记录落库时间（= decidedAt）：列表排序与时间筛选都按这一列 */
  createdAt: number
}

/** 审批明细屏的一页（hasMore=还有下一页；不做总数统计，避免每次翻页多扫一遍全表） */
export interface ApprovalAuditPage {
  rows: ApprovalAuditRow[]
  hasMore: boolean
}

/** 审批明细导出格式：JSON 面向脚本，CSV 面向表格 */
export type ApprovalExportFormat = 'json' | 'csv'

/**
 * 审批明细导出入参：与屏幕筛选同口径（会话/决定/时间范围）。
 * 不含分页字段——导出由主进程按固定页大小收集，并受独立硬上限约束。
 */
export interface ApprovalExportQuery {
  format: ApprovalExportFormat
  conversationId?: string
  decision?: ApprovalDecision
  from?: number
  to?: number
}

/**
 * 审批明细导出结果：取消时没有文件路径；成功时带上实际行数与是否截断，
 * 界面必须如实提示"只导出了前 N 行"，不许静默截断。
 */
export type ApprovalExportResult =
  | { ok: true; canceled: true }
  | {
      ok: true
      canceled?: false
      path: string
      exportedRows: number
      truncated: boolean
      maxRows: number
    }

/** 审批审计写失败广播（主进程 → 渲染端；只提示一次，不阻断工具执行） */
export interface ApprovalAuditWarnEvent {
  at: number
  failures: number
}

// ---------- 发送请求 ----------
export interface ChatTarget {
  providerId: string
  model: string
}

/**
 * 模型策略：主对话选模型的路由规则
 * - cloudOnly    线上模型模式：用户指定的云端 provider 不动
 * - localOnly    本地模型模式：只走 Ollama，硬件选模
 * - cloudPrimary 线主本从模式：云端为主，简单任务分流 Ollama
 * - localPrimary 本主线从模式：Ollama 为主，明确失败降级云端
 * 存 app_config 表 key='model_strategy'，值是这个枚举字符串。
 */
export type ModelStrategy = 'cloudOnly' | 'localOnly' | 'cloudPrimary' | 'localPrimary'

export interface SendMessagePayload {
  requestId: string
  conversationId: string
  assistantId: string | null
  content: string
  targets: ChatTarget[] // 1 个=单模型；多个=一问多答并行对照
  agentMode?: boolean // true=走 Work Agent ReAct 循环；false/省略=普通对话
  attachments?: ChatAttachment[] // 图片/文档附件
  /** 无人值守场景（如 IM 通道）：需人工确认的工具不弹窗等待，直接返回错误 */
  unattended?: boolean
  /** 引用回复：本条用户消息引用的同会话另一条消息 id */
  replyToId?: string | null
  /** @ 引用的知识库 id 列表（从 attachments 中提取，仅发送时有效） */
  kbRefs?: string[]
  /**
   * P1-5：流程模板确认的**本轮**工具授权（渲染端提供，后端必须复核）。
   * 只会在 agentMode + `agent.perRunToolGrant` 打开时生效；关闭时后端忽略这个字段。
   */
  toolGrant?: RunToolGrant
  /**
   * 路线②阶段 3：主进程从模板能力引用翻译出的软提示，渲染端不传、不参与 schema。
   * 仅作上下文参考，不授予任何工具权限；无 grant / 无能力引用时为空串。
   */
  capabilityHint?: string
  /**
   * 路线②阶段 4：模板能力引用清单（与 capabilityHint 同源，主进程生成，渲染端不传）。
   * 随 DONE 事件回传供界面核验"这轮用了模板的哪些能力"；无 grant / 无引用时不带。
   */
  capabilityRefs?: RunbookRef[]
}

/** P1-5：一次 run 的授权草稿（来自模板确认页的勾选） */
export interface RunToolGrant {
  /** 来源模板；续跑时用它与模板当前勾选比对 */
  runbookId: string
  /** 本轮勾选确认的工具 id（可能含缺工具；后端逐条复核，越权直接拒绝启动） */
  toolIds: string[]
}

/**
 * v75：run 起点的有效工具集快照，写 `conversation_runs.tool_scope_json`。
 * `mode='assistant'` 表示这一轮没有 per-run 收窄（E = 助手基线），与旧 run 同一口径。
 */
export interface RunToolScope {
  v: 1
  mode: 'assistant' | 'runbook'
  runbookId?: string
  toolIds: string[]
}

/** 聊天附件（图片或文档） */
export interface ChatAttachment {
  type: 'image' | 'text' | 'kb'
  name: string
  mimeType: string
  size: number
  /** image: base64 data URL (data:image/png;base64,...) | text: 文件文本内容 | kb: 空串 */
  data: string
  /** kb 类型时必填：知识库 id */
  kbId?: string
}

/** 聊天附件的结构化文档解析回执（主进程 PDF/DOCX/XLSX/HTML → 纯文本） */
export interface AttachmentDocumentParseResult {
  text: string
  title: string
}

export interface RegeneratePayload {
  requestId: string
  conversationId: string
  assistantId: string | null
  messageId: string // 要重新生成的 assistant 消息 ID
  targets: ChatTarget[]
}

/** 改参重跑 / 编辑用户消息后重发：删除旧回复，用新参数重新请求 */
export interface ResendPayload {
  requestId: string
  conversationId: string
  assistantId: string | null
  messageId: string // 用户消息 ID
  content?: string // 编辑后的新内容（不传则用原内容）
  targets: ChatTarget[]
}

/**
 * P1-3a 续跑：拦下这次续跑的原因（渲染层按静态四语键显示，不读主进程文案）。
 * 每一项都是 fail-closed：宁可让用户重新开始，也不在"事实已经变了"的前提下接着跑。
 */
export type ChatResumeBlockCode =
  | 'RESUME_ANCHOR_MISSING'
  | 'RESUME_ARTIFACTS_MISMATCH'
  | 'RESUME_TOOLS_EXECUTED'
  | 'RESUME_WORKSPACE_CHANGED'
  /** v81：同目录但受控文件内容与起点指纹不一致 */
  | 'RESUME_WORKSPACE_FILES_CHANGED'
  /** v81：起点指纹坏/降级或当前目录扫不全 ⇒ fail-closed */
  | 'RESUME_WORKSPACE_FINGERPRINT_UNAVAILABLE'
  | 'RESUME_TOOL_PERMISSIONS_CHANGED'
  /** P1-5：模板勾选在中断后被改/模板被删 ⇒ 要求重开一轮 */
  | 'RESUME_TOOL_GRANT_CHANGED'
  /** P1-5：助手把 run 已确认的工具收回了 */
  | 'RESUME_TOOL_PERMISSIONS_REVOKED'
  /** P1-5：已确认的工具现在不在注册表（工具被删/MCP 未启动） */
  | 'RESUME_TOOL_UNAVAILABLE'
  | 'RESUME_TARGET_MISSING'

/**
 * 续跑候选（只读 DB 得出，不依赖运行时内存注册表——打开会话时那边会被清掉）。
 * `state='blocked'` 时入口仍要显示，但按钮禁用并给出原因；这比"悄悄不显示"更诚实。
 */
export interface ChatResumeCandidate {
  /** 被中断/失败的那次 run（续跑会用新 requestId，旧行保留作审计） */
  requestId: string
  conversationId: string
  /** 接着跑的步号（= 已完成的步数 + 1） */
  nextStep: number
  /** 锚定的用户消息（续跑不重复插入它） */
  userMessageId: string
  /**
   * 这一条候选来自哪种结局（P1-3c）：
   * - interrupted：上次进程中断，接着往下跑；
   * - failed：上次失败停在模型步，只重跑失败的那一步。
   */
  kind: 'interrupted' | 'failed'
  state: 'ready' | 'blocked'
  /** 仅 blocked */
  code?: ChatResumeBlockCode
}

/** 续跑请求：requestId 是**新**的（流事件按它归组），resumeFromRequestId 是被接续的旧 run */
export interface ResumeChatPayload {
  requestId: string
  conversationId: string
  resumeFromRequestId: string
}

export interface ChatChunkEvent {
  requestId: string
  targetIndex: number
  messageId: string
  delta: string
}

export interface ChatDoneEvent {
  requestId: string
  targetIndex: number
  messageId: string
  fullContent: string
  /** 知识库引用来源（RAG 检索命中的 chunk 元信息） */
  sources?: MessageSource[]
  /**
   * 落定状态：省略＝旧口径的成功；'aborted'＝用户主动停止（流式占位仍走 done 通道推送，
   * 但渲染层据此记 aborted，不再当成"回复已完成"弹通知或聚焦摘要）。
   */
  status?: 'done' | 'aborted'
  /**
   * 路线④阶段3：本轮发生「云端明确不可达 → 回落本地 Ollama」时附带回落信息，
   * 让渲染层可提示用户这次回答实际由本地模型产出（正常完成时为 undefined）。
   */
  fallback?: {
    reasonCode: 'cloud_unreachable_to_local'
    reason: string
    providerId: string
    model: string
  }
  /** 路线④阶段4：本轮路由来源与原因快照（成功完成时携带；界面按 reasonCode 上屏路由原因） */
  routeMeta?: ChatRouteMeta
}

/** 智能标题后台生成完成事件（主进程广播，渲染端就地更新会话列表） */
export interface ConversationTitleEvent {
  conversationId: string
  title: string
}

export interface ChatErrorEvent {
  requestId: string
  targetIndex: number
  messageId: string
  error: string
}

/**
 * 会话运行态（B-2/D4）：主进程注册表的快照与增量事件共用这一形状。
 * `state='idle'` 是**移除**信号（运行结束/失败角标被清除），不是一种可见状态。
 * 只带身份与状态，不带任何消息内容（事件会广播到所有渲染窗口）。
 */
export type ChatRuntimeState =
  | 'running'
  | 'pending_approval'
  | 'failed'
  | 'interrupted'
  | 'idle'

/**
 * 运行阶段（v66 检查点）：回答"进程倒下时正处在哪一步"。
 * `preparing`=循环还没开始；`model`=正在调模型；`tools`=正在执行工具；`approval`=等人工审批；
 * `final`=正在生成最终回答（含超步降级那一发）。
 */
export type ChatRunStage = 'preparing' | 'model' | 'tools' | 'approval' | 'final'

/**
 * 重启对账后的续跑判定（v66）：`resumable`=中断点之前没有工具副作用，可从边界继续；
 * `restart`=已经进过工具步（或没有检查点），只能整轮重来。P1-3e 起启动后只自动续 `resumable` 的 interrupted。
 */
export type ChatRunResume = 'resumable' | 'restart'

export interface ChatRuntimeStateEvent {
  /** 与未读事件共用一个通道，靠这个字段区分；运行态事件可以不带（历史形状不变） */
  kind?: 'runtime'
  conversationId: string
  /** 已清除/无归属时可为 null（当前实现总带 requestId） */
  requestId: string | null
  /** 只在新建运行时必填；后续状态迁移沿用首次登记的值 */
  mode?: 'chat' | 'agent'
  state: ChatRuntimeState
  startedAt?: number
  /** 这次状态变更的时间戳（界面不需要排序，只用于诊断） */
  at: number
  /** 待确认的审批数（state='pending_approval' 时 >0） */
  pendingApprovals?: number
  errorCode?: string
  /** v66：当前阶段；老记录/历史事件没有这一项（不编造） */
  stage?: ChatRunStage
  /** v66：已完成的步数边界（第几步之前的工作已经落库） */
  stepsDone?: number
  /** v66：只有 state='interrupted' 才有——中断后能不能接着跑 */
  resumeState?: ChatRunResume
}

/**
 * 会话未读（B-4）：与运行态共用 `CHAT_RUNTIME_STATE_EVENT` 通道与 `CHAT_GET_RUNTIME_STATES` 快照。
 * 不另开订阅，也不在渲染端二次推导——DB 的 `conversations.unread` 是唯一事实源，
 * 这里只是它的一份投影。
 */
export interface ChatUnreadEvent {
  kind: 'unread'
  conversationId: string
  /** true=有未读的助手消息；false=已读（渲染端镜像里移除） */
  unread: boolean
  at: number
}

/** 运行态 + 未读的联合事件形状（同一通道）。 */
export type ChatConversationStateEvent = ChatRuntimeStateEvent | ChatUnreadEvent

/** B-4：渲染端上报「这扇窗此刻是不是真的在读某个会话」。 */
export interface ChatReadStateReport {
  /** 当前显示的会话；null＝没有会话可见（切走/模块卸载） */
  conversationId: string | null
  /** document.hasFocus() */
  focused: boolean
  /** !document.hidden */
  visible: boolean
}

/** 上报的返回：清读之后该会话的未读真相（渲染端拿它对齐本地镜像，避免和快照赛跑）。
 *  null＝此刻问不到（锁屏时库是关的），渲染端跳过对齐、保持现状。 */
export interface ChatReadStateResult {
  ok: true
  unread: boolean | null
}

// ---------- 快捷浮窗 ----------
export type PopupMode = 'quick' | 'selection'

/** 选区助手动作（浮条按钮与浮窗动作芯片共用） */
export type SelectionAction = 'translate' | 'summary' | 'polish' | 'ask'

/**
 * 截图入口的目标：
 * window=当前活动窗口（Windows），screen=鼠标所在显示器整屏（Windows/macOS），
 * region=浮窗内框选的矩形（两平台都可）。
 */
export type ScreenshotTarget = 'window' | 'screen' | 'region'

/** 区域框选的逻辑像素矩形（相对目标 display 的原点） */
export interface ScreenshotRect {
  x: number
  y: number
  width: number
  height: number
}

/** 截图失败原因码（上屏文案按静态四语键映射，码本身不直接给用户看） */
export type ScreenshotFailCode =
  | 'unsupported-platform' // Windows / macOS 之外
  | 'locked' // 锁屏期间拒绝捕获
  | 'no-window' // 没有可捕获的前台窗口（桌面/任务栏/已最小化）
  | 'permission' // 系统拒绝屏幕捕获
  | 'empty' // 捕获成功但画面为空
  | 'black' // 捕获到全黑帧（隐藏/受保护/未渲染的窗口）
  | 'too-large' // 超过附件 10MB 上限
  | 'cancelled' // 用户取消区域框选
  | 'failed' // 其它异常（已记日志）

export interface ScreenshotCaptureSuccess {
  ok: true
  target: ScreenshotTarget
  /** 已按附件链路规整好的图片附件（data URL），可直接进浮窗附件栏 */
  attachment: ChatAttachment
  width: number
  height: number
}

export interface ScreenshotCaptureFailure {
  ok: false
  code: ScreenshotFailCode
  /** 仅排障用；不直接上屏 */
  detail?: string
}

export type ScreenshotCaptureResult = ScreenshotCaptureSuccess | ScreenshotCaptureFailure

/** 区域框选会话：浮窗临时铺满该 display，渲染层按逻辑坐标画框 */
export type BeginRegionSelectResult =
  | {
      ok: true
      display: { x: number; y: number; width: number; height: number; scaleFactor: number }
    }
  | { ok: false; error: string }

export interface PopupPayload {
  mode: PopupMode
  text?: string // selection 模式下取到的选中文本
  /** selection 模式下入口指定的动作；存在时浮窗就绪后自动执行（应用内划词浮条带此参） */
  action?: SelectionAction
  /** P1-4：截图入口带进来的待发图片（先在附件栏可见、可删，再由用户发送） */
  screenshot?: ChatAttachment
  /** P1-4：截图失败原因（浮窗上屏，不静默） */
  screenshotError?: ScreenshotFailCode
  /** P1-4：热键已按下、捕获还在路上——浮窗先出并显示"正在捕获" */
  capturing?: boolean
  ts: number
}

export interface PopupConfig {
  quickEnabled: boolean
  selectionEnabled: boolean
  /** 截图进对话（P1-4：Windows 窗口/整屏，macOS 整屏，双平台区域框选） */
  screenshotEnabled: boolean
  quickAccelerator: string // Electron accelerator 字符串（可在设置中自定义）
  selectionAccelerator: string
  screenshotAccelerator: string
  /** 当前平台是否支持截图（只读派生值；setConfig 不接受它） */
  screenshotSupported: boolean
}

/** 设置浮窗配置（含自定义快捷键）的返回结果；error 为机器可读错误码 */
export interface PopupSetConfigResult {
  ok: boolean
  /** occupied=快捷键被占用/无效；same=两个快捷键相同 */
  error?: 'occupied' | 'same'
  /** occupied 时注册失败的 accelerator */
  accel?: string
  config: PopupConfig
}

// ---------- License 授权 ----------
export type LicensePlan = 'free' | 'pro' | 'enterprise'

export interface LicensePayload {
  version: number
  license_id: string
  owner: string
  issued_at: number
  /** 使用截止：到点后付费能力失效 */
  expires_at: number
  /** 更新截止（v2 起参与签名）；缺失 = 历史许可证，更新权益回退 expires_at */
  updates_until?: number
  plan: LicensePlan
  features: string[]
}

/** U-11 服务端在线复核状态（状态票 + 席位/宽限期） */
export interface LicenseOnlineStatus {
  status: 'active' | 'grace' | 'blocked' | 'unknown'
  reason?: string
  seats?: number
  seatIndex?: number
  validUntil?: number
  graceUntil?: number
  checkedAt?: number
}

export interface LicenseStatus {
  valid: boolean
  payload?: LicensePayload
  error?: string
  signatureOk: boolean
  /** 使用截止是否已过 */
  expired: boolean
  /** 更新期是否已结束（有效更新期 = max(许可证, 本机高水位)；两者都没有时恒 false） */
  updatesExpired: boolean
  /** 有效更新截止（许可证自带值与本机高水位取较晚者；历史许可证回退为 expires_at） */
  updatesUntil?: number
  /** 服务端在线复核状态；离线票据未配置时为 unknown，不影响本地授权 */
  online?: LicenseOnlineStatus
}

// ---------- 卡密在线激活 ----------
/** 激活失败的稳定错误码：客户端据此走 i18n 差异化提示，不依赖服务端中文文案 */
export type ActivationErrorCode =
  | 'EMPTY_CODE' // 未输入卡密
  | 'FINGERPRINT_UNAVAILABLE' // 本机读不到硬盘序列号
  | 'NETWORK_UNREACHABLE' // 连不上激活服务器（断网/DNS/拒绝连接）
  | 'NETWORK_TIMEOUT' // 请求超时
  | 'RATE_LIMITED' // 触发限速
  | 'CODE_LOCKED' // 卡密失败次数过多被临时锁定
  | 'CODE_FORMAT_INVALID' // 卡密格式不对
  | 'CODE_NOT_FOUND' // 卡密不存在
  | 'ALREADY_BOUND_OTHER' // 卡密已绑定其他硬盘
  | 'FINGERPRINT_INVALID' // 服务端认为指纹格式非法（客户端过旧）
  | 'FINGERPRINT_MISMATCH' // 自助解绑：当前硬盘与卡密绑定不一致（服务端拒绝）
  | 'ISSUE_FAILED' // 服务端签发 license 失败
  | 'SERVER_ERROR' // 其他 5xx / 未知服务端错误
  | 'INVALID_LICENSE' // 下发的 license 未通过本地验签/指纹比对

export type ActivationResult =
  | {
      ok: true
      status: LicenseStatus
      /** license 原文，供 IPC 层落盘 */
      license: string
      /** U-11 服务端随证下发的短期在线状态票 */
      attestation?: string
    }
  | { ok: false; code: ActivationErrorCode; detail?: string }

/** 自助解绑结果（U-11）：changed=false = 服务端本就无绑定关系（幂等成功，本地授权不动） */
export type UnbindOnlineResult =
  | { ok: true; changed: boolean }
  | { ok: false; code: ActivationErrorCode; detail?: string }

// ---------- 自动更新 ----------
export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'unavailable'
  | 'downloading'
  | 'downloaded'
  | 'error'
  /** 许可证更新期已结束：应用内不再检查/下载/安装新版本（当前版本继续可用） */
  | 'updates-ended'

export interface UpdateInfo {
  /** package.json version */
  currentVersion: string
  /** 是否为 electron-builder 打包版本（dev 环境返回 false） */
  isPackaged: boolean
  /** 是否为 portable 格式（非 NSIS installer） */
  isPortable: boolean
  /** 自动更新开关是否开启（持久化于 app_config） */
  autoUpdateEnabled: boolean
  /** 有效更新期是否已结束（含本机高水位；两者都没有时恒 false） */
  updatesExpired: boolean
}

export interface UpdateEvent {
  status: UpdateStatus
  /** 新版本号（available/downloading/downloaded 时有值） */
  newVersion?: string
  /** 下载进度 0-100（downloading 时有值） */
  progress?: number
  /** 下载总字节 */
  totalBytes?: number
  /** 已下载字节 */
  downloadedBytes?: number
  /** 便携版手动下载页地址（available 且便携版时有值；应用内不会自动下载该包） */
  downloadUrl?: string
  /** 错误信息 */
  error?: string
}

// ---------- 加密 ----------
export type EncryptionMode = 'none' | 'db' | 'field'

/**
 * 字段凭据的保护方式。与 `EncryptionMode`（DB 级是否加密）正交：
 * - `master`：字段密钥由主密码派生（mode='db'）；
 * - `keychain`：字段密钥由 OS 钥匙串封装（mode 仍是 'none'）；
 * - `unprotected`：源码固定混淆密钥，仅作兼容，不是机密性边界。
 */
export type CredentialProtection = 'unprotected' | 'keychain' | 'master'

export interface EncryptionStatus {
  mode: EncryptionMode
  /** 「此刻有没有可用的密钥」——none 模式恒 true（没东西要解锁），db 模式锁定时 false */
  unlocked: boolean
  /** DB 是否已加密（sqlcipher 开启）＝只看模式，与解锁无关 */
  dbEncrypted: boolean
  /** 字段现在能不能加解密（none 模式是固定弱密钥，不是安全保障；§195） */
  fieldEncrypted: boolean
  /**
   * 当前主密码是否已验证通过。§359：这一发过去算的是 `hasKey()`，而它在 none 模式恒 true
   * ⇒ 一把主密码都没设过的库会被告知「主密码已验证通过」。现在只看 db 档且已解锁。
   * 合法组合（闸门 tests/encryption-status-shape-gate-359.test.ts 逼桩与代码一起对齐）：
   *  `mode:'none'` ⇒ 本字段必为 false（与 `dbEncrypted`/`kdfN:null`/`kdfAtCurrentTier:false` 同批）；
   *  `mode:'db'`   ⇒ 本字段＝`unlocked`。
   */
  masterPasswordVerified: boolean
  /** 库的主密码 scrypt 档位 N（SEC-32②）；无密码模式为 null */
  kdfN: number | null
  /** 该库是否已用现行档位（false ⇒ 改一次密码即自动升档） */
  kdfAtCurrentTier: boolean
  /** 字段凭据当前保护方式；老库缺省为 'unprotected' */
  credentialProtection: CredentialProtection
  /** 当前平台能否用 Electron safeStorage 封装字段密钥 */
  keychainAvailable: boolean
}

/** 主密码解锁 / 恢复码重置的统一返回：成功仅 ok；失败带错误与主进程限流信息 */
export interface AuthResult {
  ok: boolean
  error?: string
  /** 本次失败是否触发了限流锁定（区别于普通密码错误） */
  locked?: boolean
  /** 距下次可尝试的剩余毫秒（锁定中或刚触发锁定时有意义） */
  retryAfterMs?: number
  /** 当前桶连续失败次数（供 UI 提示剩余尝试机会） */
  attempts?: number
}

/** ENCRYPTION_AUTH_STATUS 返回：解锁与恢复两个桶各自的限流状态 */
export interface AuthLockState {
  unlock: { retryAfterMs: number; attempts: number }
  recover: { retryAfterMs: number; attempts: number }
}

// ---------- Agent 定时提醒 ----------

export type ReminderStatus = 'pending' | 'fired' | 'cancelled' | 'missed'

/** 循环提醒规则（3 种 kind 覆盖日常场景，不做 cron 表达式） */
export type ReminderRepeatRule =
  | { kind: 'daily'; intervalDays: number }
  | { kind: 'weekly'; weekdays: number[] }
  | { kind: 'monthly'; dayOfMonth: number }
  | { kind: 'cron'; expression: string }

/** 一次性/循环提醒条目（reminder 工具创建，scheduler 到点触发或重排下一次） */
export interface ReminderRecord {
  id: string
  text: string
  /** 触发时间（epoch ms） */
  fireAt: number
  status: ReminderStatus
  conversationId: string | null
  createdAt: number
  /** 循环规则（无=一次性，到点 fired；有=到点重排为下次 pending） */
  repeatRule?: ReminderRepeatRule
}

/** 历史分页查询：终态三选一（省略=全部），offset 游标 + limit 截断 */
export interface ReminderHistoryQuery {
  status?: 'fired' | 'missed' | 'cancelled'
  limit?: number
  offset?: number
}

/** 历史分页结果：只回一页 + hasMore，不做 COUNT（与审批审计同口径） */
export interface ReminderHistoryPage {
  items: ReminderRecord[]
  hasMore: boolean
  offset: number
  limit: number
}

/** REMINDER_FIRED 广播载荷；missed>0 表示重启后补发的过期提醒汇总 */
export interface ReminderFiredPayload {
  id?: string
  text?: string
  fireAt?: number
  /** 启动恢复时一次性补发的 missed 条数（>0 时无单条字段） */
  missed?: number
}

/** REMINDER_CREATE 入参（渲染端右键「提醒我」直建；时间由渲染端预设纯函数算好） */
export interface ReminderCreatePayload {
  text: string
  /** 触发时间（epoch ms，主进程二次校验 >now 且 ≤now+30d） */
  fireAt: number
  /** 来源会话（可空） */
  conversationId?: string | null
  /** 循环规则（可空，循环提醒首次触发时间仍受 30 天上限） */
  repeatRule?: ReminderRepeatRule
}

/** REMINDER_RESCHEDULE 入参（提醒中心历史 tab missed/cancelled 行「重新安排」） */
export interface ReminderReschedulePayload {
  id: string
  fireAt: number
  repeatRule?: ReminderRepeatRule
}

/** REMINDER_UPDATE 入参（提醒中心 pending 行编辑：改时间/文本/规则）；
 *  repeatRule: undefined=不改，null=清除变一次性，对象=改循环规则 */
export interface ReminderUpdatePayload {
  id: string
  text?: string
  fireAt?: number
  repeatRule?: ReminderRepeatRule | null
}

/** REMINDER_RESCHEDULE_NEXT 入参（历史 tab missed 循环行「重新安排」一键重算回 pending） */
export interface ReminderRescheduleNextPayload {
  id: string
}

export interface UnlockPayload {
  /** 用户输入的主密码（空字符串=无密码模式） */
  password: string
}

// ---------- 隐私锁 ----------
export type LockState = 'unlocked' | 'locked'

export interface LockStatus {
  state: LockState
  /** 上次解锁时间（ms） */
  lastUnlockedAt: number
  /** 自动锁屏超时（ms），0=永不自动锁 */
  autoLockTimeout: number
}

export interface LockStateEvent {
  state: LockState
  reason: 'manual' | 'auto-timeout' | 'app-hidden' | 'os-sleep'
}

// ---------- 平台管家 ----------
export interface HealthReport {
  dbIntegrity: { ok: boolean; details: string }
  orphanMessages: number
  orphanChunks: number
  kbCount: number
  totalMessages: number
  totalConversations: number
  totalAttachmentsBytes: number
}

export interface CleanupResult {
  removedOrphanMessages: number
  removedOrphanChunks: number
  vacuumedBytes: number
  /** §377：VACUUM 抛了（SQLite busy／Windows 文件锁）——不许折进「回收 0 字节」当成功 */
  vacuumFailed: boolean
}

/** §377：手动 VACUUM 的结果——「跑没跑成」与「回收了几字节」是两件事 */
export interface VacuumOutcome {
  vacuumedBytes: number
  vacuumFailed: boolean
}

// ---------- 首启向导 ----------
export interface WizardState {
  /** 是否已完成过首启向导 */
  wizardDone: boolean
  /** 检测到机器指纹变化（便携盘换电脑） */
  machineChanged: boolean
  /** 当前是否运行在便携盘（可移动磁盘） */
  isPortable: boolean
}

// ---------- 平台管家：模型推荐 ----------
export interface ModelPick {
  /** Ollama 模型 tag，如 qwen2.5:7b-instruct-q4_K_M */
  id: string
  /**
   * 码：'primary' | 'alternate' | 'embedding'（V4-Iter-156）。
   * 以前是中文「首选/备选/向量」，而 `OllamaPanel.tsx:132,133` 直接拿它做**过滤判断** ⇒
   * 逻辑挂在措辞上；改成码之后由类型系统守。界面按 `t('modelRec.tag.'+tag)` 取文案。
   */
  tag: ModelPickTagCode
  /** 码，界面按 `t('modelRec.reason.'+reason)` 取文案（156 起主进程不再返回整句） */
  reason: ModelReasonCode
  /** 是否已在本机 Ollama 中安装 */
  installed: boolean
}

export interface ModelRecommendation {
  /** 档位码（入门/主流/…，含 CPU 变体）：`modelRec.tier.*` */
  tier: ModelTierCode
  /** 硬件画像总结的码：`modelRec.summary.*`，插值走 summaryParams */
  summary: ModelSummaryCode
  /** 总结句里的参数（GPU 名只有主进程知道；量化阈值是分支常量，写在字典文案里） */
  summaryParams: Record<string, string | number>
  localPicks: ModelPick[]
  /** 编程模型推荐（tag='coder'，独立于对话三选一；本地做编程项目用） */
  coderPick?: ModelPick
  /** 在线模型使用建议的码：`modelRec.onlineHint.*`（低配档与非低配档各一句） */
  onlineHint: ModelOnlineHintCode
  /** §380：本机 Ollama 探测三态（与便携运行时面板同一口径）；只有 `down` 才支持"没在跑" */
  ollamaLiveness: OllamaLiveness
  installedModels: string[]
  /** 告警的码：`modelRec.warn.*` */
  warnings: ModelWarnCode[]
}

// ---------- 平台管家：安全检测 / 故障诊断 ----------
export type CheckLevel = 'ok' | 'warn' | 'danger'

export interface SecurityCheck {
  id: string
  label: string
  level: CheckLevel
  detail: string
  suggestion?: string
}

export interface AuditResult {
  /** 安全评分 0-100（danger -30 / warn -10） */
  score: number
  checks: SecurityCheck[]
}

export interface DiagnoseItem {
  id: string
  label: string
  level: CheckLevel
  detail: string
  /** 可操作的修复建议 */
  fix?: string
}

export interface DiagnoseResult {
  items: DiagnoseItem[]
}

// ---------- 笔记 ----------
export interface Note {
  id: string
  title: string
  content: string
  tags: string[]
  pinned: boolean
  createdAt: number
  updatedAt: number
}

/** 提示词片段（用户自存常用提示词，content 可含 {{变量}} 占位） */
export interface PromptSnippetRecord {
  id: string
  title: string
  content: string
  createdAt: number
  updatedAt: number
}

/** Python 运行时信息（系统安装或便携版） */
export interface PythonRuntime {
  name: string
  version: string
  path: string
  source: 'system' | 'portable'
}

/** Node 运行时信息（系统安装或便携版，U-06 批次②） */
export interface NodeRuntime {
  name: string
  version: string
  path: string
  source: 'system' | 'portable'
}

// ---------- Ollama 便携运行时 ----------
/** 当前 11434 服务由谁提供：portable=本平台下载的便携版；system=系统已装 Ollama */
export type OllamaSource = 'portable' | 'system'

/**
 * §380：11434 探测结果的三态。分家的依据只有一个问题——**有没有人明确说"这里没人听"**：
 *  · `down`＝连接被拒（`ECONNREFUSED`／`EADDRNOTAVAIL`），确实没跑；
 *  · `up`＝那个 API 答上了话（2xx 且能解析出 JSON）；
 *  · `unknown`＝其余一切：探测超时、有人监听但回了非 2xx、回了 2xx 却解析不出。
 * 改前 `apiGetJson` 的 `catch { return null }` 与 `if (!res.ok) return null` 把这四类不同事实压成同一个 null，
 * 于是 `running:false` ⇒ 界面画「未运行」、把"3 秒内没答话"这种**我们不知道**说成**确定没有**。
 */
export type OllamaLiveness = 'up' | 'down' | 'unknown'

export interface OllamaRuntimeStatus {
  /** 当前平台是否提供便携发行包（仅 Windows x64 / Linux x64） */
  platformSupported: boolean
  /** 便携版二进制是否已下载解压 */
  installed: boolean
  /** 11434 探测结果（不区分便携/系统）；只有 `down` 才支持"没在跑"这句话 */
  liveness: OllamaLiveness
  /** 服务来源：便携 / 系统；只有 `liveness==='up'` 时才可能有值 */
  source: OllamaSource | null
  /** 服务版本；只有 `liveness==='up'` 时有值（其余两态都是"没拿到"，不是"没有版本"） */
  version: string | null
  /** 便携版安装目录（runtime/ollama-*） */
  installDir: string | null
  /** 模型文件目录（锚定平台 data/ollama-models，随 U 盘走） */
  modelsDir: string
  /** 发行包下载地址（UI 提示体积/手动下载用） */
  downloadUrl: string | null
  /** 发行包字节数（UI 体积提示） */
  downloadBytes: number | null
  /** §380：只有 `liveness==='up'` 时这份清单才有意义；消费面必须先判那一态再读它（`[]` 不等于"确实没有模型"） */
  models: string[]
}

export type OllamaInstallStage = 'download' | 'extract' | 'verify' | 'done'

/** U-12③：数据目录迁移进度（portable.ts 产生，经 MIGRATION_PROGRESS 广播给迁移进度窗） */
export type DataMigrationProgressStage = 'copy' | 'verify' | 'done' | 'db'

export interface DataMigrationProgress {
  stage: DataMigrationProgressStage
  /** copy 阶段为已完成文件数；verify/done 阶段 = totalFiles；db 阶段 = 已回填行数 */
  doneFiles: number
  /** 预先清点的待迁移文件总数（浏览器档案树不参与）；db 阶段 = 待回填总行数 */
  totalFiles: number
  /** U-12④：stage==='db' 时的迁移名（如 kb_chunks_fts_rowid_triggers）与版本号，进度窗展示用 */
  label?: string
  version?: number
}

export interface OllamaInstallEvent {
  stage: OllamaInstallStage
  /** 0-100；extract 阶段无法精确计量时给出 95 下限 */
  percent: number
  receivedBytes?: number
  totalBytes?: number | null
  error?: string
}

export interface OllamaPullEvent {
  model: string
  /** ollama 原始状态：pulling manifest / pulling <digest> / downloading <digest> / verifying sha256 / success / error */
  status: string
  /** 0-100（completed/total；total 未知时为 0） */
  percent: number
  done: boolean
  error?: string
}

// ---------- Ollama Jev 决策模型（/v1/systemone，Ollama ≥0.35） ----------
export type SystemOneQuestionType = 'choice' | 'noul' | 'score'

export interface SystemOneQuestion {
  type: SystemOneQuestionType
  instructions: string
  /** choice：选项名→说明；score：档位名数组 */
  criteria?: Record<string, string> | string[]
}

export interface SystemOneRequest {
  model: string
  state: Record<string, string>
  questions: Record<string, SystemOneQuestion>
}

export interface SystemOneAnswer {
  type: SystemOneQuestionType
  choice?: string
  noul?: number
  score?: number
  legend?: Record<string, string>
  probabilities?: Record<string, number>
  confidence?: number
}

export interface SystemOneResponse {
  model: string
  answers: Record<string, SystemOneAnswer>
  usage?: { input_tokens?: number; output_tokens?: number }
}

// ---------- 翻译模块 ----------
/** 源语言可用 auto（自动检测），目标语言不可 */
export type TranslateLang =
  | 'auto'
  | 'zh'
  | 'en'
  | 'ja'
  | 'ko'
  | 'fr'
  | 'de'
  | 'ru'
  | 'es'
  | 'zh-TW'

/** 翻译风格 */
export type TranslateStyle = 'standard' | 'fluent' | 'literal' | 'formal'

/** 翻译历史记录（v12 translations 表） */
export interface TranslationRecord {
  id: string
  sourceText: string
  targetText: string
  sourceLang: TranslateLang
  targetLang: Exclude<TranslateLang, 'auto'>
  style: TranslateStyle
  providerId: string
  providerName: string
  model: string
  createdAt: number
}

/** 术语表条目（v12 表；v103 起带语向，旧行 auto/'' 表示全局通配） */
export interface GlossaryTerm {
  id: string
  sourceTerm: string
  targetTerm: string
  /** 旧数据为 auto（全局）；新条目为明确的源语言 */
  sourceLang: TranslateLang
  /** 旧数据为 ''（不限目标）；新条目为明确的目标语言 */
  targetLang: Exclude<TranslateLang, 'auto'> | ''
  createdAt: number
}

/** 翻译记忆命中信息（复用历史译文时返回） */
export interface TranslateMemoryInfo {
  providerName: string
  model: string
  createdAt: number
}

/** 渲染端发起翻译的请求载荷 */
export interface TranslateRequestPayload {
  requestId: string
  providerId: string
  model: string
  sourceLang: TranslateLang
  targetLang: Exclude<TranslateLang, 'auto'>
  style: TranslateStyle
  text: string
  /** 是否在 system 提示词中注入术语表 */
  glossaryEnabled: boolean
  /** 是否复用翻译记忆中同原文/语向/风格的历史译文（术语表生效时不复用，避免译法过期） */
  reuseMemory?: boolean
}

/** 主进程推给渲染端的流式译文增量 */
export interface TranslateChunkEvent {
  requestId: string
  delta: string
}

/** 翻译因隐私敏感内容被自动改走本地时的实际路由信息（供渲染端提示） */
export interface TranslatePrivacyDivert {
  providerId: string
  providerName: string
  model: string
  /** 命中的隐私信号短标签（不含原文） */
  signalLabel: string
}

// ---------- 绘图（图像生成，v13 images 表） ----------
/** 允许的生成尺寸（OpenAI Images 兼容取值域；旧值保留以兼容第三方兼容端点与历史记录） */
export const IMAGE_SIZES = [
  '512x512',
  '768x768',
  '1024x1024',
  '1024x1536',
  '1536x1024',
  '1024x1792',
  '1792x1024',
  'auto'
] as const
export type ImageSize = (typeof IMAGE_SIZES)[number]

/** 生成质量：只在调用方明确选择时下发，未指定时由服务端按模型决定 */
export const IMAGE_QUALITIES = ['low', 'medium', 'high'] as const
export type ImageQuality = (typeof IMAGE_QUALITIES)[number]

/** 已知模型的尺寸约束；gpt-image-2 支持任意分辨率，这里仍按白名单给出可选项。
 *  未知模型（第三方兼容端点/自定义模型）沿用全集，不做臆测。 */
const MODEL_IMAGE_SIZES: Record<string, readonly ImageSize[]> = {
  'gpt-image-2': IMAGE_SIZES,
  'gpt-image-1.5': ['1024x1024', '1024x1536', '1536x1024', 'auto'],
  'gpt-image-1': ['1024x1024', '1024x1536', '1536x1024', 'auto'],
  'dall-e-3': ['1024x1024', '1024x1792', '1792x1024'],
  'dall-e-2': ['512x512', '1024x1024']
}

/** 按模型取可用尺寸（未知模型返回全集） */
export function imageSizesForModel(model: string): readonly ImageSize[] {
  return MODEL_IMAGE_SIZES[model.trim().toLowerCase()] ?? IMAGE_SIZES
}

/** 已知模型拒绝其不支持的尺寸；未知模型放行（由服务端自行校验） */
export function isImageSizeSupportedByModel(model: string, size: ImageSize): boolean {
  return (imageSizesForModel(model) as readonly string[]).includes(size)
}

/** 生成请求载荷 */
export interface ImageGeneratePayload {
  requestId: string
  providerId: string
  model: string
  prompt: string
  size: ImageSize
  /** 可选质量；只在用户明确选择时下发，避免老模型/兼容端点收到未知字段 */
  quality?: ImageQuality
}

/** 图片历史记录（文件存 DATA_DIR/images/，DB 只存相对路径） */
export interface ImageRecord {
  id: string
  prompt: string
  model: string
  providerId: string
  providerName: string
  size: string
  /** 相对 DATA_DIR 的 posix 路径，如 images/2026-09/xxx.png */
  fileName: string
  bytes: number
  createdAt: number
}

/** 列表项 = 记录 + 缩略图 dataUrl（缩略图缺失时为 null） */
export interface ImageListItem extends ImageRecord {
  thumbDataUrl: string | null
}

/** 生成结果（IPC 直接返回给渲染端） */
export type ImageResult =
  | { ok: true; record: ImageRecord; durationMs: number }
  | { ok: false; aborted?: boolean; error: string }

// ---------- 侧栏模块顺序 ----------
export type SidebarModuleId =
  | 'chat'
  | 'skills'
  | 'knowledge'
  | 'files'
  | 'notes'
  | 'translate'
  | 'image'
  | 'sandbox'
  | 'terminal'
  | 'steward'
  | 'settings'

/** 侧栏模块默认顺序（也是非法/缺项配置的回退值） */
export const DEFAULT_SIDEBAR_ORDER: SidebarModuleId[] = [
  'chat',
  'skills',
  'knowledge',
  'files',
  'notes',
  'translate',
  'image',
  'sandbox',
  'terminal',
  'steward',
  'settings'
]

/**
 * 可「固定不被休眠」的模块数上限（侧栏右键）。
 * 放在 shared 是因为 IPC 入参 schema 与渲染层 store 都要用同一个数：
 * 固定数一旦达到保活上限就等于全量豁免，LRU 失去意义，故上限取保活名额。
 */
export const MAX_PINNED_SIDEBAR_MODULES = 4

/**
 * 支持「弹出独立窗口」的模块（侧栏右键入口 + 渲染层路由 `#/detached?module=` 白名单共用）。
 * terminal / steward / settings 不在列：前者依赖主窗口的审批与设备上下文，后两者是全局面板，
 * 单独开窗没有意义。
 */
export const DETACHABLE_MODULE_IDS: SidebarModuleId[] = [
  'chat',
  'skills',
  'knowledge',
  'files',
  'notes',
  'translate',
  'image',
  'sandbox'
]

/** 清洗结果的统一形状：`changed=true` 表示原值被过滤/修补过，读取方应回写一次 app_config */
export interface SidebarPreferenceInspection {
  list: SidebarModuleId[]
  changed: boolean
}

function sameIds(raw: unknown[], list: SidebarModuleId[]): boolean {
  return raw.length === list.length && raw.every((x, i) => x === list[i])
}

/**
 * 清洗侧栏顺序（P4 批次 0）：**先按当前默认清单过滤，再校验长度/重复**。
 * 过滤优先而不是先卡长度：退役模块会残留在老用户的 `sidebar.order` 里，
 * 先过滤能把它们剔除并保住用户既有排序；长度/重复校验只拒绝真正缺项或坏数据（整体回默认）。
 * `changed` 供主进程读取侧判断是否需要「回写一次」，避免每次启动重复清洗。
 */
export function inspectSidebarOrder(
  raw: unknown,
  allowed: SidebarModuleId[] = DEFAULT_SIDEBAR_ORDER
): SidebarPreferenceInspection {
  const fallback = [...allowed]
  if (!Array.isArray(raw)) return { list: fallback, changed: false }
  const filtered = raw.filter(
    (x): x is SidebarModuleId => typeof x === 'string' && allowed.includes(x as SidebarModuleId)
  )
  const complete = filtered.length === allowed.length && new Set(filtered).size === filtered.length
  const list = complete ? filtered : fallback
  return { list, changed: !sameIds(raw, list) }
}

/**
 * 清洗「固定不被休眠」列表：剔除不存在/已退役的模块 id、去重、截断到上限。
 * 与 `sidebar.order` 同步过滤，保证 P4 摘除模块后旧配置不会留下幽灵项。
 */
export function inspectSidebarPinned(
  raw: unknown,
  allowed: SidebarModuleId[] = DEFAULT_SIDEBAR_ORDER
): SidebarPreferenceInspection {
  if (!Array.isArray(raw)) return { list: [], changed: false }
  const out: SidebarModuleId[] = []
  for (const x of raw) {
    if (typeof x !== 'string') continue
    const id = x as SidebarModuleId
    if (!allowed.includes(id) || out.includes(id)) continue
    out.push(id)
  }
  const list = out.slice(0, MAX_PINNED_SIDEBAR_MODULES)
  return { list, changed: !sameIds(raw, list) }
}

// ---------- 界面偏好（透明度 / 聊天字号） ----------
/** 聊天正文字号档位：small 13px / medium 14px / large 16px */
export type ChatFontSize = 'small' | 'medium' | 'large'

/** 长图导出宽度（CSS px）：默认保持历史 800；输出 PNG 的 pixelRatio 固定为 2 */
export const DEFAULT_EXPORT_IMAGE_WIDTH = 800
export const MIN_EXPORT_IMAGE_WIDTH = 480
export const MAX_EXPORT_IMAGE_WIDTH = 1600

/** 脏值回默认；合法值向下取整并夹到 480–1600（与 UI 输入、IPC schema 共用） */
export function normalizeExportImageWidth(v: unknown): number {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) {
    return DEFAULT_EXPORT_IMAGE_WIDTH
  }
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isFinite(n) || n < MIN_EXPORT_IMAGE_WIDTH) return DEFAULT_EXPORT_IMAGE_WIDTH
  return Math.min(MAX_EXPORT_IMAGE_WIDTH, Math.floor(n))
}

export interface UiPreferences {
  /** 窗口透明度 0.6–1，1 = 不透明 */
  opacity: number
  /** 聊天正文字号档位；旧数据缺省按 medium */
  chatFontSize: ChatFontSize
  /** 长代码块默认折叠阈值（行数）；0 = 永不折叠。旧数据缺省按 20 */
  codeCollapseLines: number
  /** 长图导出的 CSS 宽度；旧数据缺省 800 */
  exportImageWidth: number
  /** Agent 模块上次使用的助手 id（'' = 未记/自由会话） */
  agentAssistantId: string
  /** Agent 模块上次打开的会话 id（'' = 未记；恢复时还要校验它属于那个助手） */
  agentConversationId: string
}

/** 代码块展开态记忆：内容指纹 → 用户手动选择（true=展开，false=收起） */
export type CodeBlockStateMap = Record<string, boolean>

// ---------- WebDAV 增量备份 ----------
export interface IncrementalBackupResult {
  /** 增量索引文件名（pocketai-inc-*.json[.enc]） */
  filename: string
  /** 本次实际上传字节数（含 DB/新附件 blob + 索引） */
  bytesUploaded: number
  /** 新上传的 blob 数量（DB + 变化附件） */
  blobsUploaded: number
  /** 命中远端去重、跳过上传的附件数量 */
  blobsSkipped: number
  /**
   * §381：探测「远端有没有这一片」没跑成的数量（超时／鉴权抖动／服务端 5xx）。
   * 它们一律走了重传＝计进 blobsUploaded，所以这里单独带出，
   * 别让「跳过 0 个」把那档「其实没探明白」演成「远端确实没有」。
   */
  blobsProbeUnknown: number
  /** 附件总数 */
  attachmentsTotal: number
  encrypted: boolean
}

// ---------- 双向合并恢复 ----------
/** 冲突处理策略：local=保留本地 / cloud=保留云端 / newer=取较新 */
export type MergeStrategy = 'local' | 'cloud' | 'newer'

/** 单表冲突统计 */
export interface MergeTableConflict {
  table: string
  /** 仅云端存在的行数（将插入本地） */
  cloudOnly: number
  /** 仅本地存在的行数（保留） */
  localOnly: number
  /** 两边都存在但内容不同的冲突行数 */
  both: number
}

/** 合并冲突扫描报告 */
export interface MergeConflictReport {
  ok: boolean
  error?: string
  tables: MergeTableConflict[]
  /** 附件将新增的数量（云端有本地无） */
  attachmentsToAdd: number
  /** 绘图图片将新增的数量（云端有本地无；旧备份无图片目录时为 0） */
  imagesToAdd?: number
  /** 解密三态：needBackupPassword 需输入备份密码；badPassword 密码错误；legacyNoCross 旧包不支持异机 */
  code?: 'needBackupPassword' | 'badPassword' | 'legacyNoCross'
}

/** 合并执行结果（code 与 MergeConflictReport 同语义） */
export interface MergeExecuteResult {
  ok: boolean
  error?: string
  summary?: string
  code?: 'needBackupPassword' | 'badPassword' | 'legacyNoCross'
  /**
   * §315：合并把 mcp_servers 整表换成云端那份之后，运行时对账的结果（屏上那句必须说得出口）。
   * `mcpStopped`＝被摘掉的台数（记录已被云端取代或删除、或启动它的那份配置已变），其中原先在跑的已停止；
   * `reconcileFailed`＝对账本身没做成（库已经换好了，不能因此把合并报成失败），那句只能建议重启。
   */
  mcpStopped?: number
  reconcileFailed?: boolean
  /** 附件合并阶段部分失败：DB 已提交、不能报整体失败，但必须让用户知道有几件没落地 */
  attachmentFailure?: string
}

// ---------- WebDAV 备份配置与文件列表 ----------
export interface WebDAVConfig {
  url: string
  username: string
  /** 落盘＝字段加密层的密文；出 IPC 的掩码视图里若能解开则是明文（解不开时见 MaskedWebDAVConfig） */
  passwordCipher: string
  directory: string
}

/**
 * §381：WebDAV 配置出 IPC 的那份掩码视图（SEC-35 的 `••••`＋末 4 位），
 * 另带一颗「口令解不开」——它和「没配过」不是一回事：URL、用户名、同步卡片都是真的，
 * 只有那份口令在当前字段密钥下用不了（主密码轮换没跟着重写的那份＝§375 那一族的第四张快照）。
 */
export interface MaskedWebDAVConfig extends WebDAVConfig {
  passwordUndecryptable: boolean
}

export interface WebDAVBackupFile {
  /** 文件名：全量 pocketai-backup-*.zip / 增量 pocketai-inc-*.json[.enc] */
  name: string
  /** 字节数 */
  size: number
  /** 修改时间（ms 时间戳） */
  mtime: number
  /** 是否主密码加密包 */
  encrypted: boolean
  kind: 'full' | 'incremental'
}

/** 本地备份目录里的一份包（首页展示用，不含绝对路径） */
export interface LocalBackupEntry {
  /** 文件名：pocketai-backup-<时间戳>.zip / .enc.zip */
  name: string
  /** 修改时间（ms 时间戳） */
  mtime: number
  /** 字节数 */
  size: number
  /** 是否主密码加密包 */
  encrypted: boolean
}

/** WebDAV/本地恢复结果；code 驱动渲染层备份密码弹窗 */
export interface BackupRestoreResult {
  ok: boolean
  error?: string
  /** 用户取消了文件选择器（仅本地恢复） */
  canceled?: boolean
  /** needBackupPassword: 当前主密码解不开，需输入备份密码；badPassword: 密码错误可重试；legacyNoCross: v1 旧包无法异机恢复 */
  code?: 'needBackupPassword' | 'badPassword' | 'legacyNoCross'
  /** 异机密码恢复成功：主密码已变为备份时密码，应提示用户重启 */
  passwordChanged?: boolean
  /** 选中的备份文件绝对路径：密码重试时回传，避免再次弹选择器（仅本地恢复） */
  /** 待重试备份的文件名（不含目录，仅供 UI 展示）+ 主进程签发的路径令牌（SEC-6，替代回传绝对路径） */
  fileName?: string
  restoreToken?: string
}

// ---------- 定时备份 ----------
export interface BackupRunResult {
  ok: boolean
  at: number
  filename?: string
  /** 本次成功后轮转删除的旧全量包份数 */
  pruned?: number
  error?: string
}

export interface BackupScheduleStatus {
  enabled: boolean
  intervalHours: number
  /** 保留最近 N 份全量包，0=不自动清理 */
  retentionCount: number
  lastRunAt: number | null
  lastResult: BackupRunResult | null
}

// ---------- 内置维护任务（P2-2：目录闭集，只能配开关与间隔） ----------
/**
 * 可配置的内置维护任务。**闭集**是有意的：不允许用户自填提示词或脚本——
 * 那等于把无人值守 Agent 放进定时器，不在本轮范围。
 */
export type MaintenanceTaskKey = 'kb_health_check' | 'backup_verify' | 'kb_source_sync'

/** 后台源文件检测的最近一次结果（只检测、不重建；app_config 以 JSON 持久化） */
export interface KbSourceSyncScanResult {
  at: number
  /** 本轮检查过的 file 文档总数 */
  checked: number
  /** 仅有变更/丢失的库，按 kbRepo.list() 原序 */
  scans: Array<{
    kbId: string
    kbName: string
    changed: number
    missing: number
  }>
}

/** 单个内置任务的当前计划 + 上次执行事实（开关/间隔来自 app_config，缺省＝目录默认值） */
export interface MaintenanceTaskSchedule {
  key: MaintenanceTaskKey
  enabled: boolean
  intervalHours: number
  lastRunAt: number | null
  lastOk: boolean | null
}

/** 设置入参：只接受这两颗（间隔由主进程校验为 1–720 的整数小时） */
export interface MaintenanceTaskPatch {
  enabled?: boolean
  intervalHours?: number
}

// ---------- 文件模块（数据目录文件管理器） ----------
export interface FileEntry {
  name: string
  relPath: string // 相对 DATA_DIR 的路径，'/' 分隔
  isDir: boolean
  size: number // bytes（目录为 0）
  mtime: number // ms
}

export interface FileReadResult {
  ok: boolean
  /** text: 截断后的 utf8 文本；image: base64 data URL；binary: null */
  kind: 'text' | 'image' | 'binary'
  content: string | null
  size: number
  truncated: boolean
  mime?: string
}

export interface FileOpResult {
  ok: boolean
  error?: string
}

/** 工作目录项目「打开所在目录」：失败时 error 形如 `CODE:中文说明`，界面按回码换四语 */
export interface ProjectOpenDirResult extends FileOpResult {
  path?: string
}

/** 工作目录项目「导出 ZIP」：取消不是错误（ok=true + canceled=true） */
export interface ProjectZipAbsResult {
  ok: boolean
  canceled?: boolean
  path?: string
  error?: string
}

// ---------- 知识库内置本地 embedding ----------
/** 内置 embedding 在 KB 配置中的虚拟 provider id（providers 表中不存在，embedding 服务拦截分派） */
export const BUILTIN_EMBED_PROVIDER_ID = 'builtin'
/** 内置模型固定 model 名（与 scripts/fetch-embedding-model.mjs 下载目录一致） */
export const BUILTIN_EMBED_MODEL = 'Xenova/bge-small-zh-v1.5'
export const BUILTIN_EMBED_DIM = 512
/** 内置模型 max_position_embeddings：超出部分的 token 会被静默截断（切分须按它控预算） */
export const BUILTIN_EMBED_MAX_TOKENS = 512
/** bge 中文系列检索场景的查询指令前缀（仅加在查询侧，文档侧不加） */
export const BUILTIN_QUERY_PREFIX = '为这个句子生成表示以用于检索相关文章：'

// ---------- 出网清单（只读） ----------
// 清单由主进程注册表 OUTBOUND_ENTRIES 导出，覆盖测试按调用点文件做回归；
// 这里只描述渲染端拿到的视图，避免把「显示文案」写死在主进程。
export type OutboundKind = 'fixed' | 'configurable' | 'runtime-url' | 'local-loopback'
export type OutboundTransport =
  | 'safeFetch'
  | 'fetch'
  | 'webdav'
  | 'updater'
  | 'websocket'
  | 'child-process'

export interface OutboundAddress {
  /** 可选标签（服务商名 / MCP Server 名）；空串表示只展示地址 */
  label: string
  value: string
}

/** v2 全局出网 allowlist：默认关闭；打开后仅放行名单内 hostname（fail-closed） */
export interface OutboundSitePolicyView {
  enabled: boolean
  allowedHosts: string[]
}

export interface OutboundEntryView {
  id: string
  /** 类别名 i18n 键 */
  labelKey: string
  /** 用途说明 i18n 键 */
  purposeKey: string
  kind: OutboundKind
  /** 固定端点常量（configurable/runtime-url 也可能列出已知的固定部分，可能为空） */
  endpoints: string[]
  transport: OutboundTransport
  /** 配置来源（如 provider baseUrl、agent.websearch_searxng_url、mcp_servers） */
  configSource: string
  /** 从现有配置仓储解析出的当前真实地址；未配置 / 读不到为空数组 */
  addresses: OutboundAddress[]
  /** 解析当前地址失败时的原因（失败不伪装成未配置） */
  resolveError?: string
}

/** 出网清单 CSV 导出结果；取消与失败分开，失败由 safeHandle 转 {ok:false} */
export type OutboundExportResult =
  | { ok: true; canceled: true }
  | { ok: true; canceled?: false; path: string; exportedRows: number }

// ---------- IPC 通道 ----------
export const IPC = {
  SYSTEM_HARDWARE_INFO: 'system:hardware-info',
  APP_GET_PATHS: 'app:get-paths',
  // 安装版共享数据目录（设置页手动选择，重启生效）
  DATA_ROOT_GET: 'data-root:get',
  DATA_ROOT_PICK: 'data-root:pick',
  DATA_ROOT_CLEAR: 'data-root:clear',
  APP_HANDSHAKE: 'app:handshake', // V4-Iter-475：主进程能力握手（通道清单 + 构建标识），旧主进程没有它
  MENU_SET_LANGUAGE: 'menu:set-language',
  UPDATE_SET_SETTINGS: 'update:set-settings',
  DB_RUN_MIGRATIONS: 'db:run-migrations',
  DB_INTEGRITY_CHECK: 'db:integrity-check',

  /** 通用 app_config 表读写（按 key 取任意 JSON 值）——renderer 可调用的唯一入口 */
  APP_CONFIG_GET: 'app-config:get',
  APP_CONFIG_SET: 'app-config:set',

  PROVIDER_LIST: 'provider:list',
  PROVIDER_SAVE: 'provider:save',
  PROVIDER_DELETE: 'provider:delete',
  PROVIDER_FETCH_MODELS: 'provider:fetch-models',
  PROVIDER_TEST: 'provider:test',
  /** 按需揭示单个 Provider 的真实密钥（列表已改为掩码视图，编辑/复制时显式调用） */
  PROVIDER_REVEAL_KEYS: 'provider:reveal-keys',
  /** SEC-16-11：reveal 的单次令牌签发（消费一次即失效，TTL 60s；先取令牌再走 REVEAL_KEYS） */
  PROVIDER_REQUEST_REVEAL_TOKEN: 'provider:request-reveal-token',

  ASSISTANT_LIST: 'assistant:list',
  ASSISTANT_GET: 'assistant:get',
  ASSISTANT_SAVE: 'assistant:save',
  ASSISTANT_DELETE: 'assistant:delete',
  ASSISTANT_DUPLICATE: 'assistant:duplicate',
  ASSISTANT_SET_PINNED: 'assistant:set-pinned',
  ASSISTANT_SET_ENABLED: 'assistant:set-enabled',
  ASSISTANT_EXPORT: 'assistant:export', // 导出全部用户助手为 JSON
  ASSISTANT_IMPORT: 'assistant:import', // 从 JSON 导入助手（同名覆盖）

  // P1-5：流程模板（runbook）。与上面的「助手配置导出」是两件事：
  // 助手导出身份与配置；模板导出的是一次成功 run 的流程形状，且**不含工具授权**。
  RUNBOOK_LIST: 'runbook:list', // 本地模板清单（只读）
  RUNBOOK_CREATE_FROM_RUN: 'runbook:create-from-run', // 从一次成功 run 生成模板
  RUNBOOK_CREATE_FROM_CONVERSATION: 'runbook:create-from-conversation', // P1-5：从当前会话里最近一次可成模板的成功 run 生成
  RUNBOOK_UPDATE: 'runbook:update', // 改名字 / 重新勾选工具授权（只在本机生效）
  RUNBOOK_DELETE: 'runbook:delete',
  RUNBOOK_CHECK: 'runbook:check', // 套用前校验引用（缺失项清单）
  RUNBOOK_EXPORT: 'runbook:export', // 导出为 JSON（不含授权）
  RUNBOOK_IMPORT: 'runbook:import', // 从 JSON 导入（授权一律清空）

  SKILL_LIST: 'skill:list',
  SKILL_GET: 'skill:get',
  SKILL_SAVE: 'skill:save',
  SKILL_DELETE: 'skill:delete',
  SKILL_EXPORT: 'skill:export',
  SKILL_IMPORT: 'skill:import',
  SKILL_SYNC: 'skill:sync',
  SKILL_FETCH_INDEX: 'skill:fetch-index',
  SKILL_IMPORT_URL: 'skill:import-url',
  SKILL_IMPORT_DIR: 'skill:import-dir', // 远程技能目录包（manifest + 逐文件同源抓取）
  SKILL_VALIDATE: 'skill:validate',
  SKILL_IMPORT_FOLDER: 'skill:import-folder', // §236：选一个 SKILL.md 技能目录导入（连资源文件一起快照进来）
  SKILL_LIST_FILES: 'skill:list-files', // §236：某个技能自带哪些文件
  SKILL_READ_FILE: 'skill:read-file', // 阶段 4：按需只读 references/assets 文本
  SKILL_LIST_VERSIONS: 'skill:list-versions', // 阶段 1：版本历史（回滚依据）
  SKILL_ROLLBACK: 'skill:rollback', // 阶段 1：回滚到历史版本
  SKILL_TEMPLATES: 'skill:templates',

  MEMORY_LIST: 'memory:list',
  MEMORY_ADD: 'memory:add',
  MEMORY_UPDATE: 'memory:update',
  MEMORY_DELETE: 'memory:delete',
  MEMORY_RESTORE: 'memory:restore',
  MEMORY_LIST_DELETED: 'memory:list-deleted',
  MEMORY_PURGE: 'memory:purge',
  MEMORY_LIST_CONFLICTS: 'memory:list-conflicts', // 路线③增量：只读冲突审计清单

  CONVERSATION_LIST: 'conversation:list',
  CONVERSATION_GET: 'conversation:get', // 单条会话：渲染层按 id 判「这是不是子代理会话」（§235）
  CONVERSATION_LIST_CHILDREN: 'conversation:listChildren', // 直接子会话：委派过程的入口（§235）
  CONVERSATION_SET_PINNED: 'conversation:set-pinned',
  CONVERSATION_SET_ARCHIVED: 'conversation:set-archived',
  CONVERSATION_CREATE: 'conversation:create',
  CONVERSATION_DELETE: 'conversation:delete',
  CONVERSATION_BATCH_DELETE: 'conversation:batch-delete',
  CONVERSATION_RENAME: 'conversation:rename',
  CONVERSATION_EXPORT_MD: 'conversation:export-md',
  CONVERSATION_EXPORT_HTML: 'conversation:export-html',
  CONVERSATION_EXPORT_PDF: 'conversation:export-pdf', // 单条导出 PDF（渲染端传自包含 HTML，主进程隐藏窗口 printToPDF）
  CONVERSATION_EXPORT_PDF_BATCH: 'conversation:export-pdf-batch', // 多选批量导出 PDF（上限 50）
  CONVERSATION_EXPORT_BATCH: 'conversation:export-batch',
  CONVERSATION_EXPORT_MESSAGES: 'conversation:export-messages', // 多选消息子集导出单个 md（渲染端传文件名+内容）
  EXPORT_PREPARE_DRAG: 'export:prepare-drag', // 导出拖拽：渲染端传文件名+内容，主进程写临时文件返回路径
  EXPORT_START_DRAG: 'export:start-drag', // 导出拖拽：dragstart 同步 send，主进程校验路径后 webContents.startDrag
  CONVERSATION_EXPORT_ENCRYPTED: 'conversation:export-enc',
  CONVERSATION_IMPORT_ENCRYPTED: 'conversation:import-enc',
  CONVERSATION_IMPORT: 'conversation:import',
  /** 外部平台记录导入（ChatGPT conversations.json / Claude JSONL；渲染端读好文本传入） */
  CONVERSATION_IMPORT_EXTERNAL: 'conversation:import-external',
  CONVERSATION_SMART_TITLE_GET: 'conversation:smart-title-get',
  CONVERSATION_SMART_TITLE_SET: 'conversation:smart-title-set',
  CONVERSATION_DRAFT_GET: 'conversation:draft-get', // 读取会话未发送草稿
  CONVERSATION_DRAFT_SET: 'conversation:draft-set', // 保存草稿（空串=清除）
  CONVERSATION_DELETE_IF_EMPTY: 'conversation:delete-if-empty', // 守卫删除空会话（0消息0草稿/自动标题/未置顶）
  CONVERSATION_CLEANUP_EMPTY: 'conversation:cleanup-empty', // 启动全局清扫空会话
  CONVERSATION_GROUP_LIST: 'conversation:group-list', // 分组文件夹列表（按助手过滤）
  CONVERSATION_GROUP_CREATE: 'conversation:group-create',
  CONVERSATION_GROUP_RENAME: 'conversation:group-rename',
  CONVERSATION_GROUP_DELETE: 'conversation:group-delete', // 解散组（组内会话回到未分组，不删内容）
  CONVERSATION_SET_GROUP: 'conversation:set-group', // 移动会话到组（groupId=null 移出）
  CONVERSATION_SET_ASSISTANT: 'conversation:set-assistant', // 改归属助手（assistantId=null 回自由会话；同时清分组）
  CONVERSATION_SET_NOTE: 'conversation:set-note', // 设置会话备注（trim 空串存 NULL）
  CONVERSATION_SET_SYSTEM_PROMPT_OVERRIDE: 'conversation:set-system-prompt-override', // 设置会话级系统提示词覆盖（trim 空串存 NULL）
  CONVERSATION_SET_AGENT_MODE: 'conversation:set-agent-mode', // v57：记住本会话的 Agent 模式开关（按会话各自记住）
  CONVERSATION_SET_SELECTED_MODEL: 'conversation:set-selected-model', // v93：顶部手选目标，选了即存（与路由后的 modelLabel 分开）

  WINDOW_BEHAVIOR_GET: 'window-behavior:get', // 读取窗口行为设置（开机自启/关窗到托盘）
  WINDOW_BEHAVIOR_SET_LAUNCH: 'window-behavior:set-launch', // 设置开机自启
  WINDOW_BEHAVIOR_SET_CLOSE_TO_TRAY: 'window-behavior:set-close-to-tray', // 设置关窗最小化到托盘

  MESSAGE_LIST: 'message:list',
  // PERF-04：消息游标分页（向更早加载）。入参 (conversationId, limit, beforeTs)，
  // beforeTs=null 取最近 limit 条；返回 ASC 顺序、hasMore 标记。
  MESSAGE_LIST_PAGE: 'message:list-page',
  MESSAGE_DELETE: 'message:delete',
  MESSAGE_DELETE_BATCH: 'message:delete-batch', // 批量删除：单 IPC 删除多条消息（上限 500）
  MESSAGE_TRUNCATE_FROM: 'message:truncate-from', // 截断重跑：删除目标消息及其后全部消息
  MESSAGE_SEARCH: 'message:search',
  MESSAGE_SET_STARRED: 'message:set-starred', // 收藏星标：标记/取消重要消息
  MESSAGE_LIST_STARRED: 'message:list-starred', // 收藏列表：跨会话统一查看（时间倒序）
  MESSAGE_FORWARD: 'message:forward', // 跨会话转发：插入一条不触发 AI 的消息（targetConvId=null 新建会话）
  MESSAGE_SET_PINNED: 'message:set-pinned', // 消息置顶：会话内钉住关键消息（上限 MAX_PINNED_MESSAGES_PER_CONVERSATION）
  MESSAGE_LIST_PINNED: 'message:list-pinned', // 置顶列表：按 pin_order 独立查询（不依赖已加载分页）
  MESSAGE_REORDER_PINNED: 'message:reorder-pinned', // 置顶排序：按给定 id 顺序重写 pin_order
  USAGE_GET: 'usage:get', // 用量聚合汇总（token 用量按日/provider/模型）
  USAGE_CONVERSATIONS: 'usage:conversations', // 会话维度用量排行（标题/次数/token/费用）
  USAGE_ASSISTANTS: 'usage:assistants', // 助手维度用量排行（名称/次数/token/费用）
  USAGE_PRICING_GET: 'usage:pricing-get', // 用量单价配置读取
  USAGE_PRICING_SET: 'usage:pricing-set', // 用量单价配置保存
  USAGE_MODELS: 'usage:models', // 历史出现过的 provider/模型清单（单价编辑器用）
  USAGE_DETAIL_GET: 'usage:detail-get', // 用量行级明细（CSV 导出）
  USAGE_EXPORT_CSV: 'usage:export-csv', // 用量明细 CSV 保存文件
  USAGE_BUDGET_GET: 'usage:budget-get', // 预算状态（今日/本月已花 + 已配置预算）
  USAGE_BUDGET_SET: 'usage:budget-set', // 保存预算（null=不限制）
  USAGE_BUDGET_WARNING_EVENT: 'usage:budget-warning', // 主进程→渲染端：日/月预算达 80% 软预警（每周期一次）
  USAGE_BUDGET_STOP_EVENT: 'usage:budget-stop', // 主进程→渲染端：Agent 循环因金额预算触顶而收尾停止
  DATA_HEALTH_GET: 'dataHealth:get', // 数据健康度（体量/知识库索引状态/备份与维护任务）
  DATA_HEALTH_OPEN_DIR: 'dataHealth:open-dir', // 在系统文件管理器里打开数据目录（「浏览器缓存」那一格旁的只读跳转）
  DATA_HEALTH_CLEAR_CACHE: 'dataHealth:clear-cache', // 清 default session 的 HTTP 缓存（同那一格旁的显式动作；不做文件系统删除，见 cache-clean.ts）
  DATA_HEALTH_CLEAR_APPROVALS: 'dataHealth:clear-approvals', // 清空审批审计账本（approval_events）
  APPROVALS_LIST: 'approvals:list', // 审批明细屏（P0-2c-3）：只读分页 + 筛选，limit 由 zod 封顶
  APPROVALS_EXPORT: 'approvals:export', // 审批明细导出（P0-2c-3）：按当前筛选落 JSON/CSV，独立硬上限
  DATA_HEALTH_KB_CLEAN: 'dataHealth:kb-clean', // 清理孤儿向量/孤儿 chunk
  DATA_HEALTH_KB_DEDUP: 'dataHealth:kb-dedup', // 重复文档去重（保留指定文档，删其余）
  DATA_HEALTH_KB_REINDEX: 'dataHealth:kb-reindex', // 缺向量/维度不匹配文档一键重建索引
  // 本机判据屏（V4-Iter-146）：只读汇总"判据 + 现采显存 + 槽位现状 + 各模型委派判定"。
  // 单独一条通道而不是塞进 DATA_HEALTH_GET：这份数据的存在理由是"测得 vs 保守默认"要分开显示，
  // 与数据健康的体量口径无关，混在一屏里反而会把两种来源档糊成同一种"看起来是事实"的数。
  LOCAL_JUDGEMENT_GET: 'localJudgement:get',

  CHAT_SEND: 'chat:send',
  CHAT_ABORT: 'chat:abort',
  CHAT_REGENERATE: 'chat:regenerate',
  CHAT_RESEND: 'chat:resend',
  CHAT_COMPACT_CONTEXT: 'chat:compact-context', // 手动压缩上下文：较早对话合并为摘要
  CHAT_UNCOMPACT_CONTEXT: 'chat:uncompact-context', // 取消手动压缩：恢复完整历史进上下文
  CHAT_CLEAR_CONVERSATION: 'chat:clear-conversation', // 清空会话全部消息（保留会话）
  CHAT_CLEAR_TOOL_RESULTS: 'chat:clear-tool-results', // 手动清除会话内旧工具结果正文（保留最近几条）
  CHAT_CHUNK_EVENT: 'chat:chunk-event',
  CHAT_DONE_EVENT: 'chat:done-event',
  CHAT_ERROR_EVENT: 'chat:error-event',
  CHAT_GET_RUNTIME_STATES: 'chat:get-runtime-states', // B-2：运行态快照（窗口挂载/聚焦时取）
  CHAT_CLEAR_RUNTIME_FAILURE: 'chat:clear-runtime-failure', // B-2：清除「失败/已中断」角标（用户打开会话时）
  CHAT_RUNTIME_STATE_EVENT: 'chat:runtime-state-event', // 主进程→渲染端：运行态/未读增量（只带身份与状态）
  CHAT_REPORT_READ_STATE: 'chat:report-read-state', // B-4：渲染端上报「聚焦+可见+未锁屏」的当前会话，主进程据此清未读
  CHAT_GET_RESUME_CANDIDATE: 'chat:get-resume-candidate', // P1-3a：只读 DB 的续跑候选（打开会话时取）
  CHAT_RESUME: 'chat:resume', // P1-3a：从检查点续跑（新 requestId，旧 run 行保留）
  CONVERSATION_TITLE_EVENT: 'conversation:title-event',

  KB_LIST: 'kb:list',
  KB_GET: 'kb:get',
  KB_SAVE: 'kb:save',
  KB_DELETE: 'kb:delete',

  KB_DOC_LIST: 'kb-doc:list',
  KB_DOC_ADD_FILE: 'kb-doc:add-file',
  KB_DOC_ADD_FOLDER: 'kb-doc:add-folder',
  KB_DOC_ADD_URL: 'kb-doc:add-url',
  KB_DOC_ADD_TEXT: 'kb-doc:add-text',
  KB_DOC_DELETE: 'kb-doc:delete',
  KB_DOC_REINDEX: 'kb-doc:reindex',
  /** 读取 txt 类文档原文供编辑（非 txt 或 v42 前无原文返回 null） */
  KB_DOC_GET_TEXT: 'kb-doc:get-text',
  /** 编辑 txt 类文档标题+原文（保存后自动重建索引） */
  KB_DOC_UPDATE_TEXT: 'kb-doc:update-text',
  /** 重命名任意类型文档标题（不重建索引） */
  KB_DOC_RENAME: 'kb-doc:rename',
  KB_SYNC_CHECK: 'kb:sync-check',
  /** 选一份评测集 JSON（返回 SEC-6 的对话框路径令牌 + 文件名，渲染层拿不到绝对路径） */
  KB_EVAL_PICK: 'kb:eval-pick',
  /** 运行前预检：读卷子并对照库内文档，列出不存在/停用/无分块的期望目标（不消耗令牌、不跑检索） */
  KB_EVAL_CHECK: 'kb:eval-check',
  /** 按令牌指到的卷子逐条跑真检索，返回 recall@k / MRR / 漏召回与失效清单 */
  KB_EVAL_RUN: 'kb:eval-run',
  KB_DOC_SET_ENABLED: 'kb-doc:set-enabled',
  /** 索引队列 + 单篇入库阶段进度快照（导入期间界面展示「排队/进行中/失败」与 x/y） */
  KB_INGEST_STATUS: 'kb:ingest-status',
  /** 重新按条件请求抓取 URL 文档（内容未变化时只更新抓取时间，不重建索引） */
  KB_DOC_REFRESH_URL: 'kb-doc:refresh-url',
  /** 文件夹来源（v97）：列出 / 增量刷新 / 移除 */
  KB_SOURCE_LIST: 'kb-source:list',
  KB_SOURCE_REFRESH: 'kb-source:refresh',
  KB_SOURCE_REMOVE: 'kb-source:remove',

  KB_CHUNK_LIST: 'kb-chunk:list',
  KB_RETRIEVE: 'kb:retrieve',
  KB_RETRIEVE_DEBUG: 'kb:retrieve-debug',
  KB_RETRIEVAL_LOG_LIST: 'kb:retrieval-log-list', // 最近检索日志（可按库过滤，跨重启可查）
  KB_RETRIEVAL_LOG_CLEAR: 'kb:retrieval-log-clear', // 清空检索日志（可按库过滤）
  KB_ASK: 'kb:ask',
  KB_ASK_ABORT: 'kb:ask-abort',
  KB_ASK_CHUNK_EVENT: 'kb-ask:chunk-event',
  KB_ASK_DONE_EVENT: 'kb-ask:done-event',
  KB_ASK_ERROR_EVENT: 'kb-ask:error-event',
  KB_ASK_SESSION_SAVE: 'kb-ask-session:save',
  KB_ASK_SESSION_LIST: 'kb-ask-session:list',
  KB_ASK_SESSION_GET: 'kb-ask-session:get',
  KB_ASK_SESSION_DELETE: 'kb-ask-session:delete',
  KB_ASK_SESSION_RENAME: 'kb-ask-session:rename',
  KB_ASK_SESSION_EXPORT_MD: 'kb-ask-session:export-md',
  KB_ASK_SESSION_EXPORT_HTML: 'kb-ask-session:export-html',
  KB_ASK_SESSION_SEARCH: 'kb-ask-session:search',
  KB_ASK_SESSION_LIST_ALL: 'kb-ask-session:list-all',
  KB_ASK_SESSION_SEARCH_ALL: 'kb-ask-session:search-all',
  KB_ASK_RETENTION_GET: 'kb-ask:retention-get',
  KB_ASK_RETENTION_SET: 'kb-ask:retention-set',

  // 运行期性能事件（渲染端 → 主进程上报，入环形缓冲供数据健康面板展示）
  PERF_EVENT: 'perf:event',

  // MCP Server
  MCP_SERVER_LIST: 'mcp-server:list',
  MCP_SERVER_GET: 'mcp-server:get',
  /** 按需揭示单个 Server 的 env/headers 真实值（列表已改为掩码视图） */
  MCP_SERVER_REVEAL_SECRETS: 'mcp-server:reveal-secrets',
  /** SEC-16-11：reveal 的单次令牌签发（消费一次即失效，TTL 60s；先取令牌再走 REVEAL_SECRETS） */
  MCP_SERVER_REQUEST_REVEAL_TOKEN: 'mcp-server:request-reveal-token',
  MCP_SERVER_SAVE: 'mcp-server:save',
  MCP_SERVER_DELETE: 'mcp-server:delete',
  /** 导出全部 MCP 配置为标准 mcpServers JSON（敏感值默认脱敏，showSaveDialog 选路径） */
  MCP_SERVER_EXPORT: 'mcp-server:export',
  MCP_SERVER_IMPORT: 'mcp-server:import',
  MCP_SERVER_IMPORT_TEXT: 'mcp-server:import-text',
  /** U-06 批次①：.mcpb 插件包安装——inspect（showOpenDialog 选包，读 manifest 给预览页） */
  MCP_MCPB_INSPECT: 'mcp-server:mcpb-inspect',
  /** U-06 拖入即安装：拖入的 File 经 preload getPathForFile 还原路径后交给主进程 inspect；
   *  受理入口只接 File（不接字符串路径），主进程校验扩展名/realpath 后签发同用途 pathToken，
   *  复用 inspectMcpb 的预览与 install 两段链。SEC-6：路径本体不回渲染层。 */
  MCP_MCPB_INSPECT_DROPPED: 'mcp-server:mcpb-inspect-dropped',
  /** U-06 批次①：.mcpb 安装落库（重新开包全量校验，两段之间文件可换 ⇒ install 不信任 inspect） */
  MCP_MCPB_INSTALL: 'mcp-server:mcpb-install',
  MCP_SERVER_START: 'mcp-server:start',
  MCP_SERVER_STOP: 'mcp-server:stop',
  MCP_SERVER_RESTART: 'mcp-server:restart',
  MCP_SERVER_LIST_TOOLS: 'mcp-server:list-tools',
  /** U-02：用户显式确认当前 tools/list 的工具定义，把它固化成新基线并解除逐次确认降级 */
  MCP_TOOL_DEFINITIONS_ACK: 'mcp-tool-definitions:ack',
  /** MCP 出网站点级约束（全局）：读/写 app_config 里的 mcp_http_site_policy */
  MCP_SITE_POLICY_GET: 'mcp-server:site-policy-get',
  MCP_SITE_POLICY_SET: 'mcp-server:site-policy-set',
  /** v2 全局出网 allowlist（经 safeFetch 的所有 HTTP(S) 请求，默认关闭） */
  OUTBOUND_POLICY_GET: 'outbound:policy-get',
  OUTBOUND_POLICY_SET: 'outbound:policy-set',
  // 手动试运行工具（面板调试用，等价于用户显式确认后执行，不走 assistant 权限链路）
  MCP_SERVER_CALL_TOOL: 'mcp-server:call-tool',
  MCP_SERVER_GET_RUNTIMES: 'mcp-server:get-runtimes', // 一次性拉取所有运行时状态
  MCP_SERVER_STATUS_EVENT: 'mcp-server:status-event',
  MCP_SERVER_LOG_EVENT: 'mcp-server:log-event',
  MCP_DEFINITION_ALERT_EVENT: 'mcp-server:definition-alert', // U-08：工具定义变化告警（不带原文）
  MCP_CALL_RATE_ALERT_EVENT: 'mcp-server:call-rate-alert', // U-08：调用频率异常告警（不带原文）
  MCP_CALL_LOG_LIST: 'mcp:call-log-list', // 读历史调用记录（可按 server 过滤）
  MCP_CALL_LOG_CLEAR: 'mcp:call-log-clear', // 清空调用记录（传 serverId 只清该 server）
  // 连接器目录：默认只用本地内置清单；远程索引必须由用户显式配置 https 地址
  MCP_CATALOG_LIST: 'mcp-catalog:list',
  MCP_CATALOG_REFRESH: 'mcp-catalog:refresh',
  MCP_CATALOG_RESET: 'mcp-catalog:reset',
  // 连接器目录签名信任库：默认空，用户自行导入发布者 Ed25519 公钥
  MCP_CATALOG_TRUST_LIST: 'mcp-catalog:trust-list',
  MCP_CATALOG_TRUST_IMPORT: 'mcp-catalog:trust-import',
  MCP_CATALOG_TRUST_REMOVE: 'mcp-catalog:trust-remove',
  // 远程 MCP OAuth（v78）：渲染层只拿状态，不拿 token
  MCP_OAUTH_LIST: 'mcp-oauth:list',
  MCP_OAUTH_BEGIN: 'mcp-oauth:begin',
  MCP_OAUTH_CANCEL: 'mcp-oauth:cancel',
  MCP_OAUTH_CLEAR: 'mcp-oauth:clear',
  MCP_OAUTH_STATUS_EVENT: 'mcp-oauth:status-event',

  // ---------- 终端模块（用户手动交互式终端，非 Agent 工具） ----------
  TERMINAL_START: 'terminal:start',
  TERMINAL_INPUT: 'terminal:input',
  TERMINAL_KILL: 'terminal:kill',
  TERMINAL_OUTPUT: 'terminal:output', // 主进程 → 渲染端输出推送

  // ---------- 笔记 ----------
  NOTES_LIST: 'notes:list',
  NOTES_GET: 'notes:get',
  NOTES_CREATE: 'notes:create',
  NOTES_UPDATE: 'notes:update',
  NOTES_DELETE: 'notes:delete',
  NOTES_SEARCH: 'notes:search',
  NOTES_EXPORT: 'notes:export',

  // ---------- 提示词片段 ----------
  SNIPPETS_LIST: 'snippets:list',
  SNIPPETS_CREATE: 'snippets:create',
  SNIPPETS_UPDATE: 'snippets:update',
  SNIPPETS_DELETE: 'snippets:delete',
  SNIPPETS_EXPORT: 'snippets:export',
  SNIPPETS_IMPORT: 'snippets:import',

  // Python 运行时
  PYTHON_RUNTIME_LIST: 'python:runtime-list',
  PYTHON_RUNTIME_DOWNLOAD: 'python:runtime-download',

  // 数据目录迁移（U-12③：迁移进度窗，主进程 → 窗口单向广播）
  MIGRATION_PROGRESS: 'app:migration-progress',

  // Node 运行时（U-06 批次②：便携 Node + 内置解析开关）
  NODE_RUNTIME_LIST: 'node:runtime-list',
  NODE_RUNTIME_DOWNLOAD: 'node:runtime-download',
  NODE_BUILTIN_SWITCH_GET: 'node:builtin-switch-get',
  NODE_BUILTIN_SWITCH_SET: 'node:builtin-switch-set',

  // Ollama 便携运行时（下载/解压/启动本地模型引擎）
  OLLAMA_GET_STATUS: 'ollama:get-status',
  OLLAMA_INSTALL: 'ollama:install',
  OLLAMA_EVENT: 'ollama:event',
  OLLAMA_START: 'ollama:start',
  OLLAMA_STOP: 'ollama:stop',
  /** 停止系统 Ollama：严格校验监听 PID 身份后才终止，不影响便携版 */
  OLLAMA_STOP_SYSTEM: 'ollama:stop-system',
  OLLAMA_LIST_MODELS: 'ollama:list-models',
  OLLAMA_PULL: 'ollama:pull',
  OLLAMA_PULL_ABORT: 'ollama:pull-abort',
  OLLAMA_PULL_EVENT: 'ollama:pull-event',
  OLLAMA_MIRROR_GET: 'ollama:mirror-get',
  OLLAMA_MIRROR_SET: 'ollama:mirror-set',
  /** Ollama keep_alive：模型驻留时长（prefix cache 命中前提） */
  OLLAMA_KEEPALIVE_GET: 'ollama:keepalive-get',
  OLLAMA_KEEPALIVE_SET: 'ollama:keepalive-set',
  /** Ollama Jev 决策模型（/v1/systemone，Ollama ≥0.35） */
  OLLAMA_SYSTEMONE: 'ollama:systemone',
  /** Ollama 大上下文衍生模型（native /api/create，因兼容端点拒绝 num_ctx） */
  OLLAMA_CREATE_CONTEXT_MODEL: 'ollama:create-context-model',

  // Python MCP 虚拟环境（venv + pip）
  PYTHON_ENV_INSTALL: 'python-env:install',
  PYTHON_ENV_STATUS: 'python-env:status',
  PYTHON_ENV_EVENT: 'python-env:event',
  PYTHON_PIP_SOURCE_GET: 'python-env:pip-source-get',
  PYTHON_PIP_SOURCE_SET: 'python-env:pip-source-set',
  /** v91 P2：便携 Python 自动配置开关（默认关；开=启动前自动下载/装依赖） */
  PYTHON_AUTO_PROVISION_GET: 'python:auto-provision-get',
  PYTHON_AUTO_PROVISION_SET: 'python:auto-provision-set',

  // 翻译
  TRANSLATE_RUN: 'translate:run',
  TRANSLATE_ABORT: 'translate:abort',
  TRANSLATE_CHUNK_EVENT: 'translate:chunk-event',
  TRANSLATION_LIST: 'translation:list',
  TRANSLATION_DELETE: 'translation:delete',
  TRANSLATION_CLEAR: 'translation:clear',
  GLOSSARY_LIST: 'glossary:list',
  GLOSSARY_SAVE: 'glossary:save',
  GLOSSARY_UPDATE: 'glossary:update',
  GLOSSARY_DELETE: 'glossary:delete',
  GLOSSARY_EXPORT: 'glossary:export',
  GLOSSARY_IMPORT: 'glossary:import',
  TRANSLATE_IMPORT_DOCUMENT: 'translate:import-document',
  TRANSLATE_EXPORT_BILINGUAL: 'translate:export-bilingual',

  // 绘图（图像生成）
  IMAGES_GENERATE: 'images:generate',
  IMAGES_ABORT: 'images:abort',
  IMAGES_LIST: 'images:list',
  IMAGES_GET_FILE: 'images:get-file',
  IMAGES_DELETE: 'images:delete',
  IMAGES_SAVE_AS: 'images:save-as',
  /** 灯箱：图片 data URL 写系统剪贴板 / 另存为本地文件 */
  CLIPBOARD_WRITE_IMAGE: 'clipboard:write-image',
  IMAGE_SAVE_DATAURL: 'images:save-dataurl',

  // ---------- 沙箱（v2 批次八：沙箱基础层） ----------
  SANDBOX_LIST: 'sandbox:list',
  SANDBOX_CREATE: 'sandbox:create',
  SANDBOX_GET: 'sandbox:get',
  SANDBOX_DELETE: 'sandbox:delete',
  SANDBOX_UPDATE_META: 'sandbox:update-meta',

  // Work Agent
  AGENT_RUN: 'agent:run',
  AGENT_ABORT: 'agent:abort',
  AGENT_INTERJECT: 'agent:interject', // 运行中插队：只在主干 run 的步边界被消费
  AGENT_STEP_EVENT: 'agent:step-event',
  AGENT_CHUNK_EVENT: 'agent:chunk-event', // 流式 thought 文本增量
  AGENT_DONE_EVENT: 'agent:done-event',
  /**
   * 跟进推荐：主进程在 done 事件之后异步生成 2-3 个建议跟进问题。
   * 独立事件（不塞进 done 事件）因为 done 是同步构造的，而 LLM 生成需要时间。
   * renderer 可以正常展示 done 结果，等这个事件到了再附加 chip。
   */
  AGENT_SUGGESTIONS_EVENT: 'agent:suggestions-event',
  AGENT_ERROR_EVENT: 'agent:error-event',
  AGENT_GET_WORKSPACE_DIR: 'agent:get-workspace-dir',
  AGENT_PICK_WORKSPACE_DIR: 'agent:pick-workspace-dir',
  AGENT_GET_SHELL_CONFIG: 'agent:get-shell-config',
  AGENT_SET_SHELL_CONFIG: 'agent:set-shell-config',
  AGENT_GET_WEBSEARCH_CONFIG: 'agent:get-websearch-config',
  AGENT_SET_WEBSEARCH_CONFIG: 'agent:set-websearch-config',
  AGENT_GET_CALENDAR_CONFIG: 'agent:get-calendar-config',
  AGENT_SET_CALENDAR_CONFIG: 'agent:set-calendar-config',
  AGENT_PICK_ICS_FILE: 'agent:pick-ics-file',
  AGENT_GET_LATEST_RUN_STATS: 'agent:get-latest-run-stats', // 会话最近一次运行统计（trace 聚合，只读）
  AGENT_GET_RUN_STATS: 'agent:get-run-stats', // §398：**按这一次运行**（requestId）取统计，不按会话取最近一次（只读）
  AGENT_GET_LATEST_RUN_TRACES: 'agent:get-latest-run-traces', // 会话最近一次运行分步明细（只读）
  AGENT_GET_RUN_TRACES: 'agent:get-run-traces', // §398：**按这一次运行**（requestId）取分步明细，与「本次运行统计」同一条口径（只读）
  AGENT_REPLAY_DRY_RUN: 'agent:replay-dry-run', // P0-5：按 requestId 只读回放账本（不执行工具／不重跑模型）
  AGENT_GET_SESSION_STATS: 'agent:get-session-stats', // 会话级累计统计（跨全部运行聚合，只读）
  AGENT_LIST_RUNS: 'agent:list-runs', // P2：会话全部 run 索引（只读，按 request_id 聚合后映射轮次）
  AGENT_GET_TEXT_PROTOCOL: 'agent:get-text-protocol', // 被点名走文本协议的模型清单（只读）
  AGENT_SET_TEXT_PROTOCOL: 'agent:set-text-protocol', // 开/关某台模型的文本协议
  AGENT_GET_THINKING_DISABLED: 'agent:get-thinking-disabled', // 被显式关闭思考模式的模型清单（只读）
  AGENT_SET_THINKING_DISABLED: 'agent:set-thinking-disabled', // 开/关某台模型的思考模式
  AGENT_GET_TOOL_SURFACE: 'agent:get-tool-surface', // 工具面装载模式（grouped / full，只读）
  AGENT_SET_TOOL_SURFACE: 'agent:set-tool-surface', // 切换工具面装载模式（全局，不建表）
  AGENT_GET_COMPACT_PROMPT: 'agent:get-compact-prompt', // 精简系统提示词开关（默认关，只读）
  AGENT_SET_COMPACT_PROMPT: 'agent:set-compact-prompt', // 开/关精简提示词（仅 grouped 面生效）
  AGENT_GET_TOOL_CATALOG: 'agent:get-tool-catalog', // 工具目录模式开关（默认关，只读）
  AGENT_SET_TOOL_CATALOG: 'agent:set-tool-catalog', // 开/关工具目录模式（仅 grouped 面生效）
  AGENT_LIST_DELEGATE_CAPS: 'agent:list-delegate-caps', // 已判出的"能不能当管控者"清单（只读，带 stale）
  AGENT_PROBE_DELEGATE_CAP: 'agent:probe-delegate-cap', // 对一台模型跑一次委派探针（会发真请求，用户点出来的）
  AGENT_ABORT_DELEGATE_PROBE: 'agent:abort-delegate-probe', // §246：停止正在跑的那一发探针（不下结论、不改写判定）
  AGENT_SET_DELEGATE_ENABLED: 'agent:set-delegate-enabled', // 决策③：点名允许某台模型顺序委派（默认关）
  AGENT_LIST_TOOL_CAPS: 'agent:list-tool-caps', // P0-4b：已判出的"会不会调工具"清单（只读，带 stale）
  AGENT_PROBE_TOOL_CAP: 'agent:probe-tool-cap', // P0-4b：对一台模型跑一次工具调用探针（3 发真请求，计入用户额度）
  AGENT_ABORT_TOOL_PROBE: 'agent:abort-tool-probe', // P0-4b：停止正在跑的那一发工具探针（不下结论、不改写判定）
  AGENT_SKIP_TOOL_PROBE: 'agent:skip-tool-probe', // P0-4b：用户跳过自动检测（写 unknown/user_skipped，不再重复问）
  AGENT_RESTORE_FILE_WRITE: 'agent:restore-file-write', // §231：把一次 fs_write 还原到写入前（按快照 id）
  AGENT_SNAPSHOTS_EXIST: 'agent:snapshots-exist', // P0-5 第三批：批量判「本机还有没有这几份快照」（只读，供结果卡点击前禁用还原）
  AGENT_LIST_FILE_CHANGES: 'agent:list-file-changes', // §437：本轮尚未还原的文件变更清单（只读，聚合 fs.write + fs.apply_patch 快照）
  AGENT_RESTORE_FILE_CHANGES: 'agent:restore-file-changes', // §437：一键回滚本轮文件变更（按一批快照 id，倒序、单笔失败不中断）
  AGENT_GET_MODEL_WINDOWS: 'agent:get-model-windows', // §234：每台模型声明的上下文窗口（token），只读
  AGENT_SET_MODEL_WINDOW: 'agent:set-model-window', // §234：设/清一台模型的上下文窗口，回传最新表
  AGENT_GET_FALLBACKS: 'agent:get-fallbacks', // §237：每台模型的备用 target（`providerId::model` → 一台），只读
  AGENT_SET_FALLBACK: 'agent:set-fallback', // §237：设/清某台模型的备用，回传最新表
  AGENT_GET_JEV_REVIEW: 'agent:get-jev-review', // Jev 语义审核增强配置（默认关），只读
  AGENT_SET_JEV_REVIEW: 'agent:set-jev-review', // 开/关 Jev 语义审核增强，回传最新配置
  AGENT_GET_POST_EDIT_VALIDATION: 'agent:get-post-edit-validation', // 编辑后自动验证（默认关），只读
  AGENT_SET_POST_EDIT_VALIDATION: 'agent:set-post-edit-validation', // 开/关编辑后自动验证，回传最新状态
  AGENT_GET_PER_RUN_TOOL_GRANT: 'agent:get-per-run-tool-grant', // per-run 工具授权通道开关（默认关），只读
  AGENT_SET_PER_RUN_TOOL_GRANT: 'agent:set-per-run-tool-grant', // 开/关 per-run 工具授权通道，回传最新状态

  // ---------- License 授权（商业版） ----------
  LICENSE_ACTIVATE: 'license:activate',
  LICENSE_IMPORT_FILE: 'license:import-file',

  // ---------- 独立窗口（标签弹出） ----------
  APP_OPEN_DETACHED: 'app:open-detached',
  AGENT_TOOL_APPROVAL_EVENT: 'agent:tool-approval-event',
  AGENT_TOOL_APPROVE_RESPONSE: 'agent:tool-approve-response',
  AGENT_APPROVAL_AUDIT_WARN_EVENT: 'agent:approval-audit-warn', // 主进程→渲染端：审批审计写失败（只提示，不阻断）

  // ---------- Channels（IM Bot 网关：Telegram/飞书/钉钉/Slack/Discord） ----------
  CHANNEL_GET_CONFIG: 'channel:get-config',
  CHANNEL_SET_CONFIG: 'channel:set-config',
  CHANNEL_START: 'channel:start',
  CHANNEL_STOP: 'channel:stop',
  CHANNEL_STATUS_EVENT: 'channel:status-event',
  CHANNEL_LIST_STATUS: 'channel:list-status',

  // ---------- 快捷浮窗（快捷问答 / 选区助手） ----------
  POPUP_HIDE: 'popup:hide',
  POPUP_OPEN_SELECTION: 'popup:open-selection',
  POPUP_GET_PAYLOAD: 'popup:get-payload',
  POPUP_GET_CONFIG: 'popup:get-config',
  POPUP_SET_CONFIG: 'popup:set-config',
  POPUP_PAYLOAD_EVENT: 'popup:payload-event',
  /** P1-4：浮窗内 📷 入口发起截图（当前窗口 / 整屏 / 区域） */
  SCREENSHOT_CAPTURE: 'screenshot:capture',
  /** 区域框选：把同一个浮窗临时铺到目标显示区，并回传逻辑坐标基准 */
  POPUP_BEGIN_REGION_SELECT: 'popup:begin-region-select',
  POPUP_END_REGION_SELECT: 'popup:end-region-select',

  // ---------- 界面偏好 ----------
  UI_GET_PREFS: 'ui:get-prefs',
  UI_SET_PREFS: 'ui:set-prefs',
  UI_GET_THEME: 'ui:get-theme',
  UI_SET_THEME: 'ui:set-theme',
  UI_REPORT_THEME: 'ui:report-theme', // 渲染端首帧前上报当前生效主题（不改 KV，只让主进程先改窗口底色）
  CODE_BLOCK_STATE_GET: 'ui:code-block-state-get', // 代码块展开态记忆（用户手动展开/收起的块，按内容指纹）
  CODE_BLOCK_STATE_SET: 'ui:code-block-state-set',

  // ---------- 回复完成系统通知 ----------
  NOTIFY_REPLY_GET: 'notify:reply-get',
  NOTIFY_REPLY_SET: 'notify:reply-set',
  NOTIFY_REPLY_SHOW: 'notify:reply-show', // 渲染端请求弹原生通知（主进程统一发，点击聚焦主窗口）

  // ---------- 网络代理（主进程 API 流量） ----------
  NET_PROXY_GET: 'net:proxy-get', // 读取当前代理 URL（''=直连）
  NET_PROXY_SET: 'net:proxy-set', // 保存并立即应用代理（''=恢复直连）
  OUTBOUND_GET: 'net:outbound-get', // 只读出网清单：注册表 + 各条当前真实地址
  OUTBOUND_EXPORT: 'outbound:export', // 把当前清单导出为本地 CSV（主进程保存，零网络出口）

  // ---------- 侧栏模块顺序与固定 ----------
  SIDEBAR_GET_ORDER: 'sidebar:get-order',
  SIDEBAR_SET_ORDER: 'sidebar:set-order',
  SIDEBAR_GET_PINNED: 'sidebar:get-pinned',
  SIDEBAR_SET_PINNED: 'sidebar:set-pinned',

  // 工具（只读）
  TOOL_LIST_AVAILABLE: 'tool:list-available', // 列出所有可用工具（按助手机器权限可在外层过滤）
  TOOL_POLICY_SNAPSHOT: 'tool:policy-snapshot', // 只读策略总览：判定值来自 registry 同一处

  // ---------- License 授权 ----------
  LICENSE_GET_STATUS: 'license:get-status',
  LICENSE_LOAD_FILE: 'license:load-file', // 传入 LICENSE_IMPORT_FILE 签发的文件令牌，不传路径
  LICENSE_LOAD_STRING: 'license:load-string', // 传入 license 字符串
  LICENSE_CLEAR: 'license:clear',
  LICENSE_HAS_FEATURE: 'license:has-feature',
  LICENSE_GET_FINGERPRINT: 'license:get-fingerprint', // 本机硬盘指纹（16 位 hex，可能 null）
  LICENSE_ONLINE_ACTIVATE: 'license:online-activate', // 卡密在线激活（附带本机指纹请求激活服务器）
  LICENSE_ONLINE_UNBIND: 'license:online-unbind', // 卡密自助解绑（卡密 + 当前绑定指纹双因子，U-11）

  // ---------- 自动更新 ----------
  UPDATE_GET_INFO: 'update:get-info', // 返回当前版本 + build 类型
  UPDATE_CHECK: 'update:check', // 检查远程版本
  UPDATE_DOWNLOAD: 'update:download', // 下载已发现的更新
  UPDATE_QUIT_INSTALL: 'update:quit-install', // 退出并安装
  UPDATE_EVENT: 'update:event', // 主进程推送事件到渲染
  CHANGELOG_FETCH: 'changelog:fetch', // 从 GitHub Releases 拉取更新日志

  // ---------- 加密 ----------
  ENCRYPTION_GET_STATUS: 'encryption:get-status',
  ENCRYPTION_UNLOCK: 'encryption:unlock', // 主密码解锁（打开加密 DB）
  ENCRYPTION_AUTH_STATUS: 'encryption:auth-status', // 查询解锁/恢复的主进程限流锁定状态
  ENCRYPTION_LOCK: 'encryption:lock', // 锁定（关闭加密 DB，清密钥）
  ENCRYPTION_SET_MASTER_PASSWORD: 'encryption:set-master-password', // 首次设置密码（通过解锁窗口）
  ENCRYPTION_CHANGE_PASSWORD: 'encryption:change-password', // 密码轮换（设置页内，old → new）
  ENCRYPTION_DISABLE: 'encryption:disable', // 禁用加密（需密码验证）
  ENCRYPTION_ENABLE: 'encryption:enable', // 设置页启用加密（明文 DB → 设置主密码）
  ENCRYPTION_SET_CREDENTIAL_PROTECTION: 'encryption:set-credential-protection', // 字段凭据保护方式切换（OS 钥匙串 / 不保护）
  ENCRYPTION_HAS_RECOVERY: 'encryption:has-recovery', // 是否已生成恢复密钥
  ENCRYPTION_GENERATE_RECOVERY: 'encryption:generate-recovery', // 生成/重新生成恢复密钥（返回明文码，仅一次）
  ENCRYPTION_DISABLE_RECOVERY: 'encryption:disable-recovery', // 删除恢复密钥
  ENCRYPTION_RECOVER: 'encryption:recover', // 忘记密码：恢复码 + 新密码重置
  ENCRYPTION_SAVE_RECOVERY_FILE: 'encryption:save-recovery-file', // 恢复码另存为 txt

  // ---------- 剪贴板守卫 ----------
  CLIPBOARD_COPY_SENSITIVE: 'clipboard:copy-sensitive', // 复制敏感内容（TTL 后自动清除，锁屏立即清除）

  // ---------- 首启向导 ----------
  WIZARD_GET_STATE: 'wizard:get-state', // 是否完成过向导 + 换电脑检测结果
  WIZARD_COMPLETE: 'wizard:complete', // 标记向导完成并记录当前机器指纹
  WIZARD_GET_LAST_PROVIDER: 'wizard:get-last-provider', // 读取向导上次保存的 provider id
  WIZARD_SET_LAST_PROVIDER: 'wizard:set-last-provider', // 写入向导选中的 provider id（对话默认回填用）

  // ---------- 备份 ----------
  BACKUP_LOCAL: 'backup:local', // 本地备份（可选加密）
  BACKUP_LOCAL_ENCRYPTED: 'backup:local-encrypted', // 本地加密备份
  BACKUP_LOCAL_LIST: 'backup:local-list', // 列出本地备份目录里的包（首页状态与恢复入口）
  BACKUP_LOCAL_RESTORE: 'backup:local-restore', // 从本地备份文件恢复（主进程弹文件选择器）
  BACKUP_WEBDAV_TEST: 'backup:webdav-test', // 测试 WebDAV 连接
  BACKUP_WEBDAV_UPLOAD: 'backup:webdav-upload', // 上传全量备份到 WebDAV
  BACKUP_WEBDAV_UPLOAD_INCREMENTAL: 'backup:webdav-upload-incremental', // 增量备份（附件去重）
  BACKUP_WEBDAV_LIST: 'backup:webdav-list', // 列出 WebDAV 上的备份
  BACKUP_WEBDAV_RESTORE: 'backup:webdav-restore', // 从 WebDAV 恢复
  BACKUP_WEBDAV_MERGE_SCAN: 'backup:webdav-merge-scan', // 扫描云端备份与本地的冲突
  BACKUP_WEBDAV_MERGE_EXECUTE: 'backup:webdav-merge-execute', // 执行双向合并恢复
  BACKUP_WEBDAV_DELETE: 'backup:webdav-delete', // 删除 WebDAV 备份
  BACKUP_WEBDAV_SAVE_CONFIG: 'backup:webdav-save-config', // 保存 WebDAV 配置
  BACKUP_WEBDAV_LOAD_CONFIG: 'backup:webdav-load-config', // 读取 WebDAV 配置
  BACKUP_SCHEDULE_GET: 'backup:schedule-get', // 读取定时备份计划
  BACKUP_SCHEDULE_SET: 'backup:schedule-set', // 保存定时备份计划
  TASK_SCHEDULE_LIST: 'task:schedule-list', // 内置维护任务目录 + 各自开关/间隔/上次执行
  TASK_SCHEDULE_SET: 'task:schedule-set', // 改单个内置任务的开关/间隔（目录外拒绝）

  // ---------- 隐私锁 ----------
  LOCK_GET_STATUS: 'lock:get-status',
  LOCK_LOCK: 'lock:lock',
  LOCK_UNLOCK: 'lock:unlock',
  LOCK_SET_AUTO_TIMEOUT: 'lock:set-auto-timeout',
  LOCK_MARK_ACTIVE: 'lock:mark-active',
  LOCK_STATE_EVENT: 'lock:state-event',

  // ---------- Agent 定时提醒 ----------
  REMINDER_FIRED: 'reminder:fired',
  /** 用户直建提醒（消息右键「提醒我」；Agent 工具走 reminder_set 不经此 IPC） */
  REMINDER_CREATE: 'reminder:create',
  /** 待发提醒列表（主窗口提醒中心；Agent 工具的 list 走引擎不经此） */
  REMINDER_LIST: 'reminder:list',
  /** 取消待发提醒（仅 pending 可撤） */
  REMINDER_CANCEL: 'reminder:cancel',
  /** 重新安排历史提醒（missed/cancelled 行「重新安排」回 pending） */
  REMINDER_RESCHEDULE: 'reminder:reschedule',
  /** 编辑 pending 提醒（改时间/文本/循环规则） */
  REMINDER_UPDATE: 'reminder:update',
  /** 一键重新安排 missed 循环提醒（按原 rule 重算下次触发时间回 pending） */
  REMINDER_RESCHEDULE_NEXT: 'reminder:reschedule-next',
  /** 历史分页查询（终态筛选 + TTL 清理后返回一页） */
  REMINDER_HISTORY_LIST: 'reminder:history-list',
  /** 硬删一条历史终态行（pending 仍只能 cancel，不给硬删） */
  REMINDER_HISTORY_DELETE: 'reminder:history-delete',

  // ---------- 平台管家 ----------
  HEALTH_REPORT: 'health:report',
  HEALTH_CLEANUP: 'health:cleanup',
  HEALTH_VACUUM: 'health:vacuum',
  STEWARD_MODEL_RECOMMEND: 'steward:model-recommend', // 按硬件画像推荐本地模型
  STEWARD_AUDIT: 'steward:audit', // 安全检测
  STEWARD_DIAGNOSE: 'steward:diagnose', // 故障诊断
  STEWARD_VERIFY_BACKUP: 'steward:verify-backup', // 立即跑一次备份完整性校验（回三态）
  STEWARD_EXPORT_REPORT: 'steward:export-report', // 诊断报告导出为文本文件

  // ---------- 聊天附件 ----------
  /** 结构化文档（PDF/DOCX/XLSX/HTML）按字节解析成纯文本，不落临时文件 */
  ATTACHMENT_PARSE_DOC: 'attachment:parse-doc',

  // ---------- 文件模块 ----------
  FILE_LIST: 'file:list',
  FILE_READ: 'file:read',
  FILE_UPLOAD: 'file:upload',
  FILE_MKDIR: 'file:mkdir',
  FILE_DELETE: 'file:delete',
  FILE_SAVE_AS: 'file:save-as',
  FILE_OPEN_LOCATION: 'file:open-location',
  FILE_OPEN_EXTERNAL: 'file:open-external',

  // ---------- 成品文件（v67） ----------
  /** 列表；参数为可选 conversationId */
  ARTIFACT_LIST: 'artifact:list',
  /** 预览（pptx 只给文字大纲，md 给正文） */
  ARTIFACT_PREVIEW: 'artifact:preview',
  ARTIFACT_DELETE: 'artifact:delete',
  /** 读产物全文（md 导出 PDF 用；超限拒绝，不截断） */
  ARTIFACT_READ_TEXT: 'artifact:read-text',
  /** 导出 PDF（渲染端给自包含 HTML，主进程 printToPDF 后落用户选择的位置；不入库） */
  ARTIFACT_EXPORT_PDF: 'artifact:export-pdf',

  // ---------- 多文件项目（v70） ----------
  /** 预览：文件清单 + index.html / README.md 文本（不承诺整站预览） */
  PROJECT_PREVIEW: 'project:preview',
  /** 撤销本次生成：所有文件哈希仍一致才删目录 */
  PROJECT_DELETE: 'project:delete',
  /** 导出 ZIP（只写不读） */
  PROJECT_EXPORT_ZIP: 'project:export-zip',
  /**
   * 工作目录项目的「打开所在目录」：入参是**绝对路径**，主进程重新 realpath 校验
   * 落在 Agent 工作目录内才打开——渲染层传来的值一律不信任。
   */
  PROJECT_OPEN_DIR: 'project:open-dir',
  /** 工作目录项目的「导出 ZIP」：按绝对路径打包 + 保存框（只写不读、不入库） */
  PROJECT_EXPORT_ZIP_ABS: 'project:export-zip-abs'
} as const
