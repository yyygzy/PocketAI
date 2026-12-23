// Agent 工具开关配置：工作目录 / shell 策略 / 联网搜索 / 本地日历
// 所有变更立即持久化，以后端回写为准（含值域兜底）
import { useCallback, useEffect, useState } from 'react'
import type { CalendarConfig, CalendarConfigPatch, ShellConfig, WebSearchConfig } from '../../../../shared/types'
import { useI18n } from '../../i18n'
import { useToast } from '../../components/ToastProvider'
import { hasIpcFailed, ipcFailText, logIpcError } from '../../utils/ipc'
import { isUnprotectedMode } from '../../utils/secret-consent'
import { errText } from '../../utils/error'

export function useAgentToolConfigs(enabled = true) {
  const { t } = useI18n()
  const toast = useToast()
  const [workspaceDir, setWorkspaceDir] = useState('')
  const [shellConfig, setShellConfigState] = useState<ShellConfig>({ enabled: false, policy: 'confirm' })
  const [calConfig, setCalConfigState] = useState<CalendarConfig>({ enabled: false, paths: [] })
  const [wsConfig, setWsConfigState] = useState<WebSearchConfig>({
    enabled: false,
    provider: 'tavily',
    apiKey: '',
    hasKey: false,
    searxngBaseUrl: '',
    searxngAllowPrivate: false,
    depth: 'auto'
  })
  /** 联网搜索 Key 输入框（不回显已存 Key，仅新输入时生效） */
  const [wsKeyDraft, setWsKeyDraft] = useState('')
  /** SearXNG 实例地址输入框（失焦/Enter 时落库；成功后以后端规整值为准） */
  const [wsUrlDraft, setWsUrlDraft] = useState('')
  // §257：这四发挂载读的失败面以前是「屏上摆着默认值」——工作目录演成"你没设"（还顺手把终端命令置灰）、
  // 三个开关演成"都是关的"，看着像读数。每一发各存自己的原因，屏上按面点名（§226 的口径）。
  const [toolUnread, setToolUnread] = useState<{ workspace: string | null; shell: string | null; webSearch: string | null; calendar: string | null }>(
    { workspace: null, shell: null, webSearch: null, calendar: null }
  )
  const markUnread = useCallback((key: 'workspace' | 'shell' | 'webSearch' | 'calendar', msg: string | null) => {
    setToolUnread((prev) => (prev[key] === msg ? prev : { ...prev, [key]: msg }))
  }, [])

  // §399②a：工作目录那一读抽成具名 loader——这颗徽标搬进输入框的「+」之后，「读不到」那句旁边要有同款出口
  const loadWorkspace = useCallback(() => {
    window.pocketai.getAgentWorkspaceDir().then((v) => {
      if (hasIpcFailed(v)) {
        markUnread('workspace', ipcFailText(v, t('agent.unknownError')))
        return
      }
      markUnread('workspace', null)
      setWorkspaceDir(v)
    }).catch((e: unknown) => { markUnread('workspace', errText(e, t('agent.unknownError'))); logIpcError('agent.getWorkspaceDir', e) })
  }, [t, markUnread])

  useEffect(() => {
    // 对话输入框那侧只有「允许调用工具」时才挂这四发读数；普通对话不发（原 ComposerToolConfig 的挂载口径）
    if (!enabled) return
    loadWorkspace()
    window.pocketai.getShellConfig().then((v) => {
      if (hasIpcFailed(v)) {
        markUnread('shell', ipcFailText(v, t('agent.unknownError')))
        return
      }
      markUnread('shell', null)
      setShellConfigState(v)
    }).catch((e: unknown) => { markUnread('shell', errText(e, t('agent.unknownError'))); logIpcError('agent.getShellConfig', e) })
    window.pocketai.getWebSearchConfig().then((v) => {
      if (hasIpcFailed(v)) {
        markUnread('webSearch', ipcFailText(v, t('agent.unknownError')))
        return
      }
      markUnread('webSearch', null)
      setWsConfigState(v)
      setWsUrlDraft(v.searxngBaseUrl ?? '')
    }).catch((e: unknown) => { markUnread('webSearch', errText(e, t('agent.unknownError'))); logIpcError('agent.getWebSearchConfig', e) })
    window.pocketai.getCalendarConfig().then((v) => {
      if (hasIpcFailed(v)) {
        markUnread('calendar', ipcFailText(v, t('agent.unknownError')))
        return
      }
      markUnread('calendar', null)
      setCalConfigState(v)
    }).catch((e: unknown) => { markUnread('calendar', errText(e, t('agent.unknownError'))); logIpcError('agent.getCalendarConfig', e) })
  }, [t, markUnread, loadWorkspace, enabled])

  const pickWorkspace = async () => {
    const dir = await window.pocketai.pickAgentWorkspaceDir()
    // preload 声明的是 string，但 safeHandle 的失败是 **resolve 的 {ok:false}**（§205 记过这层类型撒谎）；
    // 不判就把失败对象塞进 workspaceDir，消费方（那颗 📁 徽标）对它做 .split ⇒ 整屏崩
    if (hasIpcFailed(dir)) {
      toast.error(ipcFailText(dir, t('common.unknownError')))
      return
    }
    markUnread('workspace', null)
    setWorkspaceDir(dir)
  }

  const patchShellConfig = async (patch: Partial<ShellConfig>) => {
    try {
      const next = await window.pocketai.setShellConfig(patch)
      if (hasIpcFailed(next)) {
        toast.error(ipcFailText(next, t('common.unknownError')))
        return
      }
      markUnread('shell', null)
      setShellConfigState(next)
    } catch (e) {
      toast.error(errText(e, t('common.unknownError')))
    }
  }

  const patchWsConfig = async (
    patch: Partial<
      Pick<
        WebSearchConfig,
        'enabled' | 'provider' | 'apiKey' | 'searxngBaseUrl' | 'searxngAllowPrivate' | 'depth'
      >
    >
  ) => {
    // 超长预检：避免主进程拒绝后草稿被误清（后端仍有同样校验，双保险）
    if (typeof patch.apiKey === 'string' && patch.apiKey.trim().length > 256) {
      toast.error(t('agent.websearch.keyTooLong'))
      return
    }
    if (typeof patch.searxngBaseUrl === 'string' && patch.searxngBaseUrl.trim().length > 512) {
      toast.error(t('agent.websearch.searxngUrlTooLong'))
      return
    }
    // SEC-1：none 模式下主进程会拒绝新增 Key（渠道/搜索与 provider 同级）。
    // 这里先给同一句话，省一次必败的往返；主进程那道闸才是权威，注入渲染层绕不过去。
    if (typeof patch.apiKey === 'string' && patch.apiKey.trim() !== '' && (await isUnprotectedMode())) {
      toast.error(t('secret.noneModeBlocked'))
      return
    }
    try {
      const next = await window.pocketai.setWebSearchConfig(patch)
      // 失败时**先 return**：既不能把 {ok:false} 当配置写进 state，也不能清掉用户刚粘贴的 Key 草稿
      if (hasIpcFailed(next)) {
        toast.error(ipcFailText(next, t('common.unknownError')))
        return
      }
      markUnread('webSearch', null)
      setWsConfigState(next)
      if (patch.apiKey !== undefined) setWsKeyDraft('')
      if (patch.searxngBaseUrl !== undefined) setWsUrlDraft(next.searxngBaseUrl ?? '')
    } catch (e) {
      toast.error(errText(e, t('common.unknownError')))
    }
  }

  // SEC-16-09：patch 现在是 {enabled?, paths?(token), removePaths?(绝对路径)}；
  // 返回保存后的回读配置（null=失败），调用方据此给出「加了/没加上」的反馈
  const patchCalConfig = async (patch: CalendarConfigPatch): Promise<CalendarConfig | null> => {
    try {
      const next = await window.pocketai.setCalendarConfig(patch)
      if (hasIpcFailed(next)) {
        toast.error(ipcFailText(next, t('common.unknownError')))
        return null
      }
      markUnread('calendar', null)
      setCalConfigState(next)
      return next
    } catch (e) {
      toast.error(errText(e, t('common.unknownError')))
      return null
    }
  }

  /** 添加 .ics 日历文件（文件选择对话框；SEC-16-09：只拿 token + 文件名，路径不出主进程） */
  const addIcs = async () => {
    try {
      const res = await window.pocketai.pickIcsFile()
      // 失败信封是 resolve 的 {ok:false}：不判就当成"没选文件"静默返回
      if (hasIpcFailed(res)) {
        toast.error(ipcFailText(res, t('common.unknownError')))
        return
      }
      if (res.canceled || !res.token) return
      const before = calConfig.paths.length
      const next = await patchCalConfig({ paths: [res.token], enabled: true })
      if (!next) return
      // 渲染端拿不到绝对路径，无法像旧实现那样本地判重——用保存后的回读对照：
      // 清单没变 ⇒ 主进程按「重复或非 .ics」丢弃了，拿 fileName 给用户一句交代
      if (next.paths.length === before) {
        toast.warning(t('agent.calendar.addRejected', { name: res.fileName ?? '' }))
      } else {
        toast.success(t('agent.calendar.added', { name: res.fileName ?? '' }))
      }
    } catch (e) {
      toast.error(errText(e, t('common.unknownError')))
    }
  }

  return {
    workspaceDir,
    shellConfig,
    calConfig,
    wsConfig,
    wsKeyDraft,
    wsUrlDraft,
    toolUnread,
    setWsKeyDraft,
    setWsUrlDraft,
    pickWorkspace,
    retryWorkspace: loadWorkspace,
    patchShellConfig,
    patchWsConfig,
    patchCalConfig,
    addIcs
  }
}

export type AgentToolConfigs = ReturnType<typeof useAgentToolConfigs>
