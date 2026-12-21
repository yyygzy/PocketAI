import React, { useEffect, useState } from 'react'
import type { ChatAttachment, ChatRouteMeta, ContextSnapshot, MessageRecord, MessageRetrieval, MessageSource, ProviderType, ReminderRepeatRule, UsagePricing, UsageStats } from '../../../../shared/types'
import type { RunbookRef } from '../../../../shared/runbook'
import { computeUsageCost, currencySymbolOf, priceKey } from '../../../../shared/usage-pricing'
import { useI18n } from '../../i18n'
import { CopyButton } from '../../components/CopyButton'
import { requestSourceJump } from '../knowledge/source-jump'
import { AttachmentGrid } from '../../components/AttachmentGrid'
import { ReminderMenu } from '../../components/ReminderMenu'
import { Markdown } from './Markdown'
import { collectCitationRefs } from './remark-citations'
import { fmtTokens, fmtCost } from '../../utils/token'
import { formatDateTime } from '../../utils/time'
import { writeClipboard } from '../../utils/clipboard'
import { isTtsSupported, speak, stop, subscribeSpeak, stripSpeechText } from '../../utils/tts'
import { SELECTION_ACTIONS, MAX_SELECTION_TEXT } from '../../utils/selection-actions'

/** 网页来源的域名（解析失败留空） */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

/**
 * 路线④阶段4：路由原因码 → 四语静态文案。
 * 仓库禁用动态 t() 键，所以按 reasonCode 逐条写死；默认/常规原因不打扰用户（返回 null）。
 */
function routeReasonLabel(t: (key: string) => string, code?: ChatRouteMeta['reasonCode']): string | null {
  switch (code) {
    case 'budget_hard_stop_to_local':
      return t('chat.routeReason.budgetHardStop')
    case 'budget_warn_to_local':
      return t('chat.routeReason.budgetWarn')
    case 'cloud_unreachable_to_local':
      return t('chat.routeReason.cloudUnreachable')
    case 'privacy_sensitive_to_local':
      return t('chat.routeReason.privacySensitive')
    case 'cloud_primary_simple_task':
      return t('chat.routeReason.cloudPrimarySimpleTask')
    case 'local_primary_agent_to_cloud':
      return t('chat.routeReason.localPrimaryAgentToCloud')
    case 'local_primary_attachment_to_cloud':
      return t('chat.routeReason.localPrimaryAttachmentToCloud')
    case 'local_primary_ollama_missing_fallback':
      return t('chat.routeReason.localPrimaryOllamaMissing')
    default:
      return null
  }
}

/** 路线④深化：路由策略 → 四语静态文案（仓库禁动态 t 键，逐条写死） */
function routeStrategyLabel(t: (key: string) => string, strategy: ChatRouteMeta['strategy']): string {
  switch (strategy) {
    case 'cloudOnly':
      return t('chat.routeStrategy.cloudOnly')
    case 'localOnly':
      return t('chat.routeStrategy.localOnly')
    case 'cloudPrimary':
      return t('chat.routeStrategy.cloudPrimary')
    case 'localPrimary':
      return t('chat.routeStrategy.localPrimary')
    default:
      return strategy
  }
}

