// 出网清单 + v2 全局 allowlist。
//
// 清单本身来自 net/outbound-registry.ts（覆盖测试盯住调用点），这里把注册表 +
// 从现有配置仓储解析出的当前真实地址交给渲染端；策略读写走独立通道，默认关闭。
import { z } from 'zod'
import { BrowserWindow, dialog } from 'electron'
import { IPC } from '../../../shared/types'
import { getOutboundEntriesView } from '../../net/outbound-registry'
import { setOutboundPolicyReader } from '../../net/outbound-policy'
import { getOutboundSitePolicy, saveOutboundSitePolicy } from '../../net/outbound-policy-store'
import { writeFileAtomicSync } from '../../files/atomic-write'
import { buildOutboundCsv } from '../../export/outbound-export'
import { argsSchema, safeHandle } from '../safe-handle'

/** 导出文件名时间戳：与审批导出同口径（本地时间 YYYYMMDD-HHmm） */
function reportTimestamp(): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

const policySchema = z.object({
  enabled: z.boolean(),
  allowedHosts: z.array(z.string().max(253)).max(200)
})

export function registerOutboundHandlers(): void {
  // safeFetch 在 IPC 注册前就可能被调用；未注入前默认关闭，注册后所有请求按用户策略走。
  setOutboundPolicyReader(getOutboundSitePolicy)
  safeHandle(IPC.OUTBOUND_GET, () => getOutboundEntriesView())
  // 清单导出：现量枚举注册表 → 主进程生成 CSV → 用户选本地路径 → 原子写。
  // 只落注册表视图字段，不读原始配置、不发任何网络请求；取消返回 canceled，
  // 失败由 safeHandle 转 {ok:false,error}，渲染端不许画成"导出成功"。
  safeHandle(IPC.OUTBOUND_EXPORT, async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false as const, error: '窗口不可用' }
    const entries = await getOutboundEntriesView()
    const content = buildOutboundCsv(entries)
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: `pocketai-outbound-${reportTimestamp()}.csv`,
      filters: [
        { name: 'CSV 文件', extensions: ['csv'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    })
    if (canceled || !filePath) return { ok: true as const, canceled: true as const }
    writeFileAtomicSync(filePath, content)
    return { ok: true as const, canceled: false as const, path: filePath, exportedRows: entries.length }
  })
  safeHandle(IPC.OUTBOUND_POLICY_GET, () => getOutboundSitePolicy())
  safeHandle(
    IPC.OUTBOUND_POLICY_SET,
    (_e, input: { enabled: boolean; allowedHosts: string[] }) => saveOutboundSitePolicy(input),
    argsSchema(policySchema)
  )
}
