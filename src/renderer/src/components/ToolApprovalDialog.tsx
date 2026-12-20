// 全局工具调用审批弹窗（shell_exec 等 confirm 级工具）
// 主进程通过 AGENT_TOOL_APPROVAL_EVENT 推送请求，用户在此允许/拒绝。
// 多条请求按到达顺序排队；5 分钟无应答主进程会自动按拒绝处理。
import { useEffect, useState } from 'react'
import { useI18n } from '../i18n'
import type { ToolApprovalRequestEvent } from '../../../shared/types'
import { logIpcError } from '../utils/ipc'
import { approvalReasonText } from '../utils/approval-reason'

/** 按危险区间把命令切段，命中部分包危险色 span（区间已排序合并，下标对原始命令对齐） */
function highlightSegments(
  text: string,
  ranges?: Array<{ start: number; end: number }>
): React.ReactNode {
  if (!ranges || ranges.length === 0) return text
  const nodes: React.ReactNode[] = []
  let pos = 0
  ranges.forEach((r, i) => {
    const s = Math.max(r.start, pos)
    const e = Math.min(r.end, text.length)
    if (s > pos) nodes.push(text.slice(pos, s))
    if (e > s) {
      nodes.push(
        <span
          key={i}
          className="rounded-sm px-0.5 font-semibold"
          style={{ color: 'var(--color-danger)', background: 'var(--color-danger-bg)' }}
        >
          {text.slice(s, e)}
        </span>
      )
    }
    pos = Math.max(pos, e)
  })
  if (pos < text.length) nodes.push(text.slice(pos))
  return nodes
}