interface Props {
  role: 'user' | 'assistant'
  content: string
  streaming?: boolean
  model?: string | null
  messageId: string
  /** 消息创建时间（用于 hover 时间戳 tooltip） */
  createdAt?: number
  attachments?: ChatAttachment[]
  sources?: MessageSource[]
  /** 本轮知识库检索事实（旧消息没有：不显示任何状态句） */
  retrieval?: MessageRetrieval
  selected?: boolean
  /** 搜索跳转临时高亮（ring 闪烁动画，2s 后由父组件清除） */
  highlight?: boolean
  /** 本条 assistant 消息的 token 用量（done 重载后带值，流式中为 null） */
  usage?: UsageStats | null
  /** 上下文管理 P2：本轮上下文构成/缓存/裁剪快照（旧消息或流式中为 undefined） */
  contextSnapshot?: ContextSnapshot
  /** 本条消息的 provider id（配合 model + pricing 计算气泡费用） */
  provider?: string | null
  /** 服务商类型（来自 providers 表）；本地/云端标签只认它，不拿 provider id 猜 */
  providerType?: ProviderType | null
  /** 本机单价配置（缺省/拉取失败时只显示 token 数） */
  pricing?: UsagePricing | null
  /** range=true 表示 Shift+点击（由父级执行锚点范围连选） */
  onToggleSelect?: (id: string, range?: boolean) => void
  onDelete?: (id: string) => void
  onRegenerate?: (id: string) => void
  /** 本条消息引用的被引用消息（用于顶部引用条） */
  replyTo?: MessageRecord | null
  /** 点击引用条跳转到被引用消息 */
  onJumpToReply?: (id: string) => void
  /** 引用本条消息（设置 Composer 引用状态）；父级通过 id 查找完整消息 */
  onReply?: (id: string) => void
  /** 收藏星标状态（starred 时常显 ⭐，不依赖 hover） */
  starred?: boolean
  /** 切换收藏星标 */
  onToggleStar?: (id: string, starred: boolean) => void
  /** 会话内置顶状态（pinned 时常显 📌，不依赖 hover） */
  pinned?: boolean
  /** 切换消息置顶 */
  onTogglePin?: (id: string, pinned: boolean) => void
  /** 模式 4 降级提示：这条是 Ollama 明确失败后自动切云端的 assistant 消息 */
  fromFallback?: boolean
  /** 路线②阶段 4：本轮模板能力引用（仅套用轮次携带，灰色小字核验） */
  capabilityRefs?: RunbookRef[]
  /** 路线④阶段4：本轮路由快照（按 reasonCode 在气泡上显示路由原因） */
  routeMeta?: ChatRouteMeta
  /** 多选模式：禁用右键菜单（与点选操作冲突） */
  selectMode?: boolean
  /** 基于本条消息创建定时提醒（右键「提醒我」；ChatModule 提供，Agent 侧不传） */
  onRemind?: (id: string, fireAt: number, repeatRule?: ReminderRepeatRule) => void
  /**
   * 到本条为止的会话累计 token（前缀和，见 `usage-summary.ts` 的 `cumulativeTokensByMessage`）。
   * 只在 assistant 气泡上生效；小于等于本条自身用量时不显示（首条回答"累计=本条"，说了等于没说）。
   */
  sessionTokensUpTo?: number | null
}

