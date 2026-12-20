// Agent 对话消息卡：用户 / tool_call / tool_result / assistant（含思考折叠、沙箱操作）
// React.memo：流式 chunk 只更新对应消息对象，其余卡片引用不变直接跳过重渲染
import React, { useEffect, useRef, useState } from 'react'
import { useI18n } from '../../i18n'
import { CopyButton } from '../../components/CopyButton'
import { AttachmentGrid } from '../../components/AttachmentGrid'
import { extractFirstHtmlBlock, delegateRoleLabel, planStepTodoStatus, type AgentMessage } from './agent-shared'
import { readDelegateRoleForDisplay, parseDelegationResultChildPrefixes, DELEGATE_TOOL_NAME } from '../../../../shared/delegation-rules'
import { HtmlBlockActions } from './HtmlBlockActions'
import { FsWriteActions } from './FsWriteActions'
import { ApplyPatchActions } from './ApplyPatchActions'
import { ArtifactActions, readArtifactResult } from './ArtifactActions'
import { ProjectActions, readProjectResult, readWorkspaceProjectResult } from './ProjectActions'
import { writeClipboard } from '../../utils/clipboard'
import { localizeShellDenial } from '../../utils/shell-denial'
import { ReminderMenu } from '../../components/ReminderMenu'
import { requestSourceJump } from '../../modules/knowledge/source-jump'
// 与 Chat 侧同构的提醒回调：repeatRule 由预设浮层给出（循环预设才带，一次性为 undefined）
type RemindHandler = (id: string, fireAt: number, repeatRule?: import('../../../../shared/types').ReminderRepeatRule) => void

const cardBtnClass = 'text-[10px] px-1.5 py-0.5 rounded text-[var(--color-text-muted)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text)] transition-colors'

/** 网页来源右上角的域名（解析失败就留空，不把脏 URL 画到界面上） */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

/** 卡片操作区：重新生成（可选）+ 重跑（可选）+ 复制 + 删除（删除仅非流式时由父级传入） */
const CardActions: React.FC<{
  copyText: string
  onDelete?: () => void
  onRerun?: () => void
  onRegenerate?: () => void
}> = ({ copyText, onDelete, onRerun, onRegenerate }) => {
  const { t } = useI18n()
  return (
    <div className="flex justify-end gap-1 mt-1">
      {onRegenerate && (
        <button
          onClick={onRegenerate}
          className={`${cardBtnClass} hover:text-[var(--color-text)]`}
          title={t('agent.regenerate')}
          aria-label={t('agent.regenerate')}
        >
          ↻ {t('agent.regenerate')}
        </button>
      )}
      {onRerun && (
        <button
          onClick={onRerun}
          className={`${cardBtnClass} hover:text-[var(--color-text)]`}
          title={t('agent.rerun')}
          aria-label={t('agent.rerun')}
        >
          ↻ {t('agent.rerun')}
        </button>
      )}
      <CopyButton text={copyText} className={cardBtnClass} />
      {onDelete && (
        <button
          onClick={onDelete}
          className={`${cardBtnClass} hover:text-[var(--color-danger)]`}
          title={t('common.delete')}
          aria-label={t('common.delete')}
        >
          {t('common.delete')}
        </button>
      )}
    </div>
  )
}

