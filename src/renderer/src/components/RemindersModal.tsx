// 提醒中心：待发（pending）管理 + 历史（已触发/已错过/已取消）查阅
// 挂载于主窗口 App.tsx；打开期间到点/取消的广播会触发自动重拉
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import { Select } from './Select'
import { useToast } from './ToastProvider'
import { reportIpcError, hasIpcFailed, ipcFailText } from '../utils/ipc'
import { LoadFailNotice } from './LoadFailNotice'
import { StaleValueNotice } from './StaleValueNotice'
import { errText } from '../utils/error'
import { REMINDERS_CHANGED_EVENT } from '../utils/app-events'
import { repeatRuleLabel } from '../../../shared/reminder-rule'
import { isValidCronExpression } from '../../../shared/cron'
import type { ReminderRecord, ReminderRepeatRule, ReminderStatus, ReminderHistoryPage } from '../../../shared/types'
import { REMINDER_HISTORY_DEFAULT_LIMIT } from '../../../shared/schemas/reminder'

interface Props {
  onClose: () => void
}

type Tab = 'pending' | 'history'
type HistoryFilter = 'all' | Extract<ReminderStatus, 'fired' | 'missed' | 'cancelled'>

/** 改期弹窗的默认时间：终态行的原时间必是过去，预填它等于预填一个必然报错的值 */
function rescheduleDefaultFireAt(): number {
  const d = new Date(Date.now() + 60 * 60_000)
  d.setMinutes(Math.ceil(d.getMinutes() / 5) * 5, 0, 0)
  return d.getTime()
}

/** 完整本地时间（含年月日，跨天提醒看得清） */
function formatFireAt(ms: number): string {
  return new Date(ms).toLocaleString()
}

/** 循环规则词条注入：徽标文案由调用方给语言，纯函数只管结构（见 src/shared/reminder-rule.ts） */
function buildRuleWords(t: (key: string, params?: Record<string, string | number>) => string) {
  return {
    daily: (n: number) => t('reminder.center.ruleDaily', { interval: n }),
    weekly: (days: string) => t('reminder.center.ruleWeekly', { days }),
    monthly: (n: number) => t('reminder.center.ruleMonthly', { day: n }),
    cron: (expression: string) => t('reminder.center.ruleCron', { expression }),
    weekday: (n: number) => t(`reminder.center.weekday.${n}`),
    separator: t('reminder.center.weekdaySep')
  }
}

