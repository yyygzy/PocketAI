// MCP Server 管理面板：左列表（启停/编辑/删除 + pip 源） / 右编辑表单或日志
import React, { useCallback, useEffect, useRef, useState } from 'react'
import type {
  McpServerRecord,
  McpServerRuntime,
  McpServerStatusEvent,
  McpServerLogEvent,
  McpCallLogRecord,
  PythonPipSource,
  ToolSchema
} from '../../../../../shared/types'
import { useI18n } from '../../../i18n'
import { describeMcpAnnotations } from '../../../../../shared/mcp-annotations'
import { useToast } from '../../../components/ToastProvider'
import { Select } from '../../../components/Select'
import { useConfirm } from '../../../components/ConfirmDialog'
import { formatMcpLaunch, mcpPolicyHint, mcpSecretKeyHint } from './mcp-launch'
import { logLineTone, logToneClass } from './log-tone'
import { StatusDot, MiniBtn } from '../ui'
import { usePipSource } from './usePipSource'
import { McpForm } from './McpForm'
import { McpImportModal } from './McpImportModal'
import { McpMcpbModal } from './McpMcpbModal'
import { McpTemplatesModal } from './McpTemplatesModal'
import { McpCatalogModal } from './McpCatalogModal'
import { findBuiltinCatalogEntry, type McpCatalogEntry } from '../../../../../shared/mcp-catalog'
import type { McpOauthView } from '../../../../../shared/mcp-oauth'
import { McpSitePolicyCard } from './McpSitePolicyCard'
import { CapabilityCenter } from '../../skills/CapabilityCenter'
import { hasIpcFailed, ipcFailText, logIpcError, reportIpcError } from '../../../utils/ipc'
import { LoadFailNotice } from '../../../components/LoadFailNotice'
import { ShowingDefaultsNotice } from '../../../components/ShowingDefaultsNotice'
import { errText } from '../../../utils/error'
import { buildExampleArgs, buildToolArgFields, type ToolArgField } from './tool-args-example'

/** 单个工具的试运行状态（key = `${serverId}:${toolName}`） */
interface ToolRunState {
  argsJson: string
  running: boolean
  result?: string
  isError?: boolean
  /** 本次调用耗时（含超时失败），与调用记录同一口径 */
  durationMs?: number
}

