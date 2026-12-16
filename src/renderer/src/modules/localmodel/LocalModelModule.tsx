// 本地模型模块：从设置「能力与连接」抽出的独立页面
// 两块内容原样搬自 SettingsModule：本地模型引擎（OllamaPanel，full 密度）与 本机判据（LocalJudgementPanel）。
// 面板本身自包含（状态与 IPC 都在组件内部），这里只负责页面外壳与区块标题。
import React from 'react'
import { useI18n } from '../../i18n'
import { OllamaPanel } from '../../components/OllamaPanel'
import { LocalJudgementPanel } from '../settings/LocalJudgementPanel'

export const LocalModelModule: React.FC = () => {
  const { t } = useI18n()
  return (
    <>
      <div id="localmodel-section-engine" className="settings-section">
        <h3 className="settings-section-title">{t('set.localModel')}</h3>
        <OllamaPanel />
      </div>

      {/* 本机判据（V4-Iter-146）：紧跟「本地模型」——这块屏解释的正是"这台机器被允许怎么跑" */}
      <div id="localmodel-section-judgement" className="settings-section">
        <h3 className="settings-section-title">{t('set.localJudgement')}</h3>
        <LocalJudgementPanel />
      </div>
    </>
  )
}