/** epoch ms → datetime-local input 值（YYYY-MM-DDTHH:mm，按本地时区） */
function toDatetimeLocal(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** datetime-local input 值 → epoch ms（按本地时区解析） */
function fromDatetimeLocal(s: string): number {
  return new Date(s).getTime()
}

/** 提醒数据变更（取消/创建）后通知角标等外部 UI 刷新 */
function notifyChanged(): void {
  window.dispatchEvent(new Event(REMINDERS_CHANGED_EVENT))
}

/** 历史行右侧状态徽标样式（终态三色弱化） */
function statusBadgeClass(status: ReminderStatus): string {
  if (status === 'fired') {
    return 'bg-[var(--color-success,#22c55e)] bg-opacity-15 text-[var(--color-success,#22c55e)]'
  }
  if (status === 'missed') {
    return 'bg-[var(--color-warning,#eab308)] bg-opacity-15 text-[var(--color-warning,#eab308)]'
  }
  return 'bg-[var(--color-text-muted)] bg-opacity-15 text-[var(--color-text-muted)]'
}

export const RemindersModal: React.FC<Props> = ({ onClose }) => {
  const { t } = useI18n()
  const ruleWords = buildRuleWords(t)
  const toast = useToast()
  const [tab, setTab] = useState<Tab>('pending')
  // §311：`reload(scope)` 是 async——来回快速点两个 tab 时，前一个 tab 那一发可能后到，
  // 于是「历史」tab 摆着「待发」那批记录（行内按钮与徽标是按 tab 画的 ⇒ 对着一张错表点「改期」）。
  // 判据同 §309／§264：「这一发是不是还给当前 tab」。ref 在 render 期同步，首次加载不会误挡。
  const tabRef = useRef<Tab>(tab)
  tabRef.current = tab
  // §348：这一屏有**两条归属轴**，缺一不可：
  //  · `tabRef`——"这一发是不是还给当前那个 tab"（§311 立的，挡的是跨 tab）；
  //  · `genRef`——"同一块屏里并发两发，谁说了算"（本批补）。同 tab 的并发不是想象出来的：
  //    到点广播（`onReminderFired` 那一发）与"取消／改期／删除后的重取"、还有 §345 那颗「重试」键
  //    （六个 caller 的现量行号写进台账 §348 那行——注释里不钉行号，§311 的注册表口径：行号会腐）
  //    可以在同一块屏上前后发出两发，于是**先发出的那一发可能后落地**，把一份"取消前"的清单画回来
  //    ⇒那一行照旧摆着、那颗「取消」照旧可点，再点一次就得到 §332 记过的那句谎
  //    （已经取消成功却弹"取消失败（提醒可能已触发）"）。广播还会在用户正看着这屏时自己来一发，
  //    所以这条路径比跨 tab 那条更常走到。

  const genRef = useRef(0)

  const [items, setItems] = useState<ReminderRecord[] | null>(null)
  // §222 同一口径：读不到就明说，别把列表长期挂在「加载中…」上
  const [loadErr, setLoadErr] = useState<string | null>(null)
  // §332：在飞态改成一"行"一格。改前是一个单槽 `busyId`——连点 A、B 两行取消时 A 先回，
  // finally 把那一格清掉，而 B 那一发还在飞 ⇒ B 的按钮重新可点，双击 B 就得到第二次
  // `{ok:false}`（已取消的不能重复取消）⇒ **已经取消成功却弹一句「取消失败（提醒可能已触发）」**
  const [busyIds, setBusyIds] = useState<Record<string, true>>({})
  const markBusy = (id: string, on: boolean): void =>
    setBusyIds((prev) => {
      const next = { ...prev }
      if (on) next[id] = true
      else delete next[id]
      return next
    })
  // 弹窗有三种模式：pending 行编辑（update）、终态行改期（reschedule，拉回 pending）、
  // 终态行文案编辑（editHistoryText，只改 text，不动状态/时间/规则）
  const [editing, setEditing] = useState<{
    record: ReminderRecord
    mode: 'edit' | 'reschedule' | 'editHistoryText'
  } | null>(null)
  // 历史分页：只保留当前页，offset 由上一页/下一页推进；hasMore 用 limit+1 判定，不查 COUNT
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>('all')
  const [historyOffset, setHistoryOffset] = useState(0)
  const [historyHasMore, setHistoryHasMore] = useState(false)

  const reload = useCallback(async (scope: Tab) => {
    // §348：派发前就挡——不是当前 tab 的那一发**根本别发出去**。
    // 光有"落地后再判 tab"不够：那一发一旦参与代次竞赛，就会把当前 tab 正在飞的那发算成"迟到"丢掉，
    // 而它自己回来时又被 tab 判据丢掉⇒两边都不写，这一屏卡在「加载中…」——比画回一份旧清单更难解释。
    // 走得得到的一刻：切 tab 那次 render 已把 `tabRef.current` 写成新 tab，而旧订阅的清理排在提交之后，
    // 就在这中间到达的广播带着的仍是旧 tab。
    if (tabRef.current !== scope) return
    const my = ++genRef.current
    try {
      // §223：`setItems(await listReminders())` 把失败对象直接写进列表 state ⇒
      // 下面 `items.length === 0` 为假、`items.map` 当场 TypeError（提醒中心整个打不开）。
      // §222 那个面在这里正好用上：读不到就明说读不到，别顶着「加载中…」
      const res =
        scope === 'history'
          ? await window.pocketai.listReminderHistory({
              ...(historyFilter !== 'all' ? { status: historyFilter } : {}),
              limit: REMINDER_HISTORY_DEFAULT_LIMIT,
              offset: historyOffset
            })
          : await window.pocketai.listReminders('pending')
      // §348：同一块屏上并发两发——只有**最后发出**的那一发能写回，迟到的那份旧清单不许画回来
      if (my !== genRef.current) return
      // §311：切走了就不替那个 tab 写屏，也不替它留一句「读不到」
      if (tabRef.current !== scope) return
      if (hasIpcFailed(res)) {
        setLoadErr(ipcFailText(res, t('common.unknownError')))
        return
      }
      const page = scope === 'history' ? (res as ReminderHistoryPage) : null
      if (page) setHistoryHasMore(page.hasMore)
      setItems(page ? page.items : (res as ReminderRecord[]))
      // §347：成功那一发必须把上一句「刷新失败」收回——挂着就是拿一份已经刷新的清单说"这是旧值"
      setLoadErr(null)
    } catch (e) {
      // §347：抛出面（桥层 reject，不走 safeHandle 的 `{ok:false}`）以前只进 console，
      // 于是"两条到货的路"里有一条没人认领（§251 的口径）；切走了仍不替那个 tab 留话（§311）
      if (my !== genRef.current) return
      if (tabRef.current !== scope) return
      setLoadErr(errText(e, t('common.unknownError')))
      reportIpcError('reminder.list')(e)
    }
  }, [t, historyFilter, historyOffset])

  useEffect(() => {
    // §347：换 tab 时那份原因是**上一个** tab 那一发的，挂在新一屏的「读不到」位上＝张冠李戴
    setItems(null)
    setLoadErr(null)
    void reload(tab)
  }, [tab, reload])

  // 打开期间订阅到点广播与本地变更事件：触发后该条消失/进历史、取消后即时反映
  useEffect(() => {
    const off = window.pocketai.onReminderFired(() => {
      void reload(tab)
    })
    const onLocalChanged = () => void reload(tab)
    window.addEventListener(REMINDERS_CHANGED_EVENT, onLocalChanged)
    return () => {
      off()
      window.removeEventListener(REMINDERS_CHANGED_EVENT, onLocalChanged)
    }
  }, [tab, reload])

  const handleCancel = async (id: string) => {
    markBusy(id, true)
    try {
      const r = await window.pocketai.cancelReminder(id)
      if (r.ok) {
        toast.success(t('reminder.center.cancelOk'))
        notifyChanged()
      } else {
        // §334：改前 IPC 失败与业务拒绝（已取消／已触发）并成同一句⇒用户分不清哪边出了问题；
        // 现在 `ipcFailText` 优先读 r.error（safeHandle 兜住的 infrastructure 错误），没有才落回兜底键
        toast.error(ipcFailText(r, t('reminder.center.cancelFail')))
      }
      await reload(tab)
    } catch (e) {
      toast.error(errText(e))
    } finally {
      markBusy(id, false)
    }
  }

  // 历史 tab missed 循环提醒一键「重新安排」：按原 rule 重算下次触发回 pending
  const handleRescheduleNext = async (id: string) => {
    markBusy(id, true)
    try {
      const r = await window.pocketai.rescheduleNextReminder(id)
      if (r.ok) {
        toast.success(t('reminder.center.rescheduleOk'))
        notifyChanged()
      } else {
        // §334：同 handleCancel——IPC 失败与业务拒绝（无循环规则／记录不存在）分开说
        toast.error(ipcFailText(r, t('reminder.center.rescheduleFail')))
      }
      await reload(tab)
    } catch (e) {
      toast.error(errText(e))
    } finally {
      markBusy(id, false)
    }
  }

  // 历史硬删：只删终态行，pending 只能取消；系统通知已发出，确认文案要说清
  const handleDeleteHistory = async (id: string) => {
    if (!window.confirm(t('reminder.center.deleteConfirm'))) return
    markBusy(id, true)
    try {
      const r = await window.pocketai.deleteReminderHistory(id)
      if (r.ok) {
        toast.success(t('reminder.center.deleteOk'))
        // 删掉本页最后一条时退回上一页，别留一张空页给用户
        if (items?.length === 1 && historyOffset > 0) {
          setHistoryOffset(historyOffset - REMINDER_HISTORY_DEFAULT_LIMIT)
        } else {
          await reload(tab)
        }
      } else if (hasIpcFailed(r)) {
        toast.error(ipcFailText(r, t('reminder.center.deleteFail')))
      } else {
        toast.error(t('reminder.center.deleteFail'))
      }
    } catch (e) {
      toast.error(errText(e))
    } finally {
      markBusy(id, false)
    }
  }

  const changeHistoryFilter = (next: string): void => {
    setHistoryFilter(next as HistoryFilter)
    setHistoryOffset(0)
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--color-modal-overlay)]"
      onClick={onClose}
    >
      <div
        className="bg-[var(--color-bg-elevated)] border border-[var(--color-border)] rounded-[var(--radius-lg)] shadow-[var(--shadow-soft)] w-[520px] max-w-[95vw] max-h-[80vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="p-4 border-b border-[var(--color-border)] flex items-center justify-between">
          <h3 className="text-sm font-semibold">⏰ {t('reminder.center.title')}</h3>
          <button className="text-[var(--color-text-muted)] hover:text-[var(--color-text)]" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="px-4 pt-2 text-[11px] text-[var(--color-text-muted)] leading-relaxed" data-testid="reminder-center-run-hint">
          {t('reminder.center.runHint')}
        </div>

        <div className="px-3 pt-2 flex gap-1">
          {(['pending', 'history'] as Tab[]).map((tb) => (
            <button
              key={tb}
              onClick={() => setTab(tb)}
              className={
                'px-3 py-1 text-xs rounded-t border-b-2 transition-colors ' +
                (tab === tb
                  ? 'border-[var(--color-text-weak)] text-[var(--color-text)] font-medium'
                  : 'border-transparent text-[var(--color-text-muted)] hover:text-[var(--color-text)]')
              }
            >
              {t(tb === 'pending' ? 'reminder.center.tabPending' : 'reminder.center.tabHistory')}
            </button>
          ))}
        </div>

        {tab === 'history' && (
          <div className="px-3 pt-2 flex flex-wrap items-center gap-2">
            <Select
              value={historyFilter}
              onChange={changeHistoryFilter}
              aria-label={t('reminder.center.filterAll')}
              data-testid="reminder-history-filter"
              className="select-mini"
              options={[
                { value: 'all', label: t('reminder.center.filterAll') },
                { value: 'fired', label: t('reminder.center.statusFired') },
                { value: 'missed', label: t('reminder.center.statusMissed') },
                { value: 'cancelled', label: t('reminder.center.statusCancelled') }
              ]}
            />
            <span className="text-[10px] text-[var(--color-text-muted)]" data-testid="reminder-history-ttl">
              {t('reminder.center.historyTtlHint')}
            </span>
          </div>
        )}

        <div className="p-3 overflow-y-auto flex-1">
          {/* §347：清单已经在屏上、这一发又没读到时＝§345 那一族的第八处。
              上面那条 `items === null` 的门只管"一发都没读到"，两者互斥、同块并存。 */}
          {items !== null && loadErr && (
            <div className="mb-2">
              <StaleValueNotice
                what={t('reminder.center.title')}
                msg={loadErr}
                onRetry={() => void reload(tab)}
                testid="reminders-list-stale-retry"
              />
            </div>
          )}
          {items === null ? (
            loadErr ? (
              // §350：这一张脸（一发都没读到过）以前在同屏没有任何出口——§347 那颗键长在"有旧值"那一支，
              // 而广播与 `pocketai:reminders-changed` 都要另一次到点或另一次**成功**动作才发得出（§349 真机：
              // 表恢复后这句仍挂在屏上，直到关掉重开）。补的是同级那颗重试，键照旧在 alert 盒子外面（§268）。
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <LoadFailNotice msg={loadErr} />
                <button
                  data-testid="reminders-list-read-retry"
                  className="text-xs underline text-[var(--color-text-muted)]"
                  onClick={() => void reload(tab)}
                >
                  {t('agent.retryRead')}
                </button>
              </div>
            ) : (
              <p className="text-xs text-[var(--color-text-muted)] py-6 text-center">{t('common.loading')}</p>
            )
          ) : items.length === 0 ? (
            <p className="text-xs text-[var(--color-text-muted)] py-6 text-center">
              {t(tab === 'pending' ? 'reminder.center.empty' : 'reminder.center.historyEmpty')}
            </p>
          ) : (
            <div className="space-y-1.5">
              {items.map((r) => {
                const ruleLabel = repeatRuleLabel(r.repeatRule, ruleWords)
                return (
                <div
                  key={r.id}
                  className="flex items-center gap-3 px-3 py-2 rounded bg-[var(--color-sidebar)] border border-[var(--color-border)]"
                >
                  <div className="flex-1 min-w-0">
                    <div className="text-sm truncate" title={r.text}>{r.text}</div>
                    <div className="text-[11px] text-[var(--color-text-muted)] mt-0.5">
                      {formatFireAt(r.fireAt)}
                      {ruleLabel && (
                        <span className="ml-1.5 px-1 py-px rounded text-[10px] border border-[var(--color-border)]">
                          {ruleLabel}
                        </span>
                      )}
                      {r.conversationId && (
                        <span className="ml-1.5 px-1 py-px rounded text-[10px] bg-[var(--color-surface-hover)] text-[var(--color-text-weak)]">
                          {t('reminder.center.fromChat')}
                        </span>
                      )}
                    </div>
                  </div>
                  {tab === 'pending' ? (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        onClick={() => setEditing({ record: r, mode: 'edit' })}
                        disabled={!!busyIds[r.id]}
                        className="btn-ghost text-[11px] text-[var(--color-text)] disabled:opacity-50"
                      >
                        {t('reminder.center.edit')}
                      </button>
                      <button
                        onClick={() => void handleCancel(r.id)}
                        disabled={!!busyIds[r.id]}
                        className="btn-ghost text-[11px] text-[var(--color-danger)] disabled:opacity-50"
                      >
                        {t('reminder.center.cancel')}
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1 shrink-0">
                      {/* 终态行可编辑文案（只改 text，不动状态/时间/规则）；改期是另一条独立路径 */}
                      <button
                        data-testid="reminder-history-edit"
                        onClick={() => setEditing({ record: r, mode: 'editHistoryText' })}
                        disabled={!!busyIds[r.id]}
                        className="btn-ghost text-[11px] text-[var(--color-text)] disabled:opacity-50"
                      >
                        {t('reminder.center.editHistoryText')}
                      </button>
                      {/* 终态行（fired/missed/cancelled）都能改期回 pending：后端 RESCHEDULE 早就能用，
                          此前渲染端一个入口都没接 */}
                      <button
                        onClick={() => setEditing({ record: r, mode: 'reschedule' })}
                        disabled={!!busyIds[r.id]}
                        className="btn-ghost text-[11px] text-[var(--color-text)] disabled:opacity-50"
                      >
                        {t('reminder.center.rescheduleAt')}
                      </button>
                      {/* missed 循环提醒：一键重新安排（按原 rule 重算下次触发回 pending） */}
                      {r.status === 'missed' && r.repeatRule && (
                        <button
                          onClick={() => void handleRescheduleNext(r.id)}
                          disabled={!!busyIds[r.id]}
                          className="btn-ghost text-[11px] text-[var(--color-text)] disabled:opacity-50"
                        >
                          {t('reminder.center.reschedule')}
                        </button>
                      )}
                      <span
                        className={
                          'px-1.5 py-px rounded text-[10px] ' + statusBadgeClass(r.status)
                        }
                      >
                        {t(
                          r.status === 'fired'
                            ? 'reminder.center.statusFired'
                            : r.status === 'missed'
                              ? 'reminder.center.statusMissed'
                              : 'reminder.center.statusCancelled'
                        )}
                      </span>
                      <button
                        data-testid="reminder-history-delete"
                        onClick={() => void handleDeleteHistory(r.id)}
                        disabled={!!busyIds[r.id]}
                        className="btn-ghost text-[11px] text-[var(--color-danger)] disabled:opacity-50"
                      >
                        {t('reminder.center.delete')}
                      </button>
                    </div>
                  )}
                </div>
                )
              })}
            </div>
          )}
        </div>

        {tab === 'history' && items !== null && (
          <div className="px-3 pb-2 flex items-center justify-end gap-2 text-[11px] text-[var(--color-text-muted)]">
            <button
              data-testid="reminder-history-prev"
              className="btn-ghost disabled:opacity-40"
              disabled={historyOffset === 0}
              onClick={() => setHistoryOffset(Math.max(0, historyOffset - REMINDER_HISTORY_DEFAULT_LIMIT))}
            >
              {t('reminder.center.prevPage')}
            </button>
            <span data-testid="reminder-history-page-info">
              {t('reminder.center.pageInfo', {
                page: Math.floor(historyOffset / REMINDER_HISTORY_DEFAULT_LIMIT) + 1
              })}
            </span>
            <button
              data-testid="reminder-history-next"
              className="btn-ghost disabled:opacity-40"
              disabled={!historyHasMore}
              onClick={() => setHistoryOffset(historyOffset + REMINDER_HISTORY_DEFAULT_LIMIT)}
            >
              {t('reminder.center.nextPage')}
            </button>
          </div>
        )}
      </div>

      {/* 编辑 pending 提醒：弹层改时间/文本/循环规则 */}
      {editing && (
        <EditReminderDialog
          record={editing.record}
          mode={editing.mode}
          onClose={() => setEditing(null)}
          onDone={async () => {
            await reload(tab)
            notifyChanged()
          }}
        />
      )}
    </div>
  )
}