/** 用户卡正文：默认展示，编辑态切换为 textarea + 保存/取消（editing 状态由父级托管，右键菜单可触发） */
const UserCardBody: React.FC<{
  m: AgentMessage
  editing: boolean
  onEditingChange: (v: boolean) => void
  onDelete?: () => void
  onRerun?: (id: string, overrideText?: string) => void
}> = ({ m, editing, onEditingChange, onDelete, onRerun }) => {
  const { t } = useI18n()
  const [draft, setDraft] = useState(m.text)
  const taRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (editing) {
      setDraft(m.text)
      taRef.current?.focus()
      taRef.current?.setSelectionRange(m.text.length, m.text.length)
    }
  }, [editing, m.text])

  const canEdit = Boolean(onRerun && m.dbId)
  const submit = () => {
    const next = draft.trim()
    if (next && next !== m.text.trim()) onRerun?.(m.id, next)
    onEditingChange(false)
  }

  if (editing) {
    return (
      <div className="w-full min-w-[240px]">
        <textarea
          ref={taRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.shiftKey) {
              e.preventDefault()
              submit()
            } else if (e.key === 'Escape') {
              onEditingChange(false)
            }
          }}
          rows={Math.min(8, Math.max(2, draft.split('\n').length))}
          className="w-full rounded border border-[var(--color-border)] bg-[var(--color-input-bg)] px-2 py-1 text-sm outline-none focus:border-[var(--color-text-weak)]"
        />
        <div className="flex justify-end gap-1 mt-1">
          <button onClick={() => onEditingChange(false)} className={cardBtnClass}>
            {t('common.cancel')}
          </button>
          <button onClick={submit} disabled={!draft.trim()} className={`${cardBtnClass} hover:text-[var(--color-text)] disabled:opacity-40`}>
            {t('common.save')}
          </button>
        </div>
      </div>
    )
  }

  return (
    <>
      {m.text}
      {m.attachments && m.attachments.length > 0 && <AttachmentGrid attachments={m.attachments} align="end" />}
      <div className="flex justify-end gap-1 mt-1">
        {canEdit && (
          <button
            onClick={() => onEditingChange(true)}
            className={`${cardBtnClass} hover:text-[var(--color-text)]`}
            title={t('common.edit')}
            aria-label={t('common.edit')}
          >
            {t('common.edit')}
          </button>
        )}
        <CardActions
          copyText={m.text}
          onDelete={onDelete}
          onRerun={canEdit ? () => onRerun?.(m.id) : undefined}
        />
      </div>
    </>
  )
}

const replanTodoStatusText = (t: (k: string) => string, status: 'pending' | 'in_progress' | 'completed'): string => {
  if (status === 'completed') return t('agent.replan.todoStatus.completed')
  if (status === 'in_progress') return t('agent.replan.todoStatus.in_progress')
  return t('agent.replan.todoStatus.pending')
}

