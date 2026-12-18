// 检索评测集面板：选一份「问题 → 期望命中」的卷子，逐条跑真检索，把 recall@k / MRR / 漏召回列出来。
//
// 存在的意义：阈值调到多少、topN 够不够，以前只能靠感觉；判分逻辑（`shared/kb-eval.ts`）
// 与运行器（`main/knowledge/kb-eval-runner.ts`）都已经在了，缺的就是这一屏。
// 三条口径跟着面板一起说清：跑的是**这个库**的检索（含它自己的 topK 与相似度阈值）、
// 一题一次真检索（慢是设计如此）、以及**卷子坏了的时候分数不能单独看**（失效/停用与指标同屏）。
import React, { useState } from 'react'
import { useI18n } from '../../i18n'
import { hasIpcFailed, ipcFailText } from '../../utils/ipc'
import { errText } from '../../utils/error'
import type { KbEvalPreflight, KbEvalRunResult } from '../../../../shared/kb-eval'
import {
  formatKbEvalExportJson,
  formatKbEvalExportCsv,
  kbEvalExportFileName
} from '../../../../shared/kb-eval-export'
import {
  buildKbEvalTemplate,
  kbEvalTemplateFileName,
  stringifyKbEvalTemplate
} from '../../../../shared/kb-eval-template'

/** k 输入框的钳位区间，与主进程 schema 同值 */
const K_MIN = 1
const K_MAX = 50

const pct = (v: number): string => `${(v * 100).toFixed(1)}%`