export const ToolApprovalDialog: React.FC = () => {
  const { t } = useI18n()
  const [queue, setQueue] = useState<ToolApprovalRequestEvent[]>([])
  // 防双击：同一帧重复点击不得连吞两条排队审批
  const [busy, setBusy] = useState(false)
  const [staleNote, setStaleNote] = useState(false)
  // 「本次会话总是允许」勾选状态：每条审批独立重置
  const [alwaysAllow, setAlwaysAllow] = useState(false)

  useEffect(() => {
    // 返回值为退订函数
    return window.pocketai.onToolApprovalRequest((evt) => {
      setQueue((prev) => [...prev, evt])
    })
  }, [])

  const current = queue[0] ?? null

  // 切到下一条审批时重置按钮锁、超时提示与总是允许勾选
  useEffect(() => {
    setBusy(false)
    setStaleNote(false)
    setAlwaysAllow(false)
  }, [current?.approvalId])

  const respond = async (approved: boolean) => {
    const head = queue[0]
    if (!head || busy) return
    setBusy(true)
    try {
      // 仅在允许时把「总是允许」带上；拒绝一律不记；强制确认的条目一律不带
      const res = await window.pocketai.respondToolApproval(head.approvalId, approved, approved && alwaysAllow && !head.forceConfirm && head.risk !== 'danger')
      if (!res.ok) {
        // 主进程已按 5 分钟超时自动拒绝：保留弹窗并提示，不允许误以为已放行
        setStaleNote(true)
        return
      }
      setQueue((prev) => prev.slice(1))
    } catch (e) {
      logIpcError('toolApproval.respond', e)
      setStaleNote(true)
    } finally {
      setBusy(false)
    }
  }

  if (!current) return null

  // reason code → 文案；缺失时回退显示原始 code（宁可信息不丢）——与审批明细屏共用同一入口
  const reasonLabel = approvalReasonText(current.reason, t)
  const isDanger = current.risk === 'danger'
  // 危险档/强制逐次确认：不提供「本次会话总是允许」（主进程同样不认）
  const canAlwaysAllow = !isDanger && !current.forceConfirm

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-[var(--color-modal-overlay)] backdrop-blur-sm p-4">
      <div className="w-[min(640px,94vw)] max-h-[85vh] flex flex-col rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-bg-elevated)] shadow-[var(--shadow-soft)] overflow-hidden">
        {/* 头部 */}
        <div className="flex items-center gap-2 px-5 py-4 border-b border-[var(--color-border)] shrink-0">
          <span className="text-lg leading-none">{isDanger ? '⚠️' : '🔧'}</span>
          <h3 className="text-sm font-semibold">{t('agent.approval.title')}</h3>
          <span
            className="ml-auto rounded px-2 py-0.5 text-[11px] font-medium"
            style={{
              color: isDanger ? 'var(--color-danger)' : 'var(--color-text-muted)',
              background: isDanger ? 'var(--color-danger-bg)' : 'var(--color-hover-overlay)'
            }}
          >
            {current.toolName}
          </span>
        </div>

        {/* 内容 */}
        <div className="flex-1 overflow-auto min-h-0 px-5 py-4 space-y-3">
          <p
            className="text-xs rounded-md px-2.5 py-1.5"
            style={{
              color: isDanger ? 'var(--color-danger)' : 'var(--color-text)',
              background: isDanger ? 'var(--color-danger-bg)' : 'var(--color-surface-hover)'
            }}
          >
            {isDanger ? '🛑 ' : 'ℹ️ '}
            {reasonLabel}
          </p>

          {current.cwd && (
            <div className="text-xs text-[var(--color-text-muted)]">
              <span className="opacity-70">{t('agent.approval.cwd')}: </span>
              <span className="font-mono break-all">{current.cwd}</span>
            </div>
          )}

          {/* MCP 等非 shell 工具：语义化字段预览替代裸 JSON */}
          {current.fields && current.fields.length > 0 ? (
            <div className="space-y-2">
              {current.fields.map((f, i) => {
                const fk = `agent.approval.field.${f.key}`
                const fl = t(fk)
                return (
                  <div key={`${f.key}-${i}`}>
                    <div
                      className="text-xs text-[var(--color-text-muted)] mb-1"
                      title={f.description}
                    >
                      {f.label ?? (fl === fk ? f.key : fl)}
                    </div>
                    {f.mono ? (
                      <pre className="m-0 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] p-3 font-mono text-xs leading-relaxed">
                        {f.value}
                      </pre>
                    ) : (
                      <div className="text-xs font-mono break-all text-[var(--color-text)]">{f.value}</div>
                    )}
                  </div>
                )
              })}
            </div>
          ) : (
            <div>
              <div className="text-xs text-[var(--color-text-muted)] mb-1">
                {t('agent.approval.command')}
              </div>
              <pre className="m-0 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] p-3 font-mono text-xs leading-relaxed">
                {highlightSegments(current.command, current.highlights)}
              </pre>
            </div>
          )}

          <p className="text-[11px] leading-relaxed text-[var(--color-text-muted)]">
            {t('agent.approval.warning')}
          </p>
          {/* 过期机制的事前说明：不写就等于让用户只看得见「已过期」而不知道为什么（APPROVAL_TIMEOUT_MS） */}
          <p className="mt-1 text-[11px] leading-relaxed text-[var(--color-text-muted)]">
            {t('agent.approval.autoRejectHint')}
          </p>
        </div>

        {/* 操作区（允许键不做 autofocus，防止回车误放行） */}
        <div className="flex items-center justify-between gap-2 px-5 py-3 border-t border-[var(--color-border)] shrink-0">
          {staleNote ? (
            <span className="text-[11px] text-[var(--color-text-muted)]">{t('agent.approval.expired')}</span>
          ) : canAlwaysAllow ? (
            <label
              className="flex items-center gap-1.5 cursor-pointer select-none text-[11px] text-[var(--color-text-muted)]"
              title={t('agent.approval.alwaysAllowHint')}
            >
              <input
                type="checkbox"
                checked={alwaysAllow}
                disabled={busy}
                onChange={(e) => setAlwaysAllow(e.target.checked)}
                className="accent-[var(--color-text)]"
              />
              {t('agent.approval.alwaysAllow')}
            </label>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            {staleNote ? (
              <button className="btn-ghost text-xs" onClick={() => setQueue((prev) => prev.slice(1))}>
                {t('agent.approval.close')}
              </button>
            ) : (
              <>
                <button className="btn-ghost text-xs" disabled={busy} onClick={() => void respond(false)}>
                  {t('agent.approval.deny')}
                </button>
                <button
                  className="btn-primary text-xs"
                  disabled={busy}
                  style={
                    isDanger
                      ? {
                          borderColor: 'var(--color-danger)',
                          color: 'var(--color-danger)',
                          background: 'var(--color-danger-bg)'
                        }
                      : undefined
                  }
                  onClick={() => void respond(true)}
                >
                  {t('agent.approval.allow')}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
