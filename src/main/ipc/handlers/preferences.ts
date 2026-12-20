// 用户与界面偏好 IPC：首启向导、界面偏好（透明度/CSS）、侧栏模块顺序
import { IPC } from '../../../shared/types'
import type { UiPreferences, SidebarModuleId, WizardState } from '../../../shared/types'
import {
  DEFAULT_SIDEBAR_ORDER,
  MAX_PINNED_SIDEBAR_MODULES,
  inspectSidebarOrder,
  inspectSidebarPinned
} from '../../../shared/types'
import { isPortableRuntime } from '../../portable'
import { getMachineId } from '../../steward/machine'
import { appConfigRepo } from '../../db/repositories/app-config.repo'
import { getUiPreferences, readStoredUiTheme, reportRendererTheme, setUiPreferences, setUiTheme, getCodeBlockStates, setCodeBlockState, type UiTheme } from '../../ui-preferences'
import { isReplyNotifyEnabled, setReplyNotifyEnabled, showReplyNotification } from '../../notify/reply-notify'
import { safeHandle, argsSchema, z } from '../safe-handle'
import { UI_THEME_IDS } from '../../../shared/themes'
import { uiPrefsPatchSchema, sidebarOrderSchema, sidebarPinnedSchema, codeBlockStateSetSchema } from '../../../shared/schemas/preferences'

const K_SIDEBAR_ORDER = 'sidebar.order'
const K_SIDEBAR_PINNED = 'sidebar.pinned'
const K_LAST_PROVIDER = 'wizard.last_provider_id'

/**
 * 读取侧栏顺序；配置缺失或非法时回退默认值。
 * P4 批次 0：先按当前默认清单过滤（退役模块会残留在老配置里）再校验，过滤过则回写一次，
 * 让下次启动直接读到干净数据；写入失败不影响本次读取（只是下次还要再清洗一遍）。
 */
function readSidebarOrder(): SidebarModuleId[] {
  const raw = appConfigRepo.get(K_SIDEBAR_ORDER)
  if (!raw) return [...DEFAULT_SIDEBAR_ORDER]
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return [...DEFAULT_SIDEBAR_ORDER]
  }
  const { list, changed } = inspectSidebarOrder(parsed)
  if (changed) {
    try {
      appConfigRepo.set(K_SIDEBAR_ORDER, JSON.stringify(list))
    } catch {
      /* 回写失败不阻断读取 */
    }
  }
  return list
}

/**
 * 读取「固定不被休眠」的模块列表（侧栏右键维护）。
 * 存 app_config 而不是渲染层 localStorage：这是便携应用，导航偏好要跟着 U 盘走；
 * 非法项/超上限一律按清洗后的结果返回（脏值不报错，与 readSidebarOrder 同口径）。
 */
function readSidebarPinned(): SidebarModuleId[] {
  const raw = appConfigRepo.get(K_SIDEBAR_PINNED)
  if (!raw) return []
  let arr: unknown
  try {
    arr = JSON.parse(raw)
  } catch {
    return []
  }
  const { list, changed } = inspectSidebarPinned(arr)
  // 与 sidebar.order 同步：过滤掉退役/非法项后回写一次，避免旧配置留下幽灵固定项
  if (changed) {
    try {
      appConfigRepo.set(K_SIDEBAR_PINNED, JSON.stringify(list))
    } catch {
      /* 回写失败不阻断读取 */
    }
  }
  return list
}