/** 编辑提醒弹窗：仿 RenameDocDialog overlay 模式。
 *  edit=改 pending 行全部字段；reschedule=终态行改期回 pending（不动文本）；
 *  editHistoryText=终态行只改文案（不动状态/时间/规则）。 */
const EditReminderDialog: React.FC<{
  record: ReminderRecord
  mode: 'edit' | 'reschedule' | 'editHistoryText'
  onClose: () => void
  onDone: () => Promise<void> | void
}> = ({ record, mode, onClose, onDone }) => {
  const { t } = useI18n()
  const toast = useToast()
  const [text, setText] = useState(record.text)
  const [fireAtLocal, setFireAtLocal] = useState(
    toDatetimeLocal(mode === 'reschedule' ? rescheduleDefaultFireAt() : record.fireAt)
  )
  // repeatRule 编辑态：'none'=清除变一次性；'daily'/'weekly'/'monthly'/'cron'=对应规则
  const initialKind = record.repeatRule?.kind ?? 'none'
  type RuleKind = 'none' | 'daily' | 'weekly' | 'monthly' | 'cron'
  const [ruleKind, setRuleKind] = useState<RuleKind>(initialKind as RuleKind)
  const [intervalDays, setIntervalDays] = useState(
    record.repeatRule?.kind === 'daily' ? String(record.repeatRule.intervalDays) : '1'
  )
  const [weekdays, setWeekdays] = useState<number[]>(
    record.repeatRule?.kind === 'weekly' ? record.repeatRule.weekdays : [1]
  )
  const [dayOfMonth, setDayOfMonth] = useState(
    record.repeatRule?.kind === 'monthly' ? String(record.repeatRule.dayOfMonth) : '1'
  )
  const [cronExpression, setCronExpression] = useState(
    record.repeatRule?.kind === 'cron' ? record.repeatRule.expression : '0 9 * * 1-5'
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const submit = async () => {
    const trimmed = text.trim()
    if (!trimmed || busy) return
    setBusy(true)
    setError('')
    try {
      // 终态行只改文案：只传 text，不带 fireAt/repeatRule——repo 层据此放行终态行，
      // 状态/时间/规则一律不动（要改时间走「改期」那条独立路径）
      if (mode === 'editHistoryText') {
        const r = await window.pocketai.updateReminder({ id: record.id, text: trimmed })
        if (!r.ok) {
          setError(r.error ?? t('reminder.center.editFail'))
          return
        }
        toast.success(t('reminder.center.editOk'))
        await onDone()
        onClose()
        return
      }
      const fireAt = fromDatetimeLocal(fireAtLocal)
      if (!Number.isFinite(fireAt)) {
        setError(t('reminder.center.errFireAt'))
        return
      }
      let repeatRule: ReminderRepeatRule | null
      if (ruleKind === 'none') {
        repeatRule = null
      } else if (ruleKind === 'daily') {
        const d = Math.max(1, Math.min(365, Math.floor(Number(intervalDays) || 1)))
        repeatRule = { kind: 'daily', intervalDays: d }
      } else if (ruleKind === 'weekly') {
        const wds = weekdays.slice().sort((a, b) => a - b)
        if (wds.length === 0) {
          setError(t('reminder.center.errWeekdays'))
          return
        }
        repeatRule = { kind: 'weekly', weekdays: wds }
      } else if (ruleKind === 'monthly') {
        const dom = Math.max(1, Math.min(31, Math.floor(Number(dayOfMonth) || 1)))
        repeatRule = { kind: 'monthly', dayOfMonth: dom }
      } else {
        const expression = cronExpression.trim()
        if (!isValidCronExpression(expression)) {
          setError(t('reminder.center.errCron'))
          return
        }
        repeatRule = { kind: 'cron', expression }
      }
      // RESCHEDULE 的 repeatRule 是 optional 且不接受 null（schema 会拒），一次性就不传该字段
      const r =
        mode === 'reschedule'
          ? await window.pocketai.rescheduleReminder({
              id: record.id,
              fireAt,
              ...(repeatRule ? { repeatRule } : {})
            })
          : await window.pocketai.updateReminder({
              id: record.id,
              text: trimmed,
              fireAt,
              repeatRule
            })
      if (!r.ok) {
        // 时间范围这类校验只有主进程知道原因，优先显示它的原文
        setError(r.error ?? t(mode === 'reschedule' ? 'reminder.center.rescheduleAtFail' : 'reminder.center.editFail'))
        return
      }
      toast.success(t(mode === 'reschedule' ? 'reminder.center.rescheduleAtOk' : 'reminder.center.editOk'))
      await onDone()
      onClose()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const toggleWeekday = (d: number) => {
    setWeekdays((prev) =>
      prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d]
    )
  }

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[var(--color-modal-overlay)]"
      onClick={onClose}
    >
      <div
        className="w-[460px] bg-[var(--color-sidebar)] rounded-lg border border-[var(--color-border)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)]">
          <h3 className="text-sm font-semibold">
            {t(
              mode === 'reschedule'
                ? 'reminder.center.rescheduleAtTitle'
                : mode === 'editHistoryText'
                  ? 'reminder.center.editHistoryTextTitle'
                  : 'reminder.center.editTitle'
            )}
          </h3>
          <button onClick={onClose} className="btn-ghost text-xs">
            {t('common.close')}
          </button>
        </div>
        <div className="p-4 space-y-3">
          <div>
            <label className="block text-xs text-[var(--color-text-muted)] mb-1">
              {t('reminder.center.fieldText')}
            </label>
            {mode === 'reschedule' ? (
              <div className="text-sm text-[var(--color-text)] break-words" title={record.text}>
                {record.text}
              </div>
            ) : (
              <textarea
                className="input w-full resize-none"
                rows={2}
                maxLength={500}
                value={text}
                autoFocus
                onChange={(e) => setText(e.target.value)}
              />
            )}
          </div>
          {mode === 'editHistoryText' ? (
            <p className="text-[11px] text-[var(--color-text-muted)]">
              {t('reminder.center.editHistoryTextHint')}
            </p>
          ) : (
            <>
          <div>
            <label className="block text-xs text-[var(--color-text-muted)] mb-1">
              {t('reminder.center.fieldFireAt')}
            </label>
            <input
              type="datetime-local"
              className="input w-full"
              value={fireAtLocal}
              onChange={(e) => setFireAtLocal(e.target.value)}
            />
          </div>
          <div>
            <label className="block text-xs text-[var(--color-text-muted)] mb-1">
              {t('reminder.center.fieldRepeat')}
            </label>
            <Select
              className="input w-full"
              data-testid="reminder-rule-select"
              value={ruleKind}
              onChange={(v) => setRuleKind(v as typeof ruleKind)}
              options={[
                { value: 'none', label: t('reminder.center.repeatNone') },
                { value: 'daily', label: t('reminder.center.repeatDaily') },
                { value: 'weekly', label: t('reminder.center.repeatWeekly') },
                { value: 'monthly', label: t('reminder.center.repeatMonthly') },
                { value: 'cron', label: t('reminder.center.repeatCron') }
              ]}
            />
          </div>
          {ruleKind === 'daily' && (
            <div className="flex items-center gap-2">
              <label className="text-xs text-[var(--color-text-muted)]">
                {t('reminder.center.intervalDays')}
              </label>
              <input
                type="number"
                min={1}
                max={365}
                className="input w-20"
                value={intervalDays}
                onChange={(e) => setIntervalDays(e.target.value)}
              />
            </div>
          )}
          {ruleKind === 'weekly' && (
            <div className="flex flex-wrap gap-1">
              {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => toggleWeekday(d)}
                  className={
                    'px-2 py-1 text-xs rounded border transition-colors ' +
                    (weekdays.includes(d)
                      ? 'bg-[var(--color-text)] text-[var(--color-surface)] border-[var(--color-text-weak)]'
                      : 'border-[var(--color-border)] text-[var(--color-text-muted)] hover:text-[var(--color-text)]')
                  }
                >
                  {t(`reminder.center.weekday.${d}`)}
                </button>
              ))}
            </div>
          )}
          {ruleKind === 'monthly' && (
            <div className="flex items-center gap-2">
              <label className="text-xs text-[var(--color-text-muted)]">
                {t('reminder.center.dayOfMonth')}
              </label>
              <input
                type="number"
                min={1}
                max={31}
                className="input w-20"
                value={dayOfMonth}
                onChange={(e) => setDayOfMonth(e.target.value)}
              />
            </div>
          )}
          {ruleKind === 'cron' && (
            <div>
              <label className="block text-xs text-[var(--color-text-muted)] mb-1">
                {t('reminder.center.cronExpression')}
              </label>
              <input
                type="text"
                data-testid="reminder-cron-expression"
                className="input w-full font-mono"
                maxLength={120}
                placeholder="0 9 * * 1-5"
                value={cronExpression}
                onChange={(e) => setCronExpression(e.target.value)}
              />
              <p className="text-[11px] text-[var(--color-text-muted)] mt-1">
                {t('reminder.center.cronHint')}
              </p>
            </div>
          )}
            </>
          )}
          {error && <p className="text-xs text-[var(--color-danger)]">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 px-4 py-3 border-t border-[var(--color-border)]">
          <button onClick={onClose} className="btn-ghost text-xs">
            {t('common.cancel')}
          </button>
          <button
            onClick={submit}
            disabled={!text.trim() || busy}
            className="btn-accent text-xs disabled:opacity-50"
          >
            {t('common.save')}
          </button>
        </div>
      </div>
    </div>
  )
}