/** React.memo：流式输出时只重渲染变化的消息，其余消息 props 不变即跳过（配合 ChatView 的 useCallback） */
const MessageBubbleImpl: React.FC<Props> = ({
  role,
  content,
  streaming,
  model,
  messageId,
  createdAt,
  attachments,
  sources,
  retrieval,
  selected,
  highlight,
  usage,
  contextSnapshot,
  provider,
  providerType,
  pricing,
  onToggleSelect,
  onDelete,
  onRegenerate,
  replyTo,
  onJumpToReply,
  onReply,
  starred,
  onToggleStar,
  sessionTokensUpTo,
  pinned,
  onTogglePin,
  fromFallback,
  capabilityRefs,
  routeMeta,
  selectMode,
  onRemind
}) => {
  const { t, lang } = useI18n()
  const isUser = role === 'user'
  // 路线④阶段4：路由原因文案（常规云端/本地路由返回 null，不显示）
  // 模式 4「本地 Ollama 缺失→云端」已有专属 fromFallback 提示行，此处不重复上屏
  const routeReason =
    !isUser && !(fromFallback && routeMeta?.reasonCode === 'local_primary_ollama_missing_fallback')
      ? routeReasonLabel(t, routeMeta?.reasonCode)
      : null
  // 路线④深化：悬停模型信息行展示路由决策快照（策略/实际模型/预估成本/预算分流）
  const routeDetail = (() => {
    if (isUser || !routeMeta) return undefined
    const lines: string[] = [
      t('chat.routeDetail.strategy', { value: routeStrategyLabel(t, routeMeta.strategy) }),
      t('chat.routeDetail.model', { value: `${routeMeta.providerId}/${routeMeta.model}` })
    ]
    const cost = routeMeta.estimatedCost
    if (cost) {
      const value = routeMeta.local
        ? t('chat.routeDetail.costLocal')
        : cost.priced
          ? `${currencySymbolOf(cost.currency)}${cost.amount.toFixed(4)}`
          : t('chat.routeDetail.costUnpriced')
      lines.push(t('chat.routeDetail.cost', { value }))
    }
    lines.push(routeMeta.budgetDiverted ? t('chat.routeDetail.budgetDiverted') : t('chat.routeDetail.budgetNotDiverted'))
    return lines.join('\n')
  })()
  // P1-2 引用覆盖率：分母只用「本轮检索达标条数」；
  // 混入网页来源时两边不是同一口径，宁可不显示也不给假比例。
  const citationCoverage = (() => {
    if (isUser || !sources || sources.length === 0) return null
    // retrieval 存在时只信它的事实：未检索/失败/达标 0 条都不算覆盖率
    if (retrieval && (!retrieval.searched || retrieval.failed)) return null
    if (sources.some((s) => s.kind === 'web')) return null
    // 旧消息没有 retrieval 字段时回退到已列来源数（即当时注入的达标条数）
    const total = retrieval && retrieval.hits > 0 ? retrieval.hits : sources.length
    const cited = collectCitationRefs(content).filter((n) => n <= sources.length).length
    return {
      cited,
      total,
      percent: Math.min(100, Math.round((cited / total) * 100))
    }
  })()
  const [hovered, setHovered] = useState(false)
  const [showSources, setShowSources] = useState(false)
  const selectable = !!messageId && !streaming
  // 右键菜单：点项即执行，点击外部/Esc 关闭
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null)
  // 「提醒我」时间预设浮层锚点
  const [remindMenu, setRemindMenu] = useState<{ x: number; y: number } | null>(null)
  // 用量详情弹窗
  const [usageModal, setUsageModal] = useState(false)
  // TTS：全局单例当前朗读的消息 id（仅 assistant 非流式可朗读）
  const ttsSupported = isTtsSupported()
  const canSpeak = ttsSupported && !isUser && !streaming && !!content.trim()
  const [speakingId, setSpeakingId] = useState<string | null>(null)
  useEffect(() => subscribeSpeak((s) => setSpeakingId(s?.id ?? null)), [])
  // 卸载时若朗读的是本条则停止（切会话/虚拟列表回收）
  useEffect(() => () => stop(messageId), [messageId])
  const speaking = speakingId === messageId
  const toggleSpeak = () => {
    if (speaking) stop()
    else speak(messageId, stripSpeechText(content), lang)
  }

  // token 微展示：仅 done 且带 usage 的 assistant 消息渲染；命中本机单价时附带估算费用
  const unitPrice =
    !isUser && usage && pricing && provider && model
      ? pricing.prices[priceKey(provider, model)]
      : undefined
  const costValue = usage && unitPrice ? computeUsageCost(usage, unitPrice) : 0
  const costText = fmtCost(costValue)
  const currencySymbol = currencySymbolOf(pricing?.currency)
  const tokenHint = usage
    ? [
        t('chatview.tokenHint', { prompt: usage.promptTokens, completion: usage.completionTokens }),
        usage.cachedTokens && usage.cachedTokens > 0 ? t('chatview.tokenCachedHint', { cached: usage.cachedTokens }) : '',
        costText ? `${currencySymbol}${costText}` : ''
      ]
        .filter(Boolean)
        .join('\n')
    : ''

  const handleDelete = () => {
    if (messageId && onDelete) {
      onDelete(messageId)
    }
  }

  // 右键菜单打开时 Esc 关闭（点击外部由透明 overlay 承接）
  useEffect(() => {
    if (!ctxMenu) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCtxMenu(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [ctxMenu])

  /** 右键菜单项：复刻 hover 操作区（按 props 可用性过滤），点项即执行并关闭 */
  const ctxItems: { key: string; label: string; danger?: boolean; onClick: () => void }[] = []
  if (ctxMenu) {
    ctxItems.push({ key: 'copy', label: t('common.copy'), onClick: () => void writeClipboard(content) })
    if (canSpeak) {
      ctxItems.push({
        key: 'speak',
        label: speaking ? t('chat.stopSpeak') : t('chat.speak'),
        onClick: toggleSpeak
      })
    }
    if (onReply) ctxItems.push({ key: 'reply', label: t('chat.reply'), onClick: () => onReply(messageId) })
    if (!isUser && onRegenerate) ctxItems.push({ key: 'regen', label: t('chatview.regenerate'), onClick: () => onRegenerate(messageId) })
    if (onRemind)
      ctxItems.push({
        key: 'remind',
        label: `⏰ ${t('reminder.menu.remindMe')}`,
        onClick: () => setRemindMenu({ x: ctxMenu.x, y: ctxMenu.y })
      })
    if (onToggleStar) ctxItems.push({ key: 'star', label: starred ? t('chat.unstar') : t('chat.star'), onClick: () => onToggleStar(messageId, !starred) })
    if (onTogglePin) ctxItems.push({ key: 'pin', label: pinned ? t('chat.unpin') : t('chat.pin'), onClick: () => onTogglePin(messageId, !pinned) })
    // AI 快捷动作：复用划词浮条四动作（提示词/浮窗执行链路一致），非空正文才可用
    if (content.trim()) {
      for (const action of SELECTION_ACTIONS) {
        ctxItems.push({
          key: `ai-${action}`,
          label: t(`popup.act.${action}`),
          onClick: () => void window.pocketai.openSelectionPopup(content.slice(0, MAX_SELECTION_TEXT), action)
        })
      }
    }
    if (onDelete) ctxItems.push({ key: 'del', label: t('common.delete'), danger: true, onClick: handleDelete })
  }

  /** 正文 [n] 引用徽章点击：展开来源块并滚动定位到第 n 条 */
  const handleCitation = (n: number) => {
    setShowSources(true)
    requestAnimationFrame(() => {
      document
        .getElementById(`kb-source-${messageId}-${n}`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    })
  }

  return (
    <div
      className={`flex ${isUser ? 'justify-end' : 'justify-start'} group relative`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onContextMenu={(e) => {
        if (!selectable || selectMode) return
        e.preventDefault()
        e.stopPropagation()
        setCtxMenu({ x: e.clientX, y: e.clientY })
      }}
      title={createdAt ? formatDateTime(createdAt) : undefined}
    >
      {/* 选择框（非 user 流式消息可选中） */}
      {selectable && (
        <div className={`flex items-center ${isUser ? 'order-1 mr-2' : 'order-1 mr-2'}`}>
          <input
            type="checkbox"
            checked={!!selected}
            // change 事件不带 shiftKey，用 click 捕获 Shift 连选（键盘空格触发的 click 视为普通点选）
            onClick={(e) => onToggleSelect?.(messageId, e.shiftKey)}
            onChange={() => { /* 受控组件占位，选中逻辑在 onClick */ }}
            className={`w-4 h-4 rounded cursor-pointer accent-[var(--color-text)] ${hovered || selected ? 'opacity-100' : 'opacity-0'} transition-opacity`}
          />
        </div>
      )}

      <div className={`max-w-[85%] ${isUser ? 'order-2' : ''}`}>
        {!isUser && (
          <div
            className="flex items-center gap-1.5 mb-1 text-[11px] text-[var(--color-text-muted)]"
            title={routeDetail}
            data-testid={routeDetail ? 'message-route-meta' : undefined}
          >
            <span>🤖</span>
            {model && <span className="font-mono">{model}</span>}
            {/* 来源 tag 只认服务商类型：Ollama provider 的 id 是 UUID，拿 id 猜会把本地标成云端。
                服务端类型没读到时不标，也不许默认成「云端」。 */}
            {provider && providerType && (
              <span
                className={`px-1 py-[1px] rounded text-[10px] font-medium border border-[var(--color-border)] ${
                  providerType === 'ollama'
                    ? 'text-[var(--color-text-weak)]'
                    : 'text-[var(--color-text-muted)]'
                }`}
                title={providerType === 'ollama' ? '本地 Ollama 模型' : '云端模型'}
              >
                {providerType === 'ollama' ? '🦙 本地' : '☁️ 云端'}
              </span>
            )}
          </div>
        )}
        {/* 路线④阶段4：路由原因上屏（预算分流/离线回落/本地升云等，灰色小字） */}
        {!isUser && routeReason && (
          <div className="mb-1 text-[10px] text-[var(--color-text-muted)]/70" data-testid="message-route-reason">
            🔀 {routeReason}
          </div>
        )}
        {/* 模式 4 降级提示：灰色小字，仅 assistant 消息显示 */}
        {!isUser && fromFallback && (
          <div className="mb-1 text-[10px] text-[var(--color-text-muted)]/70 italic">
            ↩️ {t('agent.fallbackFromLocalOllama')}
          </div>
        )}
        {/* 路线②阶段 4：本轮模板能力引用（灰色小字，仅 assistant 且有 refs 时显示） */}
        {!isUser && capabilityRefs && capabilityRefs.length > 0 && (
          <div className="mb-1 text-[10px] text-[var(--color-text-muted)]/70" data-testid="message-capability-refs">
            🧩 {t('chat.capabilityRefs', { refs: capabilityRefs.map((r) => r.label || r.id).join('、') })}
          </div>
        )}
        {/* 引用条：本条消息引用的被引用消息预览，点击跳转 */}
        {replyTo && (
          <button
            onClick={() => onJumpToReply?.(replyTo.id)}
            className={`block w-full text-left mb-1.5 px-2.5 py-1.5 rounded-[var(--radius-sm)] text-[11px] line-clamp-2 break-all transition-colors bg-[var(--color-hover-overlay)] text-[var(--color-text-muted)] hover:bg-[var(--color-border)]`}
            title={t('chat.jumpToReply')}
          >
            <span className="font-medium mr-1">
              {replyTo.role === 'user' ? t('chat.you') : t('chat.assistant')}:
            </span>
            {replyTo.content || t('chat.replyEmpty')}
          </button>
        )}
        <div
          className={`${
            isUser
              ? 'px-3.5 py-2.5 rounded-[var(--radius-md)] bg-[var(--color-bg-secondary)] border border-[var(--color-border)] text-[var(--color-text)]'
              : 'py-0.5'
          } ${selected ? 'ring-2 ring-[var(--color-text-weak)]' : ''} ${
            highlight ? 'ring-2 ring-[var(--color-warning)] animate-pulse' : ''
          }`}
        >
          {isUser ? (
            <div className="whitespace-pre-wrap text-[var(--chat-font-size)] leading-relaxed select-text">{content}</div>
          ) : content ? (
            <div className="select-text">
              <Markdown
                content={content}
                citationCount={sources?.length ?? 0}
                onCitation={handleCitation}
              />
            </div>
          ) : streaming ? (
            <span className="inline-block w-2 h-4 bg-[var(--color-text-muted)] animate-pulse align-middle" />
          ) : null}
          {streaming && content && (
            <span className="inline-block w-2 h-4 ml-0.5 bg-[var(--color-text-muted)] animate-pulse align-middle" />
          )}
        </div>

        {/* P0-2b：没启用 / 检索了 0 条 / 检索失败——三种事实分开说，旧消息无字段则不说 */}
        {!isUser && retrieval && (retrieval.failed || !retrieval.searched || retrieval.hits === 0) && (
          <div className="mt-1.5 text-[11px] text-[var(--color-text-muted)]">
            {retrieval.failed
              ? t('chatview.retrieval.failed')
              : !retrieval.searched
                ? t('chatview.retrieval.off')
                : t('chatview.retrieval.empty')}
          </div>
        )}

        {/* 知识库引用来源 */}
        {!isUser && sources && sources.length > 0 && (
          <div className="mt-1.5">
            <button
              onClick={() => setShowSources((v) => !v)}
              className="flex items-center gap-1 text-[11px] text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors"
            >
              <span>{showSources ? '▼' : '▶'}</span>
              <span>{t('chatview.sources', { count: sources.length })}</span>
            </button>
            {citationCoverage && (
              <div
                className="mt-1 text-[11px] text-[var(--color-text-muted)]"
                title={t('chatview.citationCoverageNote')}
              >
                {t('chatview.citationCoverage', {
                  percent: citationCoverage.percent,
                  cited: citationCoverage.cited,
                  total: citationCoverage.total
                })}
              </div>
            )}
            {showSources && (
              <div className="mt-1.5 flex flex-col gap-1.5">
                {sources.map((s, i) => (
                  <div
                    key={s.chunkId}
                    id={`kb-source-${messageId}-${i + 1}`}
                    className="px-2.5 py-1.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-sidebar)] scroll-mt-2"
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="shrink-0 text-[10px] px-1 rounded border border-[var(--color-border)] text-[var(--color-text-weak)] font-medium">
                        [{i + 1}]
                      </span>
                      {s.kind === 'web' && s.url ? (
                        <a
                          href={s.url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-[11px] text-[var(--color-text)] font-medium truncate hover:underline"
                        >
                          {s.docTitle}
                        </a>
                      ) : (
                        <span className="text-[11px] text-[var(--color-text)] font-medium truncate">
                          {s.docTitle}
                        </span>
                      )}
                      {typeof s.score === 'number' && s.kind !== 'web' && (
                        <span className="shrink-0 text-[10px] text-[var(--color-text-muted)]">
                          {t('chatview.sourceScore', { score: s.score.toFixed(3) })}
                        </span>
                      )}
                      {s.kind === 'web' && s.url && (
                        <span className="ml-auto shrink-0 text-[10px] text-[var(--color-text-muted)]">
                          {hostOf(s.url)}
                        </span>
                      )}
                      {s.kbId && s.seq !== undefined && (
                        <button
                          onClick={() =>
                            requestSourceJump({ kbId: s.kbId!, docId: s.docId, seq: s.seq! })
                          }
                          title={t('chatview.viewSource')}
                          aria-label={t('chatview.viewSource')}
                          className="ml-auto shrink-0 text-[11px] text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors"
                        >
                          ↗
                        </button>
                      )}
                    </div>
                    <div className="text-[12px] text-[var(--color-text-muted)] mt-0.5 line-clamp-2">
                      {s.content.slice(0, 120)}{s.content.length > 120 ? '…' : ''}
                    </div>
                  </div>
                ))}
                {sources.some((s) => typeof s.score === 'number') && (
                  <p className="text-[10px] leading-relaxed text-[var(--color-text-muted)]">
                    {t('chatview.sourceScoreNote')}
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {/* token 微展示：总量 + 命中单价时的估算费用，点击展开详情弹窗 */}
        {!isUser && usage && !streaming && (
          <div
            role="button"
            tabIndex={0}
            className="mt-1 text-[10px] text-[var(--color-text-muted)] font-mono cursor-pointer hover:opacity-80"
            title={tokenHint ? `${tokenHint}\n${t('chat.usageDetailHint')}` : t('chat.usageDetailHint')}
            onClick={() => setUsageModal(true)}
            onKeyDown={(e) => { if (e.target === e.currentTarget && ['Enter', ' '].includes(e.key)) { e.preventDefault(); setUsageModal(true) } }}
          >
            {t('chatview.tokenLine', { tokens: fmtTokens(usage.totalTokens) })}
            {costText && <span className="ml-1.5 text-[var(--color-text-weak)]">{currencySymbol}{costText}</span>}
            {/* 会话累计就地跟着每条回答（原来在消息流顶部一条独立 chip，往上翻才看得到） */}
            {!!sessionTokensUpTo && sessionTokensUpTo > usage.totalTokens && (
              <span className="ml-1.5 opacity-70">
                · {t('chatview.sessionUsage', { tokens: fmtTokens(sessionTokensUpTo) })}
              </span>
            )}
          </div>
        )}

        {/* 附件渲染 */}
        {isUser && attachments && attachments.length > 0 && (
          <AttachmentGrid attachments={attachments} align="end" />
        )}

        {/* 操作按钮：复制 / 引用 / 重新生成 / 删除 / 收藏星标（已收藏常显）/ 置顶（已置顶常显） */}
        {selectable && (hovered || selected || starred || pinned || speaking) && (
          <div className={`flex gap-1 mt-1 ${isUser ? 'justify-end' : 'justify-start'}`}>
            {(hovered || selected) && (
              <>
            <CopyButton
              text={content}
              className="chip"
            />
            {onReply && (
              <button
                onClick={() => onReply(messageId)}
                title={t('chat.reply')}
                className="text-[11px] px-1.5 py-0.5 rounded text-[var(--color-text-muted)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text)] transition-colors"
              >
                {t('chat.reply')}
              </button>
            )}
            {!isUser && onRegenerate && (
              <button
                onClick={() => onRegenerate(messageId)}
                title={t('chatview.regenerate')}
                className="text-[11px] px-1.5 py-0.5 rounded text-[var(--color-text-muted)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text)] transition-colors"
              >
                {t('chatview.regenerate')}
              </button>
            )}
            {canSpeak && !speaking && (
              <button
                onClick={toggleSpeak}
                title={t('chat.speak')}
                aria-label={t('chat.speak')}
                className="text-[11px] px-1.5 py-0.5 rounded text-[var(--color-text-muted)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text)] transition-colors"
              >
                🔊
              </button>
            )}
            <button
              onClick={handleDelete}
              title={t('common.delete')}
              className="chip chip-danger"
            >
              {t('common.delete')}
            </button>
              </>
            )}
            {canSpeak && speaking && (
              <button
                onClick={toggleSpeak}
                title={t('chat.stopSpeak')}
                aria-label={t('chat.stopSpeak')}
                className="text-[11px] px-1.5 py-0.5 rounded text-[var(--color-text-weak)] hover:bg-[var(--color-hover-overlay)] transition-colors animate-pulse"
              >
                ⏹
              </button>
            )}
            {onToggleStar && (
              <button
                onClick={() => onToggleStar(messageId, !starred)}
                title={starred ? t('chat.unstar') : t('chat.star')}
                aria-label={starred ? t('chat.unstar') : t('chat.star')}
                className={`text-[11px] px-1.5 py-0.5 rounded transition-colors ${starred ? 'text-[var(--color-text)]' : 'text-[var(--color-text-muted)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text)]'}`}
              >
                {starred ? '⭐' : '☆'}
              </button>
            )}
            {onTogglePin && (
              <button
                onClick={() => onTogglePin(messageId, !pinned)}
                title={pinned ? t('chat.unpin') : t('chat.pin')}
                aria-label={pinned ? t('chat.unpin') : t('chat.pin')}
                className={`text-[11px] px-1.5 py-0.5 rounded transition-colors ${pinned ? 'text-[var(--color-text)]' : 'text-[var(--color-text-muted)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text)]'}`}
              >
                📌
              </button>
            )}
          </div>
        )}
      </div>
      {/* 右键菜单：fixed 定位 + 视口边缘 clamp，透明 overlay 承接外部点击/再次右键 */}
      {ctxMenu && (
        <>
          <div
            className="fixed inset-0 z-40"
            onClick={() => setCtxMenu(null)}
            onContextMenu={(e) => { e.preventDefault(); setCtxMenu(null) }}
          />
          <div
            className="fixed z-50 min-w-[140px] py-1 rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-bg-elevated)] shadow-[var(--shadow-soft)]"
            style={{
              left: Math.max(8, Math.min(ctxMenu.x, window.innerWidth - 160)),
              top: Math.max(8, Math.min(ctxMenu.y, window.innerHeight - ctxItems.length * 30 - 16))
            }}
          >
            {ctxItems.map((item) => (
              <button
                key={item.key}
                className={`w-full text-left px-3 py-1.5 text-xs transition-colors ${
                  item.danger
                    ? 'text-[var(--color-danger)] hover:bg-[var(--color-hover-overlay)]'
                    : 'text-[var(--color-text)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text)]'
                }`}
                onClick={() => { setCtxMenu(null); item.onClick() }}
              >
                {item.label}
              </button>
            ))}
          </div>
        </>
      )}

      {/* 「提醒我」时间预设浮层：选择后交父级按消息 id 取正文建提醒 */}
      {remindMenu && onRemind && (
        <ReminderMenu
          anchor={remindMenu}
          onClose={() => setRemindMenu(null)}
          onPick={(fireAt, repeatRule) => {
            setRemindMenu(null)
            onRemind(messageId, fireAt, repeatRule)
          }}
        />
      )}

      {/* 消息级用量弹窗：token 分解 + 命中单价 + 估算费用 */}
      {usageModal && usage && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--color-modal-overlay)]" onClick={() => setUsageModal(false)}>
          <div className="w-80 rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-bg-elevated)] shadow-[var(--shadow-soft)] p-5" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-sm font-semibold mb-3">{t('chat.usageDetail')}</h3>
            {(provider || model) && (
              <div className="text-xs mb-3 text-[var(--color-text-muted)] font-mono truncate" title={`${provider ?? ''} / ${model ?? ''}`}>
                {provider}{provider && model ? ' / ' : ''}{model}
              </div>
            )}
            <div className="space-y-1.5 text-xs font-mono">
              <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">{t('chat.tokensIn')}</span><span>{fmtTokens(usage.promptTokens)}</span></div>
              <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">{t('chat.tokensOut')}</span><span>{fmtTokens(usage.completionTokens)}</span></div>
              {!!usage.cachedTokens && usage.cachedTokens > 0 && (
                <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">{t('chat.tokensCached')}</span><span>{fmtTokens(usage.cachedTokens)}</span></div>
              )}
              <div className="flex justify-between border-t border-[var(--color-border)] pt-1.5"><span className="text-[var(--color-text-muted)]">{t('chat.tokensTotal')}</span><span className="font-semibold">{fmtTokens(usage.totalTokens)}</span></div>
            </div>
            {unitPrice ? (
              <div className="mt-3 space-y-1.5 text-xs font-mono">
                <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">{t('usage.priceInput')}</span><span>{currencySymbol}{unitPrice.input}/1M</span></div>
                <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">{t('usage.priceOutput')}</span><span>{currencySymbol}{unitPrice.output}/1M</span></div>
                {unitPrice.cache !== undefined && (
                  <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">{t('usage.priceCache')}</span><span>{currencySymbol}{unitPrice.cache}/1M</span></div>
                )}
                <div className="flex justify-between border-t border-[var(--color-border)] pt-1.5"><span className="text-[var(--color-text-muted)]">{t('usage.cost')}</span><span className="font-semibold text-[var(--color-text)]">{currencySymbol}{costText || '0'}</span></div>
              </div>
            ) : (
              <div className="mt-3 text-[11px] text-[var(--color-text-muted)]">{t('chat.usageNoPrice')}</div>
            )}
            {/* 上下文管理 P2：本轮上下文构成（system/tools/历史/摘要/知识/附件/工具结果）、缓存命中与裁剪事实 */}
            {contextSnapshot && (
              <div className="mt-3 pt-2 border-t border-[var(--color-border)] space-y-1.5 text-xs font-mono">
                <div className="flex justify-between items-center">
                  <span className="text-[var(--color-text-muted)]">{t('chat.contextBreakdown')}</span>
                  <span className="font-semibold">{fmtTokens(contextSnapshot.composition.total)}</span>
                </div>
                <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">{t('chat.contextSystem')}</span><span>{fmtTokens(contextSnapshot.composition.system)}</span></div>
                <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">{t('chat.contextTools')}</span><span>{fmtTokens(contextSnapshot.composition.tools)}</span></div>
                <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">{t('chat.contextHistory')}</span><span>{fmtTokens(contextSnapshot.composition.history)}</span></div>
                <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">{t('chat.contextSummary')}</span><span>{fmtTokens(contextSnapshot.composition.summary)}</span></div>
                <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">{t('chat.contextKnowledge')}</span><span>{fmtTokens(contextSnapshot.composition.knowledge)}</span></div>
                <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">{t('chat.contextAttachments')}</span><span>{fmtTokens(contextSnapshot.composition.attachments)}</span></div>
                <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">{t('chat.contextToolResults')}</span><span>{fmtTokens(contextSnapshot.composition.toolResults)}</span></div>
                {contextSnapshot.windowTokens !== null && (
                  <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">{t('chat.contextWindow')}</span><span>{fmtTokens(contextSnapshot.windowTokens)}</span></div>
                )}
                <div className="flex justify-between">
                  <span className="text-[var(--color-text-muted)]">{t('chat.contextCache')}</span>
                  <span>
                    {contextSnapshot.cache.hit === null
                      ? t('chat.contextCacheUnknown')
                      : contextSnapshot.cache.hit
                        ? t('chat.contextCacheHit', { cached: fmtTokens(contextSnapshot.cache.cachedTokens) })
                        : t('chat.contextCacheMiss')}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[var(--color-text-muted)]">{t('chat.contextTrim')}</span>
                  <span>{contextSnapshot.trim.trimmed ? t('chat.contextTrimmed') : t('chat.contextNotTrimmed')}</span>
                </div>
                {contextSnapshot.trim.trimmed && (
                  <div className="text-[11px] leading-relaxed text-[var(--color-text-muted)]">
                    {t('chat.contextTrimDetail', {
                      dropped: contextSnapshot.trim.windowDroppedMessages,
                      tools: contextSnapshot.trim.clearedToolResults,
                      turns: contextSnapshot.trim.trimmedTurns,
                      systems: contextSnapshot.trim.compressedSystems,
                      images: contextSnapshot.trim.droppedImages ?? 0
                    })}
                  </div>
                )}
              </div>
            )}
            <div className="flex justify-end mt-4">
              <button onClick={() => setUsageModal(false)} className="px-3 py-1.5 text-xs border border-[var(--color-border)] rounded hover:bg-[var(--color-hover-overlay)]">
                {t('common.close')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export const MessageBubble = React.memo(MessageBubbleImpl)
