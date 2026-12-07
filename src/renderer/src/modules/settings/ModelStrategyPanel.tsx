import { useEffect, useMemo, useState } from 'react'
import type { ModelStrategy, ProviderRecord } from '../../../../shared/types'
import { hasIpcFailed, reportIpcError } from '../../utils/ipc'
import { useI18n } from '../../i18n'

interface Props {
  /** 用户当前在 Chat 模块选的云端 providerId + model（可选） */
  selectedCloud?: { providerId: string; model: string }
  /** Ollama liveness 状态（由 OllamaPanel 或上层探测） */
  ollamaLive?: 'up' | 'down' | 'unknown'
}

interface ModeDef {
  key: ModelStrategy
  icon: string
  titleKey: string
  descKey: string
  tagKey: string
}

const MODES: ModeDef[] = [
  {
    key: 'cloudOnly',
    icon: '☁️',
    titleKey: 'modelStrategy.mode.cloudOnly.title',
    descKey: 'modelStrategy.mode.cloudOnly.desc',
    tagKey: 'modelStrategy.mode.cloudOnly.tag',
  },
  {
    key: 'localOnly',
    icon: '🦙',
    titleKey: 'modelStrategy.mode.localOnly.title',
    descKey: 'modelStrategy.mode.localOnly.desc',
    tagKey: 'modelStrategy.mode.localOnly.tag',
  },
  {
    key: 'cloudPrimary',
    icon: '⚖️',
    titleKey: 'modelStrategy.mode.cloudPrimary.title',
    descKey: 'modelStrategy.mode.cloudPrimary.desc',
    tagKey: 'modelStrategy.mode.cloudPrimary.tag',
  },
  {
    key: 'localPrimary',
    icon: '🛟',
    titleKey: 'modelStrategy.mode.localPrimary.title',
    descKey: 'modelStrategy.mode.localPrimary.desc',
    tagKey: 'modelStrategy.mode.localPrimary.tag',
  },
]

export function ModelStrategyPanel({ selectedCloud, ollamaLive = 'unknown' }: Props) {
  const { t } = useI18n()
  const [current, setCurrent] = useState<ModelStrategy>('cloudOnly')
  const [providers, setProviders] = useState<ProviderRecord[]>([])

  // 读 app_config.model_strategy
  useEffect(() => {
    void window.pocketai
      .getAppConfig('model_strategy')
      .then((v: unknown) => {
        if (typeof v === 'string' && isModelStrategy(v)) setCurrent(v)
      })
      .catch(reportIpcError('modelStrategy.get'))

    void window.pocketai
      .listProviders()
      .then((v: ProviderRecord[]) => {
        if (!hasIpcFailed(v)) setProviders(Array.isArray(v) ? v : [])
      })
      .catch(reportIpcError('modelStrategy.listProviders'))
  }, [])

  // 选中 → 写入 app_config
  const select = (mode: ModelStrategy) => {
    setCurrent(mode)
    void window.pocketai
      .setAppConfig('model_strategy', mode)
      .catch(reportIpcError('modelStrategy.set'))
  }

  const cloudProvider = useMemo(() => {
    if (!selectedCloud) return null
    return providers.find(p => p.id === selectedCloud.providerId) || null
  }, [selectedCloud, providers])

  const ollamaProvider = useMemo(
    () => providers.find(p => p.type === 'ollama') || null,
    [providers],
  )

  return (
    <div className="space-y-2.5">
      <p className="mb-1 text-xs text-[var(--color-text-muted)]">
        {t('modelStrategy.subtitle')}
      </p>

      {/* 四种模式 card 单选 */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {MODES.map(mode => {
          const active = current === mode.key
          return (
            <button
              key={mode.key}
              type="button"
              onClick={() => select(mode.key)}
              className={
                'flex flex-col gap-1.5 rounded-lg border p-3 text-left transition ' +
                (active
                  ? 'border-2 border-[var(--color-accent)] bg-[var(--color-surface)] shadow-sm'
                  : 'border-[var(--color-border)] hover:border-[var(--color-accent)]/60 hover:bg-[var(--color-surface)]/60')
              }
            >
              <div className="flex items-center gap-2">
                <span className="text-base leading-none">{mode.icon}</span>
                <span
                  className={
                    'text-sm font-medium ' +
                    (active ? 'text-[var(--color-accent)]' : 'text-[var(--color-text)]')
                  }
                >
                  {t(mode.titleKey)}
                </span>
                {active && <span className="ml-auto text-xs text-[var(--color-accent)]">✓</span>}
              </div>
              <div className="text-xs text-[var(--color-text-muted)]">{t(mode.descKey)}</div>
              <div className="text-[11px] text-[var(--color-text-muted)]/80">{t(mode.tagKey)}</div>
            </button>
          )
        })}
      </div>

      {/* 状态行：当前云端 + Ollama 可达性 */}
      <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-xs">
        <span className="text-[var(--color-text-muted)]">{t('modelStrategy.status.cloudLabel')}</span>
        {selectedCloud && cloudProvider ? (
          <>
            <span className="font-medium text-[var(--color-text)]">
              {selectedCloud.model}
            </span>
            <span className="text-[var(--color-text-muted)]">（{cloudProvider.name}）</span>
          </>
        ) : (
          <span className="text-[var(--color-text-muted)]">{t('modelStrategy.status.notConfigured')}</span>
        )}
        <span className="mx-1 text-[var(--color-text-muted)]/40">·</span>
        <span className="text-[var(--color-text-muted)]">{t('modelStrategy.status.ollamaLabel')}</span>
        <span
          className={
            ollamaLive === 'up'
              ? 'text-emerald-500'
              : ollamaLive === 'down'
                ? 'text-amber-500'
                : 'text-[var(--color-text-muted)]'
          }
        >
          {ollamaProvider
            ? ollamaLive === 'up'
              ? t('modelStrategy.status.ollamaUp')
              : ollamaLive === 'down'
                ? t('modelStrategy.status.ollamaDown')
                : t('modelStrategy.status.ollamaProbing')
            : t('modelStrategy.status.notConfigured')}
        </span>
        <span className="ml-auto text-[11px] text-[var(--color-text-muted)]">
          {t('modelStrategy.status.hint')}
        </span>
      </div>
    </div>
  )
}

function isModelStrategy(v: string): v is ModelStrategy {
  return v === 'cloudOnly' || v === 'localOnly' || v === 'cloudPrimary' || v === 'localPrimary'
}
