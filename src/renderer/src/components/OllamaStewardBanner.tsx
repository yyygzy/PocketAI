// OllamaPanel 底部 Steward 硬件推荐 banner
//
// 把主进程 recommendModels 返回的 tier / summary / warnings / onlineHint
// 渲染成一个独立的高亮盒子，放在"已安装模型 + 快捷拉取按钮"区域的最顶部。
// 小白一眼就能看到"你这台机器是什么档位、Steward 推荐了什么、有什么警告"。
//
// 与 FirstRunWizard / StewardModule 共用码表：
//   import { modelRecKey } from '../../../shared/model-rec-codes'
//   t(modelRecKey('summary', rec.summary), rec.summaryParams)

import React from 'react'
import type { ModelRecommendation } from '../../../shared/types'
import { modelRecKey } from '../../../shared/model-rec-codes'
import { useI18n } from '../i18n'

interface Props {
  rec: ModelRecommendation
}

export const OllamaStewardBanner: React.FC<Props> = ({ rec }) => {
  const { t } = useI18n()
  const { tier, summary, summaryParams, warnings, onlineHint } = rec

  return (
    <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-hover-overlay)]/40 p-2.5 space-y-2">
      {/* 标题行 */}
      <div className="flex items-center gap-2">
        <span className="text-xs font-semibold text-[var(--color-text)]">🦙 {t('ollama.stewardBannerTitle')}</span>
        <span className="px-1.5 py-0.5 text-[10px] rounded bg-[var(--color-surface-hover)] text-[var(--color-text-weak)] font-medium">
          {t(modelRecKey('tier', tier))}
        </span>
      </div>

      {/* 硬件总结（带插值） */}
      <p className="text-[11px] text-[var(--color-text)] leading-relaxed">
        {t(modelRecKey('summary', summary), summaryParams)}
      </p>

      {/* 警告列表（橙/红） */}
      {warnings.length > 0 && (
        <ul className="space-y-0.5">
          {warnings.map((w) => (
            <li key={w} className="text-[10px] text-[var(--color-warning)] leading-relaxed">
              ⚠️ {t(modelRecKey('warn', w))}
            </li>
          ))}
        </ul>
      )}

      {/* 在线建议（低配档 vs 通用档） */}
      <p className="text-[10px] text-[var(--color-text-muted)] leading-relaxed">
        💡 {t(modelRecKey('onlineHint', onlineHint))}
      </p>
    </div>
  )
}
