// MCP Server 新增/编辑表单（stdio: binary/node/python + http），含 Python 依赖安装向导
import React, { useCallback, useEffect, useState } from 'react'
import type {
  McpServerRecord,
  McpRuntime,
  McpInterpreterRef,
  PythonRuntime,
  NodeRuntime
} from '../../../../../shared/types'
import { useI18n } from '../../../i18n'
import { errText } from '../../../utils/error'
import { logIpcError, hasIpcFailed, ipcFailText } from '../../../utils/ipc'
import { usePythonEnv } from './usePythonEnv'
import { McpOauthSection } from './McpOauthSection'
import { LoadFailNotice } from '../../../components/LoadFailNotice'
import type { McpAuthMode } from '../../../../../shared/types'

const ARGS_PLACEHOLDER = '["-y","@modelcontextprotocol/server-filesystem","/tmp"]'
const ENV_PLACEHOLDER = '{"API_KEY":"xxx"}'
const HEADERS_PLACEHOLDER = '{"Authorization":"Bearer xxx"}'

interface Props {
  initial: Partial<McpServerRecord>
  onCancel: () => void
  onSaved: (rec: McpServerRecord) => void
}

export const McpForm: React.FC<Props> = ({ initial, onCancel, onSaved }) => {
  const { t } = useI18n()
  const [name, setName] = useState(initial.name ?? '')
  const [transport, setTransport] = useState<'stdio' | 'http'>(initial.transport ?? 'stdio')
  const [runtime, setRuntime] = useState<McpRuntime>(initial.runtime ?? 'binary')
  const [command, setCommand] = useState(initial.command ?? 'node')
  // v91 便携 MCP：解释器引用方式。'portable' 绑定便携运行时逻辑身份（随盘走，随当前平台解析）；
  // command 为哨兵值 'portable'，仅作下拉回显，主进程按 interpreterRef 解析，不读它
  const [interpreterRef, setInterpreterRef] = useState<McpInterpreterRef>(
    initial.interpreterRef === 'portable' ? 'portable' : 'custom'
  )
  const PORTABLE_COMMAND = 'portable'
  // 迁移记录可能仍带着 custom 时代的旧绝对路径 command；便携绑定只认 interpreterRef，
  // 下拉回显也必须由它派生，否则 select 找不到 option 会显示空白或看起来选了别的解释器。
  const selectedCommand = interpreterRef === 'portable' ? PORTABLE_COMMAND : command
  const [argsText, setArgsText] = useState(JSON.stringify(initial.args ?? [], null, 2))
  const [envText, setEnvText] = useState(JSON.stringify(initial.env ?? {}, null, 2))
  const [url, setUrl] = useState(initial.url ?? '')
  // v78：远程鉴权方式；stdio 恒为 none
  const [authMode, setAuthMode] = useState<McpAuthMode>(
    (initial.transport ?? 'stdio') === 'http' ? initial.authMode ?? 'headers' : 'none'
  )
  const [headersText, setHeadersText] = useState(JSON.stringify(initial.headers ?? {}, null, 2))
  // SEC-5：MCP 工具默认每次调用都要人工确认；勾选「信任只读命名工具」后，
  // get/list/read 等只读前缀才免确认（名字由 Server 自报，默认不信任）
  const [trustReadOnly, setTrustReadOnly] = useState(initial.trustReadOnly ?? false)
  // v77：应用启动时自动恢复连接（默认关闭；显式停止会取消）
  const [autoConnect, setAutoConnect] = useState(initial.autoConnect ?? false)
  // U-01 v89：每 server 文件/网络策略（默认空 + deny；OS 强制未落地，见 policyNotEnforced 文案）
  const [allowedDirsText, setAllowedDirsText] = useState((initial.allowedDirs ?? []).join('\n'))
  const [allowedHostsText, setAllowedHostsText] = useState((initial.allowedHosts ?? []).join('\n'))
  const [networkMode, setNetworkMode] = useState<'deny' | 'allow'>(initial.networkMode ?? 'deny')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  // env/headers 由主进程以掩码视图下发（••••+末 4 位）；点「显示密钥」才取回明文
  const [secretsRevealed, setSecretsRevealed] = useState(false)
  const savedSecretCount =
    Object.keys(initial.env ?? {}).length + Object.keys(initial.headers ?? {}).length

  // SEC-16-11：先取一次性令牌再 reveal（令牌消费一次即失效，防重放）；
  // 主防线是主进程的审计留痕 + 冷却，这里只是把「一次点击 = 一次兑换」的语义带上。
  const handleRevealSecrets = async () => {
    if (!initial.id) {
      setError(t('agent.saveFirstThenReveal'))
      return
    }
    try {
      const tok = await window.pocketai.requestMcpRevealToken()
      if (!tok.ok || !tok.token) {
        setError(tok.error || t('common.unknownError'))
        return
      }
      const r = await window.pocketai.revealMcpSecrets(initial.id, tok.token)
      if (!r.ok) {
        setError(r.error || t('common.unknownError'))
        return
      }
      setEnvText(JSON.stringify(r.env ?? {}, null, 2))
      setHeadersText(JSON.stringify(r.headers ?? {}, null, 2))
      setSecretsRevealed(true)
    } catch (e) {
      setError(errText(e))
    }
  }

  // SEC-16-11：明文揭示 30s 后自动清除（沿用 clipboard-guard 的 TTL 思路）——
  // env/headers 明文在表单里逗留越久，被旁观者/截图/后续误操作带走的面越大
  useEffect(() => {
    if (!secretsRevealed) return
    const timer = setTimeout(() => {
      setEnvText(JSON.stringify(initial.env ?? {}, null, 2))
      setHeadersText(JSON.stringify(initial.headers ?? {}, null, 2))
      setSecretsRevealed(false)
    }, 30_000)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 回掩码以「打开表单时那份」为准，跟踪 initial 会让用户未保存的编辑被静默覆盖
  }, [secretsRevealed])

  // Python 运行时列表（仅 runtime=python 时使用）
  const [pyRuntimes, setPyRuntimes] = useState<PythonRuntime[]>([])
  const [pyLoading, setPyLoading] = useState(false)
  // §333：Python 列表那一读失败时，空下拉不许装作「没有环境」⇒ 单独点名
  const [pyRuntimesUnread, setPyRuntimesUnread] = useState<{ error?: string } | null>(null)
  const [pyDownloading, setPyDownloading] = useState(false)
  // v91 P2：便携 Python 自动配置全局开关（默认关；打开=启动前自动下载/装依赖）
  const [autoProvision, setAutoProvision] = useState(false)

  const loadAutoProvision = useCallback(async () => {
    try {
      const on = await window.pocketai.getPythonAutoProvision()
      if (hasIpcFailed(on)) {
        setError(ipcFailText(on, t('common.unknownError')))
        return
      }
      setAutoProvision(on === true)
    } catch (e) {
      logIpcError('mcp.getPythonAutoProvision', e)
      setError(errText(e))
    }
  }, [t])

  useEffect(() => {
    if (runtime === 'python') void loadAutoProvision()
  }, [runtime, loadAutoProvision])

  const handleToggleAutoProvision = async () => {
    const next = !autoProvision
    try {
      const r = await window.pocketai.setPythonAutoProvision(next)
      if (hasIpcFailed(r)) {
        setError(r.error)
        return
      }
      setAutoProvision(next)
    } catch (e) {
      setError(errText(e))
    }
  }

  // Python 依赖（venv 安装向导）
  const [packagesText, setPackagesText] = useState((initial.pythonPackages ?? []).join('\n'))
  const pyEnv = usePythonEnv(initial.id, initial.runtime ?? 'binary')

  /** 当前输入框里的依赖行（去空行，不去注释——交给后端统一校验） */
  const packageLines = packagesText
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
  /** 已保存到 DB 的依赖行 */
  const savedPackageLines = initial.pythonPackages ?? []
  const packagesDirty =
    packageLines.join('\n') !== savedPackageLines.join('\n')

  const handleInstall = async () => {
    setError('')
    const errMsg = await pyEnv.install(packageLines, packagesDirty)
    if (errMsg) setError(errMsg)
  }

  const loadPyRuntimes = useCallback(async () => {
    setPyLoading(true)
    try {
      const rts = await window.pocketai.listPythonRuntimes()
      // §223：失败对象写进 pyRuntimes ⇒ 下拉里那些 `r.path`／`r.version` 全是 undefined，
      // 用户看到的是"一个空名字的可选项"而不是"读不到"。与下面 catch 同口径：留痕＋退回空清单
      if (hasIpcFailed(rts)) {
        setPyRuntimesUnread({ error: rts.error })
        setPyRuntimes([])
        return
      }
      setPyRuntimesUnread(null)
      setPyRuntimes(rts)
    } catch (e) {
      logIpcError('mcp.listPythonRuntimes', e)
      setPyRuntimesUnread({ error: errText(e) })
      setPyRuntimes([])
    } finally {
      setPyLoading(false)
    }
  }, [])

  useEffect(() => {
    if (runtime === 'python') void loadPyRuntimes()
  }, [runtime, loadPyRuntimes])

  // Node 运行时（U-06 批次②）：列表/下载便携版 + 内置解析开关（全局 app_config，立即生效不落 server 记录）
  const [nodeRuntimes, setNodeRuntimes] = useState<NodeRuntime[]>([])
  const [nodeLoading, setNodeLoading] = useState(false)
  const [nodeUnread, setNodeUnread] = useState<{ error?: string } | null>(null)
  const [nodeDownloading, setNodeDownloading] = useState(false)
  const [builtinNode, setBuiltinNode] = useState(false)

  const loadNodeRuntimes = useCallback(async () => {
    setNodeLoading(true)
    try {
      const rts = await window.pocketai.listNodeRuntimes()
      if (hasIpcFailed(rts)) {
        setNodeUnread({ error: rts.error })
        setNodeRuntimes([])
        return
      }
      setNodeUnread(null)
      setNodeRuntimes(rts)
    } catch (e) {
      logIpcError('mcp.listNodeRuntimes', e)
      setNodeUnread({ error: errText(e) })
      setNodeRuntimes([])
    } finally {
      setNodeLoading(false)
    }
  }, [])

  const loadBuiltinNodeSwitch = useCallback(async () => {
    try {
      const on = await window.pocketai.getBuiltinNodeSwitch()
      // 闸门 §250 口径：读失败不许静默降级成「保持默认关」，显式报给用户
      if (hasIpcFailed(on)) {
        setError(ipcFailText(on, t('common.unknownError')))
        return
      }
      setBuiltinNode(on === true)
    } catch (e) {
      logIpcError('mcp.getBuiltinNodeSwitch', e)
      setError(errText(e))
    }
  }, [])

  useEffect(() => {
    if (runtime === 'node') {
      void loadNodeRuntimes()
      void loadBuiltinNodeSwitch()
    }
  }, [runtime, loadNodeRuntimes, loadBuiltinNodeSwitch])

  const handleToggleBuiltinNode = async () => {
    const next = !builtinNode
    try {
      const r = await window.pocketai.setBuiltinNodeSwitch(next)
      if (hasIpcFailed(r)) {
        setError(r.error)
        return
      }
      setBuiltinNode(next)
    } catch (e) {
      setError(errText(e))
    }
  }

  const handleSave = async () => {
    if (!name.trim()) {
      setError(t('agent.nameRequired'))
      return
    }
    let args: string[] = []
    let env: Record<string, string> = {}
    try {
      const parsed = JSON.parse(argsText)
      if (Array.isArray(parsed)) args = parsed.map(String)
      else throw new Error(t('agent.argsArray'))
    } catch (e) {
      setError(t('agent.argsFail', { e: errText(e) }))
      return
    }
    try {
      const parsed = JSON.parse(envText)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        env = Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]))
      } else throw new Error(t('agent.envObject'))
    } catch (e) {
      setError(t('agent.envFail', { e: errText(e) }))
      return
    }
    // headers 仅 http 有意义（repo 对 stdio 恒归一化为 {}），仍统一走 JSON 对象解析
    let headers: Record<string, string> = {}
    try {
      const parsed = JSON.parse(headersText)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        headers = Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]))
      } else throw new Error(t('agent.headersObject'))
    } catch (e) {
      setError(t('agent.headersFail', { e: errText(e) }))
      return
    }

    setSaving(true)
    try {
      const linesOf = (s: string): string[] => s.split('\n').map((x) => x.trim()).filter(Boolean)
      const saved = await window.pocketai.saveMcpServer({
        ...(initial.id ? { id: initial.id } : {}),
        name: name.trim(),
        transport,
        runtime: transport === 'stdio' ? runtime : 'binary',
        command:
          transport === 'stdio' && runtime === 'python' && interpreterRef === 'portable'
            ? PORTABLE_COMMAND
            : transport === 'stdio' ? command.trim() : null,
        args: transport === 'stdio' ? args : [],
        env: transport === 'stdio' ? env : {},
        url: transport === 'http' ? url.trim() || null : null,
        headers: transport === 'http' ? headers : {},
        // 仅 stdio+python 保留依赖列表；repo 层也会兜底归一化
        pythonPackages:
          transport === 'stdio' && runtime === 'python' ? packageLines : [],
        // v91 便携 MCP：解释器引用方式（repo 层对非 stdio/python 兜底归一化为 custom）
        interpreterRef: transport === 'stdio' && runtime === 'python' ? interpreterRef : 'custom',
        trustReadOnly,
        autoConnect,
        authMode,
        // U-01 v89：allowedDirs 仅 stdio 保留（repo 对 http 恒归一化为 []）
        allowedDirs: transport === 'stdio' ? linesOf(allowedDirsText) : [],
        allowedHosts: linesOf(allowedHostsText),
        networkMode
      })
      // 主进程闸门（如未设主密码时拒绝新密钥）以 { ok:false, error } 返回，
      // 不是异常：必须就地展示并保持表单打开，否则用户会以为已保存
      if ('ok' in saved) {
        setError(saved.error)
        return
      }
      onSaved(saved)
      // 已存在的 server 保存后表单不会重挂（key 不变），依赖列表变化时必须主动重查，
      // 否则状态行仍显示旧的 ready，用户看不到 stale 提示
      if (saved.id && saved.runtime === 'python') {
        const errMsg = await pyEnv.refresh()
        if (errMsg) setError(errMsg)
      }
    } catch (e) {
      setError(errText(e))
    } finally {
      setSaving(false)
    }
  }

  const { envState, envEvents, installing, envLogRef } = pyEnv

  // U-01 v89：策略编辑块。stdio 显示目录+域名+出网档位；http 只显示域名白名单。
  // 「尚未由 OS 强制」这句必须跟着策略走——不能让白名单的存在被误读成已有隔离。
  const policyBlock = (showDirs: boolean) => (
    <div
      data-testid="mcp-policy"
      className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-3 space-y-2"
    >
      <p className="text-xs font-medium">{t('agent.f.policyTitle')}</p>
      {showDirs && (
        <div>
          <label className="block text-xs text-[var(--color-text-muted)] mb-1">{t('agent.f.allowedDirs')}</label>
          <textarea
            className="input font-mono text-xs min-h-[48px]"
            value={allowedDirsText}
            onChange={(e) => setAllowedDirsText(e.target.value)}
            placeholder={t('agent.f.allowedDirsPh')}
            spellCheck={false}
          />
          <p className="text-[11px] text-[var(--color-text-muted)] mt-1">{t('agent.f.allowedDirsHint')}</p>
        </div>
      )}
      <div>
        <label className="block text-xs text-[var(--color-text-muted)] mb-1">{t('agent.f.allowedHosts')}</label>
        <textarea
          className="input font-mono text-xs min-h-[48px]"
          value={allowedHostsText}
          onChange={(e) => setAllowedHostsText(e.target.value)}
          placeholder={t('agent.f.allowedHostsPh')}
          spellCheck={false}
        />
        <p className="text-[11px] text-[var(--color-text-muted)] mt-1">{t('agent.f.allowedHostsHint')}</p>
      </div>
      {showDirs && (
        <div>
          <label className="block text-xs text-[var(--color-text-muted)] mb-1">{t('agent.f.networkMode')}</label>
          <select
            className="select-mini w-full"
            value={networkMode}
            onChange={(e) => setNetworkMode(e.target.value as 'deny' | 'allow')}
          >
            <option value="deny">{t('agent.f.networkDeny')}</option>
            <option value="allow">{t('agent.f.networkAllow')}</option>
          </select>
        </div>
      )}
      <p className="text-[11px] text-[var(--color-warning)] leading-relaxed" data-testid="mcp-policy-not-enforced">
        {t('agent.f.policyNotEnforced')}
      </p>
    </div>
  )

  // 密钥为掩码视图时的提示与揭示入口（stdio 的 env 与 http 的 headers 共用）
  const revealRow =
    initial.id && savedSecretCount > 0 && !secretsRevealed ? (
      <div className="flex items-center gap-2 mt-1">
        <button onClick={handleRevealSecrets} className="chip chip-accent">
          {t('agent.revealSecrets')}
        </button>
        <span className="text-[11px] text-[var(--color-text-muted)]">{t('agent.secretsMasked')}</span>
      </div>
    ) : null

  return (
    <div className="space-y-3 max-w-xl">
      <div>
        <label className="block text-xs text-[var(--color-text-muted)] mb-1">{t('agent.f.name')}</label>
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div>
        <label className="block text-xs text-[var(--color-text-muted)] mb-1">{t('agent.f.transport')}</label>
        <select
          className="select-mini w-full"
          value={transport}
          onChange={(e) => {
            const next = e.target.value as 'stdio' | 'http'
            setTransport(next)
            setAuthMode((prev) => (next === 'stdio' ? 'none' : prev === 'none' ? 'headers' : prev))
          }}
        >
          <option value="stdio">{t('agent.f.stdio')}</option>
          <option value="http">{t('agent.f.http')}</option>
        </select>
      </div>
      {transport === 'stdio' ? (
        <>
          <div>
            <label className="block text-xs text-[var(--color-text-muted)] mb-1">{t('agent.f.runtime')}</label>
            <select
              className="select-mini w-full"
              value={runtime}
              onChange={(e) => {
                const r = e.target.value as McpRuntime
                setRuntime(r)
                // 切换运行时给一个合理的默认 command
                if (r === 'node') setCommand('node')
                else if (r === 'binary' && !command) setCommand('')
                else if (r === 'python') {
                  // v91：python 默认绑定便携运行时（随盘走）；编辑 custom 记录时保留原选择
                  if (initial.interpreterRef !== 'custom') {
                    setInterpreterRef('portable')
                    setCommand(PORTABLE_COMMAND)
                  }
                }
              }}
            >
              <option value="binary">{t('agent.f.runtimeBinary')}</option>
              <option value="node">{t('agent.f.runtimeNode')}</option>
              <option value="python">{t('agent.f.runtimePython')}</option>
            </select>
          </div>

          {runtime === 'python' && (
            <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium">{t('agent.f.pythonRuntimes')}</span>
                <div className="flex gap-1">
                  <button className="btn-ghost text-[11px] py-0.5 px-2" onClick={() => void loadPyRuntimes()} disabled={pyLoading}>
                    {pyLoading ? t('common.loading') : t('agent.f.pythonDetect')}
                  </button>
                  <button
                    className="btn-ghost text-[11px] py-0.5 px-2"
                    onClick={async () => {
                      setPyDownloading(true)
                      try {
                        const rt = await window.pocketai.downloadPortablePython()
                        // 失败不判就会往运行时下拉里插一条 {name/path 全 undefined} 的假选项，
                        // 并把 command 写成 undefined（§215）
                        if (hasIpcFailed(rt)) {
                          setError(ipcFailText(rt, t('common.unknownError')))
                          return
                        }
                        // §215：先判失败，再写成功态——失败对象不许混进运行时下拉
                        setPyRuntimes((prev) => [rt, ...prev])
                        // v91：下载完成即绑定便携运行时逻辑身份（interpreterRef='portable'），
                        // 不再写死 rt.path——那正是「换盘符/换机即失效」的旧病根
                        setInterpreterRef('portable')
                        setCommand(PORTABLE_COMMAND)
                      } catch (e) {
                        setError(t('agent.f.pythonDownloadFail', { e: errText(e) }))
                      } finally {
                        setPyDownloading(false)
                      }
                    }}
                    disabled={pyDownloading}
                  >
                    {pyDownloading ? t('agent.f.pythonDownloading') : t('agent.f.pythonDownload')}
                  </button>
                </div>
              </div>
              {pyRuntimesUnread && (
                <LoadFailNotice
                  what={t('agent.f.pythonRuntimes')}
                  msg={ipcFailText(pyRuntimesUnread, t('common.unknownError'))}
                />
              )}
              {!pyRuntimesUnread && (
                <select
                  className="select-mini w-full"
                  data-testid="mcp-python-interpreter"
                  value={selectedCommand}
                  onChange={(e) => {
                    if (e.target.value === PORTABLE_COMMAND) {
                      setInterpreterRef('portable')
                      setCommand(PORTABLE_COMMAND)
                    } else {
                      setInterpreterRef('custom')
                      setCommand(e.target.value)
                    }
                  }}
                >
                  {/* v91：固定首项 = 便携运行时逻辑身份（推荐·随盘走）；具体路径由主进程按当前平台解析 */}
                  <option value="portable">{t('agent.f.pythonPortable')}</option>
                  <option value="">{t('agent.f.pythonSelect')}</option>
                  {/* 便携版已由上面的固定首项代表，列表只列系统解释器，避免同一环境出现两个选项 */}
                  {pyRuntimes
                    .filter((r) => r.source !== 'portable')
                    .map((r) => (
                      <option key={r.path} value={r.path}>
                        {r.name} — {r.path}
                      </option>
                    ))}
                </select>
              )}
              {!pyRuntimesUnread && interpreterRef === 'portable' && (
                <>
                  <p className="text-[11px] text-[var(--color-text-muted)] mt-1">
                    {t('agent.f.pythonPortableHint')}
                  </p>
                  <label className="flex items-start gap-2 text-[11px] cursor-pointer" data-testid="mcp-python-auto-provision">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={autoProvision}
                      onChange={() => void handleToggleAutoProvision()}
                    />
                    <span>
                      {t('agent.f.pythonAutoProvision')}
                      <span className="block text-[var(--color-text-muted)]">
                        {t('agent.f.pythonAutoProvisionHint')}
                      </span>
                    </span>
                  </label>
                </>
              )}
            </div>
          )}

          {runtime === 'python' && (
            <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-3 space-y-2">
              <div>
                <label className="block text-xs font-medium mb-1">{t('agent.f.pythonPackages')}</label>
                <textarea
                  className="input font-mono text-xs min-h-[64px]"
                  value={packagesText}
                  onChange={(e) => setPackagesText(e.target.value)}
                  placeholder={t('agent.f.pythonPackagesPh')}
                  spellCheck={false}
                />
                <p className="text-[11px] text-[var(--color-text-muted)] mt-1">{t('agent.f.pythonPackagesHint')}</p>
              </div>

              {/* 环境状态行 */}
              <div className="flex items-center gap-2 text-[11px] flex-wrap">
                <span className="text-[var(--color-text-muted)]">{t('agent.f.pythonEnvStatus')}</span>
                {(() => {
                  const st = envState?.status
                  const map = {
                    none: { text: t('agent.f.pythonEnvNone'), cls: 'text-[var(--color-text-muted)]' },
                    installing: { text: t('agent.f.pythonEnvInstalling'), cls: 'text-[var(--color-warning)]' },
                    ready: {
                      text: t('agent.f.pythonEnvReady', {
                        version: envState?.pythonVersion || '?',
                        n: envState?.installedPackages.length ?? 0
                      }),
                      cls: 'text-[var(--color-success)]'
                    },
                    stale: {
                      text:
                        interpreterRef === 'portable'
                          ? t('agent.f.pythonEnvStalePortable')
                          : t('agent.f.pythonEnvStale'),
                      cls: 'text-[var(--color-danger)]'
                    }
                  } as const
                  const cur = (st ?? 'none') as keyof typeof map
                  return <span className={`font-medium ${map[cur].cls}`}>● {map[cur].text}</span>
                })()}
              </div>

              {packagesDirty && initial.id && (
                <p className="text-[11px] text-[var(--color-warning)]">{t('agent.f.pythonInstallSaveFirst')}</p>
              )}

              <div>
                <button
                  className="btn-ghost text-[11px] py-1 px-2"
                  onClick={() => void handleInstall()}
                  disabled={
                    installing ||
                    envState?.status === 'installing' ||
                    !initial.id ||
                    packageLines.length === 0 ||
                    packagesDirty
                  }
                  title={!initial.id ? t('agent.f.pythonInstallNeedSave') : undefined}
                >
                  {installing
                    ? t('agent.f.pythonInstalling')
                    : envState?.status === 'ready' || envState?.status === 'stale'
                      ? t('agent.f.pythonReinstall')
                      : t('agent.f.pythonInstall')}
                </button>
                {!initial.id && (
                  <span className="ml-2 text-[11px] text-[var(--color-text-muted)]">
                    {t('agent.f.pythonInstallNeedSave')}
                  </span>
                )}
              </div>

              {envEvents.length > 0 && (
                <div>
                  <div className="text-[11px] text-[var(--color-text-muted)] mb-1">
                    {t('agent.f.pythonEnvLogTitle')}
                  </div>
                  <div
                    ref={envLogRef}
                    className="max-h-40 overflow-y-auto bg-[var(--color-input-bg)] rounded p-2 font-mono text-[10px] leading-relaxed space-y-0.5"
                  >
                    {envEvents.map((ev, i) => {
                      const stageText =
                        ev.stage === 'venv'
                          ? t('agent.f.pythonStageVenv')
                          : ev.stage === 'pip'
                            ? t('agent.f.pythonStagePip')
                            : ev.stage === 'done'
                              ? t('agent.f.pythonStageDone')
                              : t('agent.f.pythonStageError')
                      const line = ev.line ?? ev.message ?? ''
                      return (
                        <div
                          key={i}
                          className={
                            ev.stage === 'error'
                              ? 'text-[var(--color-danger)]'
                              : ev.stage === 'done'
                                ? 'text-[var(--color-success)]'
                                : ''
                          }
                        >
                          <span className="text-[var(--color-text-muted)]">[{stageText}]</span>{' '}
                          {line}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {runtime === 'node' && (
            <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium">{t('agent.f.nodeRuntimes')}</span>
                <div className="flex gap-1">
                  <button className="btn-ghost text-[11px] py-0.5 px-2" onClick={() => void loadNodeRuntimes()} disabled={nodeLoading}>
                    {nodeLoading ? t('common.loading') : t('agent.f.nodeDetect')}
                  </button>
                  <button
                    className="btn-ghost text-[11px] py-0.5 px-2"
                    onClick={async () => {
                      setNodeDownloading(true)
                      try {
                        const rt = await window.pocketai.downloadPortableNode()
                        // 失败对象照 §215 同款处理：不判就会往下拉里插一条全 undefined 的假选项
                        if (hasIpcFailed(rt)) {
                          setError(ipcFailText(rt, t('common.unknownError')))
                          return
                        }
                        setNodeRuntimes((prev) => [rt, ...prev])
                        setCommand(rt.path)
                      } catch (e) {
                        setError(t('agent.f.nodeDownloadFail', { e: errText(e) }))
                      } finally {
                        setNodeDownloading(false)
                      }
                    }}
                    disabled={nodeDownloading}
                  >
                    {nodeDownloading ? t('agent.f.nodeDownloading') : t('agent.f.nodeDownload')}
                  </button>
                </div>
              </div>
              {nodeUnread && (
                <LoadFailNotice
                  what={t('agent.f.nodeRuntimes')}
                  msg={ipcFailText(nodeUnread, t('common.unknownError'))}
                />
              )}
              {!nodeUnread && nodeRuntimes.length === 0 ? (
                <p className="text-[11px] text-[var(--color-text-muted)]">{t('agent.f.nodeEmpty')}</p>
              ) : null}
              {!nodeUnread && nodeRuntimes.length > 0 && (
                <select
                  className="select-mini w-full"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                >
                  <option value="">{t('agent.f.nodeSelect')}</option>
                  {nodeRuntimes.map((r) => (
                    <option key={r.path} value={r.path}>
                      {r.name} — {r.path}
                    </option>
                  ))}
                </select>
              )}
              <label className="flex items-start gap-2 text-[11px] cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={builtinNode}
                  onChange={() => void handleToggleBuiltinNode()}
                />
                <span>
                  {t('agent.f.builtinNodeToggle')}
                  <span className="block text-[var(--color-text-muted)]">{t('agent.f.builtinNodeHint')}</span>
                </span>
              </label>
            </div>
          )}

          <div>
            <label className="block text-xs text-[var(--color-text-muted)] mb-1">{t('agent.f.command')}</label>
            <input className="input font-mono text-xs" value={command} onChange={(e) => setCommand(e.target.value)} placeholder={t('agent.f.commandPh')} />
            {runtime === 'python' && (
              <p className="text-[11px] text-[var(--color-text-muted)] mt-1">{t('agent.f.pythonCommandHint')}</p>
            )}
          </div>
          <div>
            <label className="block text-xs text-[var(--color-text-muted)] mb-1">{t('agent.f.args')}</label>
            <textarea
              className="input font-mono text-xs min-h-[80px]"
              value={argsText}
              onChange={(e) => setArgsText(e.target.value)}
              placeholder={ARGS_PLACEHOLDER}
            />
          </div>
          <div>
            <label className="block text-xs text-[var(--color-text-muted)] mb-1">{t('agent.f.env')}</label>
            <textarea
              className="input font-mono text-xs min-h-[80px]"
              value={envText}
              onChange={(e) => setEnvText(e.target.value)}
              placeholder={ENV_PLACEHOLDER}
            />
            {revealRow}
          </div>
          {/* U-01 第一步：把真实沙箱边界透明化——cwd/env/命令确认是软边界，没有 OS 级隔离 */}
          <div
            data-testid="mcp-sandbox-notice"
            className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-3"
          >
            <p className="text-xs font-medium mb-1">{t('agent.f.sandboxTitle')}</p>
            <p className="text-[11px] text-[var(--color-text-muted)] leading-relaxed">
              {t('agent.f.sandboxHint')}
            </p>
          </div>
          {policyBlock(true)}
        </>
      ) : (
        <>
          <div>
            <label className="block text-xs text-[var(--color-text-muted)] mb-1">URL</label>
            <input className="input font-mono text-xs" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/mcp" />
            <p className="text-[11px] text-[var(--color-warning)] mt-1">{t('agent.f.httpWarn')}</p>
          </div>
          <div>
            <label className="block text-xs text-[var(--color-text-muted)] mb-1">{t('agent.f.authMode')}</label>
            <select
              className="select-mini w-full"
              value={authMode}
              onChange={(e) => setAuthMode(e.target.value as McpAuthMode)}
            >
              <option value="headers">{t('agent.f.authHeaders')}</option>
              <option value="oauth">{t('agent.f.authOauth')}</option>
              <option value="none">{t('agent.f.authNone')}</option>
            </select>
            <p className="text-[11px] text-[var(--color-text-muted)] mt-1">
              {authMode === 'oauth'
                ? t('agent.f.authOauthHint')
                : authMode === 'none'
                  ? t('agent.f.authNoneHint')
                  : t('agent.f.authHeadersHint')}
            </p>
          </div>
          {authMode === 'oauth' && <McpOauthSection serverId={initial.id} />}
          {policyBlock(false)}
          {authMode !== 'none' && (
            <div>
              <label className="block text-xs text-[var(--color-text-muted)] mb-1">
                {authMode === 'oauth' ? t('agent.f.extraHeaders') : t('agent.f.headers')}
              </label>
              <textarea
                className="input font-mono text-xs min-h-[64px]"
                value={headersText}
                onChange={(e) => setHeadersText(e.target.value)}
                placeholder={HEADERS_PLACEHOLDER}
                spellCheck={false}
              />
              {authMode === 'oauth' && (
                <p className="text-[11px] text-[var(--color-text-muted)] mt-1">
                  {t('agent.f.oauthHeadersIgnored')}
                </p>
              )}
              {revealRow}
            </div>
          )}
        </>
      )}
      <div className="space-y-2">
        <label className="flex items-start gap-2 text-xs">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={trustReadOnly}
            onChange={(e) => setTrustReadOnly(e.target.checked)}
          />
          <span>
            {t('agent.f.trustReadOnly')}
            <span className="block text-[11px] text-[var(--color-text-muted)]">{t('agent.f.trustReadOnlyHint')}</span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-xs">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={autoConnect}
            onChange={(e) => setAutoConnect(e.target.checked)}
          />
          <span>
            {t('agent.autoConnect')}
            <span className="block text-[11px] text-[var(--color-text-muted)]">{t('agent.autoConnectHint')}</span>
          </span>
        </label>
      </div>
      {error && <div className="text-xs text-[var(--color-danger)] bg-[var(--color-danger-bg)] px-3 py-2 rounded">{error}</div>}
      <div className="flex gap-2 pt-1">
        <button className="btn-primary" onClick={() => void handleSave()} disabled={saving}>
          {saving ? t('common.saving') : t('common.save')}
        </button>
        <button className="btn-ghost" onClick={onCancel}>{t('common.cancel')}</button>
      </div>
    </div>
  )
}
