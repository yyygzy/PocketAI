// 偏好设置 IPC 入参 schema
import { z } from 'zod'
import {
  DEFAULT_SIDEBAR_ORDER,
  MAX_EXPORT_IMAGE_WIDTH,
  MAX_PINNED_SIDEBAR_MODULES,
  MIN_EXPORT_IMAGE_WIDTH
} from '../types'
import type { SidebarModuleId } from '../types'

/** UI_SET_PREFS 入参：Partial<UiPreferences> */
export const uiPrefsPatchSchema = z.object({
  opacity: z.number().min(0.6).max(1).optional(),
  chatFontSize: z.enum(['small', 'medium', 'large']).optional(),
  /** 代码块折叠阈值（行）：0 = 永不折叠，上限 200 防误填 */
  codeCollapseLines: z.number().int().min(0).max(200).optional(),
  /** 长图导出 CSS 宽度：默认 800，缩小/放大都留明确边界 */
  exportImageWidth: z.number().int().min(MIN_EXPORT_IMAGE_WIDTH).max(MAX_EXPORT_IMAGE_WIDTH).optional(),
  /** Agent 模块「上次用在哪」：空串=清除（渲染端在切换/删除后回写） */
  agentAssistantId: z.string().max(128).optional(),
  agentConversationId: z.string().max(128).optional()
})

/** 代码块展开态记忆键：渲染端内容指纹（16 位小写十六进制） */
export const CODE_BLOCK_KEY_RE = /^[0-9a-f]{16}$/

/** CODE_BLOCK_STATE_SET 入参：单块的手动展开/收起选择 */
export const codeBlockStateSetSchema = z.object({
  key: z.string().regex(CODE_BLOCK_KEY_RE),
  expanded: z.boolean()
})

/**
 * 模块清单只允许有一份真相：`DEFAULT_SIDEBAR_ORDER`。
 * 这里曾手写 11 项枚举、漏掉 `'terminal'`（当时 12 个模块，现为 11 项，见 `DEFAULT_SIDEBAR_ORDER`），后果是任何合法顺序都被
 * schema 拒掉 ⇒ `setSidebarOrder` 永远返回失败并被前端回滚，**侧栏拖拽排序从未生效**。
 * 派生自常量 + 下面那条「默认顺序必须自通过」的用例，一起防住第二次漂移。
 */
const sidebarModuleSchema = z.enum(
  DEFAULT_SIDEBAR_ORDER as [SidebarModuleId, ...SidebarModuleId[]]
)

/** SIDEBAR_SET_ORDER 入参：必须是全部模块的一个排列 */
export const sidebarOrderSchema = z
  .array(sidebarModuleSchema)
  .refine(
    (arr) =>
      arr.length === DEFAULT_SIDEBAR_ORDER.length && new Set(arr).size === DEFAULT_SIDEBAR_ORDER.length,
    '侧栏顺序必须是全部模块的一个排列'
  )

/** SIDEBAR_SET_PINNED 入参：固定不被休眠的模块子集（去重，数量不超过保活名额） */
export const sidebarPinnedSchema = z
  .array(sidebarModuleSchema)
  .max(MAX_PINNED_SIDEBAR_MODULES)
  .refine((arr) => new Set(arr).size === arr.length, '固定列表不能有重复模块')
