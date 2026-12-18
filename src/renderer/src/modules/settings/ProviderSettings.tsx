import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { ProviderRecord, ProviderType } from '../../../../shared/types'
import { enabledModelsOf } from '../../../../shared/provider-models'
import { useI18n } from '../../i18n'
import { isIpcFail, hasIpcFailed, ipcFailText, logIpcError } from '../../utils/ipc'
import { LoadFailNotice } from '../../components/LoadFailNotice'
import { Select } from '../../components/Select'
import { errText } from '../../utils/error'
import { useConfirm } from '../../components/ConfirmDialog'
import { isPlainRemoteHttp } from '../../../../shared/url-policy'
import { delegateKey, type DelegateCapabilityView } from '../../../../shared/delegate-capability'
import { DelegateCapabilityBadge, DELEGATE_CAPABILITY_LABEL_KEY, delegateNoticeText } from './DelegateCapabilityBadge'
import {
  toolCapabilityKey,
  toolFailureText,
  toolReasonText,
  toolTierText,
  type ToolCapabilityView
} from '../../../../shared/tool-capability'
import { ToolCapabilityBadge } from './ToolCapabilityBadge'

export const PROVIDER_PRESETS: { label: string; type: ProviderType; baseUrl: string; needKey: boolean }[] = [
  // ── 海外主流 ──
  { label: 'OpenAI', type: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', needKey: true },
  { label: 'Anthropic Claude', type: 'anthropic', baseUrl: 'https://api.anthropic.com', needKey: true },
  { label: 'Google Gemini', type: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', needKey: true },
  { label: 'Groq', type: 'openai-compatible', baseUrl: 'https://api.groq.com/openai/v1', needKey: true },
  { label: 'OpenRouter', type: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', needKey: true },
  // ── 国内主流（OpenAI 兼容） ──
  { label: 'DeepSeek', type: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1', needKey: true },
  { label: 'Moonshot 月之暗面', type: 'openai-compatible', baseUrl: 'https://api.moonshot.cn/v1', needKey: true },
  { label: '智谱 GLM', type: 'openai-compatible', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', needKey: true },
  { label: '通义千问 阿里云', type: 'openai-compatible', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', needKey: true },
  { label: '火山方舟 豆包', type: 'openai-compatible', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', needKey: true },
  { label: '硅基流动 SiliconFlow', type: 'openai-compatible', baseUrl: 'https://api.siliconflow.cn/v1', needKey: true },
  // ── 本地 ──
  { label: 'Ollama', type: 'ollama', baseUrl: 'http://localhost:11434/v1', needKey: false },
  { label: 'LM Studio', type: 'ollama', baseUrl: 'http://localhost:1234/v1', needKey: false }
]

function emptyProvider(): ProviderRecord {
  return {
    id: '',
    type: 'openai-compatible',
    name: '',
    baseUrl: 'https://api.openai.com/v1',
    apiKeys: [],
    models: [],
    enabledModels: null,
    enabled: true,
    createdAt: 0
  }
}

export const ProviderSettings: React.FC = () => {
  const { t } = useI18n()
  const [providers, setProviders] = useState<ProviderRecord[]>([])
  const [editing, setEditing] = useState<ProviderRecord | null>(null)
  // reveal 是跨两次 await 的异步动作；闭包里的 editing 会停留在点击那一刻，
  // 必须用 ref 读"现在编辑的是谁"，否则切到另一家后会把 A 的明文写进 B 的表单。
  const editingIdRef = useRef<string | null>(null)
  editingIdRef.current = editing?.id ?? null
  // 同 id 也可能在拉取挂起期间被改名/改启用集/重新保存；只替换 models 时必须以"此刻"的草稿为底，
  // 不能把点击拉取那一刻捕获的整份 editing 盖回去。
  const editingRef = useRef<ProviderRecord | null>(null)
  editingRef.current = editing
  const [keysText, setKeysText] = useState('')
  // 密钥框当前是掩码视图还是已揭示的明文（主进程列表只回掩码，见 handlers/providers.ts）
  const [keysRevealed, setKeysRevealed] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const { confirm, dialog } = useConfirm()
  // 委派能力判定（V4-Iter-142）：providerId::model → 判定；probingKey 记哪一台正在探
  const [caps, setCaps] = useState<Record<string, DelegateCapabilityView>>({})
  const [probingKey, setProbingKey] = useState('')
  // P0-4b：工具调用判定与委派判定分开存（两个结论不许互相顶替），探测键也分开
  const [toolCaps, setToolCaps] = useState<Record<string, ToolCapabilityView>>({})
  const [toolProbingKey, setToolProbingKey] = useState('')
  /**
   * §271：两发挂载读的失败面。改前都是 `if (!hasIpcFailed(v)) 写 state`＝失败什么都不做——
   * 服务商那发让左栏摆「尚未配置，点击「新增」」（把通道故障演成"你一台都没配"），
   * 能力判定那发让每行模型后面那枚徽标整块不出现（演成"这台从没探过"，尽管判定早就存在库里）。
   * 这一屏没有任何"再点一下就重拉"的出口（保存／删台／取模型那几条会顺带重拉，但那是做完别的事之后）⇒ 各配一颗键。
   */
  const [providersUnread, setProvidersUnread] = useState<{ error?: string } | null>(null)
  const [capsUnread, setCapsUnread] = useState<{ error?: string } | null>(null)
  // P0-4b 的清单是另一发读：它失败同样不许演成"这台从没测过"，所以自己一颗键、一颗重试按钮
  const [toolCapsUnread, setToolCapsUnread] = useState<{ error?: string } | null>(null)
  // ── 模型启用白名单（双栏草稿态）──
  // 左栏搜索词；启用集的移动只在 editing 草稿里生效，点「保存」才落库
  const [modelSearch, setModelSearch] = useState('')
  const [enabledDirty, setEnabledDirty] = useState(false)

  /** 草稿态的「有效启用集」：NULL＝全部启用；显式数组与 models 求交（自动裁剪失效项） */
  const effectiveEnabled = editing ? enabledModelsOf(editing) : []
  /** 显式启用集里已不在当前缓存中的残留项（重新拉取后被远端删掉的 id），保存时自动清理 */
  const staleEnabledCount =
    editing?.enabledModels?.filter((m) => !editing.models.includes(m)).length ?? 0

  const load = useCallback(
    () =>
      window.pocketai
        .listProviders()
        .then((v) => {
          if (hasIpcFailed(v)) {
            setProvidersUnread({ error: v.error })
            return
          }
          setProvidersUnread(null)
          setProviders(v)
        })
        .catch((e: unknown) => {
          setProvidersUnread({ error: errText(e, '') })
          logIpcError('providerSettings.list', e)
        }),
    []
  )
  useEffect(() => {
    load()
  }, [load])

  const loadCaps = useCallback(
    () =>
      window.pocketai
        .listDelegateCapabilities()
        .then((list) => {
          if (hasIpcFailed(list)) {
            setCapsUnread({ error: list.error })
            return
          }
          setCapsUnread(null)
          setCaps(Object.fromEntries(list.map((e) => [e.key, e])))
        })
        .catch((e: unknown) => {
          setCapsUnread({ error: errText(e, '') })
          logIpcError('providerSettings.listDelegateCaps', e)
        }),
    []
  )
  useEffect(() => {
    loadCaps()
  }, [loadCaps])

  const loadToolCaps = useCallback(
    () =>
      window.pocketai
        .listToolCapabilities()
        .then((list) => {
          if (hasIpcFailed(list)) {
            setToolCapsUnread({ error: list.error })
            return
          }
          setToolCapsUnread(null)
          setToolCaps(Object.fromEntries(list.map((e) => [e.key, e])))
        })
        .catch((e: unknown) => {
          setToolCapsUnread({ error: errText(e, '') })
          logIpcError('providerSettings.listToolCaps', e)
        }),
    []
  )
  useEffect(() => {
    loadToolCaps()
  }, [loadToolCaps])

  /**
   * 探一台模型（默认 3 发真请求，只走原生 tools 路径）。
   * error 不为空时**不许**写成"这台不行"——那可能是连不上或样本不足，判定保持原样（见探针侧的同一条规矩）。
   */
  const probeModel = async (model: string): Promise<void> => {
    const pid = editing?.id ?? ''
    if (!pid) {
      setNotice({ ok: false, text: t('provider.capSaveFirst') })
      return
    }
    const key = delegateKey(pid, model)
    setProbingKey(key)
    try {
      const r = await window.pocketai.probeDelegateCapability(pid, model)
      if (hasIpcFailed(r)) {
        setNotice({ ok: false, text: ipcFailText(r, t('common.unknownError')) })
      } else if (r.error) {
        // 152：主进程回的是**码**（拒探 / 探测没跑完），句子由这里按当前语言拼
        setNotice({ ok: false, text: delegateNoticeText(t, r.error, t('common.unknownError')) })
      } else {
        setNotice({ ok: true, text: `${model}：${t(DELEGATE_CAPABILITY_LABEL_KEY[r.entry.capability])}` })
      }
      await loadCaps()
    } catch (e) {
      setNotice({ ok: false, text: errText(e) })
    } finally {
      setProbingKey('')
    }
  }

  /**
   * §246：停掉这一台正在跑的那一发。两种结果都要有脸：
   *  · `stopped:false` = 主进程说没这一发（比如另一扇窗口里它已经跑完）⇒ 不许假装「已停止」；
   *  · 停成功时那一发的 promise 会带着 `probe_aborted` 回来，句子由 probeModel 那条分支按当前语言拼。
   */
  const stopProbe = async (model: string): Promise<void> => {
    const pid = editing?.id ?? ''
    if (!pid) return
    try {
      const r = await window.pocketai.abortDelegateProbe(pid, model)
      if (hasIpcFailed(r)) {
        setNotice({ ok: false, text: ipcFailText(r, t('common.unknownError')) })
        return
      }
      if (!r.stopped) setNotice({ ok: false, text: t('provider.probeNothingToStop') })
    } catch (e) {
      setNotice({ ok: false, text: errText(e) })
    }
  }

  /**
   * P0-4b：探一台模型"会不会调工具"（3 发真请求，计入用户额度）。
   * error 只说明"这次没测出来"，绝不当成"这台不会"：判定保持库里的原样（见 shared/tool-capability.ts）。
   */
  const probeTool = async (model: string): Promise<void> => {
    const pid = editing?.id ?? ''
    if (!pid) {
      setNotice({ ok: false, text: t('provider.toolCapSaveFirst') })
      return
    }
    const key = toolCapabilityKey(pid, model)
    setToolProbingKey(key)
    try {
      const r = await window.pocketai.probeToolCapability(pid, model)
      if (hasIpcFailed(r)) {
        setNotice({ ok: false, text: ipcFailText(r, t('common.unknownError')) })
      } else if (r.error) {
        setNotice({ ok: false, text: toolFailureText(t, r.error, t('common.unknownError')) })
      } else {
        const reason = toolReasonText(t, r.entry)
        const verdict = toolTierText(t, r.entry.tier)
        setNotice({ ok: true, text: `${model}：${verdict}${reason ? `（${reason}）` : ''}` })
      }
      await loadToolCaps()
    } catch (e) {
      setNotice({ ok: false, text: errText(e) })
    } finally {
      setToolProbingKey('')
    }
  }

  /** P0-4b：停掉这一台正在跑的那一发；`stopped:false` 不许假装「已停止」 */
  const stopToolProbe = async (model: string): Promise<void> => {
    const pid = editing?.id ?? ''
    if (!pid) return
    try {
      const r = await window.pocketai.abortToolProbe(pid, model)
      if (hasIpcFailed(r)) {
        setNotice({ ok: false, text: ipcFailText(r, t('common.unknownError')) })
        return
      }
      if (!r.stopped) setNotice({ ok: false, text: t('provider.probeNothingToStop') })
    } catch (e) {
      setNotice({ ok: false, text: errText(e) })
    }
  }

  /**
   * 开/关这台模型的顺序委派（决策③：默认关，用户点名才开）。
   * 前置条件（必须是"可当管控者"且未过期、不得开着文本协议）只在主进程判一次，
   * 这里照实显示拒绝原因——不许界面先把勾打上再让引擎偷偷不认。
   */
  const toggleDelegation = async (model: string, on: boolean): Promise<void> => {
    const pid = editing?.id ?? ''
    if (!pid) {
      setNotice({ ok: false, text: t('provider.capSaveFirst') })
      return
    }
    try {
      const r = await window.pocketai.setAgentDelegateEnabled(pid, model, on)
      // 业务拒绝与 safeHandle 失败仍是同一个形状（`ok:false` + error），一条分支就够（139 那条教训没变）；
      // 152 起两者只有 error 的**类型**不同：业务拒绝是码、IPC 层拒绝是字符串 ⇒ 分流交给 delegateNoticeText
      if (!r.ok) {
        setNotice({ ok: false, text: delegateNoticeText(t, r.error, t('common.unknownError')) })
      } else {
        setNotice({ ok: true, text: on ? t('provider.capDelegationOn') : t('provider.capDelegationOff') })
        await loadCaps()
      }
    } catch (e) {
      setNotice({ ok: false, text: errText(e) })
    }
  }

  const startEdit = (p: ProviderRecord | null) => {
    const rec = p ? { ...p } : emptyProvider()
    setEditing(rec)
    setKeysText(rec.apiKeys.join('\n'))
    setKeysRevealed(false)
    setNotice(null)
    setModelSearch('')
    setEnabledDirty(false)
  }

  /**
   * 点快捷预设 = 开始配一家**新**服务商，而不是"把当前这条改指向另一个端点"。
   * 沿用正在编辑的那条会留下 A 家的名字 + B 家的 URL + A 家的 Key 与模型，
   * 保存后等于把 A 家的密钥发给 B 家（且用户以为自己在配 B）。
   */
  const applyPreset = (preset: (typeof PROVIDER_PRESETS)[number]) => {
    setEditing({ ...emptyProvider(), type: preset.type, baseUrl: preset.baseUrl, name: preset.label })
    setKeysText('')
    setKeysRevealed(false)
    setNotice(null)
    setModelSearch('')
    setEnabledDirty(false)
  }

  /** 从缓存模型里摘掉一条（保存后才落库：与表单其余字段同一套生效时机）；显式启用集同步移除，NULL 保持 NULL */
  const removeModel = (m: string) => {
    setEditing((cur) =>
      cur
        ? {
            ...cur,
            models: cur.models.filter((x) => x !== m),
            ...(cur.enabledModels != null ? { enabledModels: cur.enabledModels.filter((x) => x !== m) } : {})
          }
        : cur
    )
    setEnabledDirty(true)
  }

  // ── 启用集移动（全部只在草稿里改，保存才落库）──
  // NULL 物化：用户第一次移动时把「未配置」写成显式数组（方案 §6.1）
  const toggleModelEnabled = (m: string) => {
    setEditing((cur) => {
      if (!cur) return cur
      const curEnabled = enabledModelsOf(cur)
      const next = curEnabled.includes(m) ? curEnabled.filter((x) => x !== m) : [...curEnabled, m]
      return { ...cur, enabledModels: next }
    })
    setEnabledDirty(true)
  }

  /** 一键启用左栏搜索命中的模型（避免误以为启用了全部 N 个） */
  const enableFiltered = () => {
    setEditing((cur) => {
      if (!cur) return cur
      const q = modelSearch.trim().toLowerCase()
      const hits = cur.models.filter((m) => m.toLowerCase().includes(q))
      const curEnabled = enabledModelsOf(cur)
      return { ...cur, enabledModels: [...curEnabled, ...hits] }
    })
    setEnabledDirty(true)
  }

  /** 右栏「全部停用」：写显式 []（与「未配置」严格区分） */
  const disableAllModels = () => {
    setEditing((cur) => (cur ? { ...cur, enabledModels: [] } : cur))
    setEnabledDirty(true)
  }

  // 用户显式点击才取回明文：单条查询，不改变「列表不落明文」的默认
  // SEC-16-11：先取一次性令牌再 reveal（令牌消费一次即失效，防重放）；主防线是主进程的
  // 审计留痕 + 冷却，这里只是把「一次点击 = 一次兑换」的语义带上。
  const handleRevealKeys = async () => {
    const revealId = editing?.id
    if (!revealId) {
      setNotice({ ok: false, text: t('provider.saveFirst') })
      return
    }
    // 不在发起时清空：失败必须保留原有掩码值（静默清空会被误读成"密钥本来就是空的"）。
    // 切对象由 startEdit() 重置掩码；这里的 id 守卫保证迟到明文不会写进新服务商。
    try {
      const tok = await window.pocketai.requestProviderRevealToken()
      if (editingIdRef.current !== revealId) return
      if (hasIpcFailed(tok) || !tok.token) {
        setNotice({ ok: false, text: ipcFailText(tok, t('common.unknownError')) })
        return
      }
      const r = await window.pocketai.revealProviderKeys(revealId, tok.token)
      // 两次 await 之间用户可能切换到另一家服务商；迟到的明文一律丢弃。
      if (editingIdRef.current !== revealId) return
      // 同一条合同：失败是 {ok:false}。旧写法会把失败当成"取到了空密钥"，
      // 结果是明文框显示为空并翻成"已显示"状态——**静默假成功**比报错更难查。
      if (hasIpcFailed(r)) {
        setNotice({ ok: false, text: ipcFailText(r, t('common.unknownError')) })
        return
      }
      setKeysText((r.apiKeys ?? []).join('\n'))
      setKeysRevealed(true)
    } catch (e) {
      if (editingIdRef.current === revealId) setNotice({ ok: false, text: errText(e) })
    }
  }

  // SEC-16-11：明文揭示 30s 后自动清除（沿用 clipboard-guard 的 TTL 思路）——
  // 明文在输入框里逗留越久，被旁观者/截图/后续误操作带走的面越大
  useEffect(() => {
    if (!keysRevealed) return
    const timer = setTimeout(() => {
      setKeysText('')
      setKeysRevealed(false)
    }, 30_000)
    return () => clearTimeout(timer)
  }, [keysRevealed])

  const handleSave = async () => {
    if (!editing) return
    if (!editing.name.trim() || !editing.baseUrl.trim()) {
      setNotice({ ok: false, text: t('provider.nameUrlRequired') })
      return
    }
    const baseUrl = editing.baseUrl.trim()
    // 非回环 http 会把 API Key 与整段上下文裸奔在链路上，需用户显式确认后才落库
    if (isPlainRemoteHttp(baseUrl) && !(await confirm({ message: t('provider.plainHttpWarn'), danger: true }))) {
      return
    }
    // 有缓存模型但一个都没启用是合法意图，但不能让人误操作后无感知：保存前二次确认（方案 §5.4）
    if (editing.models.length > 0 && effectiveEnabled.length === 0) {
      const ok = await confirm({ message: t('provider.zeroEnabledConfirm'), danger: true })
      if (!ok) return
    }
    const toSave: ProviderRecord = {
      ...editing,
      baseUrl,
      apiKeys: keysText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
    }
    const saved = await window.pocketai.saveProvider(toSave)
    // B1：未设主密码时主进程拒存新 Key（返回结构化失败，不是异常）
    if (isIpcFail(saved)) {
      setNotice({ ok: false, text: ipcFailText(saved, t('common.unknownError')) })
      return
    }
    setNotice({ ok: true, text: t('provider.saved', { name: saved.name }) })
    await load()
    setEditing(saved)
    setEnabledDirty(false)
    // 保存后回到掩码视图（saved.apiKeys 已是掩码），避免明文长期停留在表单里
    setKeysText(saved.apiKeys.join('\n'))
    setKeysRevealed(false)
  }

  const handleFetchModels = async () => {
    if (!editing || !editing.id) {
      setNotice({ ok: false, text: t('provider.saveFirst') })
      return
    }
    const fetchId = editing.id
    setNotice({ ok: true, text: t('provider.fetching') })
    try {
      const models = await window.pocketai.fetchModels(fetchId)
      // 拉取挂起期间用户可能切到另一家、改名/改启用集，甚至删掉这台；迟到的回包不许把表单跳回去。
      // 失败回包同理：切走之后那句失败属于旧对象，不该挂在新对象的通知上。
      if (editingIdRef.current !== fetchId) return
      // safeHandle 的失败是**返回值不是 rejection**：这条通道成功时返回 string[]，失败时是 {ok:false,error}。
      // 不判形状就把对象写进 editing.models，下一帧 `editing.models.map()` 直接抛 ⇒ **整个应用白屏**
      // （B78 真 Electron 自测就是这么撞到的：一个"拉取模型失败"把界面抹平了）。
      if (!Array.isArray(models)) {
        const why = hasIpcFailed(models) ? ipcFailText(models, t('common.unknownError')) : t('common.unknownError')
        setNotice({ ok: false, text: t('provider.fetchFail', { e: why }) })
        return
      }
      const current = editingRef.current
      if (!current || current.id !== fetchId) return
      // 拉取只替换 models，保留当前草稿的其余字段（含挂起期间改过的名称、Key、启用集）；
      // 新增的「未启用」模型数也按当前启用集算，NULL 口径下全部自动启用 ⇒ 恒为 0。
      const nextEnabledSet = new Set(current.enabledModels ?? models)
      const addedDisabled = models.filter((m) => !nextEnabledSet.has(m)).length
      setEditing((cur) => (cur && cur.id === fetchId ? { ...cur, models } : cur))
      setNotice({
        ok: true,
        text:
          addedDisabled > 0
            ? `${t('provider.fetchOk', { n: models.length })} ${t('provider.fetchAdded', { n: addedDisabled })}`
            : t('provider.fetchOk', { n: models.length })
      })
      await load()
    } catch (e) {
      if (editingIdRef.current === fetchId) setNotice({ ok: false, text: t('provider.fetchFail', { e: errText(e) }) })
    }
  }

  const handleTest = async () => {
    if (!editing?.id) return
    setNotice({ ok: true, text: t('provider.testing') })
    const r = await window.pocketai.testProvider(editing.id)
    setNotice(r.ok ? { ok: true, text: t('provider.testOk', { n: r.modelCount ?? 0 }) } : { ok: false, text: t('provider.testFail', { e: r.error ?? t('common.unknownError') }) })
  }

  const handleDelete = async () => {
    if (!editing?.id) return
    const r = await window.pocketai.deleteProvider(editing.id)
    // 旧写法 await 完就当成功：删不掉也报「已删除」并清空编辑态（139 那一族的第三种形状）
    if (hasIpcFailed(r)) {
      setNotice({ ok: false, text: ipcFailText(r, t('common.unknownError')) })
      return
    }
    setEditing(null)
    setNotice({ ok: true, text: t('provider.deleted') })
    await load()
  }

  return (
    <div className="flex gap-4 h-full">
      {/* 左侧 Provider 列表 */}
      <div className="w-60 shrink-0 flex flex-col">
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-sm font-semibold">{t('provider.title')}</h3>
          <button
            onClick={() => startEdit(null)}
            className="text-xs px-2 py-1 rounded bg-[var(--color-text)] text-[var(--color-surface)] hover:opacity-90"
          >
            {t('provider.add')}
          </button>
        </div>
        <div className="space-y-1 overflow-y-auto">
          {/* §271：读不到就不摆「尚未配置，点击「新增」」那张脸（它说的正是"你一台都没配"） */}
          {providersUnread && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1">
              <LoadFailNotice what={t('common.providersList')} msg={ipcFailText(providersUnread, t('common.unknownError'))} />
              <button
                data-testid="provider-settings-providers-retry"
                className="text-xs underline text-[var(--color-text-muted)]"
                onClick={() => void load()}
              >
                {t('agent.retryRead')}
              </button>
            </div>
          )}
          {providers.length === 0 && !providersUnread && (
            <p className="text-xs text-[var(--color-text-muted)]">{t('provider.empty')}</p>
          )}
          {providers.map((p) => (
            <button
              key={p.id}
              onClick={() => startEdit(p)}
              className={`w-full text-left px-3 py-2 rounded text-sm ${
                editing?.id === p.id ? 'bg-[var(--color-surface-hover)] ring-1 ring-[var(--color-text-weak)]' : 'hover:bg-[var(--color-hover-overlay)]'
              }`}
            >
              <div className="flex items-center gap-2">
                <span className={`w-1.5 h-1.5 rounded-full ${p.enabled ? 'bg-[var(--color-success)]' : 'bg-[var(--color-text-muted)]'}`} />
                <span className="truncate">{p.name}</span>
              </div>
              <div className="text-[11px] text-[var(--color-text-muted)] truncate mt-0.5">
                {t('provider.nModels', { n: p.models.length })}
              </div>
            </button>
          ))}
        </div>
      </div>

      {/* 右侧编辑表单 */}
      <div className="flex-1 overflow-y-auto">
        {!editing ? (
          <div className="flex items-center justify-center h-full text-sm text-[var(--color-text-muted)]">
            {t('provider.selectPrompt')}
          </div>
        ) : (
          <div className="max-w-3xl space-y-4">
            {/* 预设 */}
            <div>
              <label className="block text-xs text-[var(--color-text-muted)] mb-1">{t('provider.presets')}</label>
              <div className="flex flex-wrap gap-1.5">
                {PROVIDER_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    onClick={() => applyPreset(preset)}
                    className="text-[11px] px-2 py-1 rounded border border-[var(--color-border)] hover:border-[var(--rule-strong)]"
                    title={preset.needKey ? t('provider.needKey') : t('provider.noKey')}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            <Field label={t('provider.f.name')}>
              <input
                className="input"
                value={editing.name}
                onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                placeholder={t('provider.f.namePh')}
              />
            </Field>

            <Field label={t('provider.f.type')}>
              <Select
                className="input"
                value={editing.type}
                onChange={(v) => setEditing({ ...editing, type: v as ProviderType })}
                options={[
                  { value: 'openai-compatible', label: t('provider.f.type1') },
                  { value: 'ollama', label: t('provider.f.type2') },
                  { value: 'anthropic', label: t('provider.f.type3') },
                  { value: 'gemini', label: t('provider.f.type4') }
                ]}
              />
            </Field>

            <Field label={t('set.provider.baseUrl')}>
              <input
                className="input font-mono text-xs"
                value={editing.baseUrl}
                onChange={(e) => setEditing({ ...editing, baseUrl: e.target.value })}
              />
            </Field>

            <Field label={t('provider.f.key')}>
              <textarea
                className="input font-mono text-xs min-h-[80px]"
                value={keysText}
                onChange={(e) => setKeysText(e.target.value)}
                placeholder={t('set.provider.apiKeyPlaceholder')}
              />
              <div className="flex items-center gap-2 mt-1">
                {editing.id && editing.apiKeys.length > 0 && !keysRevealed ? (
                  <button
                    onClick={handleRevealKeys}
                    className="chip chip-accent"
                    title={t('provider.revealHint')}
                  >
                    {t('provider.revealKeys')}
                  </button>
                ) : null}
                {editing.apiKeys.length > 0 && !keysRevealed ? (
                  <span className="text-[11px] text-[var(--color-text-muted)]">{t('provider.keysMasked')}</span>
                ) : null}
              </div>
            </Field>

            <Field label={t('provider.f.cached')}>
              {/* §271：那一读失败时每行模型后面那枚徽标整块不出现＝把"读不到判定"演成"这台从没探过"（判定其实存在库里）。
                  那颗「探测能否派活」不是这一发的出口（它是三发真请求，不是重读清单）⇒ 这里给一颗自己的键 */}
              {capsUnread && (
                <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                  <LoadFailNotice what={t('common.capabilityVerdicts')} msg={ipcFailText(capsUnread, t('common.unknownError'))} />
                  <button
                    data-testid="provider-settings-caps-retry"
                    className="text-xs underline text-[var(--color-text-muted)]"
                    onClick={loadCaps}
                  >
                    {t('agent.retryRead')}
                  </button>
                </div>
              )}
              {toolCapsUnread && (
                <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                  <LoadFailNotice what={t('common.toolCapabilityVerdicts')} msg={ipcFailText(toolCapsUnread, t('common.unknownError'))} />
                  <button
                    data-testid="provider-settings-tool-caps-retry"
                    className="text-xs underline text-[var(--color-text-muted)]"
                    onClick={loadToolCaps}
                  >
                    {t('agent.retryRead')}
                  </button>
                </div>
              )}
              {/* 双栏：左=缓存全集（探测仍在这里做），右=启用白名单；移动只在草稿里，保存才落库（方案 §3.1） */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {(() => {
                  const q = modelSearch.trim().toLowerCase()
                  const filtered = q ? editing.models.filter((m) => m.toLowerCase().includes(q)) : editing.models
                  const filteredNotEnabled = filtered.filter((m) => !effectiveEnabled.includes(m)).length
                  return (
                    <div className="flex flex-col rounded border border-[var(--color-border)] bg-[var(--color-input-bg)]">
                      <div className="flex items-center gap-2 px-2 py-1.5 border-b border-[var(--color-border)]">
                        <span className="text-[11px] text-[var(--color-text-muted)] whitespace-nowrap">
                          {t('provider.colAll', { n: editing.models.length })}
                        </span>
                        <input
                          className="input text-[11px] py-0.5 flex-1 min-w-0"
                          value={modelSearch}
                          onChange={(e) => setModelSearch(e.target.value)}
                          placeholder={t('provider.searchModels')}
                        />
                        {q && filteredNotEnabled > 0 && (
                          <button
                            type="button"
                            className="chip chip-accent whitespace-nowrap"
                            onClick={enableFiltered}
                          >
                            {t('provider.enableFiltered', { n: filteredNotEnabled })}
                          </button>
                        )}
                      </div>
                      <div className="h-64 overflow-y-auto p-1.5 space-y-0.5">
                        {editing.models.length === 0 ? (
                          <span className="text-xs text-[var(--color-text-muted)] p-1 block">{t('provider.noCached')}</span>
                        ) : filtered.length === 0 ? (
                          <span className="text-xs text-[var(--color-text-muted)] p-1 block">{t('provider.noModelMatch')}</span>
                        ) : (
                          filtered.map((m) => {
                            const on = effectiveEnabled.includes(m)
                            return (
                              <div
                                key={m}
                                onClick={() => toggleModelEnabled(m)}
                                className="flex items-center gap-1.5 px-1 py-0.5 rounded hover:bg-[var(--color-hover-overlay)] cursor-pointer"
                              >
                                <input
                                  type="checkbox"
                                  checked={on}
                                  onChange={() => toggleModelEnabled(m)}
                                  onClick={(e) => e.stopPropagation()}
                                  aria-label={m}
                                  className="shrink-0"
                                />
                                <span className="text-[11px] font-mono truncate flex-1" title={m}>
                                  {m}
                                </span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    removeModel(m)
                                  }}
                                  title={t('provider.removeModel')}
                                  aria-label={`${t('provider.removeModel')}: ${m}`}
                                  className="opacity-50 hover:opacity-100 leading-none shrink-0"
                                >
                                  ✕
                                </button>
                                {/* 探测徽标不参与启用切换：点「测一下 / 探测能否派活」不得顺带改勾选态（stopPropagation） */}
                                {editing.id && (
                                  <span className="shrink-0" onClick={(e) => e.stopPropagation()}>
                                    <DelegateCapabilityBadge
                                      entry={caps[delegateKey(editing.id, m)]}
                                      probing={probingKey === delegateKey(editing.id, m)}
                                      onProbe={() => {
                                        void probeModel(m)
                                      }}
                                      onStopProbe={() => {
                                        void stopProbe(m)
                                      }}
                                      onToggleDelegation={(on) => {
                                        void toggleDelegation(m, on)
                                      }}
                                    />
                                  </span>
                                )}
                                {editing.id && (
                                  <span className="shrink-0" onClick={(e) => e.stopPropagation()}>
                                    <ToolCapabilityBadge
                                      entry={toolCaps[toolCapabilityKey(editing.id, m)]}
                                      probing={toolProbingKey === toolCapabilityKey(editing.id, m)}
                                      onProbe={() => {
                                        void probeTool(m)
                                      }}
                                      onStopProbe={() => {
                                        void stopToolProbe(m)
                                      }}
                                    />
                                  </span>
                                )}
                              </div>
                            )
                          })
                        )}
                      </div>
                      <div className="px-2 py-1 border-t border-[var(--color-border)] text-[10px] text-[var(--color-text-muted)]">
                        {t('provider.disabledCount', { n: editing.models.length - effectiveEnabled.length })}
                      </div>
                    </div>
                  )
                })()}
                <div className="flex flex-col rounded border border-[var(--color-border)] bg-[var(--color-input-bg)]">
                  <div className="flex items-center gap-2 px-2 py-1.5 border-b border-[var(--color-border)]">
                    <span className="text-[11px] text-[var(--color-text-muted)]">
                      {t('provider.colEnabled', { n: effectiveEnabled.length })}
                    </span>
                    {enabledDirty && (
                      <span
                        data-testid="provider-enabled-unsaved"
                        className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--color-surface-hover)] text-[var(--color-text)]"
                      >
                        {t('provider.unsaved')}
                      </span>
                    )}
                    <button
                      type="button"
                      className="ml-auto text-[11px] underline text-[var(--color-text-muted)] hover:text-[var(--color-danger)] disabled:opacity-40"
                      onClick={disableAllModels}
                      disabled={editing.models.length === 0}
                    >
                      {t('provider.disableAll')}
                    </button>
                  </div>
                  <div className="h-64 overflow-y-auto p-1.5 space-y-0.5">
                    {editing.models.length === 0 ? (
                      <span className="text-xs text-[var(--color-text-muted)] p-1 block">{t('provider.pullFirst')}</span>
                    ) : effectiveEnabled.length === 0 ? (
                      <span className="text-xs text-[var(--color-text-muted)] p-1 block">{t('provider.noEnabledYet')}</span>
                    ) : (
                      effectiveEnabled.map((m) => (
                        <div
                          key={m}
                          className="flex items-center gap-1.5 px-1 py-0.5 rounded hover:bg-[var(--color-hover-overlay)]"
                        >
                          <span className="text-[11px] font-mono truncate flex-1" title={m}>
                            {m}
                          </span>
                          <button
                            type="button"
                            onClick={() => toggleModelEnabled(m)}
                            title={t('provider.disableKeepCached')}
                            aria-label={`${t('provider.disableKeepCached')}: ${m}`}
                            className="opacity-50 hover:opacity-100 leading-none shrink-0"
                          >
                            ←
                          </button>
                        </div>
                      ))
                    )}
                    {staleEnabledCount > 0 && (
                      <p className="text-[10px] text-[var(--color-warning, #d97706)] p-1">
                        {t('provider.enabledStale', { n: staleEnabledCount })}
                      </p>
                    )}
                  </div>
                  <div className="px-2 py-1 border-t border-[var(--color-border)] text-[10px] text-[var(--color-text-muted)]">
                    {t('provider.enabledOfTotal', { n: effectiveEnabled.length, total: editing.models.length })} · {t('provider.draftHint')}
                  </div>
                </div>
              </div>
              {/* 费用口径必须看得见，不能只藏在按钮 title 里：3 发真请求走用户自己的 Key */}
              {editing.models.length > 0 && (
                <p className="mt-1 text-[10px] text-[var(--color-text-muted)]">{t('provider.toolCapFeeHint')}</p>
              )}
            </Field>

            {notice && <Notice ok={notice.ok} text={notice.text} />}
            {dialog}

            <div className="flex gap-2 pt-2">
              <button onClick={handleSave} className="btn-primary">{t('common.save')}</button>
              <button onClick={handleFetchModels} className="btn-ghost">{t('provider.fetch')}</button>
              <button onClick={handleTest} className="btn-ghost">{t('provider.test')}</button>
              {editing.id && (
                <button onClick={handleDelete} className="btn-ghost text-[var(--color-danger)] ml-auto">
                  {t('common.delete')}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

const Field: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div>
    <label className="block text-xs text-[var(--color-text-muted)] mb-1">{label}</label>
    {children}
  </div>
)

export const Notice: React.FC<{ ok: boolean; text: string }> = ({ ok, text }) => (
  <div className={`text-xs px-3 py-2 rounded ${ok ? 'bg-[var(--color-success-bg)] text-[var(--color-success)]' : 'bg-[var(--color-danger-bg)] text-[var(--color-danger)]'}`}>
    {text}
  </div>
)
