// 零调用提示的会话壳状态（P4 批次 0 迁移）：判定抽到 agent-shared 的
// `shouldShowZeroToolCallNotice`，展示复用 `ZeroToolCallNotice`——两处都是唯一实现。
// 本 hook 只管「这一轮的结果怎么落到提示上」：亮/灭、被挡下的 MCP 工具数、切会话/关闭时收场。
import { useCallback, useRef, useState } from 'react'
import { shouldShowZeroToolCallNotice } from '../../components/agent/agent-shared'

export interface ZeroToolCallNoticeState {
  visible: boolean
  mcpHeldBack: number
  /** DONE 事件到货：本会话首次命中才提醒，同会话后续轮次不再重弹 */
  applyDone: (usedTools: boolean | undefined, mcpHeldBack: number | undefined, hasToolHistory: boolean) => void
  /** 用户点 ✕（也用于兼容旧壳的 setNoToolCallNotice）：本会话就此静音 */
  setVisible: (visible: boolean) => void
  /** 切会话：提示、计数与静音标记一起重置 */
  clear: () => void
}

export function useZeroToolCallNotice(): ZeroToolCallNoticeState {
  const [visible, setVisible] = useState(false)
  const [mcpHeldBack, setMcpHeldBack] = useState(0)
  // 每个会话最多提醒一次：这条提示在"本会话第一次发现这个模型不调工具"时最有价值，
  // 之后每轮重弹只会烦人。用 ref（不进 state）以保持 applyDone/clear 引用稳定。
  const remindedRef = useRef(false)
  const applyDone = useCallback(
    (usedTools: boolean | undefined, heldBack: number | undefined, hasToolHistory: boolean): void => {
      const show = shouldShowZeroToolCallNotice(usedTools, hasToolHistory)
      setVisible(show && !remindedRef.current)
      if (show) remindedRef.current = true
      setMcpHeldBack(heldBack ?? 0)
    },
    []
  )
  // ✕（或旧壳的 setNoToolCallNotice(false)）= 用户明确说"别再提了"，本会话静音。
  const dismiss = useCallback((v: boolean): void => {
    setVisible(v)
    if (!v) remindedRef.current = true
  }, [])
  const clear = useCallback((): void => {
    remindedRef.current = false
    setVisible(false)
    setMcpHeldBack(0)
  }, [])
  return { visible, mcpHeldBack, applyDone, setVisible: dismiss, clear }
}
