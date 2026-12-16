// 快捷浮窗（快捷问答 / 选区助手）渲染层
// 与主窗口共享同一 preload 聊天链路（sendMessage + onChatChunk/Done/Error），
// 事件按 requestId 过滤；本组件只负责 state 映射与渲染。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import { pickDefaultProvider } from '../utils/provider-pick'
import { enabledModelsOf } from '../../../shared/provider-models'
import { ModelPicker } from '../components/ModelPicker'
import { Markdown } from '../modules/chat/Markdown'
import { AttachmentGrid } from '../components/AttachmentGrid'
import { useToast } from '../components/ToastProvider'
import { chatSendFailureText, hasIpcFailed, ipcFailText, logIpcError, reportIpcError, type IpcFailureInput } from '../utils/ipc'
import { LoadFailNotice } from '../components/LoadFailNotice'
import { errText } from '../utils/error'
import { useCopyFeedback } from '../hooks/useCopyFeedback'
import { readFileAsAttachment, MAX_ATTACHMENTS, ATTACHMENT_ACCEPT } from '../components/agent/agent-shared'
import type {
  AssistantRecord,
  ChatAttachment,
  PopupPayload,
  ProviderRecord,
  ScreenshotFailCode,
  ScreenshotRect,
  ScreenshotTarget,
  SelectionAction
} from '../../../shared/types'
import { normalizeRegionRect } from '../../../shared/screenshot'
import {
  SELECTION_ACTIONS,
  composeSelectionPrompt
} from '../utils/selection-actions'

interface Msg {
  role: 'user' | 'assistant'
  content: string
  error?: boolean
  attachments?: ChatAttachment[]
}

const LS_PROVIDER = 'pocketai.popup.provider'
const LS_MODEL = 'pocketai.popup.model'
const MAX_SELECTION_SHOW = 600

// 明显的嵌入/向量模型命名特征（这些不能用于对话，默认选择时跳过）
const EMBED_MODEL_RE = /(^bge[-_]|embed|gte[-_]|e5[-_]|minilm|nomic-embed)/i
const pickChatModel = (models: string[]): string => {
  const saved = localStorage.getItem(LS_MODEL)
  if (saved && models.includes(saved) && !EMBED_MODEL_RE.test(saved)) return saved
  const chat = models.find((m) => !EMBED_MODEL_RE.test(m))
  return chat ?? models[0] ?? ''
}

type Translate = ReturnType<typeof useI18n>['t']

/** 截图失败原因 → 静态四语键（码不直接上屏；不拼动态 key） */
const captureErrorText = (t: Translate, code: ScreenshotFailCode): string => {
  switch (code) {
    case 'unsupported-platform':
      return t('popup.capture.err.unsupportedPlatform')
    case 'locked':
      return t('popup.capture.err.locked')
    case 'no-window':
      return t('popup.capture.err.noWindow')
    case 'permission':
      return t('popup.capture.err.permission')
    case 'empty':
      return t('popup.capture.err.empty')
    case 'black':
      return t('popup.capture.err.black')
    case 'too-large':
      return t('popup.capture.err.tooLarge')
    case 'cancelled':
      return t('popup.capture.err.cancelled')
    case 'failed':
    default:
      return t('popup.capture.err.failed')
  }
}

