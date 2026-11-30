// MCP 工具定义变化告警（U-08 第三步）。
//
// 主进程在握手对账发现定义变化/新工具时广播结构化事件；事件体只有本机 server id
// 与定义哈希摘要，绝不含 server 自报的工具名/描述/schema 原文（那些可能就是注入载荷）。
// 这里弹一条可见 warning toast——U-02 的「定义已变化」徽标留在面板上供逐条确认，
// 两者职责不同：toast 负责让用户当场知道，徽标负责指路。
// 与 ApprovalAuditListener 同款：必须挂在 ToastProvider 内部，渲染 null。
import { useEffect } from 'react'
import { useToast } from '../components/ToastProvider'
import { useI18n } from '../i18n'
import { reportIpcError } from '../utils/ipc'

export function McpDefinitionAlertListener() {
  const toast = useToast()
  const { t } = useI18n()

  useEffect(() => {
    let off: (() => void) | undefined
    try {
      off = window.pocketai.onMcpDefinitionAlert((e) => {
        toast.warning(
          t('agent.definitionAlert', { serverId: e.serverId, count: e.changedCount, digests: e.digests.join(',') })
        )
      })
    } catch (e2) {
      reportIpcError('mcp.definitionAlertSubscribe')(e2)
    }
    return () => off?.()
  }, [toast, t])

  return null
}