export function registerPreferenceHandlers(): void {
  // ---------- 首启向导 ----------
  safeHandle(IPC.WIZARD_GET_STATE, async () => {
    // 便携判定：Windows portable exe / Linux AppImage；U 盘直跑安装版由向导硬件页展示 removable 细节
    const isPortable = isPortableRuntime()
    const wizardDone = appConfigRepo.isFirstRunWizardDone()
    const storedId = appConfigRepo.getMachineId()
    // 从未记录过指纹 = 首次安装，由 wizardDone 驱动，不算「换电脑」
    const machineChanged = storedId !== null && storedId !== (await getMachineId())
    return { ok: true as const, data: { wizardDone, machineChanged, isPortable } satisfies WizardState }
  })
  safeHandle(IPC.WIZARD_COMPLETE, async () => {
    appConfigRepo.setFirstRunWizardDone(true)
    appConfigRepo.setMachineId(await getMachineId())
    return { ok: true as const }
  })

  // ---------- 界面偏好（透明度） ----------
  safeHandle(IPC.UI_GET_PREFS, () => ({ ok: true as const, data: getUiPreferences() }))
  safeHandle(IPC.UI_SET_PREFS, (_e, patch: Partial<UiPreferences>) => ({
    ok: true as const,
    data: setUiPreferences(patch ?? {})
  }), argsSchema(uiPrefsPatchSchema))
  // A-3：主题切换时同步窗口底色（否则要等下次启动）；枚举由 schema 收口，脏值不进 KV
  safeHandle(IPC.UI_SET_THEME, (_e, theme: UiTheme) => ({
    ok: true as const,
    data: setUiTheme(theme)
  }), argsSchema(z.enum(UI_THEME_IDS)))
  // A-3 回填：只回答「KV 里有没有值」（null=没有），渲染端据此决定是否写一次；
  // 读取异常不吞（库没打开时上层会看到 {ok:false}，渲染端按失败跳过，不会误判成无值）
  safeHandle(IPC.UI_GET_THEME, () => ({
    ok: true as const,
    data: { theme: readStoredUiTheme() }
  }))
  // D1 收尾：渲染端首帧前上报当前生效主题（theme-init.js 发出）。只改窗口底色、不写 KV；
  // 首启 KV 还没有值时，主窗口靠这一发在显示前把底色改对，避免闪一帧深色。
  safeHandle(IPC.UI_REPORT_THEME, (e, theme: UiTheme) => {
    reportRendererTheme(e.sender, theme)
    return { ok: true as const }
  }, argsSchema(z.enum(UI_THEME_IDS)))
  // 代码块展开态记忆：按内容指纹读写用户手动展开/收起的选择（默认折叠仍由阈值决定）
  safeHandle(IPC.CODE_BLOCK_STATE_GET, () => ({
    ok: true as const,
    data: getCodeBlockStates()
  }))
  safeHandle(IPC.CODE_BLOCK_STATE_SET, (_e, payload: { key: string; expanded: boolean }) => {
    setCodeBlockState(payload.key, payload.expanded)
    return { ok: true as const }
  }, argsSchema(codeBlockStateSetSchema))

  // ---------- 回复完成系统通知 ----------
  safeHandle(IPC.NOTIFY_REPLY_GET, () => isReplyNotifyEnabled())
  safeHandle(IPC.NOTIFY_REPLY_SET, (_e, enabled: boolean) => setReplyNotifyEnabled(enabled), argsSchema(z.boolean()))
  safeHandle(
    IPC.NOTIFY_REPLY_SHOW,
    (_e, payload: { title: string; body: string }) => {
      // 长度收紧：通知正文不需要长文本
      showReplyNotification(payload.title.slice(0, 100), payload.body.slice(0, 300))
      return { ok: true as const }
    },
    argsSchema(z.object({
      title: z.string().min(1).max(200),
      body: z.string().min(1).max(1000)
    }))
  )

  // ---------- 侧栏模块顺序 ----------
  safeHandle(IPC.SIDEBAR_GET_ORDER, () => ({ ok: true as const, data: readSidebarOrder() }))
  safeHandle(IPC.SIDEBAR_SET_ORDER, (_e, order: SidebarModuleId[]) => {
    // 必须是全部模块的一个排列，否则拒绝
    const valid =
      Array.isArray(order) &&
      order.length === DEFAULT_SIDEBAR_ORDER.length &&
      new Set(order).size === DEFAULT_SIDEBAR_ORDER.length &&
      DEFAULT_SIDEBAR_ORDER.every((m) => order.includes(m))
    if (!valid) return { ok: false as const, error: 'invalid order' }
    appConfigRepo.set(K_SIDEBAR_ORDER, JSON.stringify(order))
    return { ok: true as const, data: order }
  }, argsSchema(sidebarOrderSchema))

  // ---------- 侧栏「固定不被休眠」 ----------
  safeHandle(IPC.SIDEBAR_GET_PINNED, () => ({ ok: true as const, data: readSidebarPinned() }))
  safeHandle(IPC.SIDEBAR_SET_PINNED, (_e, list: SidebarModuleId[]) => {
    const clean = [...new Set(list)].slice(0, MAX_PINNED_SIDEBAR_MODULES)
    appConfigRepo.set(K_SIDEBAR_PINNED, JSON.stringify(clean))
    return { ok: true as const, data: clean }
  }, argsSchema(sidebarPinnedSchema))

  // ---------- 向导上次保存的 provider（对话默认回填用） ----------
  safeHandle(IPC.WIZARD_GET_LAST_PROVIDER, () => ({
    ok: true as const,
    data: appConfigRepo.get(K_LAST_PROVIDER) ?? ''
  }))
  safeHandle(IPC.WIZARD_SET_LAST_PROVIDER, (_e, providerId: string) => {
    appConfigRepo.set(K_LAST_PROVIDER, providerId)
    return { ok: true as const }
  }, argsSchema(z.string()))
}
