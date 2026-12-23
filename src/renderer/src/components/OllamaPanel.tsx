// Ollama 便携运行时管理面板：一键安装 → 启动 → 拉取推荐模型 → 自动注册 provider
// 两种密度：向导页 compact（精简引导）/ 设置页 full（含路径与完整操作）
import React, { useCallback, useEffect, useRef, useState } from 'react'
import type {
  OllamaRuntimeStatus,
  OllamaInstallEvent,
  ModelRecommendation,
  SystemOneResponse
} from '../../../shared/types'
import { modelRecKey } from '../../../shared/model-rec-codes'
import { OLLAMA_PROBE_TIMEOUT_MS } from '../../../shared/ollama-probe'
import { useI18n } from '../i18n'
import { useConfirm } from './ConfirmDialog'
import { LoadFailNotice } from './LoadFailNotice'
import { StaleValueNotice } from './StaleValueNotice'
import { ShowingDefaultsNotice } from './ShowingDefaultsNotice'
import { reportIpcError, hasIpcFailed, ipcFailText, logIpcError } from '../utils/ipc'
import { errText } from '../utils/error'
import { useTransientNotice } from '../hooks/useTransientNotice'
import { useOllamaPull } from '../hooks/useOllamaPull'
import { OllamaStewardBanner } from './OllamaStewardBanner'

function formatMB(bytes: number | null | undefined): string {
  if (!bytes) return ''
  return `${(bytes / 1024 / 1024).toFixed(0)}MB`
}

