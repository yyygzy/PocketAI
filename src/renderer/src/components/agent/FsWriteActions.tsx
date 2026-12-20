// fs_write 结果卡上的「还原到写入前」（V4-Iter-231）
//
// 为什么按钮挂在结果卡上而不是别处：快照 id 是那次写入自己带回来的（`fs-tools.ts` 的 execute 返回体），
// 卡片是它唯一的自然归属点——用户看完"改了什么"就在同一屏决定"要不要退回去"。
//
// 两条界面口径按既有纪律走：
//  · **没留快照时不出现按钮**（`snapshotId` 为 null），并说一句为什么——出现一个注定失败的按钮更糟；
//  · 失败走 toast + `role="status"`，不冒充读数（§228 那条口径：操作类反馈不是"读不到"）。
import React, { useEffect, useState } from 'react'
import { useI18n } from '../../i18n'
import { useToast } from '../../components/ToastProvider'
import { errText } from '../../utils/error'
import { hasIpcFailed, ipcFailureText, logIpcError } from '../../utils/ipc'

interface FsWriteResult {
  path?: unknown
  created?: unknown
  bytes?: unknown
  snapshotId?: unknown
  notRestorable?: unknown
}

/** 只认"有字符串 snapshotId 且没被标成不可还原"这一种形状；解析失败一律当"没有还原入口" */
export function readSnapshotId(content: string): string | null {
  try {
    const parsed = JSON.parse(content) as FsWriteResult
    if (parsed.notRestorable) return null
    return typeof parsed.snapshotId === 'string' && parsed.snapshotId ? parsed.snapshotId : null
  } catch {
    return null
  }
}

/** 结果里带 `notRestorable` 时给一句原话（旧内容过大或不是文本 ⇒ 压根没留快照） */
export function isNotRestorable(content: string): boolean {
  try {
    const parsed = JSON.parse(content) as FsWriteResult
    return typeof parsed.notRestorable === 'string' && parsed.notRestorable.length > 0
  } catch {
    return false
  }
}

export const FsWriteActions: React.FC<{
  resultContent: string
  /**
   * 本机是否还有这份快照（由消息列表批量查一次后传进来）：
   * `true` 可还原；`false` 本机没有（异机恢复/已淘汰），**不出现按钮**并说清事实；
   * `undefined` 尚未确认——此时也不出现按钮，避免"点了才报错"。
   */
  snapshotAvailable?: boolean
  /** 存在性这一发没查成（IPC 失败/抛错）：说清"这次是查不到，不是没有"，别让按钮无声消失（§436） */
  /** §437：上层没做批量存在性查询时，由卡片自己查一次（显式传 snapshotAvailable 时自动跳过） */
  selfCheck?: boolean
  snapshotUnconfirmed?: boolean
}> = ({ resultContent, snapshotAvailable, snapshotUnconfirmed, selfCheck }) => {
  const { t } = useI18n()
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<'restored' | 'removed' | null>(null)
  const snapshotId = readSnapshotId(resultContent)

  // §437 修复：调用方（AgentMessageCard / 持久化轮次）都不传 snapshotAvailable，
  // 旧的"等上层批量查"链路在重构中已删，结果生产环境里按钮永远不显示。
  // 上层没给判定时自检一次（单卡一次 IPC，不是每条消息一次）；显式传值则完全跳过，
  // 既有渲染层测试传 true，走的就是这条跳过路径。
  const [selfAvailable, setSelfAvailable] = useState(false)
  const [selfUnconfirmed, setSelfUnconfirmed] = useState(false)
  // 只有调用方明确 opted in（AgentMessageCard）才自检。既有门禁把"没传可用性"钉成
  // "尚未确认 ⇒ 不出现按钮也不出现 status"，直接挂到 FsWriteActions 上的用例依赖这个语义。
  useEffect(() => {
    if (!selfCheck || snapshotAvailable !== undefined || !snapshotId) return
    let cancelled = false
    window.pocketai.snapshotsExist([snapshotId]).then((res) => {
      if (cancelled) return
      if (hasIpcFailed(res)) {
        setSelfUnconfirmed(true)
        return
      }
      setSelfAvailable(res.existing.includes(snapshotId))
    }).catch(() => {
      if (!cancelled) setSelfUnconfirmed(true)
    })
    return () => { cancelled = true }
  }, [selfCheck, snapshotAvailable, snapshotId])

  // 没开自检且上层没传 ⇒ 仍是 undefined（尚未确认），不能塌成 false：
  // 既有门禁钉死"undefined ⇒ 不出现按钮也不出现 status"，塌成 false 会凭空冒出"本机没有"。
  const available = snapshotAvailable ?? (selfCheck ? selfAvailable : undefined)
  const unconfirmed = snapshotUnconfirmed || selfUnconfirmed

  if (!snapshotId) {
    return isNotRestorable(resultContent) ? (
      <div role="status" className="mt-1 text-[11px] text-[var(--color-text-muted)]">
        {t('agent.fsWrite.notRestorable')}
      </div>
    ) : null
  }

  // P0-5 第三批：异机恢复后快照文件不在本机。判定必须在**点击前**生效——
  // 让用户点了才吃 SNAPSHOT_NOT_FOUND，是拿错误当发现手段。文案只说事实，不暗示"还在加载"。
  if (available === false) {
    return (
      <div role="status" className="mt-1 text-[11px] text-[var(--color-text-muted)]">
        {t('agent.fsWrite.snapshotMissing')}
      </div>
    )
  }
  // 未确认（undefined）同样不给你一个"点了一定失败"的按钮；但"查没成"要说出口，
  // 否则用户看到的是"这条写入没有还原入口"，而事实是"这次没查到"（§436）。
  if (available !== true) {
    return unconfirmed ? (
      <div role="status" className="mt-1 text-[11px] text-[var(--color-text-muted)]">
        {t('agent.fsWrite.snapshotUnknown')}
      </div>
    ) : null
  }

  const restore = async () => {
    if (busy) return
    setBusy(true)
    try {
      const res = await window.pocketai.restoreFileWrite(snapshotId)
      if (hasIpcFailed(res)) {
        // 还原失败时按钮必须还能再点（除了"已被用过"那一档由主进程拒绝），否则用户只剩一句提示
        // 走字典而不是 ipcFailText：还原被拒时用户要的是一句能懂的话，不是 SNAPSHOT_DIVERGED
        toast.error(ipcFailureText(res, t))
        return
      }
      setDone(res.removed ? 'removed' : 'restored')
    } catch (e) {
      toast.error(errText(e, t('common.unknownError')))
      logIpcError('agent.restoreFileWrite', e)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-1 flex items-center gap-2">
      <button
        className="btn-ghost text-[11px]"
        disabled={busy || done !== null}
        onClick={() => void restore()}
      >
        {done === 'restored'
          ? `✓ ${t('agent.fsWrite.restored')}`
          : done === 'removed'
            ? `✓ ${t('agent.fsWrite.removed')}`
            : t('agent.fsWrite.restore')}
      </button>
      {busy && (
        <span role="status" className="text-[11px] text-[var(--color-text-muted)]">
          {t('common.saving')}
        </span>
      )}
    </div>
  )
}
