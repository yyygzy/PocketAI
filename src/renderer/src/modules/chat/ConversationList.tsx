import React, { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { useVirtualizer } from '@tanstack/react-virtual'
import type { AssistantRecord, ConversationRecord, ConversationGroupRecord, MessageSearchResult, StarredMessageItem } from '../../../../shared/types'
import { useI18n } from '../../i18n'
import { assistantDisplayName } from '../../utils/assistant-display'
import {
  filterVisibleConversations,
  isAllVisibleSelected,
  matchesToolsFilter,
  selectAllVisibleIds,
  type ToolsFilter
} from './conversation-filter'
import { EmptyState } from '../../components/EmptyState'
import { SidebarSkeleton } from '../../components/Skeleton'
import { LoadFailNotice } from '../../components/LoadFailNotice'
import { useConfirm } from '../../components/ConfirmDialog'
import { MessageSearchResults, relTime } from '../../components/MessageSearchResults'
import { logIpcError, hasIpcFailed, ipcFailText } from '../../utils/ipc'
import { useToast } from '../../components/ToastProvider'
import { formatDateTime } from '../../utils/time'
import { useConversationRuntime, useConversationUnread } from '../../store/conversation-runtime-store'

interface Props {
  conversations: ConversationRecord[]
  /** 活跃列表那一发没读到（§260）：`error` 为空＝拿到了但不是数组 */
  conversationsUnread?: { error?: string } | null
  currentId: string | null
  onSelect: (id: string) => void
  onNew: () => void
  onDelete: (id: string) => void
  onRename?: (id: string, title: string) => void
  onExport?: (id: string) => void
  onExportHtml?: (id: string) => void
  onExportPdf?: (id: string) => void
  onExportEncrypted?: (id: string) => void
  onBatchExport?: (format: 'md' | 'html') => void
  /** 多选导出：把选中的会话（按列表显示顺序）交父级导出 */
  onBatchExportSelected?: (format: 'md' | 'html' | 'pdf', convs: ConversationRecord[]) => void
  /** 批量导出在飞时的逐会话进度（§330：null＝不在飞） */
  batchExportProgress?: { done: number; total: number } | null
  /** 批量删除：选中会话 id 列表交父级执行 */
  onBatchDelete?: (ids: string[]) => void
  /** 归档区会话（底部折叠展示） */
  archivedConversations?: ConversationRecord[]
  /** 归档那一发没读到（§260） */
  archivedUnread?: { error?: string } | null
  /** 活跃列表加载态（A-1）：只在空列表时渲染骨架；缺省按已就绪处理 */
  listState?: 'idle' | 'loading' | 'ready' | 'error'
  onTogglePin?: (id: string, pinned: boolean) => void
  onSetArchived?: (id: string, archived: boolean) => void
  onImport?: () => void
  onImportEncrypted?: () => void
  /** 外部平台记录（ChatGPT/Claude）导入 */
  onImportExternal?: () => void
  /** 搜索结果点击：跳转定位到匹配消息（convId + messageId） */
  onSelectMessage?: (convId: string, messageId: string) => void
  /** 切换消息收藏星标（收藏列表内取消收藏复用） */
  onToggleStar?: (id: string, starred: boolean) => void
  /** 分组文件夹（当前助手维度；仅普通列表态分区，搜索/多选/过滤态平铺） */
  groups?: ConversationGroupRecord[]
  /** 分组那一发没读到（§260：读不到时组会整块不见，那句要说清是「没读到」而不是「你没建过组」） */
  groupsUnread?: { error?: string } | null
  onCreateGroup?: (name: string) => Promise<boolean> | boolean
  onRenameGroup?: (id: string, name: string) => void
  onDeleteGroup?: (id: string) => void
  /** 拖拽/菜单移动会话到组；null=移出分组 */
  onMoveConv?: (convId: string, groupId: string | null) => void
  /** 可选归属助手列表（改归属菜单项用；内置默认助手由父级过滤掉） */
  assistants?: AssistantRecord[]
  /** 改归属助手（assistantId=null 回自由会话；分组按助手过滤，移动会清组） */
  onSetAssistant?: (convId: string, assistantId: string | null) => void
  /** 备注编辑 */
  onSetNote?: (convId: string, note: string | null) => void
  /** §354：三份清单那三发没读到时，父级交下来的重读入口（`useConversationLists` 的 reloadConversations，
   *  一发重拉三份；三句各自配一颗键＝§351 会话栏那条先例，别把三半合并成一句） */
  onReloadLists?: () => void
  /** 嵌入到已有侧栏容器时，去掉自身宽度/边框/背景 */
  embedded?: boolean
}

export const ConversationList: React.FC<Props> = ({
  conversations,
  conversationsUnread,
  listState = 'ready',
  currentId,
  onSelect,
  onNew,
  onDelete,
  onRename,
  onExport,
  onExportHtml,
  onExportPdf,
  onExportEncrypted,
  onBatchExport,
  onBatchExportSelected,
  batchExportProgress,
  onBatchDelete,
  archivedConversations,
  archivedUnread,
  onTogglePin,
  onSetArchived,
  onImport,
  onImportEncrypted,
  onImportExternal,
  onSelectMessage,
  onToggleStar,
  groups,
  groupsUnread,
  onCreateGroup,
  onRenameGroup,
  onDeleteGroup,
  onMoveConv,
  assistants,
  onSetAssistant,
  onSetNote,
  onReloadLists,
  embedded
}) => {
  const { t } = useI18n()
  const toast = useToast()
  const { confirm, dialog } = useConfirm()
  const [search, setSearch] = useState('')
  const [results, setResults] = useState<MessageSearchResult[]>([])
  const [searching, setSearching] = useState(false)
  const [dateFilter, setDateFilter] = useState<'all' | '7d' | '30d' | 'custom'>('all')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')
  const [offset, setOffset] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [showArchived, setShowArchived] = useState(false)
  // 多选导出模式：与搜索态互斥；选中集合用数组保序（导出按列表显示顺序）
  const [selectMode, setSelectMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [deleting, setDeleting] = useState(false)
  // 会话标题过滤（纯前端，与消息搜索互斥）
  const [convFilter, setConvFilter] = useState('')
  // 能力筛选：全部 / 允许工具 / 普通对话（与标题过滤 AND；筛选态不分组）
  const [toolsFilter, setToolsFilter] = useState<ToolsFilter>('all')
  // 收藏列表视图：与搜索/过滤/多选互斥；数据由本组件自持（上限 200 条）
  const [starredMode, setStarredMode] = useState(false)
  const [starredItems, setStarredItems] = useState<StarredMessageItem[]>([])
  const [starredLoading, setStarredLoading] = useState(false)
  const debounceRef = useRef<ReturnType<typeof setTimeout>>()
  // §353：搜索的关联号。debounce 只把"同一串字还没打完"的合并掉，**在飞那发合不掉**——
  // 打字跨过 200ms 就会有两发同名通道在飞，先派发的那条晚回来时，它会把当前关键词的结果整页换成
  // 旧关键词那一页；随后「加载更多」拿的却是当前关键词的下一页 ⇒ 两份关键词的行拼在同一屏里。
  // 自增排在"关键词为空"那道早退**之后**（§348 的顺序纪律），所以纯重渲染不会把在飞那发判成过期。
  const searchGenRef = useRef(0)
  const PAGE = 50

  const exitSelectMode = () => {
    setSelectMode(false)
    setSelectedIds([])
  }

  // Esc 退出多选
  useEffect(() => {
    if (!selectMode) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') exitSelectMode() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [selectMode])

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  // 行回调稳定化：ConvItem 用 React.memo 跳过无关重渲染，回调体从 ref 取最新 props/state，
  // 不会因为 renderConv 每次新建闭包而把整列行全部重画。
  const handlersRef = useRef({
    onSelect, onDelete, onRename, onExport, onExportHtml, onExportPdf, onExportEncrypted,
    onTogglePin, onSetArchived, toggleSelect, onSetNote, onSetAssistant, onMoveConv
  })
  handlersRef.current = {
    onSelect, onDelete, onRename, onExport, onExportHtml, onExportPdf, onExportEncrypted,
    onTogglePin, onSetArchived, toggleSelect, onSetNote, onSetAssistant, onMoveConv
  }
  const callSelect = useCallback((id: string) => handlersRef.current.onSelect(id), [])
  const callDelete = useCallback((id: string) => handlersRef.current.onDelete(id), [])
  const callRename = useCallback((id: string, title: string) => handlersRef.current.onRename?.(id, title), [])
  const callTogglePin = useCallback((id: string, pinned: boolean) => handlersRef.current.onTogglePin?.(id, pinned), [])
  const callSetArchived = useCallback((id: string, archived: boolean) => handlersRef.current.onSetArchived?.(id, archived), [])
  const callToggleSelect = useCallback((id: string) => handlersRef.current.toggleSelect(id), [])
  const callSetNote = useCallback((id: string, note: string | null) => handlersRef.current.onSetNote?.(id, note), [])
  const callSetAssistant = useCallback((id: string, assistantId: string | null) => handlersRef.current.onSetAssistant?.(id, assistantId), [])
  const callMoveConv = useCallback((id: string, groupId: string | null) => handlersRef.current.onMoveConv?.(id, groupId), [])

  const scrollBoxRef = useRef<HTMLDivElement>(null)
  const [viewportHeight, setViewportHeight] = useState(0)
  useEffect(() => {
    const el = scrollBoxRef.current
    if (!el) return
    const update = () => setViewportHeight(el.clientHeight)
    update()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 可见集：标题搜索与能力筛选 AND（筛选态不分组、全选与归档都跟随它）
  const filteredConversations = useMemo(
    () => filterVisibleConversations(conversations, { titleQuery: convFilter, toolsFilter }),
    [conversations, convFilter, toolsFilter]
  )
  // 归档区跟随能力筛选；计数也按筛选后计算，避免「筛了允许工具，归档里还混着普通对话」
  const visibleArchived = useMemo(
    () => (archivedConversations ?? []).filter((c) => matchesToolsFilter(c, toolsFilter)),
    [archivedConversations, toolsFilter]
  )

  // 全选只针对**筛选后的可见集**：筛选「允许工具」时，不能被看不见的普通会话一起选中
  const allSelected = isAllVisibleSelected(filteredConversations, selectedIds)
  const toggleSelectAll = () => {
    setSelectedIds(allSelected ? [] : selectAllVisibleIds(filteredConversations))
  }

  const selectedConvs = filteredConversations.filter((c) => selectedIds.includes(c.id))
  const handleExportSelected = (format: 'md' | 'html' | 'pdf') => {
    if (selectedConvs.length === 0) return
    onBatchExportSelected?.(format, selectedConvs)
    exitSelectMode()
  }

  const handleDeleteSelected = async () => {
    if (selectedConvs.length === 0 || deleting) return
    if (!(await confirm({ message: t('chat.batchDeleteConfirm', { n: selectedConvs.length }), danger: true }))) return
    setDeleting(true)
    try {
      await onBatchDelete?.(selectedConvs.map((c) => c.id))
      exitSelectMode()
    } finally {
      setDeleting(false)
    }
  }

  // 日期筛选 → dateRange 参数
  // 必须是稳定引用：dateRange 进入下面搜索 effect 的依赖，若每次 render 新建对象，
  // effect 内 setResults([]) 会制造新数组并再次触发 render ⇒ 日期筛选后陷入无限循环。
  const dateRange = useMemo(() => {
    if (dateFilter === 'all') return undefined
    if (dateFilter === 'custom') {
      const r: { from?: number; to?: number } = {}
      if (customFrom) r.from = new Date(customFrom).getTime()
      if (customTo) r.to = new Date(customTo).getTime() + 86_400_000 // 含当天全天
      return r
    }
    const days = dateFilter === '7d' ? 7 : 30
    return { from: Date.now() - days * 86_400_000 }
  }, [dateFilter, customFrom, customTo])

  // 搜索（首页）
  useEffect(() => {
    if (!search.trim()) {
      setResults([])
      setHasMore(false)
      return
    }
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(async () => {
      const gen = ++searchGenRef.current
      setSearching(true)
      setOffset(0)
      try {
        const r = await window.pocketai.searchMessages(search.trim(), null, dateRange, 0)
        // §353：迟到那一发属于上一次搜索 ⇒ 一个字都不写（连 toast 也不弹，用户已经在等这一串的新结果）
        if (searchGenRef.current !== gen) return
        // safeHandle 的失败是 resolve 的 {ok:false}：不判就 setResults(对象)，
        // MessageSearchResults.tsx:62 的 `results.length === 0` 为假、67 行 for…of 抛 TypeError ⇒ 侧栏崩
        if (hasIpcFailed(r)) {
          setResults([])
          setHasMore(false)
          toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
          return
        }
        setResults(r)
        setHasMore(r.length === PAGE)
      } catch (e) {
        if (searchGenRef.current !== gen) return
        logIpcError('chat.searchMessages', e)
        setResults([])
      } finally {
        // 在飞状态也只认最新那一号：旧那发把「搜索中」清掉，新那发就在飞却看着像已经结束
        if (searchGenRef.current === gen) setSearching(false)
      }
    }, 200)
    return () => { if (debounceRef.current) clearTimeout(debounceRef.current) }
  }, [search, dateFilter, customFrom, customTo, dateRange])

  // 加载更多
  const loadMore = async () => {
    if (loadingMore || !search.trim()) return
    const gen = searchGenRef.current
    setLoadingMore(true)
    try {
      const next = offset + PAGE
      const r = await window.pocketai.searchMessages(search.trim(), null, dateRange, next)
      // §353：这一页是"点下去那一刻那份关键词"的第 N＋1 页；期间关键词变了 ⇒ 首页那发已经换了整屏，
      // 再把这一页接上去就是两份关键词的行拼在一起，所以整份丢掉（连 offset 都不前进）
      if (searchGenRef.current !== gen) return
      // 失败 ⇒ 保住已有结果、offset 不前进（否则那一页永远丢），并给出提示；不展开失败对象
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        return
      }
      setResults((prev) => [...prev, ...r])
      setOffset(next)
      setHasMore(r.length === PAGE)
    } catch (e) {
      logIpcError('chat.searchMessages.loadMore', e)
    } finally {
      // 这一句**不判代次**：迟到那发的守卫只管写回（结果／offset／hasMore），
      // 把在飞标志也挡住会让「加载更多」永远卡在禁用上——新搜索不会替它清（§348 那条"新守卫自己造失效"）
      setLoadingMore(false)
    }
  }

  const isSearching = search.trim().length > 0

  // ---------- 分组文件夹 ----------
  // 折叠态用「折叠集合」：默认全展开，只记录被手动折叠的组
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set())
  const [dragOverGroup, setDragOverGroup] = useState<string | null>(null) // '__none__'=未分组放置带
  const [creatingGroup, setCreatingGroup] = useState(false)
  const [newGroupName, setNewGroupName] = useState('')
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null)
  const [groupRenameDraft, setGroupRenameDraft] = useState('')
  const newGroupInputRef = useRef<HTMLInputElement>(null)
  const groupRenameRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!creatingGroup) return
    const raf = requestAnimationFrame(() => newGroupInputRef.current?.focus())
    return () => cancelAnimationFrame(raf)
  }, [creatingGroup])
  useEffect(() => {
    if (!renamingGroupId) return
    const raf = requestAnimationFrame(() => { groupRenameRef.current?.focus(); groupRenameRef.current?.select() })
    return () => cancelAnimationFrame(raf)
  }, [renamingGroupId])

  /** 分区仅在普通浏览态生效（搜索/收藏/多选/标题过滤/能力筛选时平铺，便于全局查找） */
  const groupedMode = !isSearching && !starredMode && !selectMode && !convFilter.trim() && toolsFilter === 'all' && !!onMoveConv

  // 置顶优先，其次最近更新
  const convCmp = useCallback(
    (a: ConversationRecord, b: ConversationRecord) =>
      Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt,
    []
  )

  const topConversations = useMemo(
    () => (groupedMode ? filteredConversations.filter((c) => !c.groupId).sort(convCmp) : filteredConversations),
    [groupedMode, filteredConversations, convCmp]
  )
  const groupViews = useMemo(() => {
    if (!groupedMode) return []
    const byGroup = new Map<string, ConversationRecord[]>()
    for (const c of filteredConversations) {
      if (!c.groupId) continue
      const arr = byGroup.get(c.groupId)
      if (arr) arr.push(c); else byGroup.set(c.groupId, [c])
    }
    return (groups ?? [])
      .map((g) => ({ group: g, convs: (byGroup.get(g.id) ?? []).slice().sort(convCmp) }))
      .filter((v) => v.convs.length > 0)
      // 组按组内最近会话排，最近用的在上；无 sort_order 维护
      .sort((a, b) => b.convs[0]!.updatedAt - a.convs[0]!.updatedAt)
  }, [groupedMode, filteredConversations, groups, convCmp])

  // 当前会话所在组自动展开（切会话/移动后保持可见）
  useEffect(() => {
    if (!currentId || !groupedMode) return
    const cur = conversations.find((c) => c.id === currentId)
    if (cur?.groupId) {
      setCollapsedGroups((prev) => {
        if (!prev.has(cur.groupId!)) return prev
        const next = new Set(prev)
        next.delete(cur.groupId!)
        return next
      })
    }
  }, [currentId, conversations, groupedMode])

  const toggleGroupCollapse = (id: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }

  const submitCreateGroup = async () => {
    const name = newGroupName.trim()
    if (!name || !onCreateGroup) { setCreatingGroup(false); return }
    const ok = await onCreateGroup(name)
    if (ok) { setCreatingGroup(false); setNewGroupName('') }
  }

  const submitRenameGroup = async () => {
    const name = groupRenameDraft.trim()
    if (renamingGroupId && name && onRenameGroup) await onRenameGroup(renamingGroupId, name)
    setRenamingGroupId(null)
  }

  /** 拖拽 DnD：会话行 → 文件夹头/未分组带（原生 dataTransfer，同 Sidebar 模式） */
  const onGroupDrop = (e: React.DragEvent, groupId: string | null) => {
    e.preventDefault()
    const convId = e.dataTransfer.getData('application/x-pocketai-conv')
    setDragOverGroup(null)
    if (convId && onMoveConv) {
      const cur = conversations.find((c) => c.id === convId)
      if ((cur?.groupId ?? null) !== groupId) onMoveConv(convId, groupId)
    }
  }

  /** 渲染单个会话行：indented=文件夹内缩进；普通浏览态可拖拽入组（多选/归档不拖） */
  const renderConv = (c: ConversationRecord, indented: boolean, inArchive = false) => (
    <MemoConvItem
      key={c.id}
      conv={c}
      indented={indented}
      inArchive={inArchive}
      isActive={currentId === c.id}
      onSelect={() => callSelect(c.id)}
      onDelete={() => callDelete(c.id)}
      onRename={onRename ? (title) => callRename(c.id, title) : undefined}
      onExport={onExport}
      onExportHtml={onExportHtml}
      onExportPdf={onExportPdf}
      onExportEncrypted={onExportEncrypted}
      onTogglePin={onTogglePin ? (id, pinned) => callTogglePin(id, pinned) : undefined}
      onSetArchived={onSetArchived ? (id, archived) => callSetArchived(id, archived) : undefined}
      selectMode={selectMode}
      checked={selectedIds.includes(c.id)}
      onToggleSelect={() => callToggleSelect(c.id)}
      groups={groups}
      onMoveConv={groupedMode ? (id, groupId) => callMoveConv(id, groupId) : undefined}
      assistants={assistants}
      onSetAssistant={onSetAssistant ? (id, assistantId) => callSetAssistant(id, assistantId) : undefined}
      onSetNote={onSetNote ? (id, note) => callSetNote(id, note) : undefined}
      draggable={groupedMode && !selectMode}
    />
  )

  // 列表拍平成行模型：普通/分组/归档三种区块共用一套渲染，长度过阈值才走窗口化。
  type ListRow =
    | { kind: 'conv'; conv: ConversationRecord; indented: boolean; inArchive: boolean }
    | { kind: 'group'; group: ConversationGroupRecord; convs: ConversationRecord[]; collapsed: boolean; renaming: boolean }
    | { kind: 'ungrouped' }
    | { kind: 'archived' }

  const rows = useMemo<ListRow[]>(() => {
    const out: ListRow[] = []
    if (groupedMode) {
      if (groupViews.length > 0) out.push({ kind: 'ungrouped' })
      for (const c of topConversations) out.push({ kind: 'conv', conv: c, indented: false, inArchive: false })
      for (const { group, convs } of groupViews) {
        const collapsed = collapsedGroups.has(group.id)
        const renaming = renamingGroupId === group.id
        out.push({ kind: 'group', group, convs, collapsed, renaming })
        if (!collapsed && !renaming) {
          for (const c of convs) out.push({ kind: 'conv', conv: c, indented: true, inArchive: false })
        }
      }
    } else {
      for (const c of filteredConversations) out.push({ kind: 'conv', conv: c, indented: false, inArchive: false })
    }
    if (visibleArchived.length > 0) {
      out.push({ kind: 'archived' })
      if (showArchived) {
        for (const c of visibleArchived) out.push({ kind: 'conv', conv: c, indented: false, inArchive: true })
      }
    }
    return out
  }, [groupedMode, groupViews, topConversations, filteredConversations, visibleArchived, collapsedGroups, renamingGroupId, showArchived])

  const rowKey = (row: ListRow, index: number) =>
    row.kind === 'conv'
      ? `conv:${row.conv.id}`
      : row.kind === 'group'
        ? `group:${row.group.id}`
        : `${row.kind}:${index}`

  // jsdom / 未挂载容器 clientHeight=0，保持全量渲染；真实侧栏高度可测且行数够多才开窗口化。
  const useWindowing = rows.length >= 80 && viewportHeight > 0
  const virtualizer = useVirtualizer({
    count: useWindowing ? rows.length : 0,
    getScrollElement: () => scrollBoxRef.current,
    getItemKey: (index) => rowKey(rows[index]!, index),
    estimateSize: (index) => (rows[index]?.kind === 'conv' ? 52 : 30),
    overscan: 8,
    measureElement: (el) => (el instanceof HTMLElement ? el.getBoundingClientRect().height : 52)
  })

  const renderRow = (row: ListRow): React.ReactNode => {
    if (row.kind === 'conv') return renderConv(row.conv, row.indented, row.inArchive)
    if (row.kind === 'ungrouped') {
      return (
        <div
          onDragOver={(e) => { e.preventDefault(); setDragOverGroup('__none__') }}
          onDragLeave={() => setDragOverGroup(null)}
          onDrop={(e) => onGroupDrop(e, null)}
          className={`px-2.5 py-1 text-[10px] uppercase tracking-wide text-[var(--color-text-muted)] rounded ${dragOverGroup === '__none__' ? 'bg-[var(--color-surface-hover)] ring-1 ring-[var(--color-text-weak)]' : ''}`}
        >
          {t('chat.groupUngrouped')}
        </div>
      )
    }
    if (row.kind === 'archived') {
      return (
        <button
          type="button"
          onClick={() => setShowArchived((v) => !v)}
          className="w-full flex items-center gap-1 px-2.5 py-1.5 rounded text-xs text-[var(--color-text-muted)] hover:bg-[var(--color-hover-overlay)]"
        >
          <span className="text-[10px]">{showArchived ? '▼' : '▶'}</span>
          <span>📦 {t('chat.archivedSection', { n: visibleArchived.length })}</span>
        </button>
      )
    }
    const { group, convs, collapsed, renaming } = row
    return (
      <div className="pt-0.5">
        {renaming ? (
          <div className="flex items-center gap-1 px-2 py-1">
            <span className="text-xs">📁</span>
            <input
              ref={groupRenameRef}
              className="flex-1 bg-[var(--color-bg-elevated)] border border-[var(--color-border)] rounded px-1.5 py-1 text-xs outline-none focus:border-[var(--color-text-weak)]"
              value={groupRenameDraft}
              maxLength={40}
              onChange={(e) => setGroupRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submitRenameGroup()
                if (e.key === 'Escape') setRenamingGroupId(null)
              }}
              onBlur={() => void submitRenameGroup()}
            />
          </div>
        ) : (
          <div
            role="button"
            tabIndex={0}
            onClick={() => toggleGroupCollapse(group.id)}
            onKeyDown={(e) => { if (e.target === e.currentTarget && ['Enter', ' '].includes(e.key)) { e.preventDefault(); toggleGroupCollapse(group.id) } }}
            onDragOver={(e) => { e.preventDefault(); setDragOverGroup(group.id) }}
            onDragLeave={() => setDragOverGroup(null)}
            onDrop={(e) => onGroupDrop(e, group.id)}
            className={`group/folder flex items-center gap-1 px-2 py-1.5 rounded text-xs font-medium cursor-pointer select-none ${
              dragOverGroup === group.id
                ? 'bg-[var(--color-surface-hover)] ring-1 ring-[var(--color-text-weak)]'
                : 'hover:bg-[var(--color-hover-overlay)]'
            } text-[var(--color-text)]`}
            title={t('chat.groupDropHint')}
          >
            <span className="text-[10px] w-3 text-[var(--color-text-muted)]">{collapsed ? '▶' : '▼'}</span>
            <span>{collapsed ? '📁' : '📂'}</span>
            <span className="flex-1 truncate">{group.name}</span>
            <span className="text-[10px] text-[var(--color-text-muted)]">{convs.length}</span>
            <span className="hidden group-hover/folder:flex items-center gap-1">
              <button
                type="button"
                className="text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                title={t('chat.groupRename')}
                onClick={(e) => {
                  e.stopPropagation()
                  setGroupRenameDraft(group.name)
                  setRenamingGroupId(group.id)
                }}
              >✏️</button>
              <button
                type="button"
                className="text-[var(--color-text-muted)] hover:text-[var(--color-danger)]"
                title={t('chat.groupDelete')}
                onClick={(e) => {
                  e.stopPropagation()
                  void confirm({ message: t('chat.groupDeleteConfirm', { name: group.name }), danger: true }).then((ok) => {
                    if (ok) onDeleteGroup?.(group.id)
                  })
                }}
              >🗑</button>
            </span>
          </div>
        )}
      </div>
    )
  }

  // 收藏列表：进入时拉取一次（上限 200）；退出清空状态回会话列表
  const loadStarred = async () => {
    setStarredLoading(true)
    try {
      const starred = await window.pocketai.listStarredMessages(200)
      // §223：失败对象写进 starredItems ⇒ 星标面板那句 `starredItems.map` 当场 TypeError（面板整块红）；
      // 与下面 catch 同口径：留痕＋退回空清单
      if (hasIpcFailed(starred)) {
        logIpcError('chat.listStarredMessages', new Error(ipcFailText(starred, t('common.unknownError'))))
        setStarredItems([])
        return
      }
      setStarredItems(starred)
    } catch (e) {
      logIpcError('chat.listStarredMessages', e)
      setStarredItems([])
    } finally {
      setStarredLoading(false)
    }
  }

  const toggleStarredMode = () => {
    if (starredMode) {
      setStarredMode(false)
      return
    }
    // 模式互斥：清搜索/过滤/多选（与导出处同手法）
    setSearch('')
    setConvFilter('')
    setSelectedIds([])
    setSelectMode(false)
    setStarredMode(true)
    void loadStarred()
  }

  // 收藏列表内取消收藏：上行通知父级同步气泡状态，本地从列表移除
  const handleUnstar = (id: string) => {
    onToggleStar?.(id, false)
    setStarredItems((prev) => prev.filter((m) => m.id !== id))
  }

  // A-1：首次进入与切换助手时都属于 pending（idle 也按 pending 处理，避免先闪一下「暂无会话」）
  const listPending = listState === 'idle' || listState === 'loading'

  return (
    <div className={embedded ? 'flex flex-col h-full min-h-0' : 'w-[272px] shrink-0 flex flex-col bg-[var(--color-sidebar)] border-r border-[var(--color-border)]'}>
      {/* 搜索框（收藏视图态隐藏） */}
      <div className="p-2 space-y-2">
        {!starredMode && (
        <div className="relative">
          <input
            data-chat-search-input
            className="input text-xs pl-7"
            placeholder={t('chat.searchPlaceholder')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {search && (
            <button
              className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)] hover:text-[var(--color-text)] text-xs"
              onClick={() => setSearch('')}
            >×</button>
          )}
        </div>
        )}
        {/* 会话标题过滤（仅非消息搜索态且非多选态且非收藏态显示） */}
        {!isSearching && !selectMode && !starredMode && (
          <div className="relative">
            <input
              className="input text-xs pl-7"
              placeholder={t('chat.filterConversations')}
              value={convFilter}
              onChange={(e) => setConvFilter(e.target.value)}
            />
            {convFilter && (
              <button
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)] hover:text-[var(--color-text)] text-xs"
                onClick={() => setConvFilter('')}
              >×</button>
            )}
          </div>
        )}
        {/* 能力筛选：全部 / 允许工具 / 普通对话（与标题过滤 AND；搜索/收藏态保持原平铺行为） */}
        {!isSearching && !starredMode && (
          <div className="flex flex-wrap gap-1">
            {([
              { value: 'all', label: t('chat.tools.filter.all') },
              { value: 'tools', label: t('chat.tools.filter.tools') },
              { value: 'plain', label: t('chat.tools.filter.plain') }
            ] as const).map(({ value, label }) => (
              <button
                key={value}
                type="button"
                aria-pressed={toolsFilter === value}
                onClick={() => setToolsFilter(value)}
                className={`text-[10px] px-1.5 py-0.5 rounded ${
                  toolsFilter === value
                    ? 'bg-[var(--color-text)] text-[var(--color-surface)]'
                    : 'text-[var(--color-text-muted)] hover:text-[var(--color-text)]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {/* §330：批量导出在飞时逐会话进度（多选那一条一点就退多选态，进度只能挂在常驻的这一格） */}
        {batchExportProgress && (
          <div data-export-batch-progress className="text-[11px] text-[var(--color-text-muted)] px-0.5">
            {t('chat.exportBatchProgress', { done: batchExportProgress.done, total: batchExportProgress.total })}
          </div>
        )}
        {/* 工具栏两行布局：主行（新对话+批量导出）/ 次行（导入·加密导入·收藏·建组），
            避免单行塞 6 个 nowrap 按钮溢出窄栏（flex-1 被压扁致文字竖排） */}
        <div className="flex flex-col gap-1">
          <div className="flex gap-1">
            {selectMode ? (
              <>
                <button
                  onClick={toggleSelectAll}
                  className="flex-1 text-xs px-2 py-2 rounded border border-[var(--color-border)] hover:border-[var(--rule-strong)] text-[var(--color-text)]"
                >
                  {t('common.selectAll')}{allSelected ? ' ✓' : ''}
                </button>
                <button
                  onClick={exitSelectMode}
                  className="text-xs px-2 py-2 rounded border border-[var(--color-border)] hover:border-[var(--rule-strong)] text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                >{t('common.cancel')}</button>
              </>
            ) : (
              <>
                <button
                  onClick={onNew}
                  className="flex-1 text-sm px-3 py-2 rounded bg-[var(--color-text)] text-[var(--color-surface)] hover:opacity-90 font-medium"
                >
                  {t('chat.newConversation')}
                </button>
                {onBatchExport && (
                  <ExportMenu
                    triggerTitle={t('chat.exportBatch')}
                    triggerContent="📤"
                    triggerClassName="text-xs px-2 py-2 rounded border border-[var(--color-border)] hover:border-[var(--rule-strong)] text-[var(--color-text-muted)] hover:text-[var(--color-text)] whitespace-nowrap"
                    items={[
                      { key: 'md', label: t('chat.exportBatchMd') },
                      { key: 'html', label: t('chat.exportBatchHtml') },
                      ...(onBatchExportSelected ? [{ key: 'multi', label: t('chat.exportMulti') }] : [])
                    ]}
                    onPick={(k) => {
                      if (k === 'multi') {
                        setSearch('')
                        setSelectedIds([])
                        setSelectMode(true)
                      } else {
                        onBatchExport(k as 'md' | 'html')
                      }
                    }}
                  />
                )}
              </>
            )}
          </div>
          {!selectMode && (
            <div className="flex gap-1 flex-wrap">
              {onImport && (
                <button
                  onClick={onImport}
                  className="flex-1 text-xs px-2 py-2 rounded border border-[var(--color-border)] hover:border-[var(--rule-strong)] text-[var(--color-text-muted)] hover:text-[var(--color-text)] whitespace-nowrap"
                  title={t('chat.import')}
                >⬇ {t('chat.importShort')}</button>
              )}
              {onImportEncrypted && (
                <button
                  onClick={onImportEncrypted}
                  className="text-xs px-2 py-2 rounded border border-[var(--color-border)] hover:border-[var(--rule-strong)] text-[var(--color-text-muted)] hover:text-[var(--color-text)] whitespace-nowrap"
                  title={t('chat.importEncrypted')}
                >🔐 {t('chat.importEncryptedShort')}</button>
              )}
              {onImportExternal && (
                <button
                  onClick={onImportExternal}
                  className="text-xs px-2 py-2 rounded border border-[var(--color-border)] hover:border-[var(--rule-strong)] text-[var(--color-text-muted)] hover:text-[var(--color-text)] whitespace-nowrap"
                  title={t('chat.importExternal')}
                >🌐 {t('chat.importExternalShort')}</button>
              )}
              {onToggleStar && (
                <button
                  onClick={toggleStarredMode}
                  className={`text-xs px-2 py-2 rounded border whitespace-nowrap ${starredMode ? 'border-[var(--color-text-weak)] text-[var(--color-text)]' : 'border-[var(--color-border)] hover:border-[var(--rule-strong)] text-[var(--color-text-muted)] hover:text-[var(--color-text)]'}`}
                  title={t('chat.starredList')}
                  aria-pressed={starredMode}
                >⭐</button>
              )}
              {onCreateGroup && !isSearching && (
                <button
                  onClick={() => { setCreatingGroup(true); setNewGroupName('') }}
                  className="text-xs px-2 py-2 rounded border border-[var(--color-border)] hover:border-[var(--rule-strong)] text-[var(--color-text-muted)] hover:text-[var(--color-text)] whitespace-nowrap"
                  title={t('chat.groupNew')}
                  aria-label={t('chat.groupNew')}
                >📁＋</button>
              )}
            </div>
          )}
        </div>
        {isSearching && (
          <div className="flex flex-wrap gap-1">
            {(['all', '7d', '30d', 'custom'] as const).map((f) => (
              <button
                key={f}
                onClick={() => setDateFilter(f)}
                className={`text-[10px] px-1.5 py-0.5 rounded ${dateFilter === f ? 'bg-[var(--color-text)] text-[var(--color-surface)]' : 'text-[var(--color-text-muted)] hover:text-[var(--color-text)]'}`}
              >
                {t(`chat.searchDate${f === 'all' ? 'All' : f === '7d' ? '7d' : f === '30d' ? '30d' : 'Custom'}`)}
              </button>
            ))}
          </div>
        )}
        {isSearching && dateFilter === 'custom' && (
          <div className="flex gap-1 text-[10px]">
            <input type="date" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} className="input text-[10px] px-1 py-0.5 flex-1" />
            <input type="date" value={customTo} onChange={(e) => setCustomTo(e.target.value)} className="input text-[10px] px-1 py-0.5 flex-1" />
          </div>
        )}
      </div>

      {/* 收藏列表 / 搜索结果区 / 会话列表 */}
      <div ref={scrollBoxRef} className="flex-1 overflow-y-auto px-2 pb-2 space-y-0.5">
        {starredMode ? (
          <StarredResults
            items={starredItems}
            loading={starredLoading}
            onSelectMessage={(convId, msgId) => {
              onSelectMessage ? onSelectMessage(convId, msgId) : onSelect(convId)
            }}
            onUnstar={handleUnstar}
          />
        ) : isSearching ? (
          <MessageSearchResults
            results={results}
            searching={searching}
            query={search}
            hasMore={hasMore}
            loadingMore={loadingMore}
            onSelectConv={onSelect}
            onSelectMessage={(convId, msgId) => {
              onSelectMessage ? onSelectMessage(convId, msgId) : onSelect(convId)
            }}
            onLoadMore={loadMore}
          />
        ) : (
          <>
            {/* §260：三份读各说各的（§257／§259 的逐发点名口径）——活跃读到而归档没读到，
                不该把读到的那份也说成不可信；点不出名的整屏「读不到」更会把半屏好数据冤枉掉 */}
            {conversationsUnread && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <LoadFailNotice
                  what={t('chat.conversationsList')}
                  msg={ipcFailText(conversationsUnread, t('common.unknownError'))}
                />
                <button data-testid="conv-list-read-retry" className="text-xs underline text-[var(--color-text-muted)]" onClick={onReloadLists}>
                  {t('agent.retryRead')}
                </button>
              </div>
            )}
            {archivedUnread && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <LoadFailNotice
                  what={t('chat.archivedList')}
                  msg={ipcFailText(archivedUnread, t('common.unknownError'))}
                />
                <button data-testid="archived-list-read-retry" className="text-xs underline text-[var(--color-text-muted)]" onClick={onReloadLists}>
                  {t('agent.retryRead')}
                </button>
              </div>
            )}
            {groupsUnread && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <LoadFailNotice
                  what={t('chat.groupsList')}
                  msg={ipcFailText(groupsUnread, t('common.unknownError'))}
                />
                <button data-testid="groups-list-read-retry" className="text-xs underline text-[var(--color-text-muted)]" onClick={onReloadLists}>
                  {t('agent.retryRead')}
                </button>
              </div>
            )}

            {/* 新建文件夹内联输入行 */}
            {creatingGroup && (
              <div className="flex items-center gap-1 px-2 py-1.5 mb-0.5 rounded bg-[var(--color-hover-overlay)]">
                <span className="text-xs">📁</span>
                <input
                  ref={newGroupInputRef}
                  className="flex-1 bg-[var(--color-bg-elevated)] border border-[var(--color-border)] rounded px-1.5 py-1 text-xs outline-none focus:border-[var(--color-text-weak)]"
                  placeholder={t('chat.groupNamePh')}
                  value={newGroupName}
                  maxLength={40}
                  onChange={(e) => setNewGroupName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submitCreateGroup()
                    if (e.key === 'Escape') { setCreatingGroup(false); setNewGroupName('') }
                  }}
                  onBlur={() => { if (!newGroupName.trim()) setCreatingGroup(false) }}
                />
              </div>
            )}

            {listPending && conversations.length === 0 && <SidebarSkeleton />}
            {!listPending && !conversationsUnread && rows.length === 0 && (
              <EmptyState
                className="text-xs text-[var(--color-text-muted)] text-center mt-6 px-2"
                message={
                  convFilter.trim() || toolsFilter !== 'all'
                    ? t('chat.noFilteredConversations')
                    : t('chat.noConversations')
                }
              />
            )}
            {useWindowing ? (
              <div style={{ position: 'relative', height: virtualizer.getTotalSize(), width: '100%' }}>
                {virtualizer.getVirtualItems().map((vi) => {
                  const row = rows[vi.index]!
                  return (
                    <div
                      key={vi.key}
                      data-index={vi.index}
                      ref={virtualizer.measureElement}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        transform: `translateY(${vi.start}px)`,
                        width: '100%',
                        paddingBottom: 2
                      }}
                    >
                      {renderRow(row)}
                    </div>
                  )
                })}
              </div>
            ) : (
              rows.map((row, index) => (
                <React.Fragment key={rowKey(row, index)}>{renderRow(row)}</React.Fragment>
              ))
            )}
          </>
        )}
      </div>

      {/* 多选操作条（selectMode 时固定底部；归档区不参与多选）。
          §416：计数原来带 `flex-1 truncate`，这一行全是不收缩的 nowrap 按钮，`flex-1` 的 basis=0
          就把计数压成 0 宽——元素在、但一个字都看不见。现在按 flex 语义分配：计数 shrink-0
          不参与收缩，剩余空间交给中间的空占位（flex-1），按钮不动；窄栏放不下时整行换行，
          计数始终完整可见（ja/ko 的长句也不靠固定宽度，不挤别的元素）。 */}
      {selectMode && (
        <div className="shrink-0 border-t border-[var(--color-border)] px-2 py-2 flex flex-wrap items-center gap-1.5 bg-[var(--color-sidebar)]">
          <span
            data-testid="conv-multi-count"
            className="text-[11px] text-[var(--color-text-muted)] shrink-0 whitespace-nowrap"
          >
            {t('chat.exportMultiCount', { n: selectedConvs.length })}
          </span>
          <span aria-hidden="true" className="flex-1 min-w-0" />
          <button
            onClick={() => handleExportSelected('md')}
            disabled={selectedConvs.length === 0}
            className="text-[11px] px-2 py-1.5 rounded bg-[var(--color-text)] text-[var(--color-surface)] hover:opacity-90 disabled:opacity-40 whitespace-nowrap"
          >{t('chat.exportSelectedMd')}</button>
          <button
            onClick={() => handleExportSelected('html')}
            disabled={selectedConvs.length === 0}
            className="text-[11px] px-2 py-1.5 rounded border border-[var(--color-border)] hover:border-[var(--rule-strong)] text-[var(--color-text)] disabled:opacity-40 whitespace-nowrap"
          >{t('chat.exportSelectedHtml')}</button>
          {onBatchExportSelected && (
            <button
              onClick={() => handleExportSelected('pdf')}
              disabled={selectedConvs.length === 0}
              className="text-[11px] px-2 py-1.5 rounded border border-[var(--color-border)] hover:border-[var(--rule-strong)] text-[var(--color-text)] disabled:opacity-40 whitespace-nowrap"
            >{t('chat.exportSelectedPdf')}</button>
          )}
          {onBatchDelete && (
            <button
              onClick={handleDeleteSelected}
              disabled={selectedConvs.length === 0 || deleting}
              className="text-[11px] px-2 py-1.5 rounded border border-[var(--color-danger)] text-[var(--color-danger)] hover:bg-[var(--color-danger-bg)] disabled:opacity-40 whitespace-nowrap"
            >{deleting ? t('common.deleting') : t('chat.batchDelete')}</button>
          )}
        </div>
      )}
      {dialog}
    </div>
  )
}

const ConvItem: React.FC<{
  conv: ConversationRecord
  isActive: boolean
  onSelect: () => void
  onDelete: () => void
  onRename?: (title: string) => void
  onExport?: (id: string) => void
  onExportHtml?: (id: string) => void
  onExportPdf?: (id: string) => void
  onExportEncrypted?: (id: string) => void
  onTogglePin?: (id: string, pinned: boolean) => void
  onSetArchived?: (id: string, archived: boolean) => void
  /** 多选模式：行首 checkbox，点击行=切换选中，隐藏操作按钮 */
  selectMode?: boolean
  checked?: boolean
  onToggleSelect?: () => void
  /** 归档区内的行：菜单不显示置顶项、归档项文案改取消归档 */
  inArchive?: boolean
  /** 文件夹内的行：左侧缩进 */
  indented?: boolean
  /** 可拖拽到文件夹（仅活跃区普通态） */
  draggable?: boolean
  /** 文件夹菜单项 + 移动回调；不给则不显示「移入分组」菜单 */
  groups?: ConversationGroupRecord[]
  onMoveConv?: (convId: string, groupId: string | null) => void
  /** 改归属助手（不给则不显示该项） */
  assistants?: AssistantRecord[]
  onSetAssistant?: (convId: string, assistantId: string | null) => void
  /** 备注编辑回调；不给则不显示备注菜单项 */
  onSetNote?: (convId: string, note: string | null) => void
}> = ({ conv, isActive, onSelect, onDelete, onRename, onExport, onExportHtml, onExportPdf, onExportEncrypted, onTogglePin, onSetArchived, selectMode, checked, onToggleSelect, inArchive, indented, draggable, groups, onMoveConv, assistants, onSetAssistant, onSetNote }) => {
  const { t } = useI18n()
  // B-2：运行态角标（run 属于主进程，不按「当前窗口在不在跑」判断）
  const runtime = useConversationRuntime(conv.id)
  // B-4：未读（主进程 conversations.unread 的投影），与运行态是两个槽位，可并存
  const unread = useConversationUnread(conv.id)
  // v66：中断不再只有一句"已中断"——重启对账已判定这次是能从边界继续，还是必须整轮重来
  const runtimeLabel =
    runtime?.state === 'running'
      ? t('chat.runtime.running')
      : runtime?.state === 'pending_approval'
        ? t('chat.runtime.pendingApproval')
        : runtime?.state === 'failed'
          ? t('chat.runtime.failed')
          : runtime?.state === 'interrupted'
            ? runtime.resumeState === 'resumable'
              ? t('chat.runtime.interruptedResumable')
              : runtime.resumeState === 'restart'
                ? t('chat.runtime.interruptedRestart')
                : t('chat.runtime.interrupted')
            : ''
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(conv.title)
  const inputRef = useRef<HTMLInputElement>(null)
  // 备注行内编辑态
  const [noteEditing, setNoteEditing] = useState(false)
  const [noteDraft, setNoteDraft] = useState(conv.note ?? '')
  const noteInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!editing) return
    setDraft(conv.title)
    let rafId: number
    rafId = requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => cancelAnimationFrame(rafId)
  }, [editing, conv.title])

  const commit = () => {
    const v = draft.trim()
    if (v && v !== conv.title) onRename?.(v)
    setEditing(false)
  }

  useEffect(() => {
    if (!noteEditing) return
    setNoteDraft(conv.note ?? '')
    let rafId: number
    rafId = requestAnimationFrame(() => noteInputRef.current?.focus())
    return () => cancelAnimationFrame(rafId)
  }, [noteEditing, conv.note])

  const commitNote = () => {
    const v = noteDraft.trim()
    if (v !== (conv.note ?? '')) onSetNote?.(conv.id, v || null)
    setNoteEditing(false)
  }

  const rowActive = selectMode ? checked : isActive

  return (
    <div
      role="button"
      tabIndex={editing || noteEditing ? -1 : 0}
      onClick={editing || noteEditing ? undefined : (selectMode && onToggleSelect ? onToggleSelect : onSelect)}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && !editing && !noteEditing && ['Enter', ' '].includes(e.key)) {
          e.preventDefault()
          if (selectMode && onToggleSelect) onToggleSelect()
          else onSelect()
        }
      }}
      onDoubleClick={() => onRename && !selectMode && setEditing(true)}
      draggable={draggable && !editing && !selectMode}
      onDragStart={(e) => {
        e.dataTransfer.setData('application/x-pocketai-conv', conv.id)
        e.dataTransfer.effectAllowed = 'move'
      }}
      className={`group relative flex items-center gap-1 px-2.5 py-2 rounded text-sm ${indented ? 'ml-3' : ''} ${
        editing ? '' : 'cursor-pointer ' + (rowActive
          ? 'bg-[var(--color-surface-hover)] text-[var(--color-text)] font-medium'
          : 'hover:bg-[var(--color-hover-overlay)] text-[var(--color-text)]')
      } ${draggable && !editing ? 'cursor-grab active:cursor-grabbing' : ''}`}
    >
      {rowActive && (
        <span aria-hidden className="absolute left-0 top-1.5 bottom-1.5 w-[2px] rounded-full bg-[var(--color-accent)]" />
      )}
      {selectMode && (
        <input
          type="checkbox"
          checked={!!checked}
          onChange={() => onToggleSelect?.()}
          onClick={(e) => e.stopPropagation()}
          className="shrink-0 w-3.5 h-3.5 accent-[var(--color-text)] cursor-pointer"
          aria-label={conv.title}
        />
      )}
      {editing ? (
        <input
          ref={inputRef}
          className="flex-1 bg-[var(--color-bg-elevated)] border border-[var(--color-border)] rounded px-1 py-0.5 text-sm outline-none focus:border-[var(--color-text-weak)]"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit()
            if (e.key === 'Escape') setEditing(false)
          }}
        />
      ) : (
        <div className="flex-1 min-w-0">
          <span className="block truncate">
            {conv.pinned && !selectMode && <span className="mr-1 text-[10px] opacity-70" title={t('chat.unpin')}>📍</span>}
            {!selectMode && conv.hasDraft && <span className="mr-1 text-[10px]" title={t('chat.draftHint')}>📝</span>}
            {conv.agentMode === true && (
              <span
                className="mr-1 inline-block align-middle text-[9px] px-1 rounded bg-[var(--color-surface-hover)] text-[var(--color-text)]"
                title={t('chat.tools.badge')}
              >{t('chat.tools.badge')}</span>
            )}
            {runtimeLabel && !selectMode && (
              <span
                role="status"
                aria-label={runtimeLabel}
                title={
                  runtime?.state === 'pending_approval' && runtime.pendingApprovals
                    ? `${runtimeLabel} (${runtime.pendingApprovals})`
                    : runtimeLabel
                }
                className={`mr-1 inline-block align-middle w-1.5 h-1.5 rounded-full ${
                  runtime?.state === 'running'
                    ? 'bg-[var(--color-text-weak)] animate-pulse motion-reduce:animate-none'
                    : runtime?.state === 'pending_approval'
                      ? 'bg-[var(--color-warning)]'
                      : runtime?.state === 'failed'
                        ? 'bg-[var(--color-danger)]'
                        : runtime?.state === 'interrupted' && runtime.resumeState === 'restart'
                          ? 'bg-[var(--color-danger)] opacity-60'
                          : 'bg-[var(--color-warning)] opacity-60'
                }`}
              />
            )}
            {conv.title}
          </span>
          {/* 最新消息预览：多选态/空预览不渲染，避免行高跳动 */}
          {!selectMode && conv.lastMessagePreview && (
            <span className="block truncate text-[11px] leading-4 text-[var(--color-text-muted)]">{conv.lastMessagePreview}</span>
          )}
          {/* v66：中断判定要看得见（那颗圆点只有颜色与悬停标题，判断本身得有一行字） */}
          {!selectMode && runtime?.state === 'interrupted' && runtime.resumeState && (
            <span
              data-testid="conversation-runtime-resume"
              className="block text-[11px] leading-4 text-[var(--color-warning)]"
            >
              {runtimeLabel}
            </span>
          )}
          {/* 备注：编辑态显示 input，否则有备注时显示一行 */}
          {!selectMode && noteEditing ? (
            <input
              ref={noteInputRef}
              className="block w-full mt-0.5 bg-[var(--color-bg-elevated)] border border-[var(--color-border)] rounded px-1 py-0.5 text-[10px] outline-none focus:border-[var(--color-text-weak)]"
              value={noteDraft}
              placeholder={t('chat.notePh')}
              maxLength={200}
              onChange={(e) => setNoteDraft(e.target.value)}
              onClick={(e) => e.stopPropagation()}
              onBlur={commitNote}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) commitNote()
                if (e.key === 'Escape') setNoteEditing(false)
              }}
            />
          ) : (!selectMode && conv.note ? (
            <span className="block truncate text-[10px] leading-4 text-[var(--color-text-muted)] opacity-80" title={conv.note}>📝 {conv.note}</span>
          ) : null)}
        </div>
      )}
      {/* B-4：未读圆点。槽位在时间前，与标题前的运行态角标互不覆盖：
          上一轮留下未读、这一轮又在跑/失败时，两个圆点会同时出现（各说各的事）。 */}
      {!editing && !selectMode && unread && (
        <span
          role="status"
          aria-label={t('chat.unread')}
          title={t('chat.unread')}
          className="shrink-0 ml-1 w-1.5 h-1.5 rounded-full bg-[var(--color-text-weak)]"
        />
      )}
      {/* 最后活跃相对时间：非编辑/非多选态显示，避免布局挤压 */}
      {!editing && !selectMode && (
        <span className="shrink-0 text-[10px] text-[var(--color-text-muted)] opacity-70 ml-1" title={formatDateTime(conv.updatedAt)}>
          {relTime(conv.updatedAt, t)}
        </span>
      )}
      {(onTogglePin ||
        onSetArchived ||
        onRename ||
        onMoveConv ||
        onSetNote ||
        onSetAssistant) &&
        !editing &&
        !noteEditing &&
        !selectMode && (
        <ExportMenu
          triggerTitle={t('chat.more')}
          triggerContent="⋯"
          triggerClassName="opacity-0 group-hover:opacity-100 text-[var(--color-text-muted)] hover:text-[var(--color-text)] w-4 h-4 flex items-center justify-center text-sm leading-none"
          items={[
            ...(onTogglePin && !inArchive ? [{ key: 'pin', label: conv.pinned ? t('chat.unpin') : t('chat.pin') }] : []),
            ...(onSetArchived ? [{ key: 'archive', label: inArchive ? t('chat.unarchive') : t('chat.archive') }] : []),
            ...(onRename ? [{ key: 'rename', label: t('chat.rename') }] : []),
            ...(onSetNote ? [{ key: 'note', label: t('chat.noteEdit') }] : []),
            // 移入分组（当前所在组加 ✓）；已在组中则补「移出文件夹」
            ...(onMoveConv && groups
              ? groups.map((g) => ({ key: `grp:${g.id}`, label: `${conv.groupId === g.id ? '✓ ' : ''}📁 ${g.name}` }))
              : []),
            ...(onMoveConv && conv.groupId ? [{ key: 'grp-out', label: `📂 ${t('chat.groupMoveOut')}` }] : []),
            // 改归属：自由会话 + 各助手（当前归属打 ✓）。默认助手与自由会话在同一列表里可见，
            // 故不单列 asst-default，选「自由会话」即写 NULL（两者在查询里等价）
            ...(onSetAssistant && assistants
              ? [
                {
                  key: 'asst',
                  label:
                    `🚪 ${(conv.assistantId === null || conv.assistantId === 'asst-default' ? '✓ ' : '') + t('chat.moveToAssistantNone')}`
                },
                ...assistants
                  .filter((a) => a.id !== 'asst-default')
                  .map((a) => ({
                    key: `asst:${a.id}`,
                    label: `${conv.assistantId === a.id ? '✓ ' : ''}👤 ${assistantDisplayName(a, t)}`
                  }))
              ]
              : [])
          ]}
          onPick={(k) => {
            if (k === 'pin') onTogglePin?.(conv.id, !conv.pinned)
            else if (k === 'archive') onSetArchived?.(conv.id, !inArchive)
            else if (k === 'rename') setEditing(true)
            else if (k === 'note') setNoteEditing(true)
            else if (k === 'grp-out') onMoveConv?.(conv.id, null)
            else if (k.startsWith('grp:')) onMoveConv?.(conv.id, k.slice(4))
            else if (k === 'asst') onSetAssistant?.(conv.id, null)
            else if (k.startsWith('asst:')) onSetAssistant?.(conv.id, k.slice(5))
          }}
        />
      )}
      {(onExport || onExportHtml) && !editing && !selectMode && (
        <ExportMenu
          triggerTitle={t('chat.exportMenu')}
          triggerContent="↓"
          triggerClassName="opacity-0 group-hover:opacity-100 text-[var(--color-text-muted)] hover:text-[var(--color-text)] w-4 h-4 flex items-center justify-center text-xs"
          items={[
            ...(onExport ? [{ key: 'md', label: t('chat.exportMd') }] : []),
            ...(onExportHtml ? [{ key: 'html', label: t('chat.exportHtml') }] : []),
            ...(onExportPdf ? [{ key: 'pdf', label: t('chat.exportPdf') }] : [])
          ]}
          onPick={(k) => (k === 'html' ? onExportHtml?.(conv.id) : k === 'pdf' ? onExportPdf?.(conv.id) : onExport?.(conv.id))}
        />
      )}
      {onExportEncrypted && !editing && !selectMode && (
        <button
          onClick={(e) => { e.stopPropagation(); onExportEncrypted(conv.id) }}
          className="opacity-0 group-hover:opacity-100 text-[var(--color-text-muted)] hover:text-[var(--color-text)] w-4 h-4 flex items-center justify-center text-xs"
          title={t('chat.exportEncrypted')}
          aria-label={t('chat.exportEncrypted')}
        >🔐</button>
      )}
      {!selectMode && (
        <button
          onClick={(e) => { e.stopPropagation(); onDelete() }}
          className="opacity-0 group-hover:opacity-100 text-[var(--color-text-muted)] hover:text-[var(--color-danger)] w-4 h-4 flex items-center justify-center text-xs"
          title={t('chat.delete')}
          aria-label={t('chat.delete')}
        >×</button>
      )}
    </div>
  )
}

// 行 memo：函数型 props 由父级的 ref 转发器保证「回调体永远读最新值」，因此比较时只看
// 真正决定行 UI 的值；运行态/未读是 ConvItem 内部 store 订阅，会自己触发重渲染。
const MemoConvItem = React.memo(ConvItem, (a, b) =>
  a.conv === b.conv &&
  a.isActive === b.isActive &&
  a.checked === b.checked &&
  a.selectMode === b.selectMode &&
  a.inArchive === b.inArchive &&
  a.indented === b.indented &&
  a.draggable === b.draggable &&
  a.groups === b.groups &&
  a.assistants === b.assistants
)

/** 下拉小菜单（导出格式选择）：点外部/Esc 关闭；点击与菜单项均阻止冒泡防穿透到会话行 */
export const ExportMenu: React.FC<{
  triggerTitle: string
  triggerContent: React.ReactNode
  triggerClassName: string
  items: Array<{ key: string; label: string }>
  onPick: (key: string) => void
}> = ({ triggerTitle, triggerContent, triggerClassName, items, onPick }) => {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)

  // portal + fixed：会话列表是 overflow-y-auto，absolute 菜单在列表底部会被裁掉。
  // 打开时实测触发器与菜单矩形，按上下空间翻转、右沿对齐、左右夹进取景框。
  useLayoutEffect(() => {
    if (!open || !ref.current || !menuRef.current) return
    const r = ref.current.getBoundingClientRect()
    const mh = menuRef.current.offsetHeight
    const mw = menuRef.current.offsetWidth
    const up = window.innerHeight - r.bottom < mh + 8 && r.top > mh + 8
    setPos({
      top: Math.max(8, Math.min(up ? r.top - mh - 4 : r.bottom + 4, window.innerHeight - mh - 8)),
      left: Math.max(8, Math.min(r.right - mw, window.innerWidth - mw - 8))
    })
  }, [open, items.length])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (ref.current?.contains(t) || menuRef.current?.contains(t)) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    const onReflow = () => setOpen(false)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', onReflow)
    window.addEventListener('scroll', onReflow, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onReflow)
      window.removeEventListener('scroll', onReflow, true)
    }
  }, [open])

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        title={triggerTitle}
        aria-label={triggerTitle}
        className={triggerClassName}
        onClick={(e) => { e.stopPropagation(); setOpen((v) => !v) }}
      >{triggerContent}</button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            data-testid="export-menu"
            className="fixed z-[9000] min-w-[140px] py-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-elevated)] shadow-lg"
            style={{
              top: pos?.top ?? -9999,
              left: pos?.left ?? -9999,
              maxHeight: window.innerHeight - 16,
              overflowY: 'auto'
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {items.map((it) => (
              <button
                key={it.key}
                type="button"
                className="w-full text-left px-3 py-1.5 text-xs text-[var(--color-text)] hover:bg-[var(--color-hover-overlay)] whitespace-nowrap"
                onClick={(e) => {
                  e.stopPropagation()
                  setOpen(false)
                  onPick(it.key)
                }}
              >{it.label}</button>
            ))}
          </div>,
          document.body
        )}
    </div>
  )
}

/** 收藏列表视图：跨会话统一查看 starred 消息；点击跳转定位（复用搜索跳转链路），行尾可取消收藏 */
const StarredResults: React.FC<{
  items: StarredMessageItem[]
  loading: boolean
  onSelectMessage: (convId: string, messageId: string) => void
  onUnstar: (id: string) => void
}> = ({ items, loading, onSelectMessage, onUnstar }) => {
  const { t } = useI18n()
  if (loading) {
    return <EmptyState className="text-xs text-[var(--color-text-muted)] text-center mt-6" message={t('chat.searching')} />
  }
  if (items.length === 0) {
    return <EmptyState className="text-xs text-[var(--color-text-muted)] text-center mt-6 px-2" message={t('chat.starredEmpty')} />
  }
  return (
    <>
      <p className="text-[11px] text-[var(--color-text-muted)] px-1 py-1">{t('chat.starredList')} · {items.length}</p>
      {items.map((m) => (
        <div
          key={m.id}
          role="button"
          tabIndex={0}
          onClick={() => onSelectMessage(m.conversationId, m.id)}
          onKeyDown={(e) => { if (e.target === e.currentTarget && ['Enter', ' '].includes(e.key)) { e.preventDefault(); onSelectMessage(m.conversationId, m.id) } }}
          className="group text-[11px] px-2.5 py-1.5 rounded cursor-pointer hover:bg-[var(--color-hover-overlay)] border border-transparent hover:border-[var(--color-border)]"
        >
          <div className="flex items-center gap-1 mb-0.5">
            <span className={`inline-block ${m.role === 'user' ? 'text-[var(--color-info)]' : 'text-[var(--color-success)]'}`}>
              {m.role === 'user' ? t('chat.roleYou') : t('chat.roleAI')}
            </span>
            <span className="text-[var(--color-text-muted)] truncate flex-1" title={m.conversationTitle}>
              {m.conversationTitle ? `· ${m.conversationTitle}` : ''}
            </span>
            <span className="text-[var(--color-text-muted)] opacity-60 shrink-0">· {relTime(m.createdAt, t)}</span>
            <button
              type="button"
              title={t('chat.unstar')}
              aria-label={t('chat.unstar')}
              className="opacity-0 group-hover:opacity-100 shrink-0 px-0.5 rounded text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
              onClick={(e) => { e.stopPropagation(); onUnstar(m.id) }}
            >☆</button>
          </div>
          <p className="text-[var(--color-text)] leading-snug line-clamp-2">
            {m.content.replace(/\s+/g, ' ').trim()}
          </p>
        </div>
      ))}
    </>
  )
}