export const OllamaPanel: React.FC<{ compact?: boolean }> = ({ compact = false }) => {
  const { t } = useI18n()
  const { confirm, dialog } = useConfirm()
  const [status, setStatus] = useState<OllamaRuntimeStatus | null>(null)
  // §222：这一次没读到状态的原因（null=没失败过）。这块不弹 toast——面板每 8s 轮询一次，
  // 失败若说话就会刷屏，而"什么都不显示"又读成"没装 Ollama"，所以留一句常驻的
  const [statusErr, setStatusErr] = useState<string | null>(null)
  const [installEvt, setInstallEvt] = useState<OllamaInstallEvent | null>(null)
  const [installing, setInstalling] = useState(false)
  const [err, setErr] = useState('')
  const [starting, setStarting] = useState(false)
  const { notice: pullDone, show: markPullDone, clear: clearPullDone } = useTransientNotice<string>(4000)
  const [customModel, setCustomModel] = useState('')
  const [rec, setRec] = useState<ModelRecommendation | null>(null)
  const [mirror, setMirror] = useState('')
  const [mirrorDraft, setMirrorDraft] = useState('')
  // §274：镜像地址那一读失败时，这一格停在字面量默认值「空串」⇒ 把通道故障演成"你没设过镜像"。
  // 出路只有"关掉面板再开一次"，而 Ollama 面板里可能正在配别的东西 ⇒ 按 §268 判据算"代价大到等于没出口"⇒ 配一颗重试键。
  const [mirrorUnread, setMirrorUnread] = useState<{ error: string } | null>(null)
  const { notice: mirrorSaved, show: markMirrorSaved } = useTransientNotice<boolean>(2000)
  // keep_alive：模型驻留时长，决定 prefix cache 能否跨请求命中（Ollama 默认 5 分钟后卸载）
  const [keepAliveDraft, setKeepAliveDraft] = useState('')
  const [keepAliveSaved, setKeepAliveSaved] = useState(false)
  // Jev 决策模型（Ollama ≥0.35）：预置工单分诊场景，三种题型 choice/noul/score 全覆盖
  const [systemOneModel, setSystemOneModel] = useState('tev1:0.8b')
  const [systemOneState, setSystemOneState] = useState('')
  const [systemOneRunning, setSystemOneRunning] = useState(false)
  const [systemOneResult, setSystemOneResult] = useState<SystemOneResponse | null>(null)
  const [systemOneErr, setSystemOneErr] = useState('')
  // Jev 语义审核增强：agent 级开关，默认关；读取/写入失败都要上屏（IPC 静默闸门）
  const [jevReview, setJevReview] = useState<{ enabled: boolean; model: string; threshold: number } | null>(null)
  const [jevReviewErr, setJevReviewErr] = useState('')
  // 大上下文衍生模型：基础 coder 拉好后可派生一个带 num_ctx 的版本（兼容端点不支持 num_ctx）
  const [ctxSize, setCtxSize] = useState('131072')
  const [ctxCreating, setCtxCreating] = useState(false)
  const [ctxErr, setCtxErr] = useState('')
  const [ctxCreated, setCtxCreated] = useState('')
  // handleStop 的延时回调：组件卸载后必须清理，避免对已卸载组件 setState
  const stopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const refresh = useCallback(() => {
    window.pocketai
      .getOllamaStatus()
      .then((v) => {
        // §221：失败对象写进 status ⇒ 下面那一圈 `status.platformSupported` 全变 undefined，
        // 面板显示成"本平台不支持"；§222：读不到要有常驻那句（轮询 8s 一次，不弹 toast）
        if (hasIpcFailed(v)) {
          setStatusErr(ipcFailText(v, t('common.unknownError')))
          return
        }
        // §345：8s 一次的轮询到了新值，「下面显示的是上一次读到的值」当场不再成立 ⇒ 必须同时收回原因
        setStatusErr(null)
        setStatus(v)
      })
      // §345：reject 面只进 console ⇒ 旧状态照摆着却没人说，与本批其余各处同口径写进同一份 err
      .catch((e: unknown) => {
        setStatusErr(errText(e, t('common.unknownError')))
        reportIpcError('ollama.getStatus')(e)
      })
  }, [t])

  // 模型拉取（进度事件/中止/成功刷新）与管家推荐卡片共用同一 hook
  const { pulling, pullEvt, error: pullError, pull, abort: abortPull, stopUnread } = useOllamaPull({
    onDone: (model) => {
      markPullDone(model)
      refresh()
    }
  })

  const loadMirror = useCallback(() => {
    window.pocketai.getOllamaMirror().then((r) => {
      if (hasIpcFailed(r)) {
        setMirrorUnread({ error: ipcFailText(r, t('common.unknownError')) })
        return
      }
      setMirrorUnread(null)
      // §274：hasIpcFailed 已判过失败，这里 r.ok 必真 ⇒ 只判 mirror 是否非空（扫掉 `.ok` 裸真值，免得闸门把这条读成静默点）
      if (r.mirror != null) {
        setMirror(r.mirror)
        setMirrorDraft(r.mirror)
      }
    }).catch((e) => {
      setMirrorUnread({ error: errText(e, t('common.unknownError')) })
      logIpcError('ollama.getMirror', e)
    })
  }, [t])

  const reloadMirror = useCallback(() => {
    setMirrorUnread(null)
    loadMirror()
  }, [loadMirror])

  useEffect(() => {
    refresh()
    loadMirror()
    window.pocketai.getOllamaKeepAlive().then((r) => {
      if (!r.ok) {
        // 判了失败面就得接管：否则面板停在空草稿，看着像"没设过驻留"（§250）
        setErr(`${t('ollama.keepAliveReadFailed')}${r.error ? `（${r.error}）` : ''}`)
        return
      }
      if (r.keepAlive != null) setKeepAliveDraft(r.keepAlive)
    }).catch((e: unknown) => {
      setErr(errText(e, t('ollama.keepAliveReadFailed')))
      reportIpcError('ollama.getKeepAlive')(e)
    })
    window.pocketai.getJevReviewPrefs().then((r) => {
      if (hasIpcFailed(r)) {
        setJevReviewErr(ipcFailText(r, t('common.unknownError')))
        return
      }
      setJevReviewErr('')
      setJevReview(r)
    }).catch((e: unknown) => {
      setJevReviewErr(errText(e, t('common.unknownError')))
      reportIpcError('agent.getJevReview')(e)
    })
    const off1 = window.pocketai.onOllamaInstallEvent((e) => setInstallEvt(e))
    const timer = setInterval(refresh, 8000) // 兜底轮询（外部启停/系统 ollama 变化）
    return () => {
      off1()
      clearInterval(timer)
      if (stopTimerRef.current) {
        clearTimeout(stopTimerRef.current)
        stopTimerRef.current = null
      }
    }
  }, [refresh, loadMirror])

  const refreshRec = useCallback(() => {
    window.pocketai
      .recommendModels()
      .then((r) => {
        // §333：改前 r.ok=false 静默吞掉⇒推荐卡不出现也没解释；现在失败记日志
        if (!r.ok) logIpcError('ollama.recommendModels', new Error(r.error ?? 'recommendModels failed'))
        else if (r.data) setRec(r.data)
      })
      .catch(reportIpcError('ollama.recommendModels'))
  }, [])

  useEffect(() => {
    refreshRec()
  }, [refreshRec])

  // §380 续：管家探针打 /api/tags，面板探针打 /api/version；面板 8s 轮询把「便携版运行中」翻绿后，
  // 挂载时那发 ECONNREFUSED 写进 rec 的 no_ollama 还留着 ⇒ 绿徽标下面挂「未检测到运行中的 Ollama」。
  // 这里按 liveness 迁移重取，让 installedModels 与 warnings 跟上服务当前状态。
  useEffect(() => {
    if (status?.liveness === 'up') refreshRec()
  }, [status?.liveness, refreshRec])

  async function handleInstall() {
    setErr('')
    setInstalling(true)
    setInstallEvt({ stage: 'download', percent: 0 })
    try {
      const finalStatus = await window.pocketai.installOllama()
      // 失败不判就 setStatus(失败对象) ⇒ platformSupported 变 undefined：ollama.unsupported 那句亮起来、两组按钮消失，err 永不置位（§216）
      if (hasIpcFailed(finalStatus)) {
        setErr(ipcFailText(finalStatus, t('ollama.installFailed')))
        return
      }
      setStatus(finalStatus)
      // 安装成功后自动启动
      setStarting(true)
      const r = await window.pocketai.startOllama()
      // §223：`if (r.status)` 只看成功字段，失败对象上它是 undefined ⇒ 掉进 else 的 refresh()，
      // "启动失败"被咽成"重新读一次状态"。先判失败，把原因交给这块面板已有的错误行（setErr）
      if (hasIpcFailed(r)) {
        setErr(ipcFailText(r, t('common.unknownError')))
        refresh()
        return
      }
      if (r.status) setStatus(r.status)
      else refresh()
    } catch (e) {
      setErr(errText(e, t('ollama.installFailed')))
    } finally {
      setInstalling(false)
      setStarting(false)
    }
  }

  async function handleStart() {
    setErr('')
    setStarting(true)
    try {
      const r = await window.pocketai.startOllama()
      if (r.ok && r.status) setStatus(r.status)
      else if (!r.ok) setErr(r.error || t('common.unknownError'))
    } catch (e) {
      setErr(errText(e, t('common.unknownError')))
    } finally {
      setStarting(false)
    }
  }

  async function handleStop() {
    try {
      const r = await window.pocketai.stopOllama()
      // safeHandle 失败是 resolve 的 {ok:false}：不判就是点了停没有任何交代
      if (hasIpcFailed(r)) setErr(ipcFailText(r, t('common.unknownError')))
    } catch (e) {
      // stopOllama reject（通道失败/进程已退出）必须兜底，否则 unhandled 且 refresh 不执行
      setErr(errText(e, t('common.unknownError')))
    }
    scheduleRefresh()
  }

  /** 体检后端债 T2：stop + stopSystem 两处都要清旧 timer、800ms 后 refresh；抽成一个 helper 防重复 */
  function scheduleRefresh() {
    if (stopTimerRef.current) clearTimeout(stopTimerRef.current)
    stopTimerRef.current = setTimeout(() => {
      stopTimerRef.current = null
      refresh()
    }, 800)
  }

  async function handleStopSystem() {
    const agreed = await confirm({
      title: t('ollama.stopSystemTitle'),
      message: t('ollama.stopSystemConfirm'),
      danger: true
    })
    if (!agreed) return
    try {
      const r = await window.pocketai.stopSystemOllama()
      if (hasIpcFailed(r)) {
        const detail = ipcFailText(r, t('common.unknownError'))
        setErr(`${t('ollama.stopSystemFailed')}${detail ? `（${detail}）` : ''}`)
      } else if (!r.ok) {
        setErr(`${t('ollama.stopSystemFailed')}${r.error ? `（${r.error}）` : ''}`)
      } else {
        setErr('')
      }
    } catch (e) {
      setErr(errText(e, t('ollama.stopSystemFailed')))
    }
    scheduleRefresh()
  }

  const stageText = (e: OllamaInstallEvent | null): string => {
    if (!e) return ''
    if (e.stage === 'download') return t('ollama.stageDownload')
    if (e.stage === 'extract') return t('ollama.stageExtract')
    if (e.stage === 'verify') return t('ollama.stageVerify')
    return t('ollama.stageDone')
  }

  // 推荐里排除纯向量模型单独标注，其余作为对话模型快捷拉取。
  // 156 起 tag 是**码**（'embedding'）而不是中文「向量」——这里以前是拿界面文案做逻辑判断
  const chatPicks = (rec?.localPicks ?? []).filter((p) => p.tag !== 'embedding' && p.tag !== 'coder').slice(0, 3)
  const embedPick = (rec?.localPicks ?? []).find((p) => p.tag === 'embedding')
  const coderPick = rec?.coderPick
  // status 已 up、rec 还停在挂载时那次 down/unknown 的过渡帧：先把两句"没探到"收起来，
  // 硬件档位与总结照常显示；上面的 liveness 迁移刷新会把新 rec 换上来。
  const bannerRec = rec && status?.liveness === 'up'
    ? { ...rec, warnings: rec.warnings.filter((w) => w !== 'no_ollama' && w !== 'ollama_unknown') }
    : rec

  /** 发起拉取并清掉上一次的完成提示（hook 不管调用方的 notice） */
  const doPull = (model: string): Promise<boolean> => {
    clearPullDone()
    return pull(model)
  }

  /** 派生大上下文模型：名字约定与 main 的 derivedModelName 一致，由测试钉住 */
  const createCtxModel = async () => {
    if (!coderPick?.installed) return
    const n = Number(ctxSize)
    if (!Number.isInteger(n) || n < 2048 || n > 1048576) {
      setCtxErr(t('ollama.ctxInvalid'))
      return
    }
    const label = n >= 1_000_000 ? `${Math.round(n / 1_000_000)}m` : `${Math.round(n / 1024)}k`
    const model = `${coderPick.id}-${label}`
    setCtxCreating(true)
    setCtxErr('')
    setCtxCreated('')
    try {
      const r = await window.pocketai.createOllamaContextModel({ from: coderPick.id, model, numCtx: n })
      if (r.ok) {
        setCtxCreated(model)
        if (r.windowRejected) setCtxErr(r.windowRejected)
      } else {
        setCtxErr(r.error || t('common.unknownError'))
      }
    } catch (e) {
      setCtxErr(errText(e, t('common.unknownError')))
      reportIpcError('ollama.createContextModel')(e)
    } finally {
      setCtxCreating(false)
    }
  }

  const runDecision = async () => {
    if (!systemOneState.trim()) {
      setSystemOneErr(t('ollama.decisionStateRequired'))
      return
    }
    setSystemOneRunning(true)
    setSystemOneErr('')
    setSystemOneResult(null)
    const timeoutMs = 120_000
    try {
      const r = await Promise.race([
        window.pocketai.runOllamaSystemOne({
          model: systemOneModel.trim(),
          state: { ticket: systemOneState.trim() },
          questions: {
            team: {
              type: 'choice',
              instructions: t('ollama.decisionQTeam'),
              criteria: {
                billing: t('ollama.decisionTeamBilling'),
                technical: t('ollama.decisionTeamTechnical'),
                other: t('ollama.decisionTeamOther')
              }
            },
            refund: {
              type: 'noul',
              instructions: t('ollama.decisionQRefund')
            },
            urgency: {
              type: 'score',
              instructions: t('ollama.decisionQUrgency'),
              criteria: [t('ollama.decisionUrgencyLow'), t('ollama.decisionUrgencyMid'), t('ollama.decisionUrgencyHigh')]
            }
          }
        }),
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error(`主进程无响应，已等待 ${Math.round(timeoutMs / 1000)} 秒`)), timeoutMs)
        )
      ])
      if (r.ok && r.data) {
        setSystemOneResult(r.data)
      } else {
        setSystemOneErr(r.error || t('common.unknownError'))
      }
    } catch (e) {
      setSystemOneErr(errText(e))
      reportIpcError('ollama.systemOne')(e)
    } finally {
      setSystemOneRunning(false)
    }
  }

  return (
    <div className="rounded-lg border border-[var(--color-border)] p-3 space-y-2.5">
      <div className="flex items-center gap-2">
        <span className="text-base leading-none">🦙</span>
        <span className="text-xs font-semibold text-[var(--color-text)]">{t('ollama.title')}</span>
        {status?.liveness === 'up' && (
          <span className="ml-auto flex items-center gap-1 text-[11px] text-[var(--color-success)]">
            <span className="w-1.5 h-1.5 rounded-full bg-[var(--color-success)]" />
            {status.source === 'portable' ? t('ollama.portableSource') : t('ollama.systemSource')}
            {status.version ? ` · ${status.version}` : ''}
          </span>
        )}
      </div>

      <p className="text-[11px] text-[var(--color-text-muted)] leading-relaxed">{t('ollama.desc')}</p>

      {/* §222：一次都没读到过 ⇒ 明说"读不到"，别整块不渲染（那看着像"没装"）。
          §352：这一支同屏没有任何出口——操作区（安装／启动／停止）整块的条件要 `status` 在场，
          读不到时它不出现，屏上就只剩这一句。8s 轮询确实在自动重发，但 §345 在同一页"有旧值"那一支
          已经给了键（ollama-status-stale-retry），两支护同一口径：不叫用户等下一轮。 */}
      {!status && statusErr && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <LoadFailNotice msg={statusErr} />
          <button
            data-testid="ollama-status-read-retry"
            className="text-xs underline text-[var(--color-text-muted)]"
            onClick={refresh}
          >
            {t('agent.retryRead')}
          </button>
        </div>
      )}
      {/* §345：这一发是 8s 一轮的轮询（安装／启停／拉模型后还会立刻再来一发）。失败侧留着旧 status 是对的
          （清掉会把"运行中"那一屏瞬间抹空），但徽标与那颗「启动／停止」都照旧值摆 ⇒ 原因得有出口 */}
      {status && statusErr && (
        <div className="mb-2">
          <StaleValueNotice what={t('ollama.title')} msg={statusErr} onRetry={refresh} testid="ollama-status-stale-retry" />
        </div>
      )}

      {/* 平台不支持 */}
      {status && !status.platformSupported && (
        <p className="text-[11px] text-[var(--color-warning)] leading-relaxed">⚠️ {t('ollama.unsupported')}</p>
      )}

      {/* §380：探测没有成功 ≠「已停止」。改前这里没有第三张脸——`running:false` 一个人兼了两件事，
          3 秒没答话（服务可能正在启动、也可能端口上回了个 503）被画成"没在跑"，
          于是下面那圈安装/启动引导直接把"再装一遍"当成出路。引导仍然在场（用户确实能直接点启动），
          但屏上先说清楚我们只知道"没答话"。重试键在 alert 盒子**外面**（§268），那句的 textContent 才是纯句子。 */}
      {status?.liveness === 'unknown' && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <div role="alert" className="text-[11px] text-[var(--color-warning)] leading-relaxed">
            {t('ollama.probeUnknown', { seconds: OLLAMA_PROBE_TIMEOUT_MS / 1000 })}
          </div>
          <button
            data-testid="ollama-liveness-retry"
            className="text-xs underline text-[var(--color-text-muted)]"
            onClick={refresh}
          >
            {t('agent.retryRead')}
          </button>
        </div>
      )}

      {/* 安装进度 */}
      {(installing || starting) && (
        <div className="space-y-1">
          <div className="h-2 rounded bg-[var(--color-hover-overlay)] overflow-hidden">
            <div
              className="h-full bg-[var(--color-text-weak)] transition-[width] duration-200"
              style={{ width: `${starting ? 100 : Math.max(2, installEvt?.percent ?? 0)}%` }}
            />
          </div>
          <div className="flex justify-between text-[10px] text-[var(--color-text-muted)]">
            <span>{starting ? t('ollama.starting') : stageText(installEvt)}</span>
            {!starting && installEvt?.stage === 'download' && (
              <span>
                {formatMB(installEvt.receivedBytes)} / {formatMB(installEvt.totalBytes)} ·{' '}
                {installEvt.percent.toFixed(0)}%
              </span>
            )}
          </div>
        </div>
      )}

      {/* 操作区 */}
      {status && status.platformSupported && status.liveness !== 'up' && !installing && (
        <div className="flex flex-wrap items-center gap-2">
          {!status.installed && (
            <button className="btn-primary text-xs px-3 py-1.5" onClick={handleInstall}>
              ⬇️ {t('ollama.install')}
            </button>
          )}
          {status.installed && (
            <button className="btn-primary text-xs px-3 py-1.5" onClick={handleStart} disabled={starting}>
              ▶️ {t('ollama.start')}
            </button>
          )}
          <span className="text-[10px] text-[var(--color-text-muted)]">{t('ollama.sizeHint')}</span>
        </div>
      )}

      {/* 下载镜像（国内加速）；仅未安装时需要 */}
      {status && status.platformSupported && !status.installed && !installing && (
        <details className="text-[10px] text-[var(--color-text-muted)]">
          <summary className="cursor-pointer select-none hover:text-[var(--color-text)]">
            {t('ollama.mirror')}
          </summary>
          <div className="mt-1.5 flex gap-1.5">
            <input
              className="input flex-1 py-1 text-[10px]"
              placeholder={t('ollama.mirrorPh')}
              value={mirrorDraft}
              onChange={(e) => setMirrorDraft(e.target.value)}
            />
            <button
              className="shrink-0 px-2 py-1 rounded border border-[var(--color-border)] text-[var(--color-text)]"
              onClick={async () => {
                try {
                  const r = await window.pocketai.setOllamaMirror(mirrorDraft)
                  if (r.ok) {
                    setMirror(mirrorDraft.trim())
                    setMirrorUnread(null)
                    markMirrorSaved(true)
                  } else {
                    setErr(r.error || t('common.unknownError'))
                  }
                } catch (e) {
                  // IPC reject 必须兜底，否则 unhandled 且用户无反馈
                  setErr(errText(e))
                }
              }}
            >
              {t('ollama.mirrorSave')}
            </button>
          </div>
          {/* §274：镜像地址那一读失败时，这一格停在字面量默认值「空串」⇒ 用 §226 第二形态（有东西但那不是你的设置）。
              键在 alert 盒子外面（§268），那句的 textContent 才是纯句子。 */}
          {mirrorUnread && (
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
              <ShowingDefaultsNotice what={t('ollama.mirror')} msg={mirrorUnread.error} />
              <button
                data-testid="ollama-mirror-retry"
                className="shrink-0 px-2 py-1 rounded border border-[var(--color-border)] text-[var(--color-text)]"
                onClick={reloadMirror}
              >
                {t('agent.retryRead')}
              </button>
            </div>
          )}
          <div className="mt-1 leading-relaxed">
            {mirror ? t('ollama.mirrorOn') : t('ollama.mirrorHint')}
            {mirrorSaved && <span className="text-[var(--color-success)]"> ✓ {t('ollama.mirrorSaved')}</span>}
          </div>
        </details>
      )}

      {/* keep_alive：模型驻留时长——prefix cache 命中的前提，仅对 ollama provider 生效 */}
      {status?.liveness === 'up' && (
        <details className="text-[10px] text-[var(--color-text-muted)]">
          <summary className="cursor-pointer select-none hover:text-[var(--color-text)]">
            {t('ollama.keepAliveTitle')}
          </summary>
          <div className="mt-1.5 flex gap-1.5">
            <input
              data-testid="ollama-keepalive-input"
              className="input flex-1 py-1 text-[10px]"
              placeholder={t('ollama.keepAlivePh')}
              value={keepAliveDraft}
              onChange={(e) => setKeepAliveDraft(e.target.value)}
            />
            <button
              data-testid="ollama-keepalive-save"
              className="shrink-0 px-2 py-1 rounded border border-[var(--color-border)] text-[var(--color-text)]"
              onClick={async () => {
                try {
                  const r = await window.pocketai.setOllamaKeepAlive(keepAliveDraft.trim())
                  if (r.ok) {
                    setKeepAliveSaved(true)
                    setErr('')
                  } else {
                    setErr(r.error || t('common.unknownError'))
                  }
                } catch (e) {
                  setErr(errText(e))
                }
              }}
            >
              {t('ollama.keepAliveSave')}
            </button>
          </div>
          <div className="mt-1 leading-relaxed">
            {t('ollama.keepAliveHint')}
            {keepAliveSaved && <span className="text-[var(--color-success)]"> ✓ {t('ollama.keepAliveSaved')}</span>}
          </div>
        </details>
      )}

      {/* Jev 决策模型：Ollama ≥0.35 的 /v1/systemone；仅 up 时可用，失败一律上屏 */}
      {status?.liveness === 'up' && (
        <details className="text-[10px] text-[var(--color-text-muted)]">
          <summary className="cursor-pointer select-none hover:text-[var(--color-text)]">
            {t('ollama.decisionTitle')}
          </summary>
          <div className="mt-1.5 space-y-1.5">
            <div className="flex gap-1.5">
              <input
                data-testid="ollama-decision-model"
                className="input flex-1 py-1 text-[10px] font-mono"
                value={systemOneModel}
                onChange={(e) => setSystemOneModel(e.target.value)}
                aria-label={t('ollama.decisionModelLabel')}
              />
            </div>
            <textarea
              data-testid="ollama-decision-state"
              className="input w-full py-1 text-[10px]"
              rows={3}
              placeholder={t('ollama.decisionStatePh')}
              value={systemOneState}
              onChange={(e) => setSystemOneState(e.target.value)}
            />
            <button
              data-testid="ollama-decision-run"
              className="px-2 py-1 rounded border border-[var(--color-border)] text-[var(--color-text)] hover:border-[var(--rule-strong)] disabled:opacity-50"
              disabled={systemOneRunning}
              onClick={() => void runDecision()}
            >
              {systemOneRunning ? t('ollama.decisionRunning') : t('ollama.decisionRun')}
            </button>
            <div className="leading-relaxed">{t('ollama.decisionHint')}</div>
            {/* Jev 语义审核增强：把 allow 的工具调用按语义风险升级为「人工确认」，默认关 */}
            <div className="border-t border-[var(--color-border)] pt-1.5 space-y-1">
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  data-testid="ollama-jev-review-toggle"
                  type="checkbox"
                  checked={jevReview?.enabled === true}
                  onChange={(e) => {
                    const prevEnabled = jevReview?.enabled === true
                    const nextEnabled = e.target.checked
                    // U-12 乐观更新：先改本地，IPC 失败必须还原避免 UI 与服务端分裂
                    setJevReview((prev) => prev ? { ...prev, enabled: nextEnabled } : prev)
                    window.pocketai.setJevReviewPrefs({ enabled: nextEnabled }).then((r) => {
                      if (r.ok && r.data) {
                        setJevReview(r.data)
                        setJevReviewErr('')
                      } else {
                        setJevReviewErr(r.error || t('common.unknownError'))
                        // U-12：safeHandle 的失败是 resolve 的 {ok:false}，也要还原乐观更新，
                        // 否则界面停在"已开启"而服务端仍是关闭的
                        setJevReview((prev) => prev ? { ...prev, enabled: prevEnabled } : prev)
                      }
                    }).catch((err: unknown) => {
                      setJevReviewErr(errText(err, t('common.unknownError')))
                      // U-12 回滚到 IPC 前的 enabled 值，避免乐观更新永久污染 UI
                      setJevReview((prev) => prev ? { ...prev, enabled: prevEnabled } : prev)
                      reportIpcError('agent.setJevReview')(err)
                    })
                  }}
                />
                <span>{t('ollama.jevReviewToggle')}</span>
              </label>
              <div className="leading-relaxed">{t('ollama.jevReviewHint')}</div>
              {jevReviewErr && (
                <div role="alert" className="text-[var(--color-danger)]">⚠️ {jevReviewErr}</div>
              )}
            </div>
            {systemOneErr && (
              <div role="alert" className="text-[var(--color-danger)]">⚠️ {systemOneErr}</div>
            )}
            {systemOneResult && (
              <div data-testid="ollama-decision-result" className="space-y-1 border-t border-[var(--color-border)] pt-1.5">
                <div className="text-[var(--color-text)]">{t('ollama.decisionResultTitle')}：{systemOneResult.model}</div>
                {Object.entries(systemOneResult.answers).map(([name, a]) => (
                  <div key={name} className="font-mono">
                    <span className="text-[var(--color-text)]">{name}</span>
                    {' = '}
                    {a.type === 'choice' && <span>{a.choice} ({Math.round((a.confidence ?? 0) * 100)}%)</span>}
                    {a.type === 'noul' && <span>{Math.round((a.noul ?? 0) * 100)}%</span>}
                    {a.type === 'score' && <span>{(a.score ?? 0).toFixed(2)}</span>}
                  </div>
                ))}
                {systemOneResult.usage && (
                  <div className="text-[var(--color-text-muted)]">
                    {t('ollama.decisionUsage')}: {systemOneResult.usage.input_tokens ?? 0} / {systemOneResult.usage.output_tokens ?? 0}
                  </div>
                )}
              </div>
            )}
          </div>
        </details>
      )}

      {status?.liveness === 'up' && status.source === 'portable' && (
        <div className="flex items-center gap-2">
          <button className="text-xs px-3 py-1.5 rounded-lg border border-[var(--color-border)] text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
            onClick={handleStop}>
            ⏹️ {t('ollama.stop')}
          </button>
        </div>
      )}

      {status?.liveness === 'up' && status.source === 'system' && (
        <div className="flex items-center gap-2">
          <button className="text-xs px-3 py-1.5 rounded-lg border border-[var(--color-border)] text-[var(--color-danger)] hover:text-[var(--color-text)]"
            onClick={handleStopSystem}>
            ⏹️ {t('ollama.stopSystemTitle')}
          </button>
        </div>
      )}

      {/* 已安装模型 + 拉取。§380：只认 `up`——`unknown` 时那份清单是"没去取"，不是"取到的是空的"，
          摆上来就会把 `ollama.noModels`「尚未拉取模型」那句画成事实 */}
      {status?.liveness === 'up' && (
        <div className="space-y-2 pt-1 border-t border-[var(--color-border)]">
          {/* Steward 硬件推荐 banner：小白一眼看到"你这台机器是什么档位" */}
          {bannerRec && <OllamaStewardBanner rec={bannerRec} />}
          <div className="flex flex-wrap gap-1.5">
            {status.models.length === 0 && (
              <span className="text-[11px] text-[var(--color-text-muted)]">{t('ollama.noModels')}</span>
            )}
            {status.models.map((m) => (
              <span key={m} className="px-2 py-0.5 rounded bg-[var(--color-hover-overlay)] text-[10px] font-mono text-[var(--color-text)]">
                {m}
              </span>
            ))}
          </div>

          {/* 推荐模型快捷按钮 */}
          {chatPicks.length > 0 && (
            <div>
              <div className="text-[10px] text-[var(--color-text-muted)] mb-1">{rec?.tier ? `（${t(modelRecKey('tier', rec.tier))}）${t('ollama.recommend')}` : t('ollama.recommend')}</div>
              <div className="flex flex-wrap gap-1.5">
                {chatPicks.map((p) => (
                  <button
                    key={p.id}
                    // K6：给对话推荐按钮稳定 testid，让「tag 码挑错」被真挂载用例守住，而不是只靠类型
                    data-testid="ollama-chat-pick"
                    disabled={!!pulling || p.installed}
                    title={t(modelRecKey('reason', p.reason))}
                    onClick={() => void doPull(p.id)}
                    className={`text-[10px] px-2 py-1 rounded border font-mono ${
                      p.installed
                        ? 'border-[var(--color-success)] text-[var(--color-success)] cursor-default'
                        : 'border-[var(--color-border)] text-[var(--color-text)] hover:border-[var(--rule-strong)] disabled:opacity-50'
                    }`}
                  >
                    {p.installed ? '✓ ' : '⬇️ '}
                    {p.id}
                  </button>
                ))}
                {embedPick && (
                  <button
                    // K6：embedding 那条要单独渲染，testid 与对话组分开，用例才能断「没混进去」
                    data-testid="ollama-embed-pick"
                    disabled={!!pulling || embedPick.installed}
                    title={t(modelRecKey('reason', embedPick.reason))}
                    onClick={() => void doPull(embedPick.id)}
                    className={`text-[10px] px-2 py-1 rounded border font-mono ${
                      embedPick.installed
                        ? 'border-[var(--color-success)] text-[var(--color-success)] cursor-default'
                        : 'border-dashed border-[var(--color-border)] text-[var(--color-text-muted)] hover:border-[var(--rule-strong)] disabled:opacity-50'
                    }`}
                  >
                    {embedPick.installed ? '✓ ' : '⬇️ '}
                    {embedPick.id}
                  </button>
                )}
              </div>
            </div>
          )}

          {/* 编程模型单列（tag=coder）：本地做编程项目一键拉取，与对话模型分开 */}
          {coderPick && (
            <div>
              <div className="text-[10px] text-[var(--color-text-muted)] mb-1">{t(modelRecKey('tag', 'coder'))}</div>
              <button
                data-testid="ollama-coder-pick"
                disabled={!!pulling || coderPick.installed}
                title={t(modelRecKey('reason', coderPick.reason))}
                onClick={() => void doPull(coderPick.id)}
                className={`text-[10px] px-2 py-1 rounded border font-mono ${
                  coderPick.installed
                    ? 'border-[var(--color-success)] text-[var(--color-success)] cursor-default'
                    : 'border-dashed border-[var(--color-text-weak)] text-[var(--color-text)] hover:bg-[var(--color-surface-hover)] disabled:opacity-50'
                }`}
              >
                {coderPick.installed ? '✓ ' : '⬇️ '}
                {coderPick.id}
              </button>
              {coderPick.installed && (
                <div className="mt-1 space-y-1">
                  <div className="flex gap-1">
                    <input
                      data-testid="ollama-ctx-size"
                      className="input flex-1 py-1 text-[10px] font-mono"
                      value={ctxSize}
                      onChange={(e) => setCtxSize(e.target.value)}
                      aria-label={t('ollama.ctxSizeLabel')}
                    />
                    <button
                      data-testid="ollama-ctx-create"
                      className="px-2 py-1 rounded border border-[var(--color-border)] text-[10px] text-[var(--color-text)] hover:border-[var(--rule-strong)] disabled:opacity-50"
                      disabled={ctxCreating}
                      onClick={() => void createCtxModel()}
                    >
                      {ctxCreating ? t('ollama.ctxCreating') : t('ollama.ctxCreate')}
                    </button>
                  </div>
                  <div className="leading-relaxed text-[var(--color-text-muted)]">{t('ollama.ctxHint')}</div>
                  {ctxCreated && (
                    <div role="status" className="text-[var(--color-success)]">{t('ollama.ctxCreated')}: {ctxCreated}</div>
                  )}
                  {ctxErr && (
                    <div role="alert" className="text-[var(--color-danger)]">⚠️ {ctxErr}</div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 自定义拉取 */}
          <div className="flex gap-1.5">
            <input
              className="input flex-1 py-1 text-[11px]"
              placeholder={t('ollama.pullPlaceholder')}
              value={customModel}
              disabled={!!pulling}
              onChange={(e) => setCustomModel(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && void doPull(customModel).then((ok) => { if (ok) setCustomModel('') })}
            />
            {pulling ? (
              <button className="text-xs px-3 py-1.5 rounded-lg border border-[var(--color-border)] text-[var(--color-warning)]"
                onClick={abortPull}>
                ✕ {t('ollama.abort')}
              </button>
            ) : (
              <button className="text-xs px-3 py-1.5 rounded-lg border border-[var(--color-border)] text-[var(--color-text)] hover:border-[var(--rule-strong)]"
                onClick={() => void doPull(customModel).then((ok) => { if (ok) setCustomModel('') })}>
                {t('ollama.pullBtn')}
              </button>
            )}
          </div>

          {/* §267：那颗 ✕ 没送到主进程 ⇒ 说一句。不配重试键——✕ 本来就还挂着，再按一次就是重发；
              也只说后果不指出路（出路就是那颗 ✕）。那句独立成一行，不挂在进度那一块之下。 */}
          {stopUnread && (
            <div role="alert" className="text-[11px] text-[var(--color-danger)] leading-relaxed">
              {t('common.stopNotSent', { msg: ipcFailText(stopUnread, t('common.unknownError')) })}
            </div>
          )}

          {/* pull 进度 */}
      {pulling && pullEvt && (
            <div className="space-y-1">
              <div className="h-1.5 rounded bg-[var(--color-hover-overlay)] overflow-hidden">
                <div className="h-full bg-[var(--color-text-weak)] transition-[width] duration-200" style={{ width: `${pullEvt.percent}%` }} />
              </div>
              <div className="text-[10px] text-[var(--color-text-muted)]">
                {t('ollama.pulling')} {pulling} · {pullEvt.status} · {pullEvt.percent.toFixed(0)}%
              </div>
            </div>
          )}
          {pullDone && <div className="text-[11px] text-[var(--color-success)]">✓ {t('ollama.pullDone')}：{pullDone}</div>}
        </div>
      )}

      {err && <div className="text-[11px] text-[var(--color-danger)] leading-relaxed">⚠️ {err}</div>}
      {pullError && <div className="text-[11px] text-[var(--color-danger)] leading-relaxed">⚠️ {pullError}</div>}

      {!compact && status?.installed && (
        <div className="text-[10px] text-[var(--color-text-muted)] pt-1 border-t border-[var(--color-border)] space-y-0.5">
          <div>{t('ollama.modelsDir')}: <span className="font-mono">{status.modelsDir}</span></div>
        </div>
      )}
      {dialog}
    </div>
  )
}
