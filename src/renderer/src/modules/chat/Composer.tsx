import React, { useRef, useState, useCallback, useEffect, useMemo } from 'react'
import { useI18n } from '../../i18n'
import { useToast } from '../../components/ToastProvider'
import { MAX_QUEUE_ITEMS, type AgentQueueItem } from './useAgentQueue'
import { ToolPolicyDialog } from '../../components/agent/ToolPolicyDialog'
import { ComposerPlusMenu } from './ComposerPlusMenu'
import { useAgentToolConfigs } from './useAgentToolConfigs'
import { ShowingDefaultsNotice } from '../../components/ShowingDefaultsNotice'
import { SlashMenu } from '../../components/SlashMenu'
import { MentionMenu, type MentionItem } from '../../components/MentionMenu'
import { SnippetVarsDialog } from '../../components/SnippetVarsDialog'
import { loadHistory, pushHistory } from '../../utils/input-history'
import { extractTemplateVars } from '../../utils/snippet-template'
import {
  getSnippetTrigger,
  snippetToCommand,
  filterSnippetCommands,
  buildBuiltinSlashCommands,
  buildSlashSnippetCommands,
  type SlashCommand
} from '../../utils/snippet-slash'
import { getMentionQuery, filterMentionKbs, filterMentionFiles } from '../../utils/mention'
import type {
  AssistantRecord,
  ChatAttachment,
  ChatTarget,
  KnowledgeBase,
  MessageRecord,
  PromptSnippetRecord,
  ProviderRecord,
  ScreenshotFailCode,
  SkillRecord
} from '../../../../shared/types'
import type { AgentModelExtras } from './useAgentModelExtras'
import { hasIpcFailed, ipcFailText, isIpcFail, logIpcError } from '../../utils/ipc'
import { errText } from '../../utils/error'
import { ATTACHMENT_ACCEPT, MAX_ATTACHMENTS, readFileAsAttachment } from '../../components/agent/agent-shared'

interface Props {
  streaming: boolean
  canSend: boolean
  /** 服务商已配置但一家都没有模型列表：占位文案改说「去拉取模型」 */
  noModels?: boolean
  /** 有缓存模型但一个都没启用：占位文案说「去设置启用」，不说「未配置」 */
  noEnabledModels?: boolean
  onSend: (text: string, attachments?: ChatAttachment[], replyToId?: string | null, kbRefs?: string[]) => void
  onStop: () => void
  /** 当前待回复的引用消息（显示引用条） */
  replyTo?: MessageRecord | null
  /** 取消引用 */
  onCancelReply?: () => void
  /** 草稿归属会话 id（切换时触发旧会话提交 + 新会话回填） */
  draftKey: string
  /** 当前会话已保存的草稿文本（draftKey 变化后生效） */
  draft?: string
  /** 文本每次变化（防抖落库由父级负责；空串=立即清除） */
  onDraftChange?: (text: string) => void
  /** 切换会话：把旧会话最新文本同步交父级立即落库 */
  onDraftCommit?: (convId: string, text: string) => void
  /** 当前会话消息（用于 @ 面板提取最近附件） */
  messages?: MessageRecord[]
  /** 知识库列表（用于 @ 面板） */
  kbs?: KnowledgeBase[]
  /** Agent 模式开关（默认关；状态由父级按会话保存，不写库） */
  agentMode?: boolean
  /** 切换 Agent 模式（流式中禁用） */
  onToggleAgentMode?: () => void
  /** 当前助手 id：工具策略总览按「这个助手到底能用什么」给视角 */
  assistantId?: string
  /** 当前助手（「+」里的知识库/技能绑定写回要整条记录） */
  assistant?: AssistantRecord | null
  onAssistantUpdated?: (a: AssistantRecord) => void
  /** 「+」里的模型级配置（窗口 / 备用 / 文本协议）按主目标读写 */
  providers?: ProviderRecord[]
  targets?: ChatTarget[]
  modelExtras?: AgentModelExtras
  /** P4 批次 0：本会话的运行中排队条（仅「允许调用工具」时产生） */
  queue?: AgentQueueItem[]
  /** 排队条已满：入队/插队按钮禁用并给出上限文案 */
  queueFull?: boolean
  onQueue?: (text: string) => void
  onInterject?: (text: string) => void
  onDropQueued?: (clientRef: string) => void
  onSendQueuedNow?: (clientRef: string) => void
}

