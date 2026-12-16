import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { AssistantRecord, ProviderRecord, SkillRecord } from '../../../../shared/types'
import { useI18n } from '../../i18n'
import { AssistantEditor } from './AssistantEditor'
import { hasIpcFailed, ipcFailText, logIpcError } from '../../utils/ipc'
import { LoadFailNotice } from '../../components/LoadFailNotice'
import { errText } from '../../utils/error'
import { useTransientNotice } from '../../hooks/useTransientNotice'
import { useToast } from '../../components/ToastProvider'
import { useConfirm } from '../../components/ConfirmDialog'
import { assistantDisplayName, assistantDisplayDescription, assistantDisplayWelcome } from '../../utils/assistant-display'

interface Props {
  providers: ProviderRecord[]
  onClose: () => void
  onChanged: () => void
  /** 使用某个助手（内置或自定义）：选中并新建对话 */
  onUse?: (id: string) => void
  /** 打开市场时直接进入该助手的详情页 */
  initialDetailId?: string
}

type View =
  | { mode: 'grid' }
  | { mode: 'detail'; id: string }
  | { mode: 'edit'; id: string }
  | { mode: 'create' }

export const AssistantMarket: React.FC<Props> = ({ providers, onClose, onChanged, onUse, initialDetailId }) => {
  const { t } = useI18n()
  const toast = useToast()
  const { confirm, dialog } = useConfirm()
  const [assistants, setAssistants] = useState<AssistantRecord[]>([])
  const [view, setView] = useState<View>(initialDetailId ? { mode: 'detail', id: initialDetailId } : { mode: 'grid' })
  const { notice, show: flash } = useTransientNotice<string>(2000)

  /**
   * §273：这一发读失败时，市场网格整片空白（这一屏连「真的没有」那句都没有）⇒ 把通道故障演成"一个助手都没有"。
   * 出路只有"关掉市场再开一次"，而市场里可能正在编辑／详情视图里看东西，按 §268 判据算"代价大到等于没出口"⇒ 配一颗重试键。
   */
  const [assistantsUnread, setAssistantsUnread] = useState<{ error?: string } | null>(null)

  const load = useCallback(() => {
    return window.pocketai
      .listAssistants()
      .then((v) => {
        if (hasIpcFailed(v)) {
          setAssistantsUnread({ error: v.error })
          return
        }
        setAssistantsUnread(null)
        setAssistants(v)
      })
      .catch((e: unknown) => {
        setAssistantsUnread({ error: errText(e, '') })
        logIpcError('assistantMarket.list', e)
      })
  }, [])
  useEffect(() => {
    load()
  }, [load])

  const current = view.mode === 'detail' || view.mode === 'edit'
    ? assistants.find((a) => a.id === view.id) ?? null
    : null

  /**
   * 详情页「关联技能」：`skill_ids` join 全局技能清单，只展示图标 + 名称。
   * - 不复制技能侧的状态/反向计数，也不拿它做「能力」推断；
   * - `skill_ids` 为空时根本不发这一发，区块也不渲染；
   * - 清单读不到时保持 null ⇒ 区块不渲染（"不知道"不许画成"没有"）；回到网格后下次进详情再试一次。
   */
  const [skills, setSkills] = useState<SkillRecord[] | null>(null)
  const skillsRequested = useRef<string | null>(null)
  const detailId = view.mode === 'detail' ? view.id : null
  const boundSkillIds = current?.skillIds ?? []

  useEffect(() => {
    if (!detailId) {
      // 离开详情（回网格/去编辑）：允许下次进详情重新尝试
      skillsRequested.current = null
      return
    }
    if (!boundSkillIds.length || skills !== null) return
    if (skillsRequested.current === detailId) return
    skillsRequested.current = detailId
    let cancelled = false
    window.pocketai
      .listSkills()
      .then((v) => {
        if (cancelled) return
        // 失败对象 / 异常都停在 null：不写空数组，别把通道故障演成"这个助手没有技能"
        if (hasIpcFailed(v)) return
        setSkills(v)
      })
      .catch((e: unknown) => {
        if (!cancelled) logIpcError('assistantMarket.skills', e)
      })
    return () => {
      cancelled = true
    }
  }, [detailId, boundSkillIds.length, skills])

  const boundSkills: SkillRecord[] = []
  if (skills) {
    const byId = new Map(skills.map((s) => [s.id, s]))
    for (const id of boundSkillIds) {
      const s = byId.get(id)
      if (s) boundSkills.push(s)
    }
  }

  const handleDuplicate = async (id: string) => {
    const src = assistants.find((a) => a.id === id)
    const displayName = src ? `${assistantDisplayName(src, t)} ${t('assistant.copySuffix')}` : undefined
    try {
      const copy = await window.pocketai.duplicateAssistant(id, displayName)
      // 配额超限是 resolve 的 `{ok:false}`：不判就会照常 flash「已复制」，把失败演成成功
      if (hasIpcFailed(copy)) {
        toast.error(ipcFailText(copy, t('common.unknownError')))
        return
      }
      await load()
      onChanged()
      const dropped = (copy.droppedSkills ?? 0) + (copy.droppedKb ?? 0)
      if (dropped > 0) {
        toast.warning(t('am.duplicatedDropped', { skills: copy.droppedSkills, kb: copy.droppedKb }))
      } else {
        flash(t('am.duplicated'))
      }
      // 复制成功直接进编辑器：让用户马上能改名/改权限
      setView({ mode: 'edit', id: copy.id })
    } catch (e) {
      toast.error(errText(e, t('common.unknownError')))
    }
  }

  const handleToggleEnabled = async (a: AssistantRecord) => {
    try {
      const r = await window.pocketai.setAssistantEnabled(a.id, !a.enabled)
      if (hasIpcFailed(r)) {
        toast.error(ipcFailText(r, t('common.unknownError')))
        return
      }
      await load()
      onChanged()
      flash(a.enabled ? t('am.disabled') : t('am.enabled'))
    } catch (e) {
      toast.error(errText(e, t('common.unknownError')))
    }
  }

  const handleDelete = async (id: string) => {
    if (!(await confirm({ message: t('am.deleteConfirm'), danger: true }))) return
    const r = await window.pocketai.deleteAssistant(id)
    // §217：失败不判就照常 reload＋关详情 ⇒ 看起来删掉了，而库里还在（会话仍挂着它）
    if (hasIpcFailed(r)) {
      flash(ipcFailText(r, t('common.unknownError')))
      return
    }
    await load()
    onChanged()
    setView({ mode: 'grid' })
  }

  const handleTogglePin = async (a: AssistantRecord) => {
    const r = await window.pocketai.setAssistantPinned(a.id, !a.isPinned)
    if (hasIpcFailed(r)) {
      flash(ipcFailText(r, t('common.unknownError')))
      return
    }
    await load()
  }

  const modelNameOf = (a: AssistantRecord) => {
    if (!a.defaultProviderId || !a.defaultModel) return null
    const p = providers.find((x) => x.id === a.defaultProviderId)
    return p ? `${p.name} / ${a.defaultModel}` : a.defaultModel
  }

  const builtinBadge = `text-[9px] px-1.5 py-0.5 rounded bg-[var(--color-surface-hover)] text-[var(--color-text)]`
  const mineBadge = `text-[9px] px-1.5 py-0.5 rounded bg-[var(--color-inline-code-bg)] text-[var(--color-text-muted)]`

  return (
    <div className="fixed inset-0 z-50 bg-[var(--color-modal-overlay)] backdrop-blur-sm flex items-center justify-center p-6" onClick={onClose}>
      <div
        className="w-full max-w-4xl h-[80vh] flex flex-col rounded-[var(--radius-lg)] bg-[var(--color-bg-elevated)] border border-[var(--color-border)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 头部 */}
        <div className="shrink-0 flex items-center justify-between px-5 h-14 border-b border-[var(--color-border)]">
          <div className="flex items-center gap-3">
            {(view.mode === 'detail' || view.mode === 'edit' || view.mode === 'create') && (
              <button onClick={() => setView({ mode: 'grid' })} className="text-[var(--color-text-muted)] hover:text-[var(--color-text)] text-lg" title={t('common.back')}>
                ←
              </button>
            )}
            <h2 className="font-semibold">
              {view.mode === 'grid' && t('am.market')}
              {view.mode === 'detail' && t('am.detail')}
              {view.mode === 'edit' && t('am.edit')}
              {view.mode === 'create' && t('am.create')}
            </h2>
          </div>
          <div className="flex items-center gap-2">
            {view.mode === 'grid' && (
              <button className="btn-primary text-xs" onClick={() => setView({ mode: 'create' })}>
                {t('am.new')}
              </button>
            )}
            <button onClick={onClose} title={t('common.close')} className="w-8 h-8 rounded hover:bg-[var(--color-hover-overlay)] text-[var(--color-text-muted)] text-lg leading-none">×</button>
          </div>
        </div>

        {/* 内容 */}
        <div className="flex-1 overflow-y-auto p-5">
          {/* §273：读不到就说读不到——这一片空白不是"你一个助手都没建"（这一屏原本连「真的没有」那句话都没有）。
              键在 alert 盒子外面（§268），那句的 textContent 才是纯句子。 */}
          {view.mode === 'grid' && assistantsUnread && (
            <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1">
              <LoadFailNotice what={t('common.assistantsList')} msg={ipcFailText(assistantsUnread, t('common.unknownError'))} />
              <button
                data-testid="assistant-market-assistants-retry"
                className="text-xs underline text-[var(--color-text-muted)]"
                onClick={load}
              >
                {t('agent.retryRead')}
              </button>
            </div>
          )}
          {view.mode === 'grid' && (
            <div className="grid grid-cols-2 lg:grid-cols-3 gap-3">
              {assistants.map((a) => (
                <div
                  key={a.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => setView({ mode: 'detail', id: a.id })}
                  onKeyDown={(e) => { if (e.target === e.currentTarget && ['Enter', ' '].includes(e.key)) { e.preventDefault(); setView({ mode: 'detail', id: a.id }) } }}
                  className="cursor-pointer rounded-xl border border-[var(--color-border)] bg-[var(--color-sidebar)] p-4 hover:border-[var(--rule-strong)] transition-colors"
                >
                  <div className="flex items-start justify-between">
                    <span className="text-3xl">{a.avatar}</span>
                    <div className="flex gap-1">
                      {a.isPinned && <span title={t('am.pinned')}>📌</span>}
                      {a.isBuiltin ? (
                        <>
                          <span className={builtinBadge}>{t('am.builtin')}</span>
                          {a.enabled && <span className={mineBadge}>{t('am.enabled')}</span>}
                        </>
                      ) : (
                        <span className={mineBadge}>{t('am.mine')}</span>
                      )}
                    </div>
                  </div>
                  <h3 className="mt-2 font-medium text-sm">{assistantDisplayName(a, t)}</h3>
                  <p className="mt-1 text-xs text-[var(--color-text-muted)] line-clamp-3 leading-relaxed">{assistantDisplayDescription(a, t)}</p>
                  {a.isBuiltin && (
                    <button
                      className="mt-3 text-xs px-2 py-1 rounded border border-[var(--color-border)] hover:border-[var(--rule-strong)]"
                      onClick={(e) => {
                        e.stopPropagation()
                        void handleToggleEnabled(a)
                      }}
                    >
                      {a.enabled ? t('am.disable') : t('am.enable')}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          {view.mode === 'detail' && current && (
            <div className="max-w-2xl">
              <div className="flex items-start gap-4">
                <span className="text-5xl">{current.avatar}</span>
                <div className="flex-1">
                  <h3 className="text-xl font-semibold flex items-center gap-2">
                    {assistantDisplayName(current, t)}
                    {current.isBuiltin ? (
                      <span className="badge badge-accent">{t('am.builtin')}</span>
                    ) : (
                      <span className="badge badge-muted">{t('am.mine')}</span>
                    )}
                  </h3>
                  <p className="text-sm text-[var(--color-text-muted)] mt-1">{assistantDisplayDescription(current, t)}</p>
                </div>
              </div>

              <dl className="mt-5 space-y-3 text-sm">
                {modelNameOf(current) && (
                  <div>
                    <dt className="text-xs text-[var(--color-text-muted)] mb-0.5">{t('am.defaultModel')}</dt>
                    <dd className="font-mono text-xs">{modelNameOf(current)}</dd>
                  </div>
                )}
                <div>
                  <dt className="text-xs text-[var(--color-text-muted)] mb-0.5">{t('am.welcome')}</dt>
                  <dd className="bg-[var(--color-input-bg)] rounded-lg p-3 text-[13px]">{assistantDisplayWelcome(current, t) || t('am.noWelcome')}</dd>
                </div>
                <div>
                  <dt className="text-xs text-[var(--color-text-muted)] mb-0.5">System Prompt</dt>
                  <dd className="bg-[var(--color-input-bg)] rounded-lg p-3 text-xs whitespace-pre-wrap font-mono leading-relaxed max-h-60 overflow-y-auto">
                    {current.systemPrompt || t('am.noPrompt')}
                  </dd>
                </div>
              </dl>

              {/* 关联技能：只在 skill_ids 非空且技能清单确实读到、且至少一条能 join 上时渲染。
                  读不到 / 空引用都不出现，避免把"不知道"或"没有引用"说成能力缺失。 */}
              {boundSkills.length > 0 && (
                <div className="mt-5" data-testid="assistant-market-skills">
                  <div className="text-xs text-[var(--color-text-muted)] mb-1.5">{t('am.skills')}</div>
                  <div className="flex flex-wrap gap-1.5">
                    {boundSkills.map((s) => (
                      <span
                        key={s.id}
                        className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-full bg-[var(--color-input-bg)]"
                      >
                        <span aria-hidden>{s.icon}</span>
                        <span>{s.name}</span>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap gap-2 mt-5">
                {current.isBuiltin && (
                  <button
                    className={current.enabled ? 'btn-ghost' : 'btn-primary'}
                    onClick={() => void handleToggleEnabled(current)}
                  >
                    {current.enabled ? t('am.disable') : t('am.enable')}
                  </button>
                )}
                {onUse && (!current.isBuiltin || current.enabled) && (
                  <button
                    className="btn-primary"
                    onClick={() => onUse(current.id)}
                  >
                    {t('am.use')}
                  </button>
                )}
                {current.isBuiltin ? (
                  <button className="btn-ghost" onClick={() => handleDuplicate(current.id)}>
                    {t('am.copy')}
                  </button>
                ) : (
                  <>
                    <button className="btn-ghost" onClick={() => setView({ mode: 'edit', id: current.id })}>
                      {t('common.edit')}
                    </button>
                    <button className="btn-ghost text-[var(--color-danger)]" onClick={() => handleDelete(current.id)}>
                      {t('common.delete')}
                    </button>
                  </>
                )}
                <button className="btn-ghost" onClick={() => handleTogglePin(current)}>
                  {current.isPinned ? t('am.unpin') : t('am.pin')}
                </button>
              </div>
            </div>
          )}

          {(view.mode === 'edit' || view.mode === 'create') && (
            <div className="max-w-2xl">
              <AssistantEditor
                initial={view.mode === 'edit' && current ? current : {}}
                providers={providers}
                onCancel={() => setView({ mode: 'grid' })}
                onSaved={async () => {
                  await load()
                  onChanged()
                  setView({ mode: 'grid' })
                  flash(t('am.saved'))
                }}
              />
            </div>
          )}
        </div>

        {notice && (
          <div className="shrink-0 px-5 py-2 text-xs text-center bg-[var(--color-surface-hover)] text-[var(--color-text)]">
            {notice}
          </div>
        )}
      </div>
      {dialog}
    </div>
  )
}