/** 容错解析试运行参数 JSON：非法/非对象按空对象处理，不打断表单编辑 */
function parseArgsObject(json: string | undefined): Record<string, unknown> {
  if (!json || !json.trim()) return {}
  try {
    const parsed = JSON.parse(json)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/** 按 inputSchema 渲染的单个试运行参数控件（数值/字符串保留本地草稿，避免输入 1. 时被回写截断） */
const SchemaArgField: React.FC<{
  field: ToolArgField
  value: unknown
  onCommit: (value: unknown | undefined) => void
}> = ({ field, value, onCommit }) => {
  const [text, setText] = useState(value === undefined || value === null ? '' : String(value))

  useEffect(() => {
    if (value === undefined || value === null) {
      setText((prev) => (prev.trim() === '' ? prev : ''))
      return
    }
    if (field.type === 'number') {
      setText((prev) => (prev.trim() !== '' && Number(prev) === value ? prev : String(value)))
    } else {
      setText((prev) => (prev === String(value) ? prev : String(value)))
    }
  }, [value, field.type])

  const label = `${field.title ?? field.key}${field.required ? ' *' : ''}`

  if (field.type === 'boolean') {
    return (
      <label
        className="flex items-center gap-1 text-[10px] text-[var(--color-text-muted)]"
        title={field.description}
      >
        <input
          type="checkbox"
          aria-label={field.key}
          checked={value === true}
          onChange={(e) => onCommit(e.target.checked)}
        />
        <span>{label}</span>
      </label>
    )
  }

  if (field.type === 'enum') {
    const current = value === undefined || value === null ? '' : String(value)
    return (
      <div className="flex items-center gap-1" title={field.description}>
        <span className="text-[10px] text-[var(--color-text-muted)] shrink-0">{label}</span>
        <Select
          aria-label={field.key}
          className="chip flex-1"
          value={current}
          options={[
            { value: '', label: '—' },
            ...(field.enumValues ?? []).map((v) => ({ value: String(v), label: String(v) }))
          ]}
          onChange={(next) => {
            if (next === '') {
              onCommit(undefined)
              return
            }
            const raw = (field.enumValues ?? []).find((v) => String(v) === next)
            onCommit(raw ?? next)
          }}
        />
      </div>
    )
  }

  return (
    <label
      className="flex items-center gap-1 text-[10px] text-[var(--color-text-muted)]"
      title={field.description}
    >
      <span className="shrink-0">{label}</span>
      <input
        type={field.type === 'number' ? 'number' : 'text'}
        step={field.type === 'number' ? 'any' : undefined}
        aria-label={field.key}
        className="input flex-1 py-0.5 text-[10px]"
        placeholder={field.description ?? ''}
        value={text}
        onChange={(e) => {
          const raw = e.target.value
          setText(raw)
          if (raw.trim() === '') {
            onCommit(undefined)
            return
          }
          if (field.type === 'number') {
            const n = Number(raw)
            if (Number.isFinite(n)) onCommit(n)
          } else {
            onCommit(raw)
          }
        }}
      />
    </label>
  )
}

export const McpPanel: React.FC = () => {
  const { t } = useI18n()
  const toast = useToast()
  // §333：handleDelete 那颗原生 confirm 收到 askConfirm，与其他五发统一
  const { confirm: askConfirm, dialog: confirmDialog } = useConfirm()
  // load 序号：删除/重试会再拉一次，旧那发迟到回包不得覆盖新列表（否则已删服务"复活"）
  const loadSeqRef = useRef(0)
  const [records, setRecords] = useState<McpServerRecord[]>([])
  // 目录元数据（含远程索引覆盖）：列表卡片据此显示「它能干什么」。读失败只影响摘要，不挡清单
  const [catalogEntries, setCatalogEntries] = useState<McpCatalogEntry[]>([])
  // v78：OAuth 脱敏视图（状态/过期/人话错误）；读不到不影响清单
  const [oauthViews, setOauthViews] = useState<McpOauthView[]>([])
  const [runtimes, setRuntimes] = useState<McpServerRuntime[]>([])
  const [editing, setEditing] = useState<Partial<McpServerRecord> | null>(null)
  const [logs, setLogs] = useState<McpServerLogEvent[]>([])
  // 调用记录（落库，跨重启可查）与它的 server 过滤：''=全部
  const [callLogs, setCallLogs] = useState<McpCallLogRecord[]>([])
  const [callLogServer, setCallLogServer] = useState('')
  // §333：调用记录那一读失败时，空列表不许装作「没有记录」⇒ 单独点名
  const [callLogsUnread, setCallLogsUnread] = useState<{ error?: string } | null>(null)
  const [notice, setNotice] = useState('')
  // §259：这两发是裸值列表通道 ⇒ safeHandle 的失败 `{ok:false,error}` 是 truthy，
  // 一旦被当数组写进来，下面 `records.map` 当场 TypeError（探针实测：这一屏一个字都不剩）。
  // 两句分开：清单与运行状态是两发读，各自的失败各自点名（§257 的逐发点名口径）。
  const [serversUnread, setServersUnread] = useState<{ error?: string } | null>(null)
  const [runtimeUnread, setRuntimeUnread] = useState<{ error?: string } | null>(null)
  // 正在安装依赖的 serverId 集合（全局广播跟踪，用于禁用列表卡片上的删除按钮）
  const [installingIds, setInstallingIds] = useState<ReadonlySet<string>>(new Set())
  // 工具列表展开状态（按 serverId）
  const [expandedServers, setExpandedServers] = useState<Record<string, boolean>>({})
  // U-02 验收 4：工具完整定义展开（key 与试运行同口径 = `${serverId}:${toolName}`）
  const [expandedToolDefs, setExpandedToolDefs] = useState<ReadonlySet<string>>(new Set())
  // 工具试运行状态（输入与结果都按工具维度暂存，切换不丢）
  const [toolRuns, setToolRuns] = useState<Record<string, ToolRunState>>({})
  const [importOpen, setImportOpen] = useState(false)
  // U-06 批次①：.mcpb 插件包安装弹窗（与 JSON 导入并列的独立入口）
  const [mcpbOpen, setMcpbOpen] = useState(false)
  // U-06 拖入即安装（面板级）：.mcpb 拖到面板任意处 → 直接开弹窗并自动读取预览确认
  const [mcpbDropFile, setMcpbDropFile] = useState<File | null>(null)
  const [mcpbDragOver, setMcpbDragOver] = useState(false)
  const mcpbDragDepthRef = useRef(0)
  const [templatesOpen, setTemplatesOpen] = useState(false)
  const [catalogOpen, setCatalogOpen] = useState(false)
  // 高级控制台只留一个入口；能力中心复用同一份外壳（不另写工具勾选逻辑）
  const [capabilityOpen, setCapabilityOpen] = useState(false)
  // 从某台 Server 的「去授权」进来时带上的 serverId：能力中心直接落到它的详情（逐工具授权在那里）
  const [capabilityServerId, setCapabilityServerId] = useState<string | null>(null)
  // 工具面装载模式（全局，不随 Server 变）：grouped=按需 / full=全量
  const [surfaceMode, setSurfaceMode] = useState<'grouped' | 'full'>('grouped')
  // §217：装载模式那两发的失败面。读失败 ⇒ 这格停在默认值（§226 第二形态，与 pip 源同一处上屏）；
  // 写失败 ⇒ 开关退回原值并常驻点名，不靠 toast 说完就算。
  const [surfaceUnread, setSurfaceUnread] = useState<{ error?: string } | null>(null)
  const [surfaceSaveError, setSurfaceSaveError] = useState('')
  // U-07 第二步：精简默认提示词（默认关，仅 grouped 面生效）
  const [compactPrompt, setCompactPrompt] = useState(false)
  const [compactUnread, setCompactUnread] = useState<{ error?: string } | null>(null)
  const [compactSaveError, setCompactSaveError] = useState('')
  // U-07 第三步：工具目录模式（默认关，仅 grouped 面生效）
  const [toolCatalog, setToolCatalog] = useState(false)
  const [catalogUnread, setCatalogUnread] = useState<{ error?: string } | null>(null)
  const [catalogSaveError, setCatalogSaveError] = useState('')
  // §336：调用日志切换 server 时旧请求可能迟到，用代次计数器钉住"只接受最新那一发"
  const callLogGenRef = useRef(0)

  const pip = usePipSource(setNotice, askConfirm)

  // 工具面装载模式读一次（读失败就停在默认 grouped，但要把"这是默认值"说出来——§217 判失败面、不吞）
  useEffect(() => {
    let alive = true
    void window.pocketai
      .getAgentToolSurface()
      .then((m: unknown) => {
        if (!alive) return
        if (hasIpcFailed(m)) {
          setSurfaceUnread({ error: m.error })
          return
        }
        setSurfaceUnread(null)
        setSurfaceMode(m === 'full' ? 'full' : 'grouped')
      })
      .catch((e: unknown) => {
        if (!alive) return
        setSurfaceUnread({ error: errText(e, '') })
        logIpcError('agent.toolSurfaceGet', e)
      })
    return () => {
      alive = false
    }
  }, [])

  // 精简提示词开关读一次（读不到保持默认关并上屏说明）
  useEffect(() => {
    let alive = true
    void window.pocketai
      .getAgentCompactPrompt()
      .then((r) => {
        if (!alive) return
        if (hasIpcFailed(r) || !r.data) {
          setCompactUnread({ error: r.error })
          return
        }
        setCompactUnread(null)
        setCompactPrompt(r.data.enabled)
      })
      .catch((e: unknown) => {
        if (!alive) return
        setCompactUnread({ error: errText(e, '') })
        logIpcError('agent.compactPromptGet', e)
      })
    return () => {
      alive = false
    }
  }, [])

  // 写开关：先动、回读为准；失败退回原值并把原因常驻在这格下面
  const handleCompactPromptChange = (next: boolean): void => {
    const prev = compactPrompt
    setCompactPrompt(next)
    setCompactSaveError('')
    void window.pocketai
      .setAgentCompactPrompt(next)
      .then((r) => {
        if (hasIpcFailed(r) || !r.data) {
          setCompactPrompt(prev)
          setCompactSaveError(r.error || t('common.unknownError'))
          return
        }
        setCompactUnread(null)
        setCompactPrompt(r.data.enabled)
      })
      .catch((e: unknown) => {
        setCompactPrompt(prev)
        setCompactSaveError(errText(e, t('common.unknownError')))
        logIpcError('agent.compactPromptSet', e)
      })
  }

  // 目录模式开关读一次（读不到保持默认关并上屏说明）
  useEffect(() => {
    let alive = true
    void window.pocketai
      .getAgentToolCatalog()
      .then((r) => {
        if (!alive) return
        if (hasIpcFailed(r) || !r.data) {
          setCatalogUnread({ error: r.error })
          return
        }
        setCatalogUnread(null)
        setToolCatalog(r.data.enabled)
      })
      .catch((e: unknown) => {
        if (!alive) return
        setCatalogUnread({ error: errText(e, '') })
        logIpcError('agent.toolCatalogGet', e)
      })
    return () => {
      alive = false
    }
  }, [])

  // 写开关：先动、回读为准；失败退回原值并把原因常驻在这格下面
  const handleToolCatalogChange = (next: boolean): void => {
    const prev = toolCatalog
    setToolCatalog(next)
    setCatalogSaveError('')
    void window.pocketai
      .setAgentToolCatalog(next)
      .then((r) => {
        if (hasIpcFailed(r) || !r.data) {
          setToolCatalog(prev)
          setCatalogSaveError(r.error || t('common.unknownError'))
          return
        }
        setCatalogUnread(null)
        setToolCatalog(r.data.enabled)
      })
      .catch((e: unknown) => {
        setToolCatalog(prev)
        setCatalogSaveError(errText(e, t('common.unknownError')))
        logIpcError('agent.toolCatalogSet', e)
      })
  }

  // 写开关：先动、回读为准；失败退回原值并把原因留在那颗开关下面
  const handleSurfaceModeChange = (next: 'grouped' | 'full'): void => {
    const prev = surfaceMode
    setSurfaceMode(next)
    setSurfaceSaveError('')
    void window.pocketai
      .setAgentToolSurface(next)
      .then((m: unknown) => {
        if (hasIpcFailed(m)) {
          setSurfaceMode(prev)
          setSurfaceSaveError(m.error || t('common.unknownError'))
          return
        }
        // 写后回读成功 ⇒ 这格的值已经是库里的真值，之前那句「显示的是默认值」随后失效
        setSurfaceUnread(null)
        setSurfaceMode(m === 'full' ? 'full' : 'grouped')
      })
      .catch((e: unknown) => {
        setSurfaceMode(prev)
        setSurfaceSaveError(errText(e, t('common.unknownError')))
        logIpcError('agent.toolSurfaceSet', e)
      })
  }

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current
    const [recs, runs] = await Promise.all([
      window.pocketai.listMcpServers(),
      window.pocketai.getMcpRuntimes()
    ])
    // 这一发已被更新的 load 取代 ⇒ 整发丢弃，不许迟到回包覆盖新列表
    if (seq !== loadSeqRef.current) return
    // 目录摘要单独读：读不到（含旧桥/测试桩没有该通道）只影响卡片文案，不许拖垮清单与运行状态
    try {
      const catalog = await window.pocketai.listMcpCatalog()
      if (seq !== loadSeqRef.current) return
      if (hasIpcFailed(catalog) || !Array.isArray(catalog.entries)) {
        toast.error(hasIpcFailed(catalog) ? (catalog.error ?? t('common.unknownError')) : t('common.unknownError'))
      } else {
        setCatalogEntries(catalog.entries)
      }
    } catch {
      /* 保留内置摘要兜底 */
    }
    try {
      const oauth = await window.pocketai.listMcpOauthViews()
      if (seq !== loadSeqRef.current) return
      if (hasIpcFailed(oauth) || !Array.isArray(oauth.views)) {
        toast.error(hasIpcFailed(oauth) ? (oauth.error ?? t('common.unknownError')) : t('common.unknownError'))
      } else {
        setOauthViews(oauth.views)
      }
    } catch {
      /* 旧桥/测试桩无此通道：列表照常 */
    }
    // 两发各判各的：清单读到而运行状态没读到，清单照常列出（状态那半单独点名，见 runtimeUnread）
    if (hasIpcFailed(recs) || !Array.isArray(recs)) {
      setServersUnread({ error: hasIpcFailed(recs) ? recs.error : undefined })
    } else {
      setServersUnread(null)
      setRecords(recs)
    }
    if (hasIpcFailed(runs) || !Array.isArray(runs)) {
      setRuntimeUnread({ error: hasIpcFailed(runs) ? runs.error : undefined })
    } else {
      setRuntimeUnread(null)
      setRuntimes(runs)
    }
  }, [t, toast])

  useEffect(() => {
    // load() 开头同步递增序号，调用之后再读即为本发序号
    const pending = load()
    const seq = loadSeqRef.current
    // load 内部无 try-catch，需挂 .catch 避免未处理 rejection；reject 面两半同一句原因
    void pending.catch((e: unknown) => {
      if (seq !== loadSeqRef.current) return
      const msg = errText(e, '')
      setServersUnread({ error: msg })
      setRuntimeUnread({ error: msg })
      logIpcError('mcp.list', e)
    })
  }, [load])

  useEffect(() => {
    const off = window.pocketai.onMcpOauthStatus((v) => {
      setOauthViews((prev) => {
        if (!v) return prev
        const idx = prev.findIndex((x) => x.serverId === v.serverId)
        if (idx === -1) return [...prev, v]
        const next = [...prev]
        next[idx] = v
        return next
      })
    })
    return off
  }, [])

  const reloadCallLogs = useCallback(async () => {
    const gen = ++callLogGenRef.current
    const r = await window.pocketai.listMcpCallLogs(callLogServer || null)
    // §336：迟到响应不覆盖新请求的结果——代次不匹配说明用户已切换 server，那份数据属于旧选择
    if (gen !== callLogGenRef.current) return
    if (hasIpcFailed(r)) {
      setCallLogsUnread({ error: r.error })
    } else {
      setCallLogsUnread(null)
      setCallLogs(r.logs ?? [])
    }
  }, [callLogServer])

  useEffect(() => {
    void reloadCallLogs().catch(reportIpcError('mcp.callLogList'))
  }, [reloadCallLogs])

  const handleClearCallLogs = async () => {
    const r = await window.pocketai.clearMcpCallLogs(callLogServer || null)
    if (hasIpcFailed(r)) {
      toast.error(ipcFailText(r, t('common.unknownError')))
    } else {
      setCallLogs([])
      toast.success(t('agent.callLogCleared'))
    }
  }

  // 订阅状态变化
  useEffect(() => {
    const off = window.pocketai.onMcpStatus((evt: McpServerStatusEvent) => {
      setRuntimes((prev) => {
        const idx = prev.findIndex((r) => r.id === evt.serverId)
        const base =
          prev[idx] ?? records.find((r) => r.id === evt.serverId) ?? null
        const updated: McpServerRuntime = {
          id: evt.serverId,
          name: base?.name ?? '',
          transport: base?.transport ?? 'stdio',
          runtime: base?.runtime ?? 'binary',
          command: base?.command ?? null,
          args: base?.args ?? [],
          env: base?.env ?? {},
          url: base?.url ?? null,
          headers: base?.headers ?? {},
          createdAt: base?.createdAt ?? Date.now(),
          trustReadOnly: base?.trustReadOnly ?? false,
          autoConnect: base?.autoConnect ?? false,
          catalogId: base?.catalogId ?? null,
          pythonPackages: base?.pythonPackages ?? [],
          status: evt.status,
          tools: evt.tools ?? [],
          toolsTotal: evt.toolsTotal ?? 0,
          toolsHeldBack: evt.toolsHeldBack ?? 0,
          lastError: evt.lastError ?? null,
          pid: evt.pid
        }
        if (idx === -1) return [...prev, updated]
        const next = [...prev]
        next[idx] = updated
        return next
      })
    })
    return off
  }, [records])

  // 订阅日志（仅保留最近 200 条）
  useEffect(() => {
    const off = window.pocketai.onMcpLog((evt: McpServerLogEvent) => {
      setLogs((prev) => [...prev.slice(-199), evt])
    })
    return off
  }, [])

  // 跟踪各 server 的依赖安装状态：安装中禁用删除（后端也有守卫，UI 同步防呆）
  useEffect(() => {
    const off = window.pocketai.onPythonEnvEvent((evt) => {
      setInstallingIds((prev) => {
        const has = prev.has(evt.serverId)
        const busy = evt.stage === 'venv' || evt.stage === 'pip'
        const finished = evt.stage === 'done' || evt.stage === 'error'
        if ((busy && has) || (finished && !has) || (!busy && !finished)) return prev
        const next = new Set(prev)
        if (busy) next.add(evt.serverId)
        else next.delete(evt.serverId)
        return next
      })
    })
    return off
  }, [])

  const runtimeOf = (id: string): McpServerRuntime | undefined =>
    runtimes.find((r) => r.id === id)

  // 手动试运行：真实调用该工具（等价于 confirm 后执行），结果行内展示。
  // 安全口径：用户点「试运行」本身就是一次显式动作，普通 confirm 工具不再重复问；
  // 只有 forceConfirm（主进程 mcpToolForceConfirm 判定的破坏性/开放世界工具）才拦一道。
  // permission==='auto' 不会被标 forceConfirm，因此不会弹。
  const handleRunTool = async (serverId: string, tool: ToolSchema) => {
    if (tool.forceConfirm) {
      const ok = await askConfirm({
        title: t('agent.toolRunForceTitle'),
        message: t('agent.toolRunForceMsg', { tool: tool.name }),
        danger: true
      })
      if (!ok) return
    }
    const key = `${serverId}:${tool.name}`
    const argsJson = toolRuns[key]?.argsJson ?? ''
    setToolRuns((prev) => ({
      ...prev,
      [key]: { ...prev[key], argsJson, running: true, result: undefined, durationMs: undefined }
    }))
    const startedAt = Date.now()
    const r = await window.pocketai.callMcpServerTool(serverId, tool.name, argsJson)
    const durationMs = Date.now() - startedAt
    // §336：完成后只更新 running/result 字段，不写回 argsJson——运行期间用户可能已编辑文本框，陈旧值会覆盖用户输入
    setToolRuns((prev) => ({
      ...prev,
      [key]: {
        ...prev[key],
        argsJson: prev[key]?.argsJson ?? argsJson,
        running: false,
        result: hasIpcFailed(r) ? (r.error ?? t('common.unknownError')) : (r.content ?? ''),
        isError: hasIpcFailed(r) ? true : r.isError,
        durationMs
      }
    }))
    // 试运行本身就是一次调用：立刻刷新记录，用户不用点刷新就能看到成败与耗时
    void reloadCallLogs().catch(reportIpcError('mcp.callLogList'))
  }

  const handleCopyResult = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      toast.success(t('common.copied'))
    } catch {
      toast.error(t('common.copyFailed'))
    }
  }

  // 能力中心的「去试运行」：关掉浮层并展开这台 Server 的工具行，执行仍留在本面板
  const handleGoTrialRun = (serverId: string) => {
    setCapabilityOpen(false)
    setExpandedServers((prev) => ({ ...prev, [serverId]: true }))
  }

  // SEC-2：启动前把真正要执行的命令行摊开给用户看（导入/模板创建的记录只有在这里才落地成进程）
  const handleStart = async (id: string) => {
    const rec = records.find((r) => r.id === id) ?? runtimes.find((r) => r.id === id) ?? null
    const launch = formatMcpLaunch(rec)
    const secretKeys = mcpSecretKeyHint(rec)
    // U-01 v89：策略一起摊进确认弹窗（含默认档），与启动审计说同一件事
    const policy = mcpPolicyHint(rec)
    const message = [
      secretKeys
        ? `${t('agent.startConfirm', { cmd: launch })}\n\n${t('agent.startConfirmSecrets', { keys: secretKeys })}`
        : t('agent.startConfirm', { cmd: launch }),
      policy ? t('agent.startConfirmPolicy', { policy }) : ''
    ]
      .filter(Boolean)
      .join('\n\n')
    if (!(await askConfirm({ title: t('common.start'), message, danger: true }))) return
    const r = await window.pocketai.startMcpServer(id)
    if (!r.ok) toast.error(t('agent.startFail', { e: r.error ?? t('common.unknownError') }))
  }
  const handleStop = async (id: string) => {
    const r = await window.pocketai.stopMcpServer(id)
    // §217：同文件 handleStart/handleRestart 都判了 `!r.ok`，只有停这一条没判 ⇒ 服务没停也报不出原因
    if (hasIpcFailed(r)) toast.error(ipcFailText(r, t('common.unknownError')))
  }
  const handleRestart = async (id: string) => {
    const r = await window.pocketai.restartMcpServer(id)
    if (!r.ok) toast.error(t('agent.restartFail', { e: r.error ?? t('common.unknownError') }))
  }

  // U-02：用户看过“定义已变化”的提示后，把当前 tools/list 固化成新基线。
  // 确认动作本身再问一次，避免顺手点掉；失败时把原因交回 safeHandle 的结构化错误。
  const handleAcknowledgeToolDefinitions = async (id: string) => {
    if (
      !(await askConfirm({
        title: t('agent.toolDefChanged'),
        message: t('agent.toolDefChangedHint'),
        danger: true
      }))
    ) {
      return
    }
    const r = await window.pocketai.acknowledgeMcpToolDefinitions(id)
    if (hasIpcFailed(r)) toast.error(ipcFailText(r, t('common.unknownError')))
    else await load()
  }
  // v78：远程 OAuth 授权/重新授权；失败只给可行动提示（高级端点入口在编辑页）
  const handleOauth = async (id: string) => {
    try {
      const r = await window.pocketai.beginMcpOauth(id)
      if (hasIpcFailed(r)) {
        toast.error(ipcFailText(r, t('common.unknownError')))
        return
      }
      toast.success(t('agent.oauthBrowserOpened'))
    } catch (e) {
      toast.error(errText(e, t('common.unknownError')))
    }
  }

  const handleDelete = async (id: string) => {
    if (!(await askConfirm({ title: t('common.delete'), message: t('agent.deleteConfirm'), danger: true }))) return
    const r = await window.pocketai.deleteMcpServer(id)
    // 安装中删除等后端拒绝：提示且不刷新列表（记录仍在）
    if (!r.ok) {
      setNotice(r.error ?? t('common.unknownError'))
      return
    }
    if (r.warning) setNotice(r.warning)
    await load()
  }

  // 导出全部配置为脱敏 JSON（换机/备份；密钥项替换为 REDACTED，导入后需手填）
  const handleExport = async () => {
    try {
      const r = await window.pocketai.exportMcpServers()
      if ('canceled' in r) return
      if (!r.ok) {
        toast.error(r.error || t('common.unknownError'))
        return
      }
      toast.success(t('agent.exportMcpDone', { n: r.count, path: r.path }))
      if (r.redactedCount > 0) toast.warning(t('agent.exportMcpRedacted', { n: r.redactedCount }))
    } catch (e) {
      toast.error(errText(e))
    }
  }

  /** 只接管文件拖拽（拖动文本进输入框不拦；无 types 的旧环境按文件拖拽处理） */
  const isFileDrag = (e: React.DragEvent): boolean => {
    const types = (e.dataTransfer as DataTransfer | null)?.types
    return !types || Array.from(types).includes('Files')
  }
  const handlePanelDragEnter = (e: React.DragEvent) => {
    if (!isFileDrag(e)) return
    e.preventDefault()
    mcpbDragDepthRef.current += 1
    setMcpbDragOver(true)
  }
  const handlePanelDragOver = (e: React.DragEvent) => {
    if (!isFileDrag(e)) return
    e.preventDefault()
  }
  const handlePanelDragLeave = (e: React.DragEvent) => {
    if (!isFileDrag(e)) return
    e.preventDefault()
    mcpbDragDepthRef.current = Math.max(0, mcpbDragDepthRef.current - 1)
    if (mcpbDragDepthRef.current === 0) setMcpbDragOver(false)
  }
  const handlePanelDrop = (e: React.DragEvent) => {
    if (!isFileDrag(e)) return
    e.preventDefault()
    mcpbDragDepthRef.current = 0
    setMcpbDragOver(false)
    const files = Array.from(e.dataTransfer.files ?? [])
    if (files.length === 0) return
    const mcpb = files.find((f) => f.name.toLowerCase().endsWith('.mcpb'))
    if (!mcpb) {
      toast.error(t('agent.mcpbDropWrong'))
      return
    }
    // SEC-6：只传 OS 拖入的 File 对象（路径在 preload 用 webUtils 还原），不读路径/字节
    setMcpbDropFile(mcpb)
    setMcpbOpen(true)
  }

  return (
    <div
      className="flex gap-4 h-full relative"
      onDragEnter={handlePanelDragEnter}
      onDragOver={handlePanelDragOver}
      onDragLeave={handlePanelDragLeave}
      onDrop={handlePanelDrop}
    >
      {mcpbDragOver && (
        <div
          className="absolute inset-0 z-40 flex items-center justify-center rounded-lg border-2 border-dashed border-[var(--color-accent)] bg-[var(--color-bg-elevated)]/85 pointer-events-none text-xs text-[var(--color-accent)]"
          data-testid="mcp-mcpb-panel-drop"
        >
          {t('agent.mcpbPanelDropHint')}
        </div>
      )}
      {/* 左：列表（整列自身滚动：配置卡片增多后，卡片+列表作为一个整体滚动，
          不再单独给列表 flex-1 min-h-0——否则三张卡片自身就超过固定高度容器，
          列表被压到 0 后卡片仍溢出，画到下方区块上（重叠入侵）） */}
      <div className="w-72 shrink-0 overflow-y-auto">
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-sm font-semibold">MCP Servers</h3>
          <div className="flex gap-1">
            <button
              onClick={() => {
                setCapabilityServerId(null)
                setCapabilityOpen(true)
              }}
              className="text-xs px-2 py-1 rounded border border-[var(--color-border)] hover:bg-[var(--color-hover-overlay)]"
            >
              {t('cap.title')}
            </button>
            <button
              onClick={() => setCatalogOpen(true)}
              className="text-xs px-2 py-1 rounded border border-[var(--color-border)] hover:bg-[var(--color-hover-overlay)]"
            >
              {t('agent.catalog')}
            </button>
            <button
              onClick={() => setTemplatesOpen(true)}
              className="text-xs px-2 py-1 rounded border border-[var(--color-border)] hover:bg-[var(--color-hover-overlay)]"
            >
              {t('agent.templates')}
            </button>
            <button
              onClick={() => void handleExport()}
              className="text-xs px-2 py-1 rounded border border-[var(--color-border)] hover:bg-[var(--color-hover-overlay)]"
            >
              {t('agent.exportMcp')}
            </button>
            <button
              onClick={() => setImportOpen(true)}
              className="text-xs px-2 py-1 rounded border border-[var(--color-border)] hover:bg-[var(--color-hover-overlay)]"
            >
              {t('agent.import')}
            </button>
            <button
              onClick={() => setMcpbOpen(true)}
              className="text-xs px-2 py-1 rounded border border-[var(--color-border)] hover:bg-[var(--color-hover-overlay)]"
              data-testid="mcp-mcpb-open"
            >
              {t('agent.mcpbOpen')}
            </button>
            <button
              onClick={() => setEditing({ name: '', transport: 'stdio', runtime: 'node', command: 'node', args: [], env: {} })}
              className="text-xs px-2 py-1 rounded bg-[var(--color-text)] text-[var(--color-surface)] hover:opacity-90"
            >
              {t('agent.add')}
            </button>
          </div>
        </div>
        {/* 工具面治理：全局单键，只决定"发多少工具 schema"，与授权/审批无关 */}
        <div className="mb-2 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2 space-y-1">
          <label className="flex items-center gap-2 text-[11px] font-medium text-[var(--color-text)]">
            <input
              type="checkbox"
              data-testid="tool-surface-grouped"
              checked={surfaceMode === 'grouped'}
              onChange={(e) => {
                handleSurfaceModeChange(e.target.checked ? 'grouped' : 'full')
              }}
            />
            {t('agent.toolSurfaceGrouped')}
          </label>
          <p className="text-[10px] leading-4 text-[var(--color-text-muted)]">
            {t('agent.toolSurfaceHint')}
          </p>
          {/* §217：读失败 ⇒ 这格停在默认值（§226 第二形态）；写失败 ⇒ 开关已退回原值，原因仍常驻点名 */}
          {surfaceUnread && (
            <ShowingDefaultsNotice what={t('agent.toolSurfaceName')} msg={ipcFailText(surfaceUnread, t('common.unknownError'))} />
          )}
          {surfaceSaveError && (
            <p role="alert" className="text-[10px] leading-4 text-[var(--color-danger)]">
              {t('agent.toolSurfaceSaveFailed', { msg: surfaceSaveError })}
            </p>
          )}
          {/* U-07 第二步：精简默认提示词（默认关，只在 grouped 面生效；自定义助手模板不受影响） */}
          {compactUnread && (
            <ShowingDefaultsNotice what={t('agent.compactPromptName')} msg={ipcFailText(compactUnread, t('common.unknownError'))} />
          )}
          <label className="flex items-center gap-2 text-[11px] font-medium text-[var(--color-text)]">
            <input
              type="checkbox"
              data-testid="compact-agent-prompt"
              checked={compactPrompt}
              onChange={(e) => handleCompactPromptChange(e.target.checked)}
            />
            {t('agent.compactPromptName')}
          </label>
          <p className="text-[10px] leading-4 text-[var(--color-text-muted)]">
            {surfaceMode === 'grouped'
              ? t('agent.compactPromptHint')
              : t('agent.compactPromptFullHint')}
          </p>
          {compactSaveError && (
            <p role="alert" className="text-[10px] leading-4 text-[var(--color-danger)]">
              {t('agent.compactPromptSaveFailed', { msg: compactSaveError })}
            </p>
          )}
          {/* U-07 第三步：工具目录模式（默认关，只在 grouped 面生效；云端 full 面不变） */}
          {catalogUnread && (
            <ShowingDefaultsNotice what={t('agent.toolCatalogName')} msg={ipcFailText(catalogUnread, t('common.unknownError'))} />
          )}
          <label className="flex items-center gap-2 text-[11px] font-medium text-[var(--color-text)]">
            <input
              type="checkbox"
              data-testid="catalog-agent-prompt"
              checked={toolCatalog}
              onChange={(e) => handleToolCatalogChange(e.target.checked)}
            />
            {t('agent.toolCatalogName')}
          </label>
          <p className="text-[10px] leading-4 text-[var(--color-text-muted)]">
            {surfaceMode === 'grouped'
              ? t('agent.toolCatalogHint')
              : t('agent.toolCatalogFullHint')}
          </p>
          {catalogSaveError && (
            <p role="alert" className="text-[10px] leading-4 text-[var(--color-danger)]">
              {t('agent.toolCatalogSaveFailed', { msg: catalogSaveError })}
            </p>
          )}
        </div>
        {/* pip 下载源：全局设置，Python 依赖安装时使用 */}
        <div className="mb-2 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2 space-y-1.5">
          <label className="block text-[11px] font-medium text-[var(--color-text-muted)]">
            {t('agent.f.pipSource')}
          </label>
          <Select
            className="select-mini w-full"
            value={pip.pipCustomOpen ? 'custom' : pip.pipSource}
            onChange={(v) => void pip.choosePipSource(v as PythonPipSource)}
            options={[
              { value: 'official', label: t('agent.f.pipOfficial') },
              { value: 'tuna', label: t('agent.f.pipTuna') },
              { value: 'custom', label: t('agent.f.pipCustom') }
            ]}
          />
          {/* §274：pip 源那一读失败时，这一格停在字面量默认值「官方」⇒ 用 §226 第二形态（有东西但那不是你的设置）。
              键在 alert 盒子外面（§268），那句的 textContent 才是纯句子。 */}
          {pip.pipSourceUnread && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <ShowingDefaultsNotice what={t('agent.f.pipSource')} msg={pip.pipSourceUnread.error} />
              <button
                data-testid="mcp-pip-source-retry"
                className="btn-ghost text-[11px] py-0.5 px-2 shrink-0"
                onClick={pip.reloadPipSource}
              >
                {t('agent.retryRead')}
              </button>
            </div>
          )}
          {pip.pipCustomOpen && (
            <div className="space-y-1">
              <div className="flex gap-1">
                <input
                  className="input font-mono text-[11px] py-1"
                  value={pip.pipCustomUrl}
                  onChange={(e) => pip.setPipCustomUrl(e.target.value)}
                  placeholder={t('agent.f.pipCustomPh')}
                />
                <button className="btn-ghost text-[11px] py-0.5 px-2 shrink-0" onClick={() => void pip.saveCustomPipSource()}>
                  {t('common.save')}
                </button>
              </div>
              {pip.pipCustomError && <p className="text-[10px] text-[var(--color-danger)]">{pip.pipCustomError}</p>}
            </div>
          )}
        </div>
        {/* 站点级出网限制：全局一条，只作用于 MCP HTTP 传输（stdio 拦不到，卡里写明） */}
        <McpSitePolicyCard notify={setNotice} />
        {notice && (
          <div className="mb-2 text-[11px] text-[var(--color-warning)] bg-[var(--color-warning-bg)] px-2 py-1.5 rounded flex items-start justify-between gap-1">
            <span className="break-all">{notice}</span>
            <button className="shrink-0 opacity-70 hover:opacity-100" onClick={() => setNotice('')}>
              ✕
            </button>
          </div>
        )}
        {/* §259：运行状态那发读不到⇒卡片上的状态点与「启动／停止」按钮摆的是默认值（未启动），要先把这半句说出来 */}
        {runtimeUnread && (
          <div role="alert" className="text-xs mb-2 leading-relaxed text-[var(--color-danger)]">
            {t('agent.runtimeUnread', { msg: ipcFailText(runtimeUnread, t('common.unknownError')) })}
          </div>
        )}
        {/* 左列自身已 overflow-y-auto（见上）：卡片+列表整体滚动 */}
        <div className="space-y-1">
          {/* 清单那发读不到 ⇒ 那句占在「尚未配置」那一格的位置上（空态让位，§254 同一手法）
              §350：补同级重试——这一发的重跑以前只挂在**写流**尾部（新建／保存／导入／删除之后），
              读不到时那些键都在别的屏上；一颗键走的是同一个 `load()`，头顶那句运行状态的"读不到"也一起再读一发 */}
          {serversUnread && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <LoadFailNotice what={t('agent.mcpServersList')} msg={ipcFailText(serversUnread, t('common.unknownError'))} />
              <button
                data-testid="mcp-servers-read-retry"
                className="text-xs underline text-[var(--color-text-muted)]"
                onClick={() => void load()}
              >
                {t('agent.retryRead')}
              </button>
            </div>
          )}
          {!serversUnread && records.length === 0 && (
            <p className="text-xs text-[var(--color-text-muted)]">
              {t('agent.noServers')}
            </p>
          )}
          {records.map((r) => {
            const rt = runtimeOf(r.id)
            const status = rt?.status ?? 'stopped'
            const envInstalling = installingIds.has(r.id)
            // 从目录安装的记录：列表里先把「它能干什么」说清楚，再露命令
            const catalogEntry =
              catalogEntries.find((e) => e.id === r.catalogId) ??
              findBuiltinCatalogEntry(r.catalogId)
            const oauthView = oauthViews.find((v) => v.serverId === r.id)
            const needsOauth = r.transport === 'http' && (r.authMode ?? 'headers') === 'oauth'
            return (
              <div
                key={r.id}
                className={`px-3 py-2 rounded text-sm border ${
                  editing?.id === r.id
                    ? 'border-[var(--color-text-weak)] bg-[var(--color-surface-hover)]'
                    : 'border-[var(--color-border)] hover:bg-[var(--color-hover-overlay)]'
                }`}
              >
                <div className="flex items-center justify-between">
                  <button
                    onClick={() => setEditing({ ...r })}
                    className="font-medium truncate text-left"
                  >
                    {r.name}
                  </button>
                  <StatusDot status={status} />
                </div>
                {catalogEntry && (
                  <div className="text-[11px] text-[var(--color-text)] mt-0.5 leading-relaxed">
                    {catalogEntry.summary}
                  </div>
                )}
                {r.autoConnect && (
                  <span className="inline-block mt-0.5 text-[9px] px-1 rounded bg-[var(--color-surface-hover)] text-[var(--color-text-weak)]">
                    {t('agent.autoConnectBadge')}
                  </span>
                )}
                {needsOauth && (
                  <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                    <span
                      className={`text-[9px] px-1 rounded ${
                        oauthView?.status === 'authorized'
                          ? 'text-[var(--color-success)] bg-[var(--color-success-bg)]'
                          : oauthView?.status === 'needs_reauth' || oauthView?.status === 'error'
                            ? 'text-[var(--color-danger)] bg-[var(--color-danger-bg)]'
                            : 'text-[var(--color-text-muted)] bg-[var(--color-bg-secondary)]'
                      }`}
                    >
                      {oauthView?.status === 'authorized'
                        ? t('agent.oauthAuthorized')
                        : oauthView?.status === 'needs_reauth'
                          ? t('agent.oauthNeedsReauth')
                          : oauthView?.status === 'error'
                            ? t('agent.oauthError')
                            : t('agent.oauthNotAuthorized')}
                    </span>
                    {oauthView?.status !== 'authorized' && (
                      <MiniBtn onClick={() => void handleOauth(r.id)}>
                        {oauthView?.status === 'needs_reauth' || oauthView?.status === 'error'
                          ? t('agent.oauthReauthorize')
                          : t('agent.oauthAuthorize')}
                      </MiniBtn>
                    )}
                  </div>
                )}
                {needsOauth && oauthView?.lastError && oauthView.status !== 'authorized' && (
                  <div className="text-[10px] text-[var(--color-danger)] mt-1 leading-relaxed">
                    {oauthView.lastError}
                  </div>
                )}
                <div className="text-[11px] text-[var(--color-text-muted)] mt-0.5 truncate">
                  {r.transport === 'http' ? `🌐 ${r.url}` : `${r.command} ${(r.args || []).join(' ')}`}
                </div>
                <div className="flex gap-1 mt-2">
                  {status === 'running' ? (
                    <>
                      <MiniBtn onClick={() => void handleStop(r.id)}>{t('common.stop')}</MiniBtn>
                      <MiniBtn onClick={() => void handleRestart(r.id)}>{t('common.restart')}</MiniBtn>
                    </>
                  ) : status === 'starting' ? (
                    <MiniBtn disabled>{t('common.starting')}</MiniBtn>
                  ) : status === 'error' ? (
                    // error 状态走 restart：start 不会清理残留 client（其 stop 才会 shutdown）
                    <MiniBtn onClick={() => void handleRestart(r.id)}>
                      {t('agent.retryConnect')}
                    </MiniBtn>
                  ) : (
                    <MiniBtn
                      onClick={() => void handleStart(r.id)}
                      disabled={envInstalling}
                      title={envInstalling ? t('agent.startWhileInstalling') : undefined}
                    >
                      {t('common.start')}
                    </MiniBtn>
                  )}
                  <MiniBtn onClick={() => setEditing({ ...r })}>{t('common.edit')}</MiniBtn>
                  <MiniBtn
                    danger
                    onClick={() => void handleDelete(r.id)}
                    disabled={envInstalling}
                    title={envInstalling ? t('agent.deleteWhileInstalling') : undefined}
                  >
                    {t('common.delete')}
                  </MiniBtn>
                </div>
                {rt && rt.tools.length > 0 && (
                  <div className="mt-1">
                    <div className="flex items-center justify-between gap-2">
                      <button
                        className="text-[10px] text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                        onClick={() =>
                          setExpandedServers((prev) => ({ ...prev, [r.id]: !prev[r.id] }))
                        }
                      >
                        {expandedServers[r.id] ? '▾' : '▸'} {t('agent.nTools', { n: rt.tools.length })}
                        {rt.toolsHeldBack > 0 && (
                          <span className="ml-1 text-[var(--color-warning)]">
                            · {t('agent.mcpToolsHeldBack', { n: rt.toolsHeldBack, total: rt.toolsTotal })}
                          </span>
                        )}
                      </button>
                      {/* 工具级启停入口：复用能力中心里那套写 assistant.toolPermissions 的逐工具勾选，
                          这里不复制状态源；'*' 只覆盖内置工具，MCP 必须逐个勾选。 */}
                      <button
                        data-testid="mcp-tool-authorize-entry"
                        title={t('cap.mcp.authorizeTitle')}
                        className="text-[10px] text-[var(--color-accent)] hover:underline shrink-0"
                        onClick={() => {
                          setCapabilityServerId(r.id)
                          setCapabilityOpen(true)
                        }}
                      >
                        {t('cap.mcp.authorize')}
                      </button>
                    </div>
                    {expandedServers[r.id] && (
                      <div className="mt-1 space-y-1.5">
                        {(rt.tools.some((tool) => tool.definitionChanged) ||
                          (rt.toolsRemovedAwaitingAck ?? 0) > 0) && (
                          <div className="rounded border border-[var(--color-warning)] bg-[var(--color-warning-bg)] p-1.5 space-y-1">
                            {/* U-02 残余：只有移除、没有定义变化时说移除这件事（变化的那句已有），
                                两个入口同一颗确认键——ack 用当前清单重建基线，一并收走 */}
                            <p className="text-[10px] leading-4 text-[var(--color-text)]">
                              {rt.tools.some((tool) => tool.definitionChanged)
                                ? t('agent.toolDefChangedHint')
                                : t('agent.toolDefRemovedHint', {
                                    n: rt.toolsRemovedAwaitingAck ?? 0
                                  })}
                            </p>
                            <MiniBtn onClick={() => void handleAcknowledgeToolDefinitions(r.id)}>
                              {t('agent.toolDefAck')}
                            </MiniBtn>
                          </div>
                        )}
                        {rt.tools.map((tool) => {
                          const runKey = `${r.id}:${tool.name}`
                          const run = toolRuns[runKey]
                          const exampleArgs = buildExampleArgs(tool.parameters)
                          const hasExample = Object.keys(exampleArgs).length > 0
                          return (
                            <div
                              key={tool.name}
                              className="rounded border border-[var(--color-border)] p-1.5"
                            >
                              <div className="flex items-center gap-1">
                                <span className="font-mono text-[10px] truncate" title={tool.name}>
                                  {tool.name}
                                </span>
                                {tool.mcpAnnotations && (
                                  <span
                                    data-testid={`mcp-annotations-${tool.name}`}
                                    className="shrink-0 text-[9px] px-1 rounded border border-[var(--color-border)] text-[var(--color-text-muted)]"
                                    title={t('agent.mcpAnnotationsUntrusted')}
                                  >
                                    {t('agent.mcpAnnotations') +
                                      ': ' +
                                      describeMcpAnnotations(tool.mcpAnnotations)}
                                  </span>
                                )}
                                {tool.definitionChanged && (
                                  <span
                                    data-testid={`mcp-def-changed-${tool.name}`}
                                    className="shrink-0 text-[9px] px-1 rounded border border-[var(--color-warning)] text-[var(--color-warning)]"
                                  >
                                    {t('agent.toolDefChanged')}
                                  </span>
                                )}
                                {tool.permission === 'auto' ? (
                                  <span className="shrink-0 text-[9px] px-1 rounded bg-[var(--color-success-bg)] text-[var(--color-success)]">
                                    {t('agent.permAuto')}
                                  </span>
                                ) : (
                                  <span className="shrink-0 text-[9px] px-1 rounded bg-[var(--color-warning-bg)] text-[var(--color-warning)]">
                                    {t('agent.permConfirm')}
                                  </span>
                                )}
                              </div>
                              {tool.description && (
                                <p className="text-[10px] text-[var(--color-text-muted)] line-clamp-2 break-all">
                                  {tool.description}
                                </p>
                              )}
                              {/* U-02 验收 4：人话注解摘要之外，再给原始定义入口。
                                  只读展示 Server 自报的字段；outputSchema 运行时只存哈希，不展示原文。 */}
                              <button
                                type="button"
                                data-testid={`mcp-tool-def-toggle-${tool.name}`}
                                className="mt-0.5 text-[10px] text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                                onClick={() =>
                                  setExpandedToolDefs((prev) => {
                                    const next = new Set(prev)
                                    if (next.has(runKey)) next.delete(runKey)
                                    else next.add(runKey)
                                    return next
                                  })
                                }
                              >
                                {expandedToolDefs.has(runKey) ? '▾ ' : '▸ '}
                                {t(
                                  expandedToolDefs.has(runKey)
                                    ? 'agent.mcpToolDefHide'
                                    : 'agent.mcpToolDefShow'
                                )}
                              </button>
                              {expandedToolDefs.has(runKey) && (
                                <>
                                  <pre
                                    data-testid={`mcp-tool-def-${tool.name}`}
                                    className="mt-1 max-h-48 overflow-auto bg-[var(--color-input-bg)] rounded p-1.5 text-[10px] whitespace-pre-wrap break-all"
                                  >
                                    {JSON.stringify(
                                      {
                                        name: tool.name,
                                        ...(tool.remoteName && tool.remoteName !== tool.name
                                          ? { remoteName: tool.remoteName }
                                          : {}),
                                        description: tool.description,
                                        inputSchema: tool.parameters,
                                        ...(tool.mcpAnnotations
                                          ? { annotations: tool.mcpAnnotations }
                                          : {})
                                      },
                                      null,
                                      2
                                    )}
                                  </pre>
                                  <p className="mt-0.5 text-[9px] text-[var(--color-text-muted)]">
                                    {t('agent.mcpToolDefNote')}
                                  </p>
                                </>
                              )}
                              {(() => {
                                const argFields = buildToolArgFields(tool.parameters)
                                if (argFields.length === 0) return null
                                const parsedArgs = parseArgsObject(run?.argsJson)
                                const setArg = (key: string, value: unknown | undefined) => {
                                  setToolRuns((prev) => {
                                    const next = { ...parseArgsObject(prev[runKey]?.argsJson) }
                                    if (value === undefined) delete next[key]
                                    else next[key] = value
                                    const argsJson =
                                      Object.keys(next).length > 0 ? JSON.stringify(next, null, 2) : ''
                                    return {
                                      ...prev,
                                      [runKey]: {
                                        ...prev[runKey],
                                        argsJson,
                                        running: prev[runKey]?.running ?? false
                                      }
                                    }
                                  })
                                }
                                return (
                                  <div
                                    className="mt-1 space-y-1"
                                    data-testid={`mcp-arg-form-${tool.name}`}
                                  >
                                    {argFields.map((field) => (
                                      <SchemaArgField
                                        key={field.key}
                                        field={field}
                                        value={parsedArgs[field.key]}
                                        onCommit={(v) => setArg(field.key, v)}
                                      />
                                    ))}
                                  </div>
                                )
                              })()}
                              <textarea
                                className="input font-mono text-[10px] mt-1 min-h-[36px] py-1"
                                rows={2}
                                spellCheck={false}
                                placeholder={t('agent.toolArgsPh')}
                                value={run?.argsJson ?? ''}
                                onChange={(e) =>
                                  setToolRuns((prev) => ({
                                    ...prev,
                                    [runKey]: { ...prev[runKey], argsJson: e.target.value, running: prev[runKey]?.running ?? false }
                                  }))
                                }
                              />
                              <div className="flex items-center gap-1 mt-1">
                                <MiniBtn
                                  disabled={run?.running || status !== 'running'}
                                  title={t('agent.toolRunHint')}
                                  onClick={() => void handleRunTool(r.id, tool)}
                                >
                                  {run?.running ? t('agent.toolRunning') : t('agent.toolRun')}
                                </MiniBtn>
                                <MiniBtn
                                  disabled={run?.running || !hasExample}
                                  title={t('agent.toolArgsFillExample')}
                                  onClick={() =>
                                    setToolRuns((prev) => ({
                                      ...prev,
                                      [runKey]: {
                                        ...prev[runKey],
                                        argsJson: JSON.stringify(exampleArgs, null, 2),
                                        running: prev[runKey]?.running ?? false
                                      }
                                    }))
                                  }
                                >
                                  {t('agent.toolArgsFillExample')}
                                </MiniBtn>
                              </div>
                              {run?.result !== undefined && (
                                <>
                                  <div className="flex items-center gap-1 mt-1">
                                    <MiniBtn onClick={() => void handleCopyResult(run.result ?? '')}>
                                      {t('common.copy')}
                                    </MiniBtn>
                                    {run.durationMs !== undefined && (
                                      <span className="text-[10px] text-[var(--color-text-muted)]">
                                        {run.durationMs}ms
                                      </span>
                                    )}
                                  </div>
                                  <pre
                                    className={`mt-1 max-h-32 overflow-y-auto bg-[var(--color-input-bg)] rounded p-1.5 text-[10px] whitespace-pre-wrap break-all ${
                                      run.isError ? 'text-[var(--color-danger)]' : ''
                                    }`}
                                  >
                                    {run.result}
                                  </pre>
                                </>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}
                {rt?.lastError && (
                  <div className="mt-1 text-[10px] text-[var(--color-danger)] truncate" title={rt.lastError}>
                    {rt.lastError}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {/* 中：编辑表单 */}
      <div className="flex-1 overflow-y-auto">
        {editing ? (
          <McpForm
            key={editing.id ?? 'new'}
            initial={editing}
            onCancel={() => setEditing(null)}
            onSaved={async (rec) => {
              // 保存后保持在编辑页，便于紧接着安装 Python 依赖并看到实时状态
              setEditing(rec)
              await load()
            }}
          />
        ) : (
          <div className="flex flex-col h-full">
            {/* 调用记录：进程日志只留在内存 200 行且刷新即清，这张表回答「刚才那次调用成没成、返了什么」 */}
            <div className="mb-3">
              <div className="flex items-center gap-1.5 mb-1">
                <h4 className="text-xs font-semibold text-[var(--color-text)]">{t('agent.callLogTitle')}</h4>
                <Select
                  className="ml-auto max-w-[45%] text-[11px] px-1.5 py-0.5 rounded border border-[var(--color-border)] bg-[var(--color-input-bg)] outline-none"
                  value={callLogServer}
                  onChange={(v) => setCallLogServer(v)}
                  options={[
                    { value: '', label: t('agent.callLogAllServers') },
                    ...records.map((r) => ({ value: r.id, label: r.name }))
                  ]}
                />
                <MiniBtn onClick={() => void reloadCallLogs().catch(reportIpcError('mcp.callLogList'))}>
                  {t('agent.callLogRefresh')}
                </MiniBtn>
                <MiniBtn onClick={() => void handleClearCallLogs().catch(reportIpcError('mcp.callLogClear'))}>
                  {t('agent.clear')}
                </MiniBtn>
              </div>
              {callLogsUnread && (
                <LoadFailNotice
                  what={t('agent.callLogTitle')}
                  msg={ipcFailText(callLogsUnread, t('common.unknownError'))}
                />
              )}
              {!callLogsUnread && (
              <div className="max-h-40 overflow-y-auto bg-[var(--color-input-bg)] rounded p-2 font-mono text-[11px] leading-relaxed">
                {callLogs.length === 0 ? (
                  <p className="text-[var(--color-text-muted)]">{t('agent.callLogEmpty')}</p>
                ) : (
                  callLogs.map((l) => (
                    <div
                      key={l.id}
                      className="truncate"
                      title={[l.protocolVersion, l.argsPreview, l.resultPreview].filter(Boolean).join(' / ')}
                    >
                      <span className="text-[var(--color-text-muted)]">
                        [{new Date(l.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}]
                      </span>{' '}
                      <span className={l.ok ? '' : 'text-[var(--color-danger)]'}>{l.tool}</span>{' '}
                      {l.source === 'manual' && (
                        <>
                          <span className="text-[var(--color-text-muted)]">
                            [{t('agent.callLogSourceManual')}]
                          </span>{' '}
                        </>
                      )}
                      {/* U-08 第一步：同一次 Agent run 的多次调用共用同一 trace 短码（前 8 位）；
                          试运行与 v86 前的历史行为 null，不显示（不编造归属） */}
                      {l.traceId && (
                        <span className="text-[var(--color-text-muted)]" title={l.traceId}>
                          #{l.traceId.slice(0, 8)}{' '}
                        </span>
                      )}
                      <span className="text-[var(--color-text-muted)]">
                        {l.ok ? `${l.durationMs}ms` : (l.error ?? t('common.unknownError'))}
                      </span>
                    </div>
                  ))
                )}
              </div>
              )}
            </div>

            <div className="flex items-center justify-between mb-2">
              <h3 className="text-sm font-semibold">{t('agent.logTitle')}</h3>
              <button
                onClick={() => setLogs([])}
                className="text-[11px] text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
              >
                {t('agent.clear')}
              </button>
            </div>
            <div className="flex-1 overflow-y-auto bg-[var(--color-input-bg)] rounded p-2 font-mono text-[11px] leading-relaxed">
              {logs.length === 0 ? (
                <p className="text-[var(--color-text-muted)]">{t('agent.noLogs')}</p>
              ) : (
                logs.map((l, i) => (
                  <div key={i} className={logToneClass(logLineTone(l.stream, runtimeOf(l.serverId)?.status))}>
                    <span className="text-[var(--color-text-muted)]">
                      [{new Date(l.timestamp).toLocaleTimeString('zh-CN', { hour12: false })}] [{l.serverId.slice(0, 6)}]
                    </span>{' '}
                    {l.line}
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>

      {confirmDialog}

      {importOpen && (
        <McpImportModal
          onClose={() => setImportOpen(false)}
          onImported={async () => {
            await load()
          }}
        />
      )}
      {mcpbOpen && (
        <McpMcpbModal
          droppedFile={mcpbDropFile}
          onDropConsumed={() => setMcpbDropFile(null)}
          onClose={() => {
            setMcpbOpen(false)
            setMcpbDropFile(null)
          }}
          onInstalled={async () => {
            await load()
          }}
        />
      )}

      {templatesOpen && (
        <McpTemplatesModal
          onClose={() => setTemplatesOpen(false)}
          onCreated={async () => {
            await load()
          }}
        />
      )}

      {catalogOpen && (
        <McpCatalogModal
          onClose={() => setCatalogOpen(false)}
          onChanged={async () => {
            await load()
          }}
        />
      )}

      {capabilityOpen && (
        <CapabilityCenter
          onClose={() => {
            setCapabilityOpen(false)
            setCapabilityServerId(null)
          }}
          onTrialRun={handleGoTrialRun}
          initialServerId={capabilityServerId ?? undefined}
        />
      )}
    </div>
  )
}
