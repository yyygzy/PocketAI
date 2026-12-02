// 平台管家 IPC：健康报告/清理/VACUUM、模型推荐、安全审计、故障诊断、数据健康度
import { BrowserWindow, dialog, shell } from 'electron'
import { z } from 'zod'
import { IPC, type ApprovalAuditQuery, type ApprovalExportQuery, type MaintenanceTaskKey, type MaintenanceTaskPatch } from '../../../shared/types'
import { DATA_DIR } from '../../portable'
import { healthService } from '../../health/health'
import { recommendModels } from '../../steward/model-recommend'
import { runAudit, runDiagnose } from '../../steward/diagnose'
import { getDataHealthReport } from '../../steward/data-health'
import { verifyBackupNow, listTaskSchedules, updateTaskSchedule, TASK_INTERVAL_MIN_HOURS, TASK_INTERVAL_MAX_HOURS } from '../../backup/task-scheduler'
import { APPROVAL_AUDIT_MAX_PAGE, approvalEventRepo } from '../../db/repositories/approval-event.repo'
import {
  APPROVAL_EXPORT_MAX_ROWS,
  buildApprovalCsv,
  buildApprovalJson,
  collectApprovalExportRows,
  toExportRow,
  type ApprovalExportFilters
} from '../../export/approval-export'
import { clearBrowserHttpCache } from '../../steward/cache-clean'
import { computeLocalJudgements } from '../../steward/local-judgement'
import { recordPerf } from '../../steward/perf-probe'
import { createLogger } from '../../logger'
import { cleanOrphans, deduplicate, reindexDocs } from '../../knowledge/kb-health'
import { idSchema } from '../../../shared/schemas/providers'
import { safeHandle, argsSchema } from '../safe-handle'
import { writeFileAtomicSync } from '../../files/atomic-write'

/** 报告文本上限（渲染端拼装的纯文本远小于此，仅做防灌爆） */
const REPORT_MAX_CHARS = 200_000

// U-12⑤：渲染端冷启动打点的 [perf] 日志落盘（与 boot-perf 的 [boot] 作用域区分开）
const bootPerfLog = createLogger('perf')

/**
 * 审批明细屏入参（P0-2c-3）：只读查询，全部字段都收口。
 * `limit` 硬顶 100（与 repo 的 clamp 同一个常量）——这一屏不接受"一次拉全表"；
 * `from`/`to` 是毫秒时间戳（渲染端按本地日界换算），缺省即不筛。
 */
const approvalAuditQuerySchema = z.object({
  offset: z.number().int().min(0).max(1_000_000),
  limit: z.number().int().min(1).max(APPROVAL_AUDIT_MAX_PAGE),
  conversationId: z.string().min(1).max(200).optional(),
  decision: z.enum(['auto_allow', 'user_approve', 'user_deny', 'timeout_deny', 'policy_deny']).optional(),
  from: z.number().int().min(0).optional(),
  to: z.number().int().min(0).optional()
})

/**
 * 审批明细导出入参（P0-2c-3）：与屏幕筛选同口径，**不接受分页字段**——
 * 导出的硬上限由主进程的 `APPROVAL_EXPORT_MAX_ROWS` 决定，渲染端无法要求"导全表"。
 */
const approvalExportSchema = z.object({
  format: z.enum(['json', 'csv']),
  conversationId: z.string().min(1).max(200).optional(),
  decision: z.enum(['auto_allow', 'user_approve', 'user_deny', 'timeout_deny', 'policy_deny']).optional(),
  from: z.number().int().min(0).optional(),
  to: z.number().int().min(0).optional()
})

/**
 * P2-2：内置维护任务设置入参。
 * `key` 用 enum 钉成闭集——三支内置任务都可调（面板已列出源文件检测），不存在"用户自建任务"这条路；
 * `patch` 只收开关与间隔两粒。间隔的取值范围在这里挡一道，`updateTaskSchedule` 里再复核一道。
 */
const taskScheduleSetSchema = z.object({
  key: z.enum(['kb_health_check', 'backup_verify', 'kb_source_sync']),
  patch: z
    .object({
      enabled: z.boolean().optional(),
      intervalHours: z.number().int().min(TASK_INTERVAL_MIN_HOURS).max(TASK_INTERVAL_MAX_HOURS).optional()
    })
    .strict()
})