const AgentMessageCardImpl: React.FC<{
  m: AgentMessage
  onDelete?: (id: string) => void
  onRerun?: (id: string, overrideText?: string) => void
  /** 重新生成（父级仅对最后一条 final 助手消息传入） */
  onRegenerate?: (id: string) => void
  /** 右键「提醒我」：父级按 id 取正文并调 IPC 建提醒（与 Chat 同链路） */
  onRemind?: RemindHandler
  /** 本机是否还有这条 fs_write 结果的快照（由列表批量查一次后传下来；异机恢复后为 false） */
  snapshotAvailable?: boolean
  /** 快照存在性这一发没查成 ⇒ 不是"本机没有"，卡片要把「暂时无法确认」说上屏（§436） */
  snapshotUnconfirmed?: boolean
  /**
   * U-04③：委派返回卡上的子会话入口（按返回值里的 8 位前缀唯一命中后跳转）。
   * 两个 prop 必须成对传入：缺解析器就不渲染入口（宁可不给，也不赌是哪一趟）。
   */
  onOpenSubSession?: (conversationId: string) => void
  /** 8 位前缀 → 直接子会话解析（由调用方对直接子会话列表做唯一命中判定） */
  resolveSubSessions?: (prefixes: string[]) => { id: string }[]
}> = ({ m, onDelete, onRerun, onRegenerate, onRemind, snapshotAvailable, snapshotUnconfirmed, onOpenSubSession, resolveSubSessions }) => {
  const { t } = useI18n()
  const [showReasoning, setShowReasoning] = useState(false)
  const [showSources, setShowSources] = useState(false)
  // 已被重试取代的失败占位：默认折叠，只留「已重试」一行；展开才看原始失败文本
  const [showSuperseded, setShowSuperseded] = useState(false)
  // 局部重规划折叠卡片：默认只留标题 + 触发原因 + 剩余步骤变化，展开看明细
  const [showReplan, setShowReplan] = useState(false)
  // 执行计划卡片：默认折叠（clarification 待确认区始终可见）
  const [showPlan, setShowPlan] = useState(false)
  // 用户卡编辑态提升到本层：右键菜单「编辑」可直接进入编辑
  const [editing, setEditing] = useState(false)
  // 右键菜单：点项即执行，点击外部/Esc 关闭（与 Chat MessageBubble 同模式）
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null)
  const [remindMenu, setRemindMenu] = useState<{ x: number; y: number } | null>(null)
  useEffect(() => {
    if (!ctxMenu) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setCtxMenu(null); setRemindMenu(null) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [ctxMenu])
  const del = onDelete ? () => onDelete(m.id) : undefined
  const canEditUser = m.role === 'user' && Boolean(onRerun && m.dbId)
  // 运行中父级不传 onDelete（对话壳：running → undefined），据此禁用右键；编辑态同样不弹
  const canCtx = Boolean(del) && !editing
  // §339：tool 结果要上屏的那份文本——被安全策略硬拒那句按界面语言取译文，其余原样。
  // 卡里那颗「复制」与右键「复制」都读这一份，两条路不许一个给译文一个给原文。
  // FsWriteActions 拿的仍是 content 原文——它要解析快照 id，不是给人读的句子
  const toolResultText = m.toolResult ? localizeShellDenial(m.toolResult.content, t) : ''

  /** 右键菜单项：按角色过滤（复制/编辑/重跑/重新生成/删除/提醒我），点项即执行并关闭 */
  const buildCtxItems = (): { key: string; label: string; danger?: boolean; onClick: () => void }[] => {
    const items: { key: string; label: string; danger?: boolean; onClick: () => void }[] = []
    if (m.role === 'user') {
      if (m.text) items.push({ key: 'copy', label: t('common.copy'), onClick: () => void writeClipboard(m.text) })
      if (canEditUser) items.push({ key: 'edit', label: t('common.edit'), onClick: () => setEditing(true) })
      if (canEditUser) items.push({ key: 'rerun', label: t('agent.rerun'), onClick: () => onRerun?.(m.id) })
    } else if (m.role === 'tool' && m.toolCall) {
      items.push({ key: 'copy', label: t('common.copy'), onClick: () => void writeClipboard(m.toolCall!.function.arguments) })
    } else if (m.role === 'tool' && m.toolResult) {
      items.push({ key: 'copy', label: t('common.copy'), onClick: () => void writeClipboard(toolResultText) })
    } else if (m.role === 'assistant') {
      if (m.text) items.push({ key: 'copy', label: t('common.copy'), onClick: () => void writeClipboard(m.text) })
      if (m.isFinal && onRegenerate) items.push({ key: 'regen', label: t('agent.regenerate'), onClick: () => onRegenerate(m.id) })
    }
    if (onRemind && (m.role === 'user' || m.role === 'assistant') && m.text) {
      items.push({
        key: 'remind',
        label: `⏰ ${t('reminder.menu.remindMe')}`,
        onClick: () => setRemindMenu({ x: ctxMenu!.x, y: ctxMenu!.y })
      })
    }
    if (del) items.push({ key: 'del', label: t('common.delete'), danger: true, onClick: del })
    return items
  }

  const handleCtx = (e: React.MouseEvent) => {
    if (!canCtx) return
    e.preventDefault()
    e.stopPropagation()
    setCtxMenu({ x: e.clientX, y: e.clientY })
  }

  const ctxItems = ctxMenu ? buildCtxItems() : []
  /** 右键菜单节点：fixed 定位 + 视口边缘 clamp，透明 overlay 承接外部点击/再次右键 */
  const ctxMenuNode = ctxMenu && ctxItems.length > 0 ? (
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
  ) : null

  /** 提醒时间预设浮层：选择后交父级按消息 id 取正文建提醒（与 Chat 同链路） */
  const remindMenuNode = remindMenu && onRemind ? (
    <ReminderMenu
      anchor={remindMenu}
      onClose={() => setRemindMenu(null)}
      onPick={(fireAt, repeatRule) => {
        setRemindMenu(null)
        onRemind(m.id, fireAt, repeatRule)
      }}
    />
  ) : null

  if (m.role === 'user') {
    return (
      <div className="flex justify-end" onContextMenu={handleCtx}>
        <div className="bg-[var(--color-surface-hover)] px-3 py-2 rounded-lg max-w-[80%] text-sm select-text">
          <UserCardBody m={m} editing={editing} onEditingChange={setEditing} onDelete={del} onRerun={onRerun} />
        </div>
        {ctxMenuNode}
        {remindMenuNode}
      </div>
    )
  }

  if (m.role === 'tool' && m.toolCall) {
    // 委派那一步额外挂角色标签：从**已在这里的参数 JSON** 现读，不是新字段（理由见 readDelegateRoleForDisplay）
    const delegateRole = readDelegateRoleForDisplay(m.toolCall.function.name, m.toolCall.function.arguments)
    return (
      <div className="text-xs px-3 py-2 rounded border border-[var(--color-info-bg)] bg-[var(--color-info-bg)]" onContextMenu={handleCtx}>
        <div className="text-[var(--color-info)] font-mono">
          {t('agent.callTool', { name: m.toolCall.function.name })}
          {delegateRole && (
            <span
              data-delegate-role={delegateRole}
              className="ml-1.5 px-1.5 py-0.5 rounded border border-[var(--color-border)] text-[var(--color-text)] text-[10px] font-sans"
            >
              {delegateRoleLabel(t, delegateRole)}
            </span>
          )}
        </div>
        <pre className="mt-1 text-[10px] text-[var(--color-text-muted)] whitespace-pre-wrap break-all">
          {m.toolCall.function.arguments}
        </pre>
        <CardActions copyText={m.toolCall.function.arguments} onDelete={del} />
        {ctxMenuNode}
      </div>
    )
  }

  if (m.role === 'tool' && m.toolResult) {
    // U-04③：委派返回卡按返回值里的 8 位前缀解析子会话入口——前缀 → 直接子会话唯一命中才给
    // 按钮（宁可不给，也不赌是哪一趟；与 AgentTraceList 同一口径）
    const delegateKids =
      m.toolResult.name === DELEGATE_TOOL_NAME && onOpenSubSession && resolveSubSessions
        ? resolveSubSessions(parseDelegationResultChildPrefixes(toolResultText))
        : []
    return (
      <div className={`text-xs px-3 py-2 rounded border ${m.isError ? 'border-[var(--color-danger-bg)] bg-[var(--color-danger-bg)]' : 'border-[var(--color-success-bg)] bg-[var(--color-success-bg)]'}`} onContextMenu={handleCtx}>
        <div className={`font-mono ${m.isError ? 'text-[var(--color-danger)]' : 'text-[var(--color-success)]'}`}>
          {m.isError ? t('agent.toolError') : t('agent.toolResult')}: {m.toolResult.name}
        </div>
        {m.toolResult.name === 'artifact_create' && !m.isError && readArtifactResult(toolResultText) ? (
          <ArtifactActions resultContent={toolResultText} />
        ) : m.toolResult.name === 'project_create' &&
          !m.isError &&
          (readProjectResult(toolResultText) || readWorkspaceProjectResult(toolResultText)) ? (
          <ProjectActions resultContent={toolResultText} />
        ) : (
          <pre className="mt-1 text-[10px] text-[var(--color-text-muted)] whitespace-pre-wrap break-all max-h-40 overflow-y-auto">
            {toolResultText}
          </pre>
        )}
        {/* §231：fs_write 的结果带快照 id 时给「还原到写入前」；没留快照时只说一句为什么，不出现坏按钮 */}
        {m.toolResult.name === 'fs_write' && !m.isError && (
          <FsWriteActions
            resultContent={m.toolResult.content}
            snapshotAvailable={snapshotAvailable}
            snapshotUnconfirmed={snapshotUnconfirmed}
            selfCheck
          />
        )}
        {/* §437：fs_apply_patch 一次提交多份文件，整批快照 id 收齐后倒序还原；没留快照的文件自动跳过 */}
        {m.toolResult.name === 'fs_apply_patch' && !m.isError && (
          <ApplyPatchActions
            resultContent={m.toolResult.content}
            snapshotsAvailable={snapshotAvailable}
            snapshotUnconfirmed={snapshotUnconfirmed}
            selfCheck
          />
        )}
        {/* U-04③：委派返回卡上的子会话入口（前缀唯一命中才渲染；点开走既有只读跳转链） */}
        {delegateKids.length > 0 && onOpenSubSession && (
          <div className="mt-1.5 flex flex-wrap gap-x-1.5">
            {delegateKids.map((k, i) => (
              <button
                key={k.id}
                onClick={() => onOpenSubSession(k.id)}
                data-testid={`agent-msg-open-sub-${m.id}-${i}`}
                title={k.id}
                className="px-1.5 py-0.5 rounded border border-[var(--color-text-weak)] text-[var(--color-text)] hover:opacity-80 transition-opacity"
              >
                {t('agent.openSubSession')}
              </button>
            ))}
          </div>
        )}
        <CardActions copyText={toolResultText} onDelete={del} />
        {ctxMenuNode}
      </div>
    )
  }

  // 任务清单卡（todo_write）：状态图标 + 进度计数，同一次运行内整卡更新
  if (m.role === 'assistant' && m.todos && m.todos.length > 0) {
    const done = m.todos.filter((item) => item.status === 'completed').length
    return (
      <div className="px-3 py-2 rounded-lg border border-[var(--color-info-bg)] bg-[var(--color-info-bg)] text-sm max-w-[80%]">
        <div className="flex justify-between items-center mb-1.5">
          <span className="text-xs text-[var(--color-info)] font-medium">{t('agent.todoTitle')}</span>
          <span className="text-[10px] text-[var(--color-text-muted)]">
            {t('agent.todoProgress', { done, total: m.todos.length })}
          </span>
        </div>
        <ul className="space-y-1">
          {m.todos.map((item, i) => (
            <li key={i} className="flex items-start gap-2 text-[13px]">
              <span className="shrink-0">
                {item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '▶' : '□'}
              </span>
              <span className={item.status === 'completed' ? 'line-through text-[var(--color-text-muted)]' : ''}>
                {item.content}
              </span>
            </li>
          ))}
        </ul>
      </div>
    )
  }

  // 规划失败轻量提示（P2 失败可观测性）：只占一行，不阻塞主流程
  if (m.role === 'assistant' && m.planNotice) {
    const n = m.planNotice
    return (
      <div
        className="px-3 py-1.5 rounded-lg text-[12px] border border-[var(--color-border)] bg-[var(--color-input-bg)] text-[var(--color-text-muted)] max-w-[80%]"
        data-testid="agent-plan-notice"
        data-plan-notice-stage={n.stage}
      >
        <span>{n.stage === 'plan' ? t('agent.planNotice.planFailed') : t('agent.planNotice.replanFailed')}</span>
        {n.detail && <span className="ml-1.5 text-[11px] text-[var(--color-text-weak)] break-all">{n.detail}</span>}
      </div>
    )
  }

  // 执行计划卡片（P2）：结构化展示目标/步骤；clarification 非空时突出「待确认」区
  if (m.role === 'assistant' && m.plan) {
    const p = m.plan
    const doneCount = p.steps.filter((s) => planStepTodoStatus(s, m.planTodos) === 'completed').length
    return (
      <div
        className="px-3 py-2 rounded-lg text-sm border border-[var(--color-border)] bg-[var(--color-input-bg)] max-w-[80%]"
        data-testid="agent-plan-card"
      >
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => setShowPlan((v) => !v)}
            aria-expanded={showPlan}
            className="flex items-center gap-1.5 text-left min-w-0"
          >
            <span className="text-[10px] text-[var(--color-text-muted)]">{showPlan ? '▼' : '▶'}</span>
            <span className="text-xs font-medium text-[var(--color-text)]">{t('agent.plan.title')}</span>
            {p.goal && (
              <span className="text-[11px] text-[var(--color-text-muted)] truncate max-w-[260px]" title={p.goal}>{p.goal}</span>
            )}
          </button>
          <span className="ml-auto shrink-0 text-[11px] text-[var(--color-text-muted)]" data-testid="agent-plan-progress">
            {m.planTodos && m.planTodos.length > 0
              ? t('agent.plan.progress', { done: doneCount, total: p.steps.length })
              : t('agent.plan.stepCount', { count: p.steps.length })}
          </span>
        </div>
        {p.clarification && (
          <div
            className="mt-2 px-2 py-1.5 rounded border border-[var(--color-info-bg)] bg-[var(--color-info-bg)]"
            data-testid="agent-plan-clarification"
          >
            <div className="text-[11px] font-medium text-[var(--color-info)]">{t('agent.plan.clarification.title')}</div>
            <div className="text-[13px] text-[var(--color-text)] whitespace-pre-wrap break-words">{p.clarification}</div>
            <div className="mt-0.5 text-[11px] text-[var(--color-text-muted)]">{t('agent.plan.clarification.hint')}</div>
          </div>
        )}
        {showPlan && (
          <div className="mt-2 space-y-1.5 text-[12px] text-[var(--color-text-muted)]">
            {p.constraints && p.constraints.length > 0 && (
              <div>
                <div className="text-[11px] text-[var(--color-text-weak)]">{t('agent.plan.constraints')}</div>
                <ul className="list-disc pl-4 space-y-0.5">
                  {p.constraints.map((c, i) => (
                    <li key={i}>{c}</li>
                  ))}
                </ul>
              </div>
            )}
            {p.assumptions && p.assumptions.length > 0 && (
              <div>
                <div className="text-[11px] text-[var(--color-text-weak)]">{t('agent.plan.assumptions')}</div>
                <ul className="list-disc pl-4 space-y-0.5">
                  {p.assumptions.map((a, i) => (
                    <li key={i}>{a}</li>
                  ))}
                </ul>
              </div>
            )}
            {p.successCriteria && p.successCriteria.length > 0 && (
              <div>
                <div className="text-[11px] text-[var(--color-text-weak)]">{t('agent.plan.successCriteria')}</div>
                <ul className="list-disc pl-4 space-y-0.5">
                  {p.successCriteria.map((c, i) => (
                    <li key={i}>{c}</li>
                  ))}
                </ul>
              </div>
            )}
            <div>
              <div className="text-[11px] text-[var(--color-text-weak)]">{t('agent.plan.steps')}</div>
              <ol className="list-decimal pl-4 space-y-0.5">
                {p.steps.map((s) => {
                  const status = planStepTodoStatus(s, m.planTodos)
                  return (
                    <li key={s.id} data-plan-step-status={status ?? 'pending'}>
                      <span className="mr-1 select-none" aria-hidden="true">
                        {status === 'completed' ? '✓' : status === 'in_progress' ? '▶' : '□'}
                      </span>
                      <span className={status === 'completed' ? 'line-through text-[var(--color-text-muted)]' : ''}>{s.title}</span>
                      {s.doneWhen && (
                        <div className="text-[11px] text-[var(--color-text-weak)]">
                          {t('agent.replan.doneWhen', { text: s.doneWhen })}
                        </div>
                      )}
                      {s.deps && s.deps.length > 0 && (
                        <div className="text-[11px] text-[var(--color-text-weak)]">
                          {t('agent.plan.deps', { text: s.deps.join('、') })}
                        </div>
                      )}
                      {s.tools && s.tools.length > 0 && (
                        <div className="text-[11px] text-[var(--color-text-weak)]">
                          {t('agent.plan.tools', { text: s.tools.join('、') })}
                        </div>
                      )}
                    </li>
                  )
                })}
              </ol>
            </div>
          </div>
        )}
      </div>
    )
  }

  // 局部重规划折叠卡片：触发原因 + 剩余步骤变化（不再把整段注入提示词铺进聊天区）
  if (m.role === 'assistant' && m.replan) {
    const r = m.replan
    const triggerLabel =
      r.trigger === 'tool_failures'
        ? t('agent.replan.trigger.toolFailures')
        : r.trigger === 'step_budget'
          ? t('agent.replan.trigger.stepBudget')
          : r.trigger === 'user_correction'
            ? t('agent.replan.trigger.userCorrection')
            : r.trigger === 'plan_drift'
              ? t('agent.replan.trigger.planDrift')
              : t('agent.replan.trigger.interjection')
    const summary = !r.structured
      ? t('agent.replan.fallback')
      : typeof r.previousRemainingCount === 'number'
        ? t('agent.replan.stepsChange', { from: r.previousRemainingCount, to: r.remaining.length })
        : t('agent.replan.remainingCount', { count: r.remaining.length })
    return (
      <div
        className="px-3 py-2 rounded-lg text-sm border border-[var(--color-border)] bg-[var(--color-input-bg)] max-w-[80%]"
        data-testid="agent-replan-card"
      >
        <button
          onClick={() => setShowReplan((v) => !v)}
          aria-expanded={showReplan}
          className="w-full flex items-center gap-1.5 text-left"
        >
          <span className="text-[10px] text-[var(--color-text-muted)]">{showReplan ? '▼' : '▶'}</span>
          <span className="text-xs font-medium text-[var(--color-text)]">{t('agent.replan.title')}</span>
          <span className="text-[11px] text-[var(--color-text-muted)]">{triggerLabel}</span>
          <span className="ml-auto shrink-0 text-[11px] text-[var(--color-text-muted)]">{summary}</span>
        </button>
        {showReplan && (
          <div className="mt-2 space-y-1.5 text-[12px] text-[var(--color-text-muted)]">
            {r.detail && (
              <div>
                <div className="text-[11px] text-[var(--color-text-weak)]">{t('agent.replan.detail')}</div>
                <div className="whitespace-pre-wrap break-words">{r.detail}</div>
              </div>
            )}
            {r.structured && r.completed.length > 0 && (
              <div>
                <div className="text-[11px] text-[var(--color-text-weak)]">{t('agent.replan.completed')}</div>
                <ul className="list-disc pl-4 space-y-0.5">
                  {r.completed.map((s) => (
                    <li key={s.id}>
                      {s.title}
                      {s.todoStatus && (
                        <span className="ml-1 text-[11px] text-[var(--color-text-weak)]">
                          （{replanTodoStatusText(t, s.todoStatus)}）
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {r.structured && (
              <div>
                <div className="text-[11px] text-[var(--color-text-weak)]">{t('agent.replan.remaining')}</div>
                {r.remaining.length > 0 ? (
                  <ol className="list-decimal pl-4 space-y-0.5">
                    {r.remaining.map((s) => (
                      <li key={s.id}>
                        {s.title}
                        {s.todoStatus && (
                          <span className="ml-1 text-[11px] text-[var(--color-text-weak)]">
                            （{replanTodoStatusText(t, s.todoStatus)}）
                          </span>
                        )}
                        {s.doneWhen && (
                          <div className="text-[11px] text-[var(--color-text-weak)]">
                            {t('agent.replan.doneWhen', { text: s.doneWhen })}
                          </div>
                        )}
                      </li>
                    ))}
                  </ol>
                ) : (
                  <div className="pl-1">{t('agent.replan.noRemaining')}</div>
                )}
              </div>
            )}
            {r.invalidatedAssumptions && r.invalidatedAssumptions.length > 0 && (
              <div>
                <div className="text-[11px] text-[var(--color-text-weak)]">{t('agent.replan.invalidated')}</div>
                <ul className="list-disc pl-4 space-y-0.5">
                  {r.invalidatedAssumptions.map((a, i) => (
                    <li key={i}>{a}</li>
                  ))}
                </ul>
              </div>
            )}
            {r.note && (
              <div>
                <div className="text-[11px] text-[var(--color-text-weak)]">{t('agent.replan.note')}</div>
                <div className="whitespace-pre-wrap break-words">{r.note}</div>
              </div>
            )}
          </div>
        )}
      </div>
    )
  }

  // 已被后续重试取代的失败占位（P1-3c 收尾）：折叠置灰 + 「已重试」，让当前有效回答一眼可见。
  // 只改展示：库里的行、发给模型的历史、步数计算都不受影响；最后一条失败没有后续记录，不走这里。
  if (m.role === 'assistant' && m.supersededByRetry) {
    return (
      <div
        className="px-3 py-2 rounded-lg text-sm border border-[var(--color-border)] bg-[var(--color-input-bg)] opacity-70"
        data-superseded-retry="1"
        onContextMenu={handleCtx}
      >
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--color-hover-overlay)] text-[var(--color-text-muted)]">
            {t('agent.supersededRetry')}
          </span>
          <span className="text-[11px] text-[var(--color-text-muted)]">{t('agent.supersededRetryHint')}</span>
          <button
            onClick={() => setShowSuperseded((v) => !v)}
            aria-expanded={showSuperseded}
            className="ml-auto text-[10px] px-1.5 py-0.5 rounded text-[var(--color-text-muted)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text)] transition-colors"
          >
            {showSuperseded ? t('agent.supersededRetryHide') : t('agent.supersededRetryShow')}
          </button>
        </div>
        {showSuperseded && (
          <div className="mt-1 whitespace-pre-wrap text-[var(--color-text-muted)]">{m.text}</div>
        )}
        {ctxMenuNode}
      </div>
    )
  }

  // assistant
  const htmlBlock = m.isFinal && m.text ? extractFirstHtmlBlock(m.text) : null
  return (
    <div className={`px-3 py-2 rounded-lg text-sm select-text ${m.isFinal ? 'bg-[var(--color-hover-overlay)]' : 'bg-[var(--color-input-bg)]'}`} onContextMenu={handleCtx}>
      {/* 思考过程（可折叠） */}
      {m.reasoning && m.reasoning.trim() && (
        <div className="mb-2">
          <div className="flex items-center justify-between gap-1">
            <button
              onClick={() => setShowReasoning((v) => !v)}
              className="text-[11px] text-[var(--color-text-muted)] hover:text-[var(--color-text)] flex items-center gap-1"
            >
              <span>{showReasoning ? '▼' : '▶'}</span>
              <span>{t('agent.thinking')}（{m.reasoning.length} 字）</span>
            </button>
            {/* 思考过程单独复制（纯思考卡无正文时这是唯一复制入口） */}
            <CopyButton text={m.reasoning} title={t('agent.copyReasoning')} className={cardBtnClass} />
          </div>
          {showReasoning && (
            <div className="mt-1 px-2 py-1.5 rounded bg-[var(--color-sidebar)] border border-[var(--color-border)] text-[12px] text-[var(--color-text-muted)] whitespace-pre-wrap max-h-60 overflow-y-auto">
              {m.reasoning}
            </div>
          )}
        </div>
      )}
      {m.isFinal && <div className="text-[10px] text-[var(--color-text-weak)] mb-1">{t('agent.finalAnswer')}</div>}
      <div className={`whitespace-pre-wrap ${m.isError ? 'text-[var(--color-danger)]' : ''}`}>{m.text || (m.isFinal ? '' : t('agent.thinking'))}</div>
      {htmlBlock && <HtmlBlockActions htmlBlock={htmlBlock} />}
      {/* P0-2b：检索事实——「没启用 / 检索了 0 条 / 检索失败」不再和「有来源」混为一谈 */}
      {m.retrieval && (m.retrieval.failed || !m.retrieval.searched || m.retrieval.hits === 0) && (
        <div className="mt-2 text-[11px] text-[var(--color-text-muted)]">
          {m.retrieval.failed
            ? t('chatview.retrieval.failed')
            : !m.retrieval.searched
              ? t('chatview.retrieval.off')
              : t('chatview.retrieval.empty')}
        </div>
      )}
      {/* 知识库引用来源 */}
      {m.sources && m.sources.length > 0 && (
        <div className="mt-2">
          <button
            onClick={() => setShowSources((v) => !v)}
            className="flex items-center gap-1 text-[11px] text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors"
          >
            <span>{showSources ? '▼' : '▶'}</span>
            <span>{t('chatview.sources', { count: m.sources.length })}</span>
          </button>
          {showSources && (
            <div className="mt-1.5 flex flex-col gap-1.5">
              {m.sources.map((s, i) => (
                <div
                  key={s.chunkId}
                  className="px-2.5 py-1.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-sidebar)]"
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    {s.kind === 'web' && s.url ? (
                      // 网页来源：标题本身就是可点链接（走既有 setWindowOpenHandler 开系统浏览器）
                      <a
                        href={s.url}
                        target="_blank"
                        rel="noreferrer"
                        className="text-[11px] text-[var(--color-text)] font-medium truncate hover:underline"
                      >
                        {i + 1}. {s.docTitle}
                      </a>
                    ) : (
                      <span className="text-[11px] text-[var(--color-text)] font-medium truncate">
                        {i + 1}. {s.docTitle}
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
                    {/* 与聊天气泡同一套跳转：缺 kbId 或 seq（A2 之前的老数据）就不给入口，别点了没反应 */}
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
              {m.sources.some((s) => typeof s.score === 'number') && (
                <p className="text-[10px] leading-relaxed text-[var(--color-text-muted)]">
                  {t('chatview.sourceScoreNote')}
                </p>
              )}
            </div>
          )}
        </div>
      )}
      {m.text && (
        <CardActions
          copyText={m.text}
          onDelete={del}
          onRegenerate={m.isFinal && onRegenerate ? () => onRegenerate(m.id) : undefined}
        />
      )}
      {ctxMenuNode}
      {remindMenuNode}
    </div>
  )
}

export const AgentMessageCard = React.memo(AgentMessageCardImpl)
