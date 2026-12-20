import { useState } from 'react'
import { useI18n } from '../../i18n'
import { delegateRoleLabel, type LiveStep } from './agent-shared'

interface AgentLiveStepStripProps {
  /** 由 `reduceLiveSteps` 归约的 chip 流（与 Agent 调试台同源，不另起解析） */
  steps: LiveStep[]
  /** 当前步号；缺省取最后一颗 chip 的 stepIndex */
  currentStep?: number
  /** 结束后收起：false 时不渲染 */
  running?: boolean
  /** 深度联网检索进行中（由 `judgeDeepSearchRunning` 判定后传入） */
  deepSearchRunning?: boolean
  className?: string
}

/** chip 的稳定身份：按内容而非数组下标，超上限丢最旧时展开态不会串到别的步 */
function stepKeyOf(s: LiveStep): string {
  return `${s.stepIndex}:${s.type}:${s.callId ?? ''}`
}

/**
 * P2 / V4-Iter-459：运行中实时步骤条（chip 流）。
 *
 * 从 Agent 调试台原样抽出，两处共用同一份渲染：调试台输入区上方、对话页的实时 Agent 卡片。
 * 零步骤（还没收到任何 step 事件）或已结束时返回 null——不留一条空的运行中占位。
 * 运行中 chip 可点开看这一步的载荷预览；完整明细仍走 run 结束后的 AgentRunInspector。
 */
export function AgentLiveStepStrip({
  steps,
  currentStep,
  running = true,
  deepSearchRunning = false,
  className = ''
}: AgentLiveStepStripProps) {
  const { t } = useI18n()
  const [openKey, setOpenKey] = useState<string | null>(null)
  if (!running || steps.length === 0) return null
  const stepNo = currentStep ?? steps[steps.length - 1]!.stepIndex
  const openStep = openKey ? steps.find((s) => stepKeyOf(s) === openKey) : undefined
  const detailId = 'agent-live-step-detail'

  return (
    <div data-testid="agent-live-step-strip" className={className}>
      <div className="flex items-center gap-2 text-xs text-[var(--color-text-muted)]">
        <span className="inline-block w-2 h-2 shrink-0 rounded-full bg-[var(--color-text-weak)] animate-pulse" />
        <span className="shrink-0">{t('agent.runningStep', { n: stepNo })}</span>
        {deepSearchRunning && (
          <span className="shrink-0 text-[var(--color-text)]">{t('agent.websearch.deepRunning')}</span>
        )}
        <div className="flex-1 min-w-0 overflow-x-auto flex items-center gap-1 py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {steps.map((s, i) => {
            const isLast = i === steps.length - 1
            const stepKey = stepKeyOf(s)
            const expanded = openKey === stepKey
            return (
              <button
                key={stepKey}
                type="button"
                data-testid={`agent-live-step-${i}`}
                data-step-key={stepKey}
                aria-expanded={expanded}
                aria-controls={detailId}
                aria-label={`${t('agent.liveStep.detail')} #${s.stepIndex}`}
                onClick={() => setOpenKey(expanded ? null : stepKey)}
                className={`shrink-0 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] leading-none ${
                  s.type === 'error' || s.isError
                    ? 'border-[var(--color-danger)] text-[var(--color-danger)]'
                    : 'border-[var(--color-border)] text-[var(--color-text-muted)]'
                } ${isLast ? 'animate-pulse border-[var(--color-text-weak)] text-[var(--color-text)]' : ''} ${
                  expanded ? 'bg-[var(--color-hover-overlay)]' : ''
                }`}
              >
                <span>{t(`agent.liveStep.${s.type}`)}</span>
                {/* 委派那一步用角色标签替掉裸工具名：delegate_task 对用户不如"派了谁"有用 */}
                {s.role ? (
                  <span className="text-[var(--color-text)]" data-delegate-role={s.role}>
                    {delegateRoleLabel(t, s.role)}
                  </span>
                ) : (
                  s.toolName && <span className="text-[var(--color-text)]">{s.toolName}</span>
                )}
                <span className="opacity-60">#{s.stepIndex}</span>
              </button>
            )
          })}
        </div>
      </div>
      {openStep && (
        <div
          id={detailId}
          data-testid="agent-live-step-detail"
          className="mt-1 rounded border border-[var(--color-border)] bg-[var(--color-surface-hover)] p-2 text-xs text-[var(--color-text-muted)]"
        >
          <div className="mb-1 text-[var(--color-text)]">
            {t('agent.liveStep.detail')} · #{openStep.stepIndex}
            {openStep.toolName ? ` · ${openStep.toolName}` : ''}
            {openStep.role ? ` · ${delegateRoleLabel(t, openStep.role)}` : ''}
          </div>
          {openStep.text && (
            <div className="mb-1">
              <div className="opacity-70">{t('agent.liveStep.thoughtText')}</div>
              <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap break-all text-[var(--color-text)]">{openStep.text}</pre>
            </div>
          )}
          {openStep.args && (
            <div className="mb-1">
              <div className="opacity-70">{t('agent.traceArgs')}</div>
              <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap break-all text-[var(--color-text)]">{openStep.args}</pre>
            </div>
          )}
          {openStep.result && (
            <div className="mb-1">
              <div className="opacity-70">{t('agent.traceResult')}</div>
              <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap break-all text-[var(--color-text)]">{openStep.result}</pre>
            </div>
          )}
          {openStep.error && (
            <div className="mb-1 text-[var(--color-danger)]">
              <div className="opacity-70">{t('agent.liveStep.error')}</div>
              <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap break-all">{openStep.error}</pre>
            </div>
          )}
          {openStep.replanNote && (
            <div className="mb-1">
              <div className="opacity-70">{t('agent.liveStep.replan')}</div>
              <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap break-all text-[var(--color-text)]">{openStep.replanNote}</pre>
            </div>
          )}
          {!openStep.text && !openStep.args && !openStep.result && !openStep.error && !openStep.replanNote && (
            <div className="opacity-70">{t('agent.liveStep.noPayload')}</div>
          )}
        </div>
      )}
    </div>
  )
}