export const Composer: React.FC<Props> = ({
  streaming,
  canSend,
  noModels,
  noEnabledModels,
  onSend,
  onStop,
  replyTo,
  onCancelReply,
  draftKey,
  draft,
  onDraftChange,
  onDraftCommit,
  messages = [],
  kbs = [],
  agentMode = false,
  onToggleAgentMode,
  assistantId,
  assistant = null,
  onAssistantUpdated,
  providers = [],
  targets = [],
  modelExtras,
  queue = [],
  queueFull = false,
  onQueue,
  onInterject,
  onDropQueued,
  onSendQueuedNow
}) => {
  const { t } = useI18n()
  const toast = useToast()
  // P4 批次 0：只读工具策略总览（迁自 Agent 壳 P0-3a），入口挂在「允许调用工具」提示行
  const [policyOpen, setPolicyOpen] = useState(false)
  const [text, setText] = useState(draft ?? '')
  const [attachments, setAttachments] = useState<ChatAttachment[]>([])
  const [dragOver, setDragOver] = useState(false)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  // 最新文本镜像：切会话 effect 里提交旧会话草稿时读取（effect 闭包里的 text 是旧值不可靠）
  const textRef = useRef(text)
  // 上一个草稿归属会话：draftKey 变化时先把旧会话文本同步提交
  const prevKeyRef = useRef(draftKey)
  // 当前会话文本是否被用户改过：草稿尚未异步回填就切走时，输入框里的空串只是占位符，
  // 若照常提交会被父级当成「用户清空」删掉该会话已保存的草稿（审计 1.2 竞态）
  const dirtyRef = useRef(false)
  // 输入历史导航：historyRef 惰性加载（首次按 ↑）；navIndex=null=未导航，0=最新一条，越大越早
  const historyRef = useRef<string[] | null>(null)
  const [navIndex, setNavIndex] = useState<number | null>(null)

  // / # 触发片段/指令菜单
  const [slashDismissed, setSlashDismissed] = useState(false)
  const [slashIndex, setSlashIndex] = useState(0)
  // 用户片段（首次触发时惰性拉取；ref 存数据防重复请求，ready 仅作刷新信号）
  const snippetsRef = useRef<PromptSnippetRecord[] | null>(null)
  const [snippetsReady, setSnippetsReady] = useState(0)
  // §268：这两发惰性读失败时以前整组清单**原地消失**（`/` 只剩内置指令、`#` 与 @ 的知识库组空着），
  // 屏上既不说"没读到"也不说"没有"。各挂一句、各给一次重试（重试必须自带：入口是打字，
  // 而 ref 的占位是 §221 量过的"清回 null 就每次渲染重拉、输入框卡死在转圈"，不能靠再打一次字重发）
  const [snippetsFail, setSnippetsFail] = useState<{ error?: string } | null>(null)
  // 片段变量填充态（含 {{var}} 的片段选中后先收集变量再插入）
  const [varSnippet, setVarSnippet] = useState<PromptSnippetRecord | null>(null)

  // @ 触发 mention 面板
  const [mentionDismissed, setMentionDismissed] = useState(false)
  const [mentionIndex, setMentionIndex] = useState(0)
  // 知识库列表（首次触发时惰性拉取）
  const kbsRef = useRef<KnowledgeBase[] | null>(null)
  const [kbsFail, setKbsFail] = useState<{ error?: string } | null>(null)

  // 「+」菜单：输入区唯一的能力入口（附件 / 片段 / 知识库 / 技能 / 模型 / 工具配置）
  const [plusOpen, setPlusOpen] = useState(false)
  const plusBtnRef = useRef<HTMLButtonElement>(null)
  // 助手上下文那两发：点开二级页才惰性拉；null=未读（失败也停在 null ⇒ 再点那一格就是重发）
  const [ctxSkills, setCtxSkills] = useState<SkillRecord[] | null>(null)
  const [ctxKbs, setCtxKbs] = useState<KnowledgeBase[] | null>(null)
  const [ctxSkillsFail, setCtxSkillsFail] = useState<{ error?: string } | null>(null)
  const [ctxKbsFail, setCtxKbsFail] = useState<{ error?: string } | null>(null)
  // 工具配置：只在「允许调用工具」时发那四发读数（普通对话不发）
  const tools = useAgentToolConfigs(agentMode)
  // 「允许调用工具」行的工作目录快捷入口：只显示 basename，完整路径放 title；
  // 未设置/读不到时用中性短提示（读不到的失败句仍由下面那条 alert 负责）
  const workspaceName = tools.workspaceDir
    ? tools.workspaceDir.split(/[\\/]/).filter(Boolean).pop() ?? tools.workspaceDir
    : ''

  // 内置斜杠指令（label/template 随界面语言）
  const builtins = useMemo<SlashCommand[]>(() => buildBuiltinSlashCommands(t), [t])

  // 当前触发态：光标前最后一个 / 或 #（行首/空白后才触发）
  const cursor = taRef.current?.selectionStart ?? text.length
  const triggerInfo = slashDismissed ? null : getSnippetTrigger(text, cursor)
  const slashCommands = useMemo<SlashCommand[]>(() => {
    const snippets = snippetsRef.current ?? []
    if (triggerInfo?.trigger === '#') return snippets.map(snippetToCommand)
    if (triggerInfo?.trigger === '/') return [...builtins, ...buildSlashSnippetCommands(snippets)]
    return []
    // snippetsReady 变化时重建（snippetsRef.current 已更新）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [triggerInfo?.trigger, builtins, snippetsReady])

  const slashFiltered = useMemo(
    () => (triggerInfo ? filterSnippetCommands(slashCommands, triggerInfo.query) : []),
    [triggerInfo, slashCommands]
  )
  const slashMenuOpen = triggerInfo !== null

  // @ 触发态
  const mentionInfo = mentionDismissed ? null : getMentionQuery(text, cursor)
  const mentionItems = useMemo<MentionItem[]>(() => {
    if (!mentionInfo) return []
    const q = mentionInfo.query
    // 最近文件（从当前会话消息附件中提取）
    const recentFiles = filterMentionFiles(messages, q).map((att) => ({
      type: 'recent' as const,
      label: att.name,
      meta: att.type === 'image' ? t('common.image') : t('common.text'),
      value: att.name
    }))
    // 选择新文件
    const newFile = [{ type: 'newFile' as const, label: t('mention.newFile'), value: 'newFile' }]
    // 知识库
    const kbList = filterMentionKbs(kbsRef.current ?? kbs, q).map((kb) => ({
      type: 'kb' as const,
      label: kb.name,
      meta: `${kb.documentCount} ${t('common.docs')}`,
      value: kb.id
    }))
    return [...recentFiles, ...newFile, ...kbList]
  }, [mentionInfo, messages, kbs, t])

  const mentionMenuOpen = mentionInfo !== null

  // 「+ → 最近文件」：与 @ 面板同一份提取（本会话历史附件，按名去重）
  const recentFiles = useMemo(() => filterMentionFiles(messages, ''), [messages])

  // @ 触发词变化时高亮回到第一项
  useEffect(() => {
    setMentionIndex(0)
  }, [mentionInfo?.query])

  // 首次进入 @ 触发态时惰性拉取知识库列表
  const loadKbs = useCallback(() => {
    if (kbsRef.current !== null) return
    kbsRef.current = [] // 占位防并发重复拉取
    window.pocketai.listKnowledgeBases()
      .then((list) => {
        // §221：失败不能把 `{ok:false}` 写进 ref（读它的那句 `.map`／`.find` 崩）。
        // 也**不能**在这里清回 null——这根 effect 的依赖 `mentionInfo` 是每次渲染新建的对象，
        // 清 null 就变成"每次渲染重拉一趟"（真挂载用例里量到过：输入框直接卡死在转圈）
        if (hasIpcFailed(list)) {
          setKbsFail({ error: list.error })
          return
        }
        kbsRef.current = list
        setKbsFail(null)
      })
      .catch((e: unknown) => {
        setKbsFail({ error: errText(e, '') })
        logIpcError('chat.listKnowledgeBases', e)
      })
  }, [])

  useEffect(() => {
    if (mentionInfo) loadKbs()
  }, [mentionInfo, loadKbs])

  // 触发词变化时高亮回到第一项
  useEffect(() => {
    setSlashIndex(0)
  }, [triggerInfo?.query])

  // 首次进入触发态时惰性拉取片段列表
  const loadSnippets = useCallback(() => {
    if (snippetsRef.current !== null) return
    snippetsRef.current = [] // 占位防并发重复拉取
    window.pocketai.listPromptSnippets()
      .then((list) => {
        // §221：失败不写进 ref（读它的那句 `.map` 崩）；不清回 null——那会让这根 effect 每次渲染重拉一趟
        if (hasIpcFailed(list)) {
          setSnippetsFail({ error: list.error })
          setSnippetsReady((n) => n + 1)
          return
        }
        snippetsRef.current = list
        setSnippetsFail(null)
        setSnippetsReady((n) => n + 1)
      })
      .catch((e: unknown) => {
        setSnippetsFail({ error: errText(e, '') })
        setSnippetsReady((n) => n + 1)
        logIpcError('chat.listPromptSnippets', e)
      })
  }, [])

  useEffect(() => {
    if (triggerInfo) loadSnippets()
  }, [triggerInfo, loadSnippets])

  // §268 重试：只有点这句上的键才清占位（effect 那条"非 null 就不重拉"的防重逻辑照旧）
  const retryKbs = (): void => {
    kbsRef.current = null
    loadKbs()
  }
  const retrySnippets = (): void => {
    snippetsRef.current = null
    loadSnippets()
  }

  // 「+ → 技能」那一页：点开才拉；失败停在 null（不写空列表），再点那一格即重发
  const loadCtxSkills = useCallback((force = false) => {
    if (!force && ctxSkills !== null) return
    window.pocketai.listSkills()
      .then((v) => {
        if (hasIpcFailed(v)) {
          setCtxSkillsFail({ error: v.error })
          return
        }
        setCtxSkillsFail(null)
        setCtxSkills(v)
      })
      .catch((e: unknown) => {
        setCtxSkillsFail({ error: errText(e, '') })
        logIpcError('composer.listSkills', e)
      })
  }, [ctxSkills])

  // 「+ → 知识库」那一页：同上，与 @ 面板那一发是两份状态（后者是 ref 快照，这里要随勾选重渲染）
  const loadCtxKbs = useCallback((force = false) => {
    if (!force && ctxKbs !== null) return
    window.pocketai.listKnowledgeBases()
      .then((v) => {
        if (hasIpcFailed(v)) {
          setCtxKbsFail({ error: v.error })
          return
        }
        setCtxKbsFail(null)
        setCtxKbs(v)
      })
      .catch((e: unknown) => {
        setCtxKbsFail({ error: errText(e, '') })
        logIpcError('composer.contextListKnowledgeBases', e)
      })
  }, [ctxKbs])

  const retryCtxSkills = (): void => {
    setCtxSkills(null)
    loadCtxSkills(true)
  }
  const retryCtxKbs = (): void => {
    setCtxKbs(null)
    loadCtxKbs(true)
  }

  /** 「+」里勾/取消助手绑定：整条记录写回，以后端回传为准（196：{ok:false} 不是异常） */
  const toggleAssistantBinding = async (
    field: 'skillIds' | 'knowledgeBaseIds',
    id: string
  ): Promise<void> => {
    if (!assistant) return
    const cur = assistant[field] ?? []
    const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]
    try {
      const saved = await window.pocketai.saveAssistant({ ...assistant, [field]: next })
      if (isIpcFail(saved)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(saved, t('common.unknownError')) }))
        return
      }
      onAssistantUpdated?.(saved)
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
    }
  }

  // draftKey 变化（切会话）或 draft 异步加载到达：提交旧会话 → 回填新会话草稿。
  // 同一次渲染内 draft 已随父级清空为 ''，异步加载完成后再次触发本 effect。
  useEffect(() => {
    if (prevKeyRef.current !== draftKey) {
      // 只提交用户真正编辑过、或已回填出非空文本的旧会话；
      // 空串且未编辑＝草稿还没回填（占位），提交会误删该会话既有草稿
      if (prevKeyRef.current && (dirtyRef.current || textRef.current !== '')) {
        onDraftCommit?.(prevKeyRef.current, textRef.current)
      }
      prevKeyRef.current = draftKey
      dirtyRef.current = false
    }
    setText(draft ?? '')
    textRef.current = draft ?? ''
    setNavIndex(null) // 切会话/草稿回填时退出历史导航，避免 ↑↓ 覆盖草稿
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey, draft])

  /** 更新文本并同步草稿回调（片段插入/历史召回也走这里） */
  const updateText = (next: string) => {
    dirtyRef.current = true
    setText(next)
    textRef.current = next
    onDraftChange?.(next)
  }

  const resize = () => {
    const ta = taRef.current
    if (!ta) return
    ta.style.height = 'auto'
    ta.style.height = Math.min(ta.scrollHeight, 200) + 'px'
  }

  /** 清空输入并同步草稿（入队/插队与正常发送共用） */
  const clearInput = () => {
    updateText('')
    setAttachments([])
    setNavIndex(null)
    onCancelReply?.()
    requestAnimationFrame(() => {
      if (taRef.current) taRef.current.style.height = 'auto'
    })
  }

  /**
   * 运行中排队（P4 批次 0，迁自 Agent 壳 V4-Iter-238）：
   * Enter 等同「入队」；附件不能进队列（队列项只有文本），明说原因而不是静默丢。
   */
  const queueFromInput = (asInterject: boolean) => {
    const trimmed = text.trim()
    if (!trimmed || !canSend) return
    if (attachments.length > 0) {
      toast.error(t('agent.queue.textOnly'))
      return
    }
    if (queueFull) {
      toast.error(t('agent.queue.tooMany', { max: MAX_QUEUE_ITEMS }))
      return
    }
    pushHistory(trimmed)
    if (asInterject) onInterject?.(trimmed)
    else onQueue?.(trimmed)
    clearInput()
  }

  const submit = () => {
    const trimmed = text.trim()
    if ((!trimmed && attachments.length === 0) || !canSend) return
    // 运行中：只有允许调用工具的会话能排队/插队；普通对话维持原来的「运行中不发送」
    if (streaming) {
      if (!agentMode || attachments.length > 0) {
        if (agentMode) toast.error(t('agent.queue.textOnly'))
        return
      }
      queueFromInput(false)
      return
    }
    // 发送前推入历史（只推正文，附件/引用不加入历史）
    if (trimmed) pushHistory(trimmed)
    // 提取 kbRefs（kb 类型附件的 kbId）
    const kbRefs = attachments.filter((a) => a.type === 'kb').map((a) => a.kbId).filter(Boolean) as string[]
    onSend(trimmed, attachments.length > 0 ? attachments : undefined, replyTo?.id ?? null, kbRefs.length > 0 ? kbRefs : undefined)
    // 清空并立即删除草稿（空串走父级立即清除分支，不经防抖）
    updateText('')
    setAttachments([])
    setNavIndex(null)
    onCancelReply?.()
    requestAnimationFrame(() => {
      if (taRef.current) taRef.current.style.height = 'auto'
    })
  }

  // 片段变量填充弹出时保存当时的触发位置，供后续替换区间使用
  const pendingReplaceRef = useRef<{ startPos: number } | null>(null)

  /** 替换区间 [startPos, 当前光标] 为指定内容 */
  const replaceTriggerRange = (content: string, startPos?: number) => {
    const sp = startPos ?? triggerInfo?.startPos
    if (sp === undefined) return
    const cur = taRef.current?.selectionStart ?? text.length
    const next = text.slice(0, sp) + content + text.slice(cur)
    updateText(next)
    requestAnimationFrame(() => {
      const ta = taRef.current
      ta?.focus()
      const pos = sp + content.length
      ta?.setSelectionRange(pos, pos)
      resize()
    })
  }

  /** 选中菜单项：片段含 {{var}} 先弹变量填充层，否则直接替换触发区间 */
  const pickSlashCommand = (index: number) => {
    const cmd = slashFiltered[index]
    if (!cmd) return
    const info = triggerInfo
    if (!info) return
    if (cmd.kind === 'snippet') {
      const snippetId = cmd.name.replace(/^snippet:/, '')
      const snippet = snippetsRef.current?.find((s) => s.id === snippetId)
      if (!snippet) return
      if (extractTemplateVars(snippet.content).length > 0) {
        pendingReplaceRef.current = { startPos: info.startPos }
        setVarSnippet(snippet)
        return
      }
      replaceTriggerRange(snippet.content, info.startPos)
      return
    }
    replaceTriggerRange(`${cmd.template} `, info.startPos)
  }

  /** 选中 @ 菜单项：知识库追加为 kb chip，文件追加为普通附件 */
  const pickMentionItem = (index: number) => {
    const item = mentionItems[index]
    if (!item) return
    const info = mentionInfo
    if (!info) return
    // 先移除触发区间文本（@query）
    const next = text.slice(0, info.startPos) + text.slice(taRef.current?.selectionStart ?? text.length)
    updateText(next)
    if (item.type === 'kb') {
      const kb = (kbsRef.current ?? kbs).find((k) => k.id === item.value)
      if (!kb) return
      const kbAtt: ChatAttachment = {
        type: 'kb',
        name: kb.name,
        mimeType: '',
        size: 0,
        data: '',
        kbId: kb.id
      }
      setAttachments((prev) => [...prev, kbAtt])
    } else if (item.type === 'recent') {
      // 最近文件：从历史消息附件中复制一份
      const found = messages
        .flatMap((m) => m.attachments ?? [])
        .find((a) => a.name === item.value)
      if (found) setAttachments((prev) => [...prev, found])
    }
    // newFile 类型走 fileRef.click()（见下方 onPickNewFile）
    requestAnimationFrame(() => {
      taRef.current?.focus()
      resize()
    })
  }

  /** 选择新文件：触发隐藏 file input */
  const pickMentionNewFile = () => {
    // 先移除触发区间文本
    const info = mentionInfo
    if (info) {
      const next = text.slice(0, info.startPos) + text.slice(taRef.current?.selectionStart ?? text.length)
      updateText(next)
    }
    fileRef.current?.click()
  }

  /** 历史导航：↑ 召回更旧，↓ 更新，Esc 退出；仅限空输入时由 ↑ 进入 */
  const handleKeyDown = (e: React.KeyboardEvent) => {
    // 中文输入法候选期间不劫持任何键
    if (e.nativeEvent.isComposing) return
    // @ 菜单打开时优先处理菜单导航
    if (mentionMenuOpen) {
      if (e.key === 'ArrowDown' && mentionItems.length > 0) {
        e.preventDefault()
        setMentionIndex((i) => (i + 1) % mentionItems.length)
        return
      }
      if (e.key === 'ArrowUp' && mentionItems.length > 0) {
        e.preventDefault()
        setMentionIndex((i) => (i - 1 + mentionItems.length) % mentionItems.length)
        return
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && mentionItems.length > 0) {
        e.preventDefault()
        pickMentionItem(mentionIndex)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setMentionDismissed(true)
        return
      }
    }
    // 斜杠/片段菜单打开时优先处理菜单导航
    if (slashMenuOpen) {
      if (e.key === 'ArrowDown' && slashFiltered.length > 0) {
        e.preventDefault()
        setSlashIndex((i) => (i + 1) % slashFiltered.length)
        return
      }
      if (e.key === 'ArrowUp' && slashFiltered.length > 0) {
        e.preventDefault()
        setSlashIndex((i) => (i - 1 + slashFiltered.length) % slashFiltered.length)
        return
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && slashFiltered.length > 0) {
        e.preventDefault()
        pickSlashCommand(slashIndex)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setSlashDismissed(true)
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      submit()
      return
    }
    // 历史导航：空输入时 ↑ 进入；导航中继续 ↑↓（此时文本非空，须放行 navIndex 分支）
    if (e.key === 'ArrowUp') {
      if (text.trim() === '' || navIndex !== null) {
        if (navIndex === null) {
          const hist = historyRef.current ?? loadHistory()
          if (!historyRef.current) historyRef.current = hist
          if (hist.length > 0) {
            e.preventDefault()
            const idx = hist.length - 1 // 最新一条（索引最大）
            setNavIndex(idx)
            updateText(hist[idx] ?? '')
            requestAnimationFrame(resize)
          }
        } else if (navIndex !== null && navIndex > 0) {
          e.preventDefault()
          const idx = navIndex - 1
          setNavIndex(idx)
          updateText(historyRef.current?.[idx] ?? '')
          requestAnimationFrame(resize)
        }
      }
      return
    }
    if (e.key === 'ArrowDown') {
      if (navIndex !== null && historyRef.current) {
        e.preventDefault()
        if (navIndex < historyRef.current.length - 1) {
          const idx = navIndex + 1
          setNavIndex(idx)
          updateText(historyRef.current[idx] ?? '')
        } else {
          // 最新一条后再按 ↓ 回空串
          setNavIndex(null)
          updateText('')
        }
        requestAnimationFrame(resize)
      }
      return
    }
    if (e.key === 'Escape') {
      if (navIndex !== null) {
        e.preventDefault()
        setNavIndex(null)
        updateText('')
        requestAnimationFrame(resize)
      }
    }
  }

  const handleFiles = useCallback(async (files: FileList | File[]) => {
    const fileArr = Array.from(files)
    const results = await Promise.all(fileArr.map((file) => readFileAsAttachment(file)))
    const valid = results.filter((r): r is ChatAttachment => r !== null)
    if (valid.length < fileArr.length) toast.warning(t('popup.attachUnsupported'))
    if (valid.length === 0) return
    if (valid.length > MAX_ATTACHMENTS - attachments.length) {
      toast.warning(t('popup.attachLimit', { n: MAX_ATTACHMENTS }))
    }
    setAttachments((prev) => [...prev, ...valid].slice(0, MAX_ATTACHMENTS))
  }, [attachments.length, t, toast])

  const handleFilePick = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) handleFiles(e.target.files)
    e.target.value = ''
  }

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault()
    setDragOver(false)
    if (e.dataTransfer.files) handleFiles(e.dataTransfer.files)
  }

  // 粘贴附件：剪贴板带文件（截图工具复制的图片 / 复制的文件）时直接附加，
  // 阻止浏览器把图片路径/二进制塞进文本；纯文本粘贴完全放行
  const handlePaste = (e: React.ClipboardEvent) => {
    const files = e.clipboardData.files
    if (files && files.length > 0) {
      e.preventDefault()
      void handleFiles(files)
    }
  }

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault()
    setDragOver(true)
  }

  const removeAttachment = (idx: number) => {
    setAttachments((prev) => prev.filter((_, i) => i !== idx))
  }

  /** 「+ → 最近文件」选中一份：从历史附件复制一份进来（上限同文件选择 8 份） */
  const addRecentAttachment = (att: ChatAttachment) => {
    setAttachments((prev) => [...prev, att].slice(0, 8))
  }

  const captureFailText = useCallback((code?: ScreenshotFailCode): string => {
    switch (code) {
      case 'unsupported-platform': return t('popup.capture.err.unsupportedPlatform')
      case 'locked': return t('popup.capture.err.locked')
      case 'no-window': return t('popup.capture.err.noWindow')
      case 'permission': return t('popup.capture.err.permission')
      case 'empty': return t('popup.capture.err.empty')
      case 'black': return t('popup.capture.err.black')
      case 'too-large': return t('popup.capture.err.tooLarge')
      case 'cancelled': return t('popup.capture.err.cancelled')
      default: return t('popup.capture.err.failed')
    }
  }, [t])

  /** 「+ → 截图」：主进程抓完直接进附件栏，仍由用户点发送；不自动发、不抢焦点到浮窗 */
  const captureToComposer = useCallback(async (target: 'window' | 'screen') => {
    try {
      const result = await window.pocketai.captureScreenshot(target)
      if (!result.ok) {
        const code = 'code' in result ? result.code : undefined
        if (!code) logIpcError('composer.captureScreenshot', result)
        toast.error(t('popup.captureFailed', { reason: captureFailText(code) }))
        return
      }
      if (attachments.length >= MAX_ATTACHMENTS) {
        toast.warning(t('popup.attachLimit', { n: MAX_ATTACHMENTS }))
        return
      }
      setAttachments((prev) => [...prev, result.attachment].slice(0, MAX_ATTACHMENTS))
      requestAnimationFrame(() => taRef.current?.focus())
    } catch (e) {
      toast.error(t('popup.captureFailed', { reason: captureFailText('failed') }))
      logIpcError('composer.captureScreenshot', e)
    }
  }, [attachments.length, captureFailText, t, toast])

  // 提示词片段：在 textarea 光标处替换选区插入（受控组件，走 setText 而非直接改 DOM）
  const insertAtCursor = (insert: string) => {
    const ta = taRef.current
    const start = ta?.selectionStart ?? text.length
    const end = ta?.selectionEnd ?? start
    const next = text.slice(0, start) + insert + text.slice(end)
    updateText(next)
    requestAnimationFrame(() => {
      ta?.focus()
      const pos = start + insert.length
      ta?.setSelectionRange(pos, pos)
      resize()
    })
  }

  /** 「+ → 提示词片段」选中一条：无变量直接插到光标处，有变量先弹填充层（不经过 / # 触发区间） */
  const pickMenuSnippet = (s: PromptSnippetRecord) => {
    if (extractTemplateVars(s.content).length === 0) {
      insertAtCursor(s.content)
      return
    }
    pendingReplaceRef.current = null
    setVarSnippet(s)
  }

  return (
    <div className="shrink-0 px-4 pb-4 pt-2">
      {policyOpen && (
        <ToolPolicyDialog assistantId={assistantId} onClose={() => setPolicyOpen(false)} />
      )}
      <div className="max-w-3xl mx-auto">
        {/* 附件预览 */}
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-2 mb-1.5">
            {attachments.map((att, i) => (
              <div key={`${i}-${att.type}-${att.name}-${att.size}`} className="relative group flex items-center gap-1.5 bg-[var(--color-sidebar)] border border-[var(--color-border)] rounded-lg pl-1.5 pr-7 py-1 text-xs">
                {att.type === 'image' ? (
                  <img src={att.data} alt={att.name} className="w-6 h-6 rounded object-cover" />
                ) : att.type === 'kb' ? (
                  <span className="text-[var(--color-text-muted)]">📚</span>
                ) : (
                  <span className="text-[var(--color-text-muted)]">📄</span>
                )}
                <span className="max-w-[120px] truncate text-[var(--color-text)]">{att.name}</span>
                <button
                  onClick={() => removeAttachment(i)}
                  className="absolute right-1 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)] hover:text-[var(--color-danger)] leading-none"
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}

        {/* 引用回复条：显示被引用消息的角色+内容预览，可取消 */}
        {replyTo && (
          <div className="flex items-start gap-2 mb-1.5 px-3 py-1.5 rounded-lg bg-[var(--color-hover-overlay)] border-l-2 border-[var(--color-text-weak)]">
            <span className={`shrink-0 text-[10px] px-1.5 py-0.5 rounded ${replyTo.role === 'user' ? 'bg-[var(--color-text)] text-[var(--color-surface)]' : 'bg-[var(--color-border)] text-[var(--color-text-muted)]'}`}>
              {replyTo.role === 'user' ? t('chat.you') : t('chat.assistant')}
            </span>
            <span className="flex-1 text-[12px] text-[var(--color-text-muted)] line-clamp-2 break-all">
              {replyTo.content || t('chat.replyEmpty')}
            </span>
            <button
              onClick={onCancelReply}
              className="shrink-0 text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
              title={t('common.cancel')}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </div>
        )}

        {/* §268：这两发惰性读各挂一句、各带一次重试——各自独立成行，不挂在对方的块里，也不挂在菜单浮层里
            （浮层一关句子就没了＝替这次失败闭嘴；常驻到读到为止才是这句的本分，同 §258／§264 那块口径）。
            键放在 `role="alert"` 那个盒子**外面**：那样那句的 textContent 就是纯句子，用例能整值比（§264 的教训是键在盒子里时 textContent 会带上「重试」二字） */}
        {kbsFail && (
          <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
            <span role="alert" className="text-xs text-[var(--color-danger)]">
              {t('common.loadFailedNamed', { what: t('common.kbList'), msg: ipcFailText(kbsFail, t('common.unknownError')) })}
            </span>
            <button data-testid="composer-kbs-retry" className="text-xs underline text-[var(--color-text-muted)]" onClick={retryKbs}>{t('agent.retryRead')}</button>
          </div>
        )}
        {snippetsFail && (
          <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
            <span role="alert" className="text-xs text-[var(--color-danger)]">
              {t('common.loadFailedNamed', { what: t('common.snippetList'), msg: ipcFailText(snippetsFail, t('common.unknownError')) })}
            </span>
            <button data-testid="composer-snippets-retry" className="text-xs underline text-[var(--color-text-muted)]" onClick={retrySnippets}>{t('agent.retryRead')}</button>
          </div>
        )}

        {ctxKbsFail && (
          <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
            <span role="alert" className="text-xs text-[var(--color-danger)]">
              {t('common.loadFailedNamed', { what: t('common.kbList'), msg: ipcFailText(ctxKbsFail, t('common.unknownError')) })}
            </span>
            <button data-testid="composer-plus-kbs-retry" className="text-xs underline text-[var(--color-text-muted)]" onClick={retryCtxKbs}>{t('agent.retryRead')}</button>
          </div>
        )}
        {ctxSkillsFail && (
          <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
            <span role="alert" className="text-xs text-[var(--color-danger)]">
              {t('common.loadFailedNamed', { what: t('common.skillsList'), msg: ipcFailText(ctxSkillsFail, t('common.unknownError')) })}
            </span>
            <button data-testid="composer-plus-skills-retry" className="text-xs underline text-[var(--color-text-muted)]" onClick={retryCtxSkills}>{t('agent.retryRead')}</button>
          </div>
        )}

        {onToggleAgentMode && (
          <div className="mb-1.5 flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="chat-agent-mode-toggle"
              aria-pressed={agentMode}
              disabled={streaming}
              onClick={onToggleAgentMode}
              title={t('composer.tools.hint')}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                agentMode
                  ? 'border-[var(--color-text-weak)] text-[var(--color-text)] bg-[var(--color-hover-overlay)]'
                  : 'border-[var(--color-border)] text-[var(--color-text-muted)] hover:text-[var(--color-text)]'
              }`}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${agentMode ? 'bg-[var(--color-text-weak)]' : 'bg-[var(--color-text-muted)]'}`} />
              {t('composer.tools.label')}
            </button>
            {agentMode && (
              <button
                type="button"
                data-testid="composer-workspace-chip"
                onClick={() => void tools.pickWorkspace()}
                title={tools.workspaceDir || t('agent.workspacePickTip')}
                className="flex min-w-0 max-w-full items-center gap-1 px-2.5 py-1 rounded-full border border-[var(--color-border)] text-[11px] text-[var(--color-text-muted)] transition-colors hover:text-[var(--color-text)] hover:bg-[var(--color-hover-overlay)] sm:max-w-[18rem]"
              >
                <span aria-hidden>📁</span>
                <span className="min-w-0 truncate">{workspaceName || t('composer.workspacePick')}</span>
              </button>
            )}
            {agentMode && (
              <>
                <span className="text-[11px] text-[var(--color-text-muted)]">{t('composer.tools.hint')}</span>
                <button
                  type="button"
                  onClick={() => setPolicyOpen(true)}
                  title={t('tp.openTip')}
                  data-testid="chat-tool-policy-open"
                  className="text-[11px] underline text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                >
                  {t('tp.open')}
                </button>
              </>
            )}
          </div>
        )}

        {/* 工具配置已收进「+ → 执行设置」。浮层外面只留「读不到」的句子：
            出口＝当场改一次配置（工作目录那一读带同级重试键），同原 ComposerToolConfig 口径 */}
        {agentMode && tools.toolUnread.workspace && (
          <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
            <span role="alert" className="text-[11px] text-[var(--color-danger)]" title={tools.toolUnread.workspace}>
              {t('agent.workspaceUnread')}
            </span>
            <button
              type="button"
              data-testid="chat-tool-config-workspace-retry"
              className="text-[11px] underline text-[var(--color-text-muted)]"
              onClick={() => tools.retryWorkspace()}
            >
              {t('agent.retryRead')}
            </button>
          </div>
        )}
        {agentMode && tools.toolUnread.shell && (
          <ShowingDefaultsNotice what={t('agent.shell.enable')} msg={tools.toolUnread.shell} />
        )}
        {agentMode && tools.toolUnread.webSearch && (
          <ShowingDefaultsNotice what={t('agent.websearch.title')} msg={tools.toolUnread.webSearch} />
        )}
        {agentMode && tools.toolUnread.calendar && (
          <ShowingDefaultsNotice what={t('agent.calendar.title')} msg={tools.toolUnread.calendar} />
        )}

        {/* 运行中排队条（P4 批次 0，迁自 Agent 壳）：条上每一项都还没进正在跑的这一轮 */}
        {queue.length > 0 && (
          <div className="mb-1.5" data-testid="chat-queue-bar">
            <div className="text-[11px] text-[var(--color-text-muted)] mb-1">{t('agent.queue.barTitle')}</div>
            <ul className="flex flex-col gap-1">
              {queue.map((q) => (
                <li
                  key={q.clientRef}
                  className="flex items-center gap-2 text-xs bg-[var(--color-sidebar)] border border-[var(--color-border)] rounded-lg px-2 py-1"
                >
                  <span className="flex-1 truncate" title={q.text}>
                    {q.text}
                  </span>
                  {q.interjecting ? (
                    // 已交给引擎、等它在下个步边界收下；此时撤回禁用——那句话随时可能落库
                    <span
                      className="shrink-0 text-[var(--color-text-muted)]"
                      data-testid={`chat-queue-state-${q.clientRef}`}
                    >
                      {t('agent.queue.interjecting')}
                    </span>
                  ) : (
                    <button
                      className="text-xs shrink-0 underline text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                      onClick={() => onSendQueuedNow?.(q.clientRef)}
                      data-testid={`chat-queue-send-${q.clientRef}`}
                    >
                      {streaming ? t('agent.queue.interject') : t('common.send')}
                    </button>
                  )}
                  <button
                    onClick={() => onDropQueued?.(q.clientRef)}
                    disabled={q.interjecting}
                    title={t('agent.queue.drop')}
                    className="shrink-0 text-[var(--color-text-muted)] hover:text-[var(--color-danger)] disabled:opacity-40"
                    data-testid={`chat-queue-drop-${q.clientRef}`}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div
          className={`relative flex items-end gap-2 bg-[var(--color-bg-secondary)] border rounded-[var(--radius-lg)] shadow-[var(--shadow-soft)] p-2 transition-colors ${
            dragOver ? 'border-[var(--color-text-weak)] ring-2 ring-[var(--color-text-weak)]' : 'border-[var(--rule-strong)] focus-within:border-[var(--color-text-weak)]'
          }`}
          onDrop={handleDrop}
          onDragOver={handleDragOver}
          onDragLeave={() => setDragOver(false)}
          onPaste={handlePaste}
        >
          {/* / # 触发菜单（变量填充层打开时隐藏菜单避免重叠） */}
          {slashMenuOpen && !varSnippet && (
            <SlashMenu
              commands={slashFiltered}
              activeIndex={slashIndex}
              onHover={setSlashIndex}
              onPick={pickSlashCommand}
            />
          )}
          {/* @ 触发菜单 */}
          {mentionMenuOpen && (
            <MentionMenu
              items={mentionItems}
              activeIndex={mentionIndex}
              onHover={setMentionIndex}
              onPick={pickMentionItem}
              onPickNewFile={pickMentionNewFile}
            />
          )}
          {varSnippet && (
            <SnippetVarsDialog
              snippet={varSnippet}
              onCancel={() => {
                setVarSnippet(null)
                pendingReplaceRef.current = null
              }}
              onInsert={(content) => {
                // 「+」那条没有 / # 触发区间（pendingReplaceRef 为 null）⇒ 直接插到光标处
                if (pendingReplaceRef.current) replaceTriggerRange(content, pendingReplaceRef.current.startPos)
                else insertAtCursor(content)
                setVarSnippet(null)
                pendingReplaceRef.current = null
              }}
            />
          )}
          {/* 「+」：输入区唯一的能力入口。原 📎／📝／⚙ 上下文／顶栏三颗徽标都收进这里，不再留第二份 */}
          <button
            ref={plusBtnRef}
            type="button"
            data-testid="composer-plus-open"
            aria-haspopup="menu"
            aria-expanded={plusOpen}
            title={t('composer.plus.title')}
            onClick={() => {
              setPlusOpen((v) => !v)
              if (!plusOpen) loadSnippets()
            }}
            className={`shrink-0 w-9 h-9 flex items-center justify-center rounded-xl transition-colors ${
              plusOpen
                ? 'text-[var(--color-text)] bg-[var(--color-hover-overlay)]'
                : 'text-[var(--color-text-muted)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text)]'
            }`}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
          <ComposerPlusMenu
            open={plusOpen}
            anchorRef={plusBtnRef}
            onClose={() => setPlusOpen(false)}
            onPickFile={() => fileRef.current?.click()}
            onCaptureScreenshot={(target) => void captureToComposer(target)}
            snippets={snippetsRef.current ?? []}
            snippetsUnread={!!snippetsFail}
            onPickSnippet={pickMenuSnippet}
            recentFiles={recentFiles}
            onPickRecent={addRecentAttachment}
            skills={ctxSkills}
            kbs={ctxKbs}
            onLoadSkills={() => loadCtxSkills()}
            onLoadKbs={() => loadCtxKbs()}
            assistantSkillIds={assistant?.skillIds ?? []}
            assistantKbIds={assistant?.knowledgeBaseIds ?? []}
            onToggleSkill={(id) => void toggleAssistantBinding('skillIds', id)}
            onToggleKb={(id) => void toggleAssistantBinding('knowledgeBaseIds', id)}
            builtinAssistant={assistant?.isBuiltin}
            providers={providers}
            primary={targets[0]}
            modelExtras={modelExtras}
            agentMode={agentMode}
            tools={tools}
          />
          <input
            ref={fileRef}
            type="file"
            multiple
            accept={ATTACHMENT_ACCEPT}
            className="hidden"
            onChange={handleFilePick}
          />

          <textarea
            ref={taRef}
            data-chat-composer-input
            value={text}
            onChange={(e) => {
              // 用户主动输入（非导航回填）：退出历史导航，视为新文本
              if (navIndex !== null) setNavIndex(null)
              updateText(e.target.value)
              // 重新进入 / # 触发态时解除 Esc 关闭状态
              if (getSnippetTrigger(e.target.value, e.target.selectionStart) !== null) setSlashDismissed(false)
              resize()
            }}
            onKeyDown={handleKeyDown}
            rows={1}
            placeholder={
              canSend
                ? t('composer.ph')
                : noModels
                  ? t('composer.noModels')
                  : noEnabledModels
                    ? t('composer.noEnabledModels')
                    : t('composer.noProvider')
            }
            className="flex-1 bg-transparent resize-none outline-none text-[var(--chat-font-size)] leading-relaxed px-2 py-1.5 max-h-[200px]"
          />

          {streaming ? (
            agentMode ? (
              // 运行中三键（迁自 Agent 壳 V4-Iter-238）：停止是原来的动作；入队等本轮结束自动发；
              // 立即插队交给引擎，由它在下一个步边界收下（不是打断当前这一步）
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  onClick={() => queueFromInput(false)}
                  disabled={!text.trim() || queueFull}
                  title={queueFull ? t('agent.queue.tooMany', { max: MAX_QUEUE_ITEMS }) : t('agent.queue.enqueueTitle')}
                  className="h-9 px-3 rounded-xl border border-[var(--color-border)] text-sm text-[var(--color-text-muted)] hover:text-[var(--color-text)] hover:bg-[var(--color-hover-overlay)] disabled:opacity-30 disabled:cursor-not-allowed"
                  data-testid="chat-queue-enqueue"
                >
                  {t('agent.queue.enqueue')}
                </button>
                <button
                  onClick={() => queueFromInput(true)}
                  disabled={!text.trim() || queueFull}
                  title={queueFull ? t('agent.queue.tooMany', { max: MAX_QUEUE_ITEMS }) : t('agent.queue.interjectTitle')}
                  className="h-9 px-3 rounded-xl border border-[var(--color-border)] text-sm text-[var(--color-text-muted)] hover:text-[var(--color-text)] hover:bg-[var(--color-hover-overlay)] disabled:opacity-30 disabled:cursor-not-allowed"
                  data-testid="chat-queue-interject"
                >
                  {t('agent.queue.interject')}
                </button>
                <button
                  onClick={onStop}
                  className="shrink-0 h-9 px-4 rounded-xl bg-[var(--color-danger)] hover:opacity-90 text-[var(--color-on-accent)] text-sm font-medium"
                >
                  {t('common.stop')}
                </button>
              </div>
            ) : (
              <button
                onClick={onStop}
                className="shrink-0 h-9 px-4 rounded-xl bg-[var(--color-danger)] hover:opacity-90 text-[var(--color-on-accent)] text-sm font-medium"
              >
                {t('common.stop')}
              </button>
            )
          ) : (
            <button
              onClick={submit}
              disabled={!canSend || (!text.trim() && attachments.length === 0)}
              className="shrink-0 h-9 px-4 rounded-[var(--radius-sm)] bg-[var(--seal-bg)] text-white text-sm font-medium disabled:opacity-30 hover:opacity-90"
            >
              {t('common.send')}
            </button>
          )}
        </div>
        {dragOver && (
          <div className="text-[11px] text-[var(--color-text)] mt-1 text-center">
            {t('chat.dropToAdd')}
          </div>
        )}
      </div>
    </div>
  )
}
