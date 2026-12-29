// 出网清单 + v2 全局 allowlist。
//
// 清单来自主进程 net/outbound-registry.ts（覆盖测试盯住调用点）；策略由
// net/outbound-policy.ts 落在 app_config，默认关闭，开启后经 safeFetch 的所有请求 fail-closed。
import React, { useEffect, useRef, useState } from 'react'
import { useI18n } from '../../i18n'
import { LoadFailNotice } from '../../components/LoadFailNotice'
import { hasIpcFailed, ipcFailText, logIpcError } from '../../utils/ipc'
import { errText } from '../../utils/error'
import type {
  OutboundEntryView,
  OutboundKind,
  OutboundSitePolicyView,
  OutboundTransport
} from '../../../../shared/types'

interface PolicyDraft {
  enabled: boolean
  hosts: string
}

export const OutboundPanel: React.FC = () => {
  const { t } = useI18n()
  const [entries, setEntries] = useState<OutboundEntryView[] | null>(null)
  const [err, setErr] = useState('')
  const [policy, setPolicy] = useState<OutboundSitePolicyView | null>(null)
  const [draft, setDraft] = useState<PolicyDraft>({ enabled: false, hosts: '' })
  const [policyErr, setPolicyErr] = useState('')
  // V4-Iter-623：策略那一发**读失败**（≠保存失败）单独记——失败时草稿停在默认值
  // （关闭＋空清单），这时按保存会把默认值写回、抹掉真实的严格 allowlist（与 621② 同口径禁盲写）。
  const [policyReadFailed, setPolicyReadFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [exportMsg, setExportMsg] = useState('')
  const [exportErr, setExportErr] = useState('')
  // 挂载初读没有序号：它若在用户点保存之后才回包，会把刚落库的策略整份盖回旧草稿。
  // 用保存次数当序号——初读回包时若序号已变，说明本次读取已过期，丢弃即可。
  const saveSeqRef = useRef(0)

  useEffect(() => {
    let alive = true
    const seqAtMount = saveSeqRef.current
    window.pocketai
      .getOutboundEntries()
      .then((r) => {
        if (!alive) return
        if (hasIpcFailed(r)) {
          const msg = ipcFailText(r, t('common.unknownError'))
          setErr(msg)
          logIpcError('settings.getOutboundEntries', new Error(msg))
          return
        }
        setEntries(r)
      })
      .catch((e) => {
        if (!alive) return
        setErr(errText(e, t('common.unknownError')))
        logIpcError('settings.getOutboundEntries', e)
      })

    window.pocketai
      .getOutboundPolicy()
      .then((r) => {
        if (!alive) return
        if (hasIpcFailed(r)) {
          setPolicyErr(ipcFailText(r, t('common.unknownError')))
          setPolicyReadFailed(true)
          return
        }
        setPolicyReadFailed(false)
        // 初读回包迟到：保存已发生（或正在飞），这份是点击保存之前的老策略，不许盖回草稿。
        if (saveSeqRef.current !== seqAtMount) return
        setPolicy(r)
        setDraft({ enabled: r.enabled, hosts: r.allowedHosts.join('\n') })
      })
      .catch((e) => {
        if (!alive) return
        setPolicyErr(errText(e, t('common.unknownError')))
        setPolicyReadFailed(true)
        logIpcError('settings.getOutboundPolicy', e)
      })
    return () => {
      alive = false
    }
  }, [t])

  const savePolicy = async (): Promise<void> => {
    // 每次保存都让仍在飞的挂载初读作废（seq 变更），避免旧回包晚于保存回包写回草稿。
    saveSeqRef.current += 1
    setSaving(true)
    setPolicyErr('')
    setSaved(false)
    try {
      const hosts = draft.hosts
        .split(/[\r\n,]/)
        .map((h) => h.trim())
        .filter((h) => h.length > 0)
      const r = await window.pocketai.setOutboundPolicy({ enabled: draft.enabled, allowedHosts: hosts })
      if (hasIpcFailed(r)) {
        setPolicyErr(ipcFailText(r, t('common.unknownError')))
        return
      }
      setPolicy(r)
      setDraft({ enabled: r.enabled, hosts: r.allowedHosts.join('\n') })
      setSaved(true)
    } catch (e) {
      setPolicyErr(errText(e, t('common.unknownError')))
      logIpcError('settings.setOutboundPolicy', e)
    } finally {
      setSaving(false)
    }
  }

  /** 导出当前清单：主进程现量枚举注册表并弹保存框；取消静默，失败如实红字 */
  const runExport = async (): Promise<void> => {
    setExporting(true)
    setExportMsg('')
    setExportErr('')
    try {
      const r = await window.pocketai.exportOutboundEntries()
      if (hasIpcFailed(r)) {
        const msg = ipcFailText(r, t('common.unknownError'))
        setExportErr(t('outbound.export.failed', { msg }))
        logIpcError('settings.exportOutboundEntries', new Error(msg))
        return
      }
      if (r.canceled) return
      setExportMsg(t('outbound.export.done', { n: r.exportedRows }))
    } catch (e) {
      setExportErr(t('outbound.export.failed', { msg: errText(e, t('common.unknownError')) }))
      logIpcError('settings.exportOutboundEntries', e)
    } finally {
      setExporting(false)
    }
  }

  if (err) return <LoadFailNotice msg={err} />
  if (!entries) {
    return <div className="text-xs text-[var(--color-text-muted)]">{t('common.loading')}</div>
  }

  const hasRuntime = entries.some((e) => e.kind === 'runtime-url')

  // kind / transport 的文案写成字面量 key（原来 `outbound.kind.${...}` 是动态拼接）：
  // 联合类型加了新成员而这里没补文案时，`satisfies Record<...>` 直接编译红，不靠运行期撞。
  const kindText = {
    fixed: t('outbound.kind.fixed'),
    configurable: t('outbound.kind.configurable'),
    'runtime-url': t('outbound.kind.runtime-url'),
    'local-loopback': t('outbound.kind.local-loopback')
  } satisfies Record<OutboundKind, string>
  const transportText = {
    safeFetch: t('outbound.transport.safeFetch'),
    fetch: t('outbound.transport.fetch'),
    webdav: t('outbound.transport.webdav'),
    updater: t('outbound.transport.updater'),
    websocket: t('outbound.transport.websocket'),
    'child-process': t('outbound.transport.child-process')
  } satisfies Record<OutboundTransport, string>

  return (
    <div className="space-y-3 text-xs">
      <p className="text-[10px] leading-relaxed text-[var(--color-text-muted)]">{t('outbound.hint')}</p>
      {hasRuntime && (
        <p className="text-[10px] leading-relaxed text-[var(--color-warning)]">{t('outbound.runtimeNotice')}</p>
      )}

      <div className="flex items-center gap-2">
        <button
          type="button"
          data-testid="outbound-export-csv"
          disabled={exporting}
          onClick={() => void runExport()}
          className="px-2 py-1 rounded border border-[var(--rule-strong)] text-[var(--color-text)] disabled:opacity-50"
        >
          {exporting ? t('common.loading') : t('outbound.export.csv')}
        </button>
        {exportMsg && (
          <span data-testid="outbound-export-done" className="text-[11px] text-[var(--color-success)]">{exportMsg}</span>
        )}
        {exportErr && (
          <span data-testid="outbound-export-error" className="text-[11px] text-[var(--color-danger)]">{exportErr}</span>
        )}
      </div>

      <div className="space-y-2 rounded-lg border border-[var(--color-border)] p-3">
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              data-testid="outbound-policy-enabled"
              checked={draft.enabled}
              onChange={(e) => {
                setDraft((d) => ({ ...d, enabled: e.target.checked }))
                setSaved(false)
              }}
            />
            <span className="font-medium text-[var(--color-text)]">{t('outbound.policyEnable')}</span>
          </label>
          <button
            type="button"
            data-testid="outbound-policy-save"
            // 读失败时草稿是默认值——禁用保存，宁可重开面板重读，也不许把默认值写回成设置
            disabled={saving || policyReadFailed}
            onClick={() => void savePolicy()}
            className="ml-auto px-2 py-0.5 rounded border border-[var(--rule-strong)] text-[var(--color-text)] disabled:opacity-50"
          >
            {saving ? t('common.loading') : t('common.save')}
          </button>
        </div>
        <textarea
          data-testid="outbound-policy-hosts"
          value={draft.hosts}
          onChange={(e) => {
            setDraft((d) => ({ ...d, hosts: e.target.value }))
            setSaved(false)
          }}
          rows={3}
          placeholder="api.example.com\nlocalhost"
          className="w-full rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2 py-1 font-mono text-[11px]"
        />
        <p className="text-[10px] leading-relaxed text-[var(--color-text-muted)]">{t('outbound.policyHint')}</p>
        {draft.enabled && draft.hosts.trim() === '' && (
          <p className="text-[10px] text-[var(--color-danger)]">{t('outbound.policyEmptyNotice')}</p>
        )}
        {policyErr && (
          <p data-testid="outbound-policy-error" className="text-[11px] text-[var(--color-danger)]">
            {policyErr}
          </p>
        )}
        {saved && (
          <p data-testid="outbound-policy-saved" className="text-[11px] text-[var(--color-success)]">
            {t('outbound.policySaved')}
          </p>
        )}
        {policy && !policy.enabled && (
          <p className="text-[10px] text-[var(--color-text-muted)]">{t('outbound.policyDefaultOff')}</p>
        )}
      </div>

      {entries.length === 0 ? (
        <div className="text-xs text-[var(--color-text-muted)]">{t('outbound.empty')}</div>
      ) : (
        <div className="overflow-hidden rounded-lg border border-[var(--color-border)]">
          <table className="w-full text-xs">
            <thead>
              <tr className="bg-[var(--color-hover-overlay)] text-[var(--color-text-muted)]">
                <th className="text-left px-3 py-2 font-medium">{t('outbound.col.category')}</th>
                <th className="text-left px-3 py-2 font-medium">{t('outbound.col.address')}</th>
                <th className="text-left px-3 py-2 font-medium w-28">{t('outbound.col.kind')}</th>
                <th className="text-left px-3 py-2 font-medium">{t('outbound.col.purpose')}</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id} className="border-t border-[var(--color-border)] align-top">
                  <td className="px-3 py-2 text-[var(--color-text)]">{t(e.labelKey)}</td>
                  <td className="px-3 py-2 font-mono text-[var(--color-text-muted)] break-all">
                    {e.resolveError ? (
                      <span className="text-[var(--color-danger)]">
                        {t('outbound.resolveFailed', { error: e.resolveError })}
                      </span>
                    ) : e.addresses.length > 0 ? (
                      e.addresses.map((a, i) => (
                        <div key={`${a.value}-${i}`}>
                          {a.label ? `${a.label} · ` : ''}
                          {a.value}
                        </div>
                      ))
                    ) : e.kind === 'runtime-url' ? (
                      <span>{t('outbound.runtimeNotice')}</span>
                    ) : (
                      <span>{t('outbound.notConfigured')}</span>
                    )}
                    {e.transport === 'child-process' && (
                      <div className="mt-0.5 text-[10px] text-[var(--color-text-muted)]">
                        {t('outbound.childProcess')}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2 text-[var(--color-text-muted)]">
                    {kindText[e.kind]}
                    {e.kind === 'local-loopback' && (
                      <div className="mt-0.5 text-[10px] text-[var(--color-success)]">{t('outbound.localOnly')}</div>
                    )}
                  </td>
                  <td className="px-3 py-2 text-[var(--color-text-muted)]">
                    <div>{t(e.purposeKey)}</div>
                    <div className="mt-0.5 text-[10px] font-mono break-all">
                      {transportText[e.transport]}
                      {e.configSource ? ` · ${e.configSource}` : ''}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
