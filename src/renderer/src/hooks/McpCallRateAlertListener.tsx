// MCP 调用频率异常告警（U-08 收尾）。
// 主进程进程内滑动窗口检测到"总调用突增 / 同一工具反复调用"后广播结构化事件；
// 只提示不阻断。事件体只有本机 serverId 与工具名哈希摘要，不含任何自报原文。
// 与 McpDefinitionAlertListener 同款：挂在 ToastProvider 内部，渲染 null。
import { useEffect } from 'react'
import { useToast } from '../components/ToastProvider'
import { useI18n } from '../i18n'
import { reportIpcError } from '../utils/ipc'

export function McpCallRateAlertListener() {
  const toast = useToast()
  const { t } = useI18n()

  useEffect(() => {
    let off: (() => void) | undefined
    try {
      off = window.pocketai.onMcpCallRateAlert((e) => {
        const msg =
          e.kind === 'repeat'
            ? t('agent.callRateRepeat', { serverId: e.serverId, count: e.count, digest: e.toolDigest ?? '-' })
            : t('agent.callRateVolume', { serverId: e.serverId, count: e.count })
        toast.warning(msg)
      })
    } catch (e2) {
      reportIpcError('mcp.callRateAlertSubscribe')(e2)
    }
    return () => off?.()
  }, [toast, t])

  return null
}