export const PopupApp: React.FC = () => {
  const { t } = useI18n()
  const toast = useToast()
  const [mode, setMode] = useState<'quick' | 'selection'>('quick')
  const [selection, setSelection] = useState('')
  const [providers, setProviders] = useState<ProviderRecord[]>([])
  // §263 第五面：这三发读过去的失败侧只有一句 `return`（第四面算"接管"，因为流程停了），
  // 而屏上留下的是初值——「一家服务商都没有」、发送键按下去毫无反应（`assistant` 停在 null，
  // `handleSend` 第一句就 `if (!assistant) return`）、点「拉取模型」后下拉仍是空的。
  // 三份原因各挂自己那一发（§257 逐发点名：合并会把读到的那半也说成不可信）。
  const [providersUnread, setProvidersUnread] = useState<{ error?: string } | null>(null)
  const [assistantsUnread, setAssistantsUnread] = useState<{ error?: string } | null>(null)
  const [modelsUnread, setModelsUnread] = useState<{ error?: string } | null>(null)
  // §265 第六面：按「停止」那一发过去是裸发，紧接着一句就把界面改成"已停"；
  // `safeHandle` 下主进程的失败是已 resolve 的 `{ok:false}`，`.catch` 根本不会经过。
  const [stopUnread, setStopUnread] = useState<{ error?: string; requestId?: string } | null>(null)
  // §275：浮窗载荷读取失败追踪（首次拉取失败时挂原因，订阅推送成功后收回）
  const [payloadUnread, setPayloadUnread] = useState<{ error: string } | null>(null)
  const [providerId, setProviderId] = useState(() => localStorage.getItem(LS_PROVIDER) || '')
  const [model, setModel] = useState(() => localStorage.getItem(LS_MODEL) || '')
  const [fetchingModels, setFetchingModels] = useState(false)
  const [assistant, setAssistant] = useState<AssistantRecord | null>(null)
  const [conversationId, setConversationId] = useState<string | null>(null)
  const [messages, setMessages] = useState<Msg[]>([])
  const [input, setInput] = useState('')
  const [streaming, setStreaming] = useState(false)
  /** 待发附件（发送成功后清空；随消息一起持久化） */
  const [attachments, setAttachments] = useState<ChatAttachment[]>([])
  /** P1-4：截图失败原因（常驻到下一次截图/新载荷，不静默） */
  const [captureError, setCaptureError] = useState<ScreenshotFailCode | null>(null)
  /** P1-4：附件栏已满导致截图没放进去时给一句可见提示 */
  const [captureFull, setCaptureFull] = useState(false)
  /** P1-4：📷 双目标菜单展开态 */
  const [captureMenuOpen, setCaptureMenuOpen] = useState(false)
  const [capturing, setCapturing] = useState(false)
  /** P1-4：热键入口先上屏、捕获还在路上（载荷 capturing=true；结果载荷会收掉） */
  const [capturingHotkey, setCapturingHotkey] = useState(false)
  /** P1-4 第二刀：区域框选会话（同一个浮窗临时铺满 display） */
  const [regionDisplay, setRegionDisplay] = useState<{
    x: number; y: number; width: number; height: number; scaleFactor: number
  } | null>(null)
  const [regionStart, setRegionStart] = useState<{ x: number; y: number } | null>(null)
  const [regionEnd, setRegionEnd] = useState<{ x: number; y: number } | null>(null)
  /** applyPayload 的依赖是 []（避免重复拉载荷），附件数量用 ref 读最新值 */
  const attachmentsRef = useRef<ChatAttachment[]>([])
  /** 拖拽进窗悬停计数（子元素 dragenter/leave 成对，计数器防闪烁） */
  const [dragOver, setDragOver] = useState(false)
  const dragCounterRef = useRef(0)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const requestIdRef = useRef<string | null>(null)
  /** 发送同步锁：无会话时 createConversation 是 await，期间 streaming 仍 false，双击会建两个会话并丢消息 */
  const sendBusyRef = useRef(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const selectedProvider = useMemo(
    () => providers.find((p) => p.id === providerId) ?? null,
    [providers, providerId]
  )

  // 浮窗载荷（快捷问答 / 选区文本）：首次拉取 + 后续推送。
  // §321：同一份载荷会被投两次——挂载时 pull 一次（`getPopupPayload`），`did-finish-load` 时主进程
  // 又按缓存 push 一次（`main/popup.ts:246-248`），两条路都喂这个函数，而载荷里那个 `ts`
  // 过去只被写进 ref、全仓没人读 ⇒ 重复投递会把"待自动执行的动作"重新武装一遍，
  // 流式一结束就再发一条用户没要求的请求。现在按内容认同一份载荷（ts＋mode＋text＋action），
  // 重复的那份整个不当数；而**每一份新载荷都重新定义待发动作**——不带 action（快捷键取词那一类）
  // 就是把待发的清掉，否则一个此前没跑成的旧动作会在 provider／模型凑齐的那一刻跑在新文本上。
  const pendingActionRef = useRef<SelectionAction | null>(null)
  const handledPayloadRef = useRef<{ ts: number; mode: string; text: string; action: string; capturing: boolean } | null>(null)
  const applyPayload = useCallback((p: PopupPayload | null) => {
    if (!p) return
    const key = { ts: p.ts, mode: p.mode as string, text: p.text ?? '', action: p.action ?? '', capturing: p.capturing === true }
    const prev = handledPayloadRef.current
    if (prev && prev.ts === key.ts && prev.mode === key.mode && prev.text === key.text && prev.action === key.action && prev.capturing === key.capturing) return
    handledPayloadRef.current = key
    setMode(p.mode)
    setSelection(p.mode === 'selection' ? p.text ?? '' : '')
    pendingActionRef.current = p.mode === 'selection' && p.action && SELECTION_ACTIONS.includes(p.action) ? p.action : null
    // P1-4：热键入口先上屏显示"正在捕获"，结果载荷（带图片或失败原因）负责收掉
    setCapturingHotkey(p.capturing === true)
    // P1-4：截图入口带来的图片进既有附件栏（可见、可删、随下次发送走原链路）；
    // 失败原因同样由新载荷定义，普通快捷问答载荷会把它收掉
    setCaptureError(p.screenshotError ?? null)
    if (p.screenshot) {
      const shot = p.screenshot
      if (attachmentsRef.current.length >= MAX_ATTACHMENTS) {
        setCaptureFull(true)
      } else {
        setCaptureFull(false)
        setAttachments((prev) => [...prev, shot])
      }
    }
    if (p.mode === 'quick') {
      if (focusTimerRef.current) clearTimeout(focusTimerRef.current)
      focusTimerRef.current = setTimeout(() => { taRef.current?.focus() }, 50)
    }
  }, [])

  // ─── 初始化：Provider / 助手 / payload ────────────────────────────
  // §355：清单那两发提成具名 loader（依赖照旧由那个 effect 拿着，这里 `[]` 就够），
  // 因为窄窗里这张脸没有任何"点一下就重发"的入口；载荷那一发**不给键**——`applyPayload` 会把文本写回输入框，
  // 重试等于重放一次有副作用的动作（与绘图页"重跑生成"那处同档假出口）
  const loadProviders = useCallback(() => {
    window.pocketai.listProviders().then((ps) => {
      if (hasIpcFailed(ps)) {
        setProvidersUnread({ error: ps.error })
        return
      }
      setProvidersUnread(null)
      const enabled = ps.filter((p) => p.enabled)
      setProviders(enabled)
      setProviderId((cur) => {
        if (cur && enabled.some((p) => p.id === cur)) return cur
        return pickDefaultProvider(ps)?.id ?? ''
      })
    }).catch((e: unknown) => {
      setProvidersUnread({ error: errText(e, '') })
      logIpcError('popup.listProviders', e)
    })
  }, [])

  const loadAssistants = useCallback(() => {
    window.pocketai.listAssistants().then((as_) => {
      if (hasIpcFailed(as_)) {
        setAssistantsUnread({ error: as_.error })
        return
      }
      setAssistantsUnread(null)
      // 优先「通用问答」（稳定内置 id asst-default，与 ChatModule 默认助手同一口径）；
      // 以前按中文名 /通用问答/ 匹配，名字一旦走 i18n 或用户改名就静默失效
      setAssistant(as_.find((a) => a.id === 'asst-default') ?? as_[0] ?? null)
    }).catch((e: unknown) => {
      setAssistantsUnread({ error: errText(e, '') })
      logIpcError('popup.listAssistants', e)
    })
  }, [])

  useEffect(() => {
    loadProviders()
    loadAssistants()
    void window.pocketai.getPopupPayload().then((v) => {
      if (hasIpcFailed(v)) {
        setPayloadUnread({ error: ipcFailText(v, t('common.unknownError')) })
        return
      }
      setPayloadUnread(null)
      applyPayload(v)
    }).catch((e: unknown) => {
      setPayloadUnread({ error: errText(e, t('common.unknownError')) })
      logIpcError('popup.getPayload', e)
    })
    const unsub = window.pocketai.onPopupPayload((p) => {
      setPayloadUnread(null)
      applyPayload(p)
    })
    return unsub
  }, [applyPayload, loadProviders, loadAssistants])

  // provider/model 持久化 + 自动选中首个模型
  useEffect(() => {
    if (providerId) localStorage.setItem(LS_PROVIDER, providerId)
  }, [providerId])
  useEffect(() => {
    if (model) localStorage.setItem(LS_MODEL, model)
  }, [model])
  useEffect(() => {
    // 启用集口径：自动纠正只在「有效启用模型」里挑（未配置 NULL＝全部；显式白名单下不含未启用项）
    const usable = selectedProvider ? enabledModelsOf(selectedProvider) : []
    if (usable.length > 0) {
      // 未选模型，或之前误存了嵌入模型 / 已停用的模型 → 自动纠正为对话模型
      if (!model || !usable.includes(model) || EMBED_MODEL_RE.test(model)) {
        const next = pickChatModel(usable)
        if (next && next !== model) setModel(next)
      }
    }
  }, [selectedProvider, model])

  // ─── 流式事件（仅接收本窗口发送的 requestId） ──────────────────────
  useEffect(() => {
    const offChunk = window.pocketai.onChatChunk((e) => {
      if (e.requestId !== requestIdRef.current || e.targetIndex !== 0) return
      setMessages((ms) => {
        const next = [...ms]
        const idx = next.findIndex((m, i) => m.role === 'assistant' && i === next.length - 1)
        if (idx >= 0) {
          const cur = next[idx]!
          next[idx] = { ...cur, content: cur.content + e.delta }
        }
        return next
      })
    })
    const offDone = window.pocketai.onChatDone((e) => {
      if (e.requestId !== requestIdRef.current || e.targetIndex !== 0) return
      requestIdRef.current = null
      setStreaming(false)
      setMessages((ms) => {
        const next = [...ms]
        if (next.length) {
          const last = next[next.length - 1]!
          if (last.role === 'assistant') {
            next[next.length - 1] = { ...last, content: e.fullContent || last.content }
          }
        }
        return next
      })
    })
    const offError = window.pocketai.onChatError((e) => {
      if (e.requestId !== requestIdRef.current || e.targetIndex !== 0) return
      requestIdRef.current = null
      setStreaming(false)
      setMessages((ms) => {
        const next = [...ms]
        if (next.length) {
          const last = next[next.length - 1]!
          if (last.role === 'assistant') {
            next[next.length - 1] = { role: 'assistant', content: e.error, error: true }
          }
        }
        return next
      })
    })
    return () => {
      offChunk(); offDone(); offError()
      if (focusTimerRef.current) clearTimeout(focusTimerRef.current)
    }
  }, [])

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight })
  }, [messages])

  const fetchModels = useCallback(async () => {
    if (!providerId || fetchingModels) return
    setFetchingModels(true)
    try {
      const models = await window.pocketai.fetchModels(providerId)
      // §223：不判就把失败对象写进 provider.models（V4-Iter-115 那个空盒子形状），
      // 且 `models.length > 0` 为假 ⇒ 看起来像"这个服务商没有模型"。浮窗内按既有口径保持静默，但不动 state
      if (hasIpcFailed(models)) {
        // §263 第五面：旧写法只 `return`——按钮回到可点、下拉仍是空的，看着像"这家服务商没有模型"
        setModelsUnread({ error: models.error })
        return
      }
      setModelsUnread(null)
      setProviders((ps) => ps.map((p) => (p.id === providerId ? { ...p, models } : p)))
      if (models.length > 0) setModel(models[0]!)
    } catch (e: unknown) {
      // 同一张脸：原因常驻在浮窗里，不只留一句 console（主窗口设置页仍有完整报错，但那是另一扇窗）
      setModelsUnread({ error: errText(e, '') })
      logIpcError('popup.fetchModels', e)
    } finally {
      setFetchingModels(false)
    }
  }, [providerId, fetchingModels])

  // ─── 附件（粘贴 / 拖拽 / 文件选择三入口，规则与主窗 Composer 一致） ─────
  // 附件数量给截图入口读（applyPayload / 📷 都是 [] 依赖的回调，不能闭包捕获 state）
  useEffect(() => {
    attachmentsRef.current = attachments
  }, [attachments])

  const addFiles = useCallback(async (files: FileList | File[]) => {
    const list = Array.from(files)
    if (list.length === 0) return
    let unsupported = 0
    const accepted: ChatAttachment[] = []
    for (const f of list) {
      const att = await readFileAsAttachment(f)
      if (att) accepted.push(att)
      else unsupported++
    }
    if (accepted.length === 0 && unsupported > 0) {
      toast.warning(t('popup.attachUnsupported'))
      return
    }
    setAttachments((prev) => {
      const room = MAX_ATTACHMENTS - prev.length
      if (room <= 0) {
        toast.warning(t('popup.attachLimit', { n: MAX_ATTACHMENTS }))
        return prev
      }
      const next = [...prev, ...accepted.slice(0, room)]
      if (accepted.length > room || unsupported > 0) {
        // 超限/不支持合并为一条提示，避免多文件时 toast 轰炸
        toast.warning(unsupported > 0 ? t('popup.attachUnsupported') : t('popup.attachLimit', { n: MAX_ATTACHMENTS }))
      }
      return next
    })
  }, [t, toast])

  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (e.clipboardData.files && e.clipboardData.files.length > 0) {
      e.preventDefault()
      void addFiles(e.clipboardData.files)
    }
  }

  const onDragEnter = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    dragCounterRef.current += 1
    setDragOver(true)
  }
  const onDragLeave = (e: React.DragEvent) => {
    if (!dragOver) return
    e.preventDefault()
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1)
    if (dragCounterRef.current === 0) setDragOver(false)
  }
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault()
    dragCounterRef.current = 0
    setDragOver(false)
    if (e.dataTransfer.files.length > 0) void addFiles(e.dataTransfer.files)
  }

  const removeAttachment = (idx: number) => {
    setAttachments((prev) => prev.filter((_, i) => i !== idx))
  }

  /**
   * P1-4：浮窗内 📷 入口。主进程会先隐藏浮窗、抓完再显示回来，
   * 所以这里 await 到的结果可以直接进附件栏；失败按原因码上屏。
   */
  const captureFromPopup = useCallback(async (target: ScreenshotTarget, rect?: ScreenshotRect) => {
    setCaptureMenuOpen(false)
    if (capturing) return
    if (attachmentsRef.current.length >= MAX_ATTACHMENTS) {
      setCaptureFull(true)
      return
    }
    setCapturing(true)
    try {
      const r = await window.pocketai.captureScreenshot(target, rect)
      if (!r.ok) {
        // safeHandle 的 `{ok:false,error}` 没有 code，与捕获原因分开：没有 code 就是通道级失败
        const fail = r as { ok: false; code?: ScreenshotFailCode }
        if (!fail.code) logIpcError('popup.captureScreenshot', r)
        setCaptureError(fail.code ?? 'failed')
        return
      }
      setCaptureError(null)
      setCaptureFull(false)
      setAttachments((prev) => (prev.length >= MAX_ATTACHMENTS ? prev : [...prev, r.attachment]))
    } catch (e: unknown) {
      setCaptureError('failed')
      logIpcError('popup.captureScreenshot', e)
    } finally {
      setCapturing(false)
    }
  }, [capturing])

  /** 区域框选：主进程把同一个浮窗铺到当前 display，渲染层只画一层透明画布 */
  const beginRegionSelect = useCallback(async () => {
    setCaptureMenuOpen(false)
    if (capturing || regionDisplay) return
    try {
      const r = await window.pocketai.beginRegionSelect()
      if (!r.ok) {
        setCaptureError(r.error === 'locked' ? 'locked' : 'failed')
        return
      }
      setRegionDisplay(r.display)
      setRegionStart(null)
      setRegionEnd(null)
    } catch (e) {
      setCaptureError('failed')
      logIpcError('popup.beginRegionSelect', e)
    }
  }, [capturing, regionDisplay])

  const cancelRegionSelect = useCallback(async () => {
    setRegionDisplay(null)
    setRegionStart(null)
    setRegionEnd(null)
    setCaptureError('cancelled')
    try {
      await window.pocketai.endRegionSelect()
    } catch (e) {
      logIpcError('popup.endRegionSelect', e)
    }
  }, [])

  const finishRegionSelect = useCallback(async (endPoint?: { x: number; y: number }) => {
    if (!regionDisplay || !regionStart) return
    const end = endPoint ?? regionEnd ?? regionStart
    const rect = normalizeRegionRect(regionStart, end, regionDisplay.width, regionDisplay.height)
    setRegionDisplay(null)
    setRegionStart(null)
    setRegionEnd(null)
    if (rect.width < 4 || rect.height < 4) {
      await cancelRegionSelect()
      return
    }
    await captureFromPopup('region', rect)
  }, [regionDisplay, regionStart, regionEnd, cancelRegionSelect, captureFromPopup])

  // ─── 发送 ─────────────────────────────────────────────────────────
  const send = useCallback(
    async (text: string) => {
      const content = text.trim()
      if ((!content && attachments.length === 0) || streaming || sendBusyRef.current || !providerId || !model) return
      sendBusyRef.current = true
      let convId = conversationId
      try {
        if (!convId) {
          if (!assistant) return
          const conv = await window.pocketai.createConversation(assistant.id)
          // §219：失败不判就带着 undefined 的 convId 往下发消息（下面那个 catch 接不到 resolve 的失败）
          if (hasIpcFailed(conv)) {
            setMessages((ms) => [...ms, { role: 'assistant', content: ipcFailText(conv, t('common.unknownError')), error: true }])
            return
          }
          convId = conv.id
          setConversationId(convId)
        }
      } catch (e) {
        // 创建会话失败：用户主动操作必须有可见反馈（参考 onChatError 形态）
        // input 未清空、streaming 未置 true，用户可重试
        setMessages((ms) => [...ms, { role: 'assistant', content: errText(e, t('common.unknownError')), error: true }])
        return
      } finally {
        // 创建会话窗口结束后 streaming 即将置 true；即便上面提前 return 也必须解锁，否则永久不能发送
        sendBusyRef.current = false
      }
      const rid = `popup_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
      const sentAtts = attachments
      requestIdRef.current = rid
      setStopUnread(null) // §265：上一发"停止没送到"不作数，这一发是新的一轮（陈旧谎报要自己退场）
      setStreaming(true)
      setInput('')
      setAttachments([])
      setMessages((ms) => [
        ...ms,
        { role: 'user', content, attachments: sentAtts.length > 0 ? sentAtts : undefined },
        { role: 'assistant', content: '' }
      ])
      // safeHandle 把 chat:send 的抛错转成 {ok:false} **返回值**：不判返回值就等于没失败过。
      // 浮窗原先是裸 promise（then/catch 都没挂），预算硬阻断时只剩一个永不消失的空气泡（V4-Iter-204）。
      const failSend = (msg: IpcFailureInput): void => {
        requestIdRef.current = null
        setStreaming(false)
        setMessages((ms) => {
          const next = [...ms]
          if (next.length) {
            const last = next[next.length - 1]!
            if (last.role === 'assistant') {
              next[next.length - 1] = { role: 'assistant', content: chatSendFailureText(msg, t) || t('common.unknownError'), error: true }
            }
          }
          return next
        })
      }
      window.pocketai
        .sendMessage({
          requestId: rid,
          conversationId: convId,
          assistantId: assistant?.id ?? null,
          content,
          attachments: sentAtts.length > 0 ? sentAtts : undefined,
          targets: [{ providerId, model }]
        })
        .then((r) => {
          if (hasIpcFailed(r)) failSend(r)
        })
        .catch((e) => failSend(errText(e)))
    },
    [streaming, providerId, model, conversationId, assistant, attachments, t]
  )

  /** 送一次停止并判结果：`{ok:false}` 与 reject **同一张脸**；连 requestId 一起记住，"再送一次"才有对象 */
  const sendAbort = (id: string): void => {
    window.pocketai
      .abortChat(id)
      .then((r) => {
        if (hasIpcFailed(r)) {
          setStopUnread({ error: r.error, requestId: id })
          return
        }
        setStopUnread(null)
      })
      .catch((e: unknown) => {
        setStopUnread({ error: errText(e, ''), requestId: id })
        logIpcError('popup.abortChat', e)
      })
  }

  /**
   * §265 第六面：过去这里是裸发（结果整块丢）＋两句把界面改成"已停"。
   * 现在判它：送不到就单说一句，并给一颗"再送一次"——浮窗收起后停止键就没了，这句得有自己的出口。
   * **界面复位这条一点没动**（不阻断：照常回到可输入态）。
   */
  const stop = () => {
    if (requestIdRef.current) sendAbort(requestIdRef.current)
    requestIdRef.current = null
    setStreaming(false)
  }

  const resetConversation = () => {
    if (streaming) stop()
    setConversationId(null)
    setMessages([])
    setAttachments([])
  }

  // ─── 选区动作 ─────────────────────────────────────────────────────
  const runSelectionAction = useCallback((action: SelectionAction) => {
    const text = selection.trim()
    if (!text || streaming) return
    void send(composeSelectionPrompt(action, text))
  }, [selection, streaming, send])

  // 划词浮条唤起（payload 带 action）：provider/model/助手就绪且非流式时自动跑一次。
  // 快捷键取词入口不带 action，保持「显示芯片等用户选」的旧行为。
  useEffect(() => {
    const pending = pendingActionRef.current
    if (!pending || mode !== 'selection' || streaming) return
    if (!selection.trim() || !assistant || !providerId || !model) return
    pendingActionRef.current = null
    runSelectionAction(pending)
  }, [mode, selection, assistant, providerId, model, streaming, runSelectionAction])

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      void send(input)
    } else if (e.key === 'Escape') {
      if (streaming) {
        // 流式中 Esc 先中止生成（与主窗口 abort 语义一致），非流式才隐藏浮窗
        e.preventDefault()
        stop()
        return
      }
      // 关窗失败无影响：界面静默，但留痕（§224）
      void window.pocketai.hidePopup().catch(reportIpcError('popup.hidePopup'))
    } else if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'n') {
      // Ctrl/⌘+N：清空重开一轮问答（浮窗内局部快捷键，filterShortcutForContext popup 同款语义）
      e.preventDefault()
      resetConversation()
    }
  }

  const canSend = !streaming && !!providerId && !!model
  // 可选模型走启用集口径（未配置 NULL＝全部；显式白名单与 models 求交）
  const models = selectedProvider ? enabledModelsOf(selectedProvider) : []

  return (
    <div
      className="h-screen w-screen p-1.5"
      onDragEnter={onDragEnter}
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault() }}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <div
        className={`relative flex flex-col h-full rounded-xl overflow-hidden border transition-shadow ${
          dragOver ? 'border-[var(--color-text-weak)] ring-2 ring-[var(--color-text-weak)]' : 'border-[var(--color-border)]'
        }`}
        style={{ background: 'var(--color-bg)', boxShadow: '0 12px 40px rgba(0,0,0,.35)' }}
      >
        {dragOver && (
          <div className="absolute inset-0 z-40 flex items-center justify-center bg-[var(--color-text-weak)] bg-opacity-10 pointer-events-none">
            <span className="text-xs font-semibold text-[var(--color-text)]">{t('popup.dropToAttach')}</span>
          </div>
        )}
        {/* 标题栏（可拖拽；按钮必须 no-drag） */}
        <div
          className="flex items-center gap-2 px-3 py-1.5 shrink-0 select-none"
          style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
        >
          <span className="text-xs font-semibold text-[var(--color-text)] truncate">
            {mode === 'selection' ? '🔤 ' : '⚡ '}
            {mode === 'selection' ? t('popup.titleSelection') : t('popup.titleQuick')}
          </span>
          <div className="flex-1" />
          <button
            className="btn-ghost !px-2 !py-0.5 text-xs"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            onClick={resetConversation}
            title={t('popup.newChat')}
          >
            🗑
          </button>
          <button
            className="btn-ghost !px-2 !py-0.5 text-xs"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            onClick={() => void window.pocketai.hidePopup().catch(reportIpcError('popup.hidePopup'))} // 关窗失败无影响，留痕即可
            title={t('popup.close')}
          >
            ✕
          </button>
        </div>

        {/* §263：三句各挂自己那一发，只有真挂掉的那条才出现（窄窗里最多叠三行） */}
        {(providersUnread || assistantsUnread || modelsUnread) && (
          <div className="flex flex-col gap-1 px-3 pb-2 shrink-0">
            {providersUnread && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <LoadFailNotice what={t('common.providersList')} msg={ipcFailText(providersUnread, t('common.unknownError'))} />
                {/* §355：窄窗里没有会重发这一发的东西（那颗下拉只会换选择）*/}
                <button data-testid="popup-providers-read-retry" className="text-xs underline text-[var(--color-text-muted)]" onClick={loadProviders}>
                  {t('agent.retryRead')}
                </button>
              </div>
            )}
            {assistantsUnread && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <LoadFailNotice what={t('common.assistantsList')} msg={ipcFailText(assistantsUnread, t('common.unknownError'))} />
                <button data-testid="popup-assistants-read-retry" className="text-xs underline text-[var(--color-text-muted)]" onClick={loadAssistants}>
                  {t('agent.retryRead')}
                </button>
              </div>
            )}
            {/* §355：模型清单那处**不给键**——同一屏那颗「拉模型」的 onClick 就是 fetchModels（§350 口径：已有出口）；
                载荷那处也不给——applyPayload 会把文本写回输入框，重试＝重放一次有副作用的动作 */}
            {modelsUnread && (
              <LoadFailNotice what={t('common.modelsList')} msg={ipcFailText(modelsUnread, t('common.unknownError'))} />
            )}
            {payloadUnread && (
              <LoadFailNotice what={t('popup.payload')} msg={payloadUnread.error} />
            )}
          </div>
        )}

        {/* §265：这句**独立一块**——不许跟着上面三发读的出现与否一起消失（一句话不能长在别人的判据里，§264 同一条） */}
        {stopUnread && (
          <div role="alert" className="flex items-center gap-2 px-3 pb-2 shrink-0 text-xs text-[var(--color-danger)]">
            <span className="flex-1">{t('common.stopNotSent', { msg: ipcFailText(stopUnread, t('common.unknownError')) })}</span>
            <button
              data-testid="popup-stop-retry"
              onClick={() => { if (stopUnread.requestId) sendAbort(stopUnread.requestId) }}
              className="btn-ghost !px-2 !py-0.5 text-xs"
            >
              {t('agent.retryRead')}
            </button>
          </div>
        )}

        {/* P1-4：热键已按下，先给可见反馈（浮窗先出），捕获完成后由结果载荷替换 */}
        {capturingHotkey && (
          <div
            data-testid="popup-capturing"
            className="px-3 pb-2 shrink-0 text-xs text-[var(--color-text-muted)]"
          >
            {t('popup.capturing')}
          </div>
        )}
        {/* P1-4：截图失败原因（含平台不支持/无窗口/权限/空图/超限），不静默 */}
        {captureError && (
          <div
            role="alert"
            data-testid="popup-capture-error"
            className="px-3 pb-2 shrink-0 text-xs text-[var(--color-danger)]"
          >
            {t('popup.captureFailed', { reason: captureErrorText(t, captureError) })}
          </div>
        )}
        {captureFull && (
          <div data-testid="popup-capture-full" className="px-3 pb-2 shrink-0 text-xs text-[var(--color-danger)]">
            {t('popup.attachLimit', { n: MAX_ATTACHMENTS })}
          </div>
        )}

        {/* 模型选择行：两级选择器（来源 → 型号），面板向上展开（浮窗贴底） */}
        <div
          className="flex items-center gap-1.5 px-3 pb-2 shrink-0"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <div className="flex-1 min-w-0">
            <ModelPicker
              providers={providers}
              value={providerId && model ? `${providerId}:${model}` : ''}
              up
              emptyText={
                providers.length === 0 && !providersUnread
                  ? t('popup.noProvider')
                  : providers.length > 0
                    ? // 空态也要让来源名可见：原双下拉里服务商名一直在场，合并成单触发器后不能把它吞掉
                      `${providers[0]!.name} · ${
                        providers.some((p) => p.models.length > 0) ? t('ms.noEnabledModels') : t('ms.noModels')
                      }`
                    : t('ms.noModels')
              }
              onChange={(pid, m) => {
                setProviderId(pid)
                setModel(m)
              }}
            />
          </div>
          {selectedProvider && models.length === 0 && (
            <button
              className="btn-ghost text-xs shrink-0"
              disabled={fetchingModels || !providerId}
              onClick={fetchModels}
            >
              {fetchingModels ? t('agent.fetching') : t('agent.fetchModels')}
            </button>
          )}
        </div>

        {/* 选区文本 + 动作芯片 */}
        {mode === 'selection' && selection && (
          <div className="px-3 pb-2 shrink-0">
            <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-sidebar)] p-2 text-[11px] text-[var(--color-text-muted)] whitespace-pre-wrap break-words max-h-28 overflow-auto">
              {selection.length > MAX_SELECTION_SHOW
                ? selection.slice(0, MAX_SELECTION_SHOW) + '…'
                : selection}
            </div>
            <div className="flex gap-1.5 mt-1.5 flex-wrap">
              {SELECTION_ACTIONS.map((a) => (
                <button
                  key={a}
                  className="btn-ghost text-xs !py-0.5"
                  disabled={streaming || !canSend}
                  onClick={() => runSelectionAction(a)}
                >
                  {t(`popup.act.${a}`)}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 消息区 */}
        <div ref={scrollRef} className="flex-1 min-h-0 overflow-auto px-3 space-y-2">
          {messages.length === 0 && (
            <div className="h-full flex items-center justify-center text-center text-[11px] text-[var(--color-text-muted)] px-4 leading-relaxed">
              {mode === 'selection'
                ? t('popup.selectionEmptyHint')
                : t('popup.quickEmptyHint')}
            </div>
          )}
          {messages.map((m, i) => (
            <div
              key={i}
              className={`rounded-lg px-2.5 py-1.5 text-xs break-words ${
                m.role === 'user'
                  ? 'bg-[var(--color-surface-hover)] text-[var(--color-text)] ml-6'
                  : m.error
                    ? 'bg-[var(--color-danger-bg)] text-[var(--color-danger)] mr-6'
                    : 'bg-[var(--color-sidebar)] text-[var(--color-text)] mr-6'
              }`}
            >
              {m.role === 'assistant' ? (
                m.content ? (
                  m.error ? (
                    <Markdown content={m.content} />
                  ) : (
                    <AssistantBubble content={m.content} />
                  )
                ) : (
                  <span className="opacity-50">…</span>
                )
              ) : (
                <>
                  {m.content && <span className="whitespace-pre-wrap">{m.content}</span>}
                  {m.attachments && m.attachments.length > 0 && <AttachmentGrid attachments={m.attachments} align="end" />}
                </>
              )}
            </div>
          ))}
        </div>

        {/* 待发附件栏：图片缩略图 / 文本文件名，× 移除 */}
        {attachments.length > 0 && (
          <div className="shrink-0 px-3 pt-2 flex flex-wrap gap-1.5">
            {attachments.map((att, i) => (
              <div key={`${att.name}-${i}`} className="relative group">
                {att.type === 'image' ? (
                  <img src={att.data} alt={att.name} title={att.name} className="w-10 h-10 object-cover rounded-lg border border-[var(--color-border)]" />
                ) : (
                  <div className="h-10 max-w-[140px] flex items-center gap-1 px-1.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-sidebar)] text-[10px] text-[var(--color-text-muted)]">
                    📄 <span className="truncate" title={att.name}>{att.name}</span>
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => removeAttachment(i)}
                  title={t('popup.removeAttachment')}
                  className="absolute -top-1.5 -right-1.5 w-4 h-4 flex items-center justify-center rounded-full bg-[var(--color-danger)] text-[var(--color-on-accent)] text-[9px] leading-none opacity-90 hover:opacity-100"
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        )}

        {/* 输入区 */}
        <div
          className="shrink-0 px-3 py-2 border-t border-[var(--color-border)] flex items-end gap-1.5"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept={ATTACHMENT_ACCEPT}
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files) void addFiles(e.target.files)
              e.target.value = ''
            }}
          />
          <div className="relative shrink-0">
            <button
              type="button"
              data-testid="popup-capture"
              className="btn-ghost text-xs !px-1.5"
              title={t('popup.capture')}
              aria-expanded={captureMenuOpen}
              disabled={capturing}
              onClick={() => setCaptureMenuOpen((v) => !v)}
            >
              {capturing ? '⏳' : '📷'}
            </button>
            {captureMenuOpen && (
              <>
                {/* 点空白收起（浮窗失焦会整体隐藏，这里只处理窗内误触） */}
                <div className="fixed inset-0 z-30" onClick={() => setCaptureMenuOpen(false)} />
                <div className="absolute bottom-full left-0 mb-1 z-40 w-36 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] shadow-lg p-1">
                  <button
                    type="button"
                    data-testid="popup-capture-window"
                    className="btn-ghost w-full !justify-start text-xs"
                    onClick={() => void captureFromPopup('window')}
                  >
                    {t('popup.captureWindow')}
                  </button>
                  <button
                    type="button"
                    data-testid="popup-capture-screen"
                    className="btn-ghost w-full !justify-start text-xs"
                    onClick={() => void captureFromPopup('screen')}
                  >
                    {t('popup.captureScreen')}
                  </button>
                  <button
                    type="button"
                    data-testid="popup-capture-region"
                    className="btn-ghost w-full !justify-start text-xs"
                    onClick={() => void beginRegionSelect()}
                  >
                    {t('popup.captureRegion')}
                  </button>
                </div>
              </>
            )}
          </div>
          <button
            type="button"
            className="btn-ghost text-xs shrink-0 !px-1.5"
            title={t('popup.addAttachment')}
            onClick={() => fileInputRef.current?.click()}
          >
            📎
          </button>
          <textarea
            ref={taRef}
            className="input flex-1 resize-none text-xs leading-relaxed py-1.5 max-h-28"
            rows={1}
            placeholder={t('popup.inputPlaceholder')}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
          />
          {streaming ? (
            <button className="btn-ghost text-xs shrink-0" onClick={stop}>
              {t('popup.stop')}
            </button>
          ) : (
            <button
              className="btn-primary text-xs shrink-0"
              disabled={!canSend || (!input.trim() && attachments.length === 0)}
              onClick={() => void send(input)}
            >
              {t('popup.send')}
            </button>
          )}
        </div>
      </div>

      {regionDisplay && (
        <div
          data-testid="popup-region-overlay"
          role="presentation"
          className="fixed inset-0 z-[9999] cursor-crosshair bg-black/10"
          onMouseDown={(e) => {
            if (e.button !== 0) return
            setRegionStart({ x: e.clientX, y: e.clientY })
            setRegionEnd({ x: e.clientX, y: e.clientY })
          }}
          onMouseMove={(e) => {
            if (regionStart) setRegionEnd({ x: e.clientX, y: e.clientY })
          }}
          onMouseUp={(e) => {
            if (!regionStart) return
            void finishRegionSelect({ x: e.clientX, y: e.clientY })
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') void cancelRegionSelect()
          }}
        >
          <div className="absolute left-1/2 top-4 -translate-x-1/2 rounded-lg bg-[var(--color-surface)] px-3 py-1 text-xs text-[var(--color-text)] shadow-lg">
            {t('popup.regionHint')}
          </div>
          {regionStart && regionEnd && (() => {
            const rect = normalizeRegionRect(regionStart, regionEnd, regionDisplay.width, regionDisplay.height)
            return (
              <div
                data-testid="popup-region-box"
                className="absolute border-2 border-[var(--color-text-weak)] bg-[var(--color-text-weak)] bg-opacity-10"
                style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
              />
            )
          })()}
          <button
            type="button"
            data-testid="popup-region-cancel"
            className="absolute bottom-4 left-1/2 -translate-x-1/2 btn-ghost text-xs"
            onClick={() => void cancelRegionSelect()}
          >
            {t('popup.regionCancel')}
          </button>
        </div>
      )}
    </div>
  )
}

/**
 * assistant 回复气泡：hover 时右上角浮出一键复制按钮。
 * 选区助手工作流闭环——翻译/润色/总结结果一键复制走（浮窗失焦自隐，
 * 用户切到目标窗口粘贴时窗口自然隐藏，无需按钮主动关窗）。
 * 图标与 Markdown 代码块复制按钮同口径；复制模型原文（与代码块复制 raw 一致）。
 */
const AssistantBubble: React.FC<{ content: string }> = ({ content }) => {
  const { t } = useI18n()
  const { copied, copy } = useCopyFeedback()
  const label = copied ? t('common.copied') : t('common.copy')
  return (
    <div className="relative group">
      <Markdown content={content} />
      <button
        type="button"
        title={label}
        aria-label={label}
        onClick={() => void copy(content)}
        className={`absolute -top-2 -right-2 flex h-5 w-5 items-center justify-center rounded-full border border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text-muted)] shadow-sm transition-opacity hover:text-[var(--color-text)] ${
          copied ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
        }`}
      >
        {copied ? (
          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M3 8.5 6.5 12 13 4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ) : (
          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect x="5" y="5" width="8.5" height="8.5" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
            <path d="M3 10.5H2.5A1.5 1.5 0 0 1 1 9V2.5A1.5 1.5 0 0 1 2.5 1H9a1.5 1.5 0 0 1 1.5 1.5V3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        )}
      </button>
    </div>
  )
}