export const KbEvalPanel: React.FC<{ kbId: string }> = ({ kbId }) => {
  const { t } = useI18n()
  const [file, setFile] = useState<{ token: string; fileName: string } | null>(null)
  const [preflight, setPreflight] = useState<KbEvalPreflight | null>(null)
  const [kText, setKText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<KbEvalRunResult | null>(null)
  const [exportMsg, setExportMsg] = useState('')

  /** 渲染层直接落盘：Blob 下载（与导出图片同一路子），结果只存在组件 state，刷新即丢 */
  const downloadText = (fileName: string, content: string, mime: string): void => {
    const blob = new Blob([content], { type: `${mime};charset=utf-8` })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const exportResult = (format: 'json' | 'csv'): void => {
    if (!result) return
    try {
      const content = format === 'json' ? formatKbEvalExportJson(result) : formatKbEvalExportCsv(result)
      const fileName = kbEvalExportFileName(result, format)
      downloadText(fileName, content, format === 'json' ? 'application/json' : 'text/csv')
      setExportMsg(t('kb.evalExported', { file: fileName }))
    } catch (e) {
      setExportMsg('')
      setError(errText(e))
    }
  }

  /** 从库里已启用文档抽一份草稿卷子并落盘，用户改好 query 后即可走「选评测集」导入 */
  const makeTemplate = async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      const docs = await window.pocketai.listKbDocuments(kbId)
      if (hasIpcFailed(docs)) {
        setError(ipcFailText(docs, t('common.unknownError')))
        return
      }
      const set = buildKbEvalTemplate(kbId, t('kb.evalTemplateSetName'), docs)
      const fileName = kbEvalTemplateFileName(kbId)
      downloadText(fileName, stringifyKbEvalTemplate(set), 'application/json')
      setExportMsg(t('kb.evalTemplateDone', { file: fileName, n: set.cases.length }))
    } catch (e) {
      setExportMsg('')
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const pick = async () => {
    setBusy(true)
    try {
      const r = await window.pocketai.pickKbEvalSet()
      if (!r) return // 用户取消：不清掉已有结果，也不报错
      // safeHandle 的失败是**返回值**（{ok:false,error}），不判它就会被当成"选好了"
      if (hasIpcFailed(r)) {
        setError(ipcFailText(r, t('common.unknownError')))
        return
      }
      // 选完立即预检（不消耗令牌）：把必然漏召回的目标提前摆到运行按钮旁
      const pf = await window.pocketai.checkKbEvalSet(kbId, r.token)
      if (hasIpcFailed(pf)) {
        setError(ipcFailText(pf, t('common.unknownError')))
        setFile(r)
        setPreflight(null)
        return
      }
      setFile(r)
      setPreflight(pf)
      setError('')
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const run = async () => {
    if (!file) return
    setBusy(true)
    setError('')
    try {
      const raw = kText.trim()
      // 只在用户确实填了个数时传 k；空值要让主进程去用这个库自己的 topN
      const k = raw === '' ? undefined : Math.min(K_MAX, Math.max(K_MIN, Number(raw) || K_MIN))
      const r = await window.pocketai.runKbEval(kbId, file.token, k)
      // 坏卷子 / 选错库 / 令牌过期都从这里以返回值的形式回来：把原因显示出来，并清掉上一份分数
      if (hasIpcFailed(r)) {
        setError(ipcFailText(r, t('common.unknownError')))
        setResult(null)
        return
      }
      setResult(r)
    } catch (e) {
      setError(errText(e))
      setResult(null)
    } finally {
      setBusy(false)
    }
  }

  const m = result?.metrics

  return (
    <div className="mt-4 rounded border border-[var(--color-border)] px-3 py-2.5 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-semibold">{t('kb.evalTitle')}</h4>
        <div className="flex items-center gap-1.5">
          <label className="text-[11px] text-[var(--color-text-muted)]" htmlFor={`kb-eval-k-${kbId}`}>
            {t('kb.evalK')}
          </label>
          <input
            id={`kb-eval-k-${kbId}`}
            className="input w-16 text-xs"
            value={kText}
            inputMode="numeric"
            placeholder="topN"
            disabled={busy}
            onChange={(e) => setKText(e.target.value.replace(/[^0-9]/g, ''))}
          />
          <button
            onClick={() => void makeTemplate()}
            disabled={busy}
            className="btn-ghost text-xs disabled:opacity-50"
          >
            {t('kb.evalTemplate')}
          </button>
          <button onClick={() => void pick()} disabled={busy} className="btn-ghost text-xs disabled:opacity-50">
            {t('kb.evalPick')}
          </button>
          <button
            onClick={() => void run()}
            disabled={busy || !file}
            className="btn-accent text-xs disabled:opacity-50"
          >
            {t('kb.evalRun')}
          </button>
          <button
            onClick={() => exportResult('json')}
            disabled={busy || !result}
            className="btn-ghost text-xs disabled:opacity-50"
          >
            {t('kb.evalExportJson')}
          </button>
          <button
            onClick={() => exportResult('csv')}
            disabled={busy || !result}
            className="btn-ghost text-xs disabled:opacity-50"
          >
            {t('kb.evalExportCsv')}
          </button>
        </div>
      </div>

      <p className="text-[11px] text-[var(--color-text-muted)]">{t('kb.evalHint')}</p>
      {file && <p className="text-[11px]">{file.fileName}</p>}
      {preflight && preflight.issues.length === 0 && (
        <p className="text-[11px] text-[var(--color-text-muted)]">
          {t('kb.evalPreflightOk', { n: preflight.caseCount })}
        </p>
      )}
      {preflight && preflight.issues.length > 0 && (
        <div className="text-[11px] text-[var(--color-warning)] space-y-0.5">
          <p>{t('kb.evalPreflightWarn', { n: preflight.issues.length })}</p>
          <ul className="list-disc pl-4 space-y-0.5">
            {preflight.issues.slice(0, 8).map((it, i) => (
              <li key={`${it.caseId}-${it.docId}-${i}`}>
                {it.caseId} → {it.docId}
                {it.title ? `（${it.title}）` : ''}：
                {t(
                  it.kind === 'missing'
                    ? 'kb.evalPreflightMissing'
                    : it.kind === 'disabled'
                      ? 'kb.evalPreflightDisabled'
                      : 'kb.evalPreflightEmpty'
                )}
              </li>
            ))}
            {preflight.issues.length > 8 && <li>… +{preflight.issues.length - 8}</li>}
          </ul>
        </div>
      )}
      {error && (
        <p className="whitespace-pre-line text-[11px] text-[var(--color-danger)]">{error}</p>
      )}
      {exportMsg && <p className="text-[11px] text-[var(--color-text-muted)]">{exportMsg}</p>}

      {m && (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
            <span>
              {t('kb.evalRecall', { k: m.k })} <strong>{pct(m.recallAtK)}</strong>
            </span>
            <span>
              {t('kb.evalSourceCoverage', { k: m.k })} <strong>{pct(m.sourceCoverageAtK)}</strong>
            </span>
            <span>
              {t('kb.evalNdcg', { k: m.k })} <strong>{m.ndcgAtK.toFixed(3)}</strong>
            </span>
            <span>
              {t('kb.evalContextPrecision', { k: m.k })} <strong>{m.contextPrecisionAtK.toFixed(3)}</strong>
            </span>
            <span>
              {t('kb.evalMrr')} <strong>{m.mrr.toFixed(3)}</strong>
            </span>
            <span>
              {t('kb.evalMedian')}{' '}
              <strong>{m.medianRank === null ? '—' : m.medianRank.toFixed(1)}</strong>
            </span>
            <span className="text-[var(--color-danger)]">{t('kb.evalMissed', { n: m.missedCases })}</span>
            <span className="text-[var(--color-warning)]">
              {t('kb.evalMissingSources', { n: m.missingSourceCount })}
            </span>
            <span className="text-[var(--color-text-muted)]">
              {t('kb.evalCases', { n: m.cases, ms: result?.elapsedMs ?? 0 })}
            </span>
          </div>

          {(result?.warnings.length ?? 0) > 0 && (
            <ul className="text-[11px] text-[var(--color-warning)] list-disc pl-4 space-y-0.5">
              {result?.warnings.map((w, i) => (
                <li key={`w${i}`}>{w}</li>
              ))}
            </ul>
          )}

          {(result?.stale.length ?? 0) > 0 && (
            <p className="text-[11px] text-[var(--color-danger)]">
              {t('kb.evalStale', { n: result?.stale.length ?? 0 })}
              {result?.stale
                .slice(0, 3)
                .map((s) => ` ${s.caseId}→${s.docId}`)
                .join('；')}
            </p>
          )}

          {(result?.disabledTargets.length ?? 0) > 0 && (
            <p className="text-[11px] text-[var(--color-text-muted)]">
              {t('kb.evalDisabled', { n: result?.disabledTargets.length ?? 0 })}
            </p>
          )}

          {(result?.missingSources.length ?? 0) > 0 && (
            <ul className="text-[11px] text-[var(--color-text-muted)] list-disc pl-4 space-y-0.5">
              {result?.missingSources.slice(0, 20).map((s, i) => (
                <li key={`${s.caseId}-${s.docId}-${s.seq ?? ''}-${i}`}>
                  {s.caseId} → {s.seq === undefined ? s.docId : `${s.docId}#${s.seq}`}
                </li>
              ))}
              {(result?.missingSources.length ?? 0) > 20 && (
                <li>{t('kb.evalMissingSourcesMore', { n: (result?.missingSources.length ?? 0) - 20 })}</li>
              )}
            </ul>
          )}

          <ul className="space-y-1">
            {result?.rows.map((r) => (
              <li key={r.caseId} className="text-[11px] leading-tight">
                <span className="font-medium">{r.caseId}</span>
                <span className="ml-1.5">{pct(r.recallAtK)}</span>
                <span className="ml-1.5 text-[var(--color-text-muted)]">
                  {t('kb.evalRowNdcg')} {r.ndcgAtK.toFixed(3)}
                </span>
                <span
                  className="ml-1.5 text-[var(--color-text-muted)]"
                  title={t('kb.evalContextPrecision', { k: m.k })}
                >
                  {t('kb.evalRowCp')} {r.contextPrecisionAtK.toFixed(3)}
                </span>
                <span className="ml-1.5 text-[var(--color-text-muted)]">
                  {r.firstRank === null ? '—' : `#${r.firstRank}`}
                </span>
                <span className="ml-1.5 text-[var(--color-text-muted)]">
                  {r.latencyMs >= 1000 ? `${(r.latencyMs / 1000).toFixed(1)}s` : `${r.latencyMs}ms`}
                </span>
                <div className="truncate text-[var(--color-text-muted)]" title={r.query}>{r.query}</div>
                {r.missing.length > 0 && (
                  <div>
                    {t('kb.evalMissing')}：
                    {r.missing.map((x) => (x.seq === undefined ? x.docId : `${x.docId}#${x.seq}`)).join('、')}
                  </div>
                )}
                <div className="truncate" title={r.returned.map((x) => `${x.title || x.docId}(${x.seq})`).join(' · ')}>
                  {t('kb.evalReturned')}：
                  {r.returned.map((x) => `${x.title || x.docId}(${x.seq})`).join(' · ')}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

export default KbEvalPanel