/** 默认文件名时间戳 YYYYMMDD-HHmm */
function reportTimestamp(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

export function registerStewardHandlers(): void {
  // §258：改信封——同 system.ts 那两条的理由（裸值标注挡不住 safeHandle 的解析式失败对象）
  safeHandle(IPC.HEALTH_REPORT, () => ({ ok: true as const, data: healthService.report() }))
  safeHandle(IPC.HEALTH_CLEANUP, () => healthService.cleanup())
  safeHandle(IPC.HEALTH_VACUUM, () => healthService.vacuum())
  safeHandle(IPC.STEWARD_MODEL_RECOMMEND, async () => ({
    ok: true as const,
    data: await recommendModels()
  }))
  safeHandle(IPC.STEWARD_AUDIT, () => ({ ok: true as const, data: runAudit() }))
  safeHandle(IPC.STEWARD_DIAGNOSE, () => ({ ok: true as const, data: runDiagnose() }))
  // 故障诊断卡里「备份验证」那颗「立即验证」：真跑一次备份完整性校验。
  // 回执三态（passed／failed／skipped）——跳过（没配 WebDAV／云端零份／时间判不出）如实回报，
  // 不许被渲染端画成「通过」或「0」。
  safeHandle(IPC.STEWARD_VERIFY_BACKUP, async () => ({
    ok: true as const,
    ...(await verifyBackupNow())
  }))
  // P2-2：内置维护任务的目录与设置。列表只读；设置只改开关/间隔，目录外 key 由 zod 直接挡下。
  safeHandle(IPC.TASK_SCHEDULE_LIST, () => listTaskSchedules())
  safeHandle(
    IPC.TASK_SCHEDULE_SET,
    (_e, args: { key: MaintenanceTaskKey; patch: MaintenanceTaskPatch }) =>
      updateTaskSchedule(args.key, args.patch),
    argsSchema(taskScheduleSetSchema)
  )
  // 诊断报告导出：渲染端拼装纯文本 → 主进程弹保存框落盘（远程求助场景）
  safeHandle(
    IPC.STEWARD_EXPORT_REPORT,
    async (e, args: { content: string }) => {
      const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
      if (!win) return { ok: false as const, error: '窗口不可用' }
      const { canceled, filePath } = await dialog.showSaveDialog(win, {
        defaultPath: `pocketai-report-${reportTimestamp()}.txt`,
        filters: [
          { name: '文本文件', extensions: ['txt'] },
          { name: '所有文件', extensions: ['*'] }
        ]
      })
      if (canceled || !filePath) return { ok: true as const, canceled: true as const }
      writeFileAtomicSync(filePath, args.content)
      return { ok: true as const, path: filePath }
    },
    argsSchema(z.object({ content: z.string().min(1).max(REPORT_MAX_CHARS) }))
  )
  safeHandle(IPC.DATA_HEALTH_GET, (_e, refresh?: boolean) => getDataHealthReport({ refresh: !!refresh }))
  // 「浏览器缓存」那一格旁边的跳转：不接收任何路径入参（要开的就是数据目录本身），
  // shell.openPath 成功返回空串、非空就是错误文本 ⇒ 失败要如实报，不许静默"看起来点了没反应"。
  safeHandle(IPC.DATA_HEALTH_OPEN_DIR, async () => {
    const err = await shell.openPath(DATA_DIR)
    return err ? { ok: false as const, error: err } : { ok: true as const }
  })
  // 清 HTTP 缓存（V4-Iter-189）：与上一条同处「浏览器缓存」那一格，同样**不接收任何路径入参**；
  // 只调 session.clearCache()（Chromium 自己淘汰），失败原样回报——不许把没做成的清理画成释放了空间。
  safeHandle(IPC.DATA_HEALTH_CLEAR_CACHE, () => clearBrowserHttpCache())
  // 清空审批审计账本：显式动作、无入参；返回实际删除行数，失败按 safeHandle 原样回报。
  // 这里刻意让 clearAll() 抛错（不在 repo 里吞成 0）——用户点的就是"清干净"，静默报 0 会被读成"本来就没有"。
  safeHandle(IPC.DATA_HEALTH_CLEAR_APPROVALS, () => ({ ok: true as const, cleared: approvalEventRepo.clearAll() }))
  // 审批明细屏（P0-2c-3）：只读分页 + 组合筛选；失败由 safeHandle 转 {ok:false}，渲染端按 hasIpcFailed 判读，
  // 绝不允许把读取失败画成"没有记录"。
  safeHandle(
    IPC.APPROVALS_LIST,
    (_e, query: ApprovalAuditQuery) => approvalEventRepo.list(query),
    argsSchema(approvalAuditQuerySchema)
  )
  // 审批明细导出（P0-2c-3）：范围＝当前筛选条件的结果集，主进程按 100/页收集，独立硬上限
  // `APPROVAL_EXPORT_MAX_ROWS`；只落白名单字段（`args_redacted`，绝无原始参数/工具结果）。
  // 超出上限如实回报 truncated（界面提示"只导出了前 N 行"），失败由 safeHandle 转 {ok:false}。
  safeHandle(
    IPC.APPROVALS_EXPORT,
    async (e, req: ApprovalExportQuery) => {
      const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
      if (!win) return { ok: false as const, error: '窗口不可用' }

      const filters: ApprovalExportFilters = {}
      if (req.conversationId) filters.conversationId = req.conversationId
      if (req.decision) filters.decision = req.decision
      if (req.from !== undefined) filters.from = req.from
      if (req.to !== undefined) filters.to = req.to

      const { rows, truncated } = collectApprovalExportRows(
        (query) => approvalEventRepo.list(query),
        filters
      )
      const exported = rows.map(toExportRow)
      const content =
        req.format === 'csv'
          ? buildApprovalCsv(exported)
          : buildApprovalJson(exported, {
              exportedAt: new Date().toISOString(),
              filters,
              maxRows: APPROVAL_EXPORT_MAX_ROWS,
              exportedRows: exported.length,
              truncated
            })

      const isCsv = req.format === 'csv'
      const { canceled, filePath } = await dialog.showSaveDialog(win, {
        defaultPath: `pocketai-approvals-${reportTimestamp()}.${req.format}`,
        filters: [
          { name: isCsv ? 'CSV 文件' : 'JSON 文件', extensions: [req.format] },
          { name: '所有文件', extensions: ['*'] }
        ]
      })
      if (canceled || !filePath) return { ok: true as const, canceled: true as const }
      writeFileAtomicSync(filePath, content)
      return {
        ok: true as const,
        canceled: false as const,
        path: filePath,
        exportedRows: exported.length,
        truncated,
        maxRows: APPROVAL_EXPORT_MAX_ROWS
      }
    },
    argsSchema(approvalExportSchema)
  )
  // 本机判据屏（V4-Iter-146）：现采一次显存是**异步**的，这条通道因此是 async；
  // 失败不降级成空报告——空报告会与"这台机器真的采不到"混成一回事（safeHandle 把失败转成
  // {ok:false,error} 返回值，渲染层按 hasIpcFailed 判，不许把失败画成数据）。
  safeHandle(IPC.LOCAL_JUDGEMENT_GET, async () => computeLocalJudgements())
  // KB 数据健康修复动作（探测只读走 DATA_HEALTH_GET 的 kb.integrity）
  safeHandle(IPC.DATA_HEALTH_KB_CLEAN, () => cleanOrphans())
  safeHandle(IPC.DATA_HEALTH_KB_DEDUP, (_e, keepDocId: string) => deduplicate(keepDocId), argsSchema(idSchema))
  safeHandle(IPC.DATA_HEALTH_KB_REINDEX, (_e, docIds: string[]) => reindexDocs(docIds), argsSchema(idSchema.array()))
  // 渲染端性能事件上报（longtask observer）：限长 schema + 环形缓冲天然防灌爆
  safeHandle(
    IPC.PERF_EVENT,
    (_e, payload: { label: string; ms: number }) => {
      // boot: 前缀由下方 bootPerfLog 落 [perf] 流，这里静默入缓冲防同一打点写两遍
      recordPerf(payload.label, payload.ms, undefined, {
        silentLog: payload.label.startsWith('boot:')
      })
      // U-12⑤：渲染端冷启动打点（boot: 前缀）同步落 [perf] 日志流，
      // 与主进程 bootMark 同表供 scripts/boot-perf-summary.mjs 汇总（longtask 等高频事件不落盘）。
      // 作用域标签已是 [perf]，消息体不再重复前缀（否则解析正则会多吃一层标记）
      if (payload.label.startsWith('boot:')) {
        bootPerfLog.info(`${payload.label}: ${Math.round(payload.ms)}ms（渲染端相对时标）`)
      }
    },
    argsSchema(z.object({ label: z.string().min(1).max(64), ms: z.number().finite().min(0).max(3_600_000) }))
  )
}
