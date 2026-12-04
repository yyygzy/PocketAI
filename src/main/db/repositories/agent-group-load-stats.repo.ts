// 工具目录模式词表闭环统计（agent_group_load_stats，U-07 后续）
//
// 目录模式的漏判信号：模型自取（tools_load）装载了某组、而该 run 的关键词命中集
// 没带上它——说明触发词表对这类说法有盲区。本 repo 只做两件事：原子自增记账、读出快照。
// 纯观测：写入失败只记日志不抛（与 approval-event 同为 fail-open），统计缺失不影响任何行为。

import type { ToolGroupId } from '../../../shared/tool-groups'
import { dbService } from '../database'
import { createLogger } from '../../logger'

const log = createLogger('agent-group-stats')

export interface GroupLoadStatRow {
  groupId: string
  selfLoads: number
  selfMisses: number
  updatedAt: number
}

export const agentGroupLoadStatsRepo = {
  /**
   * 记一次 tools_load 装载（fresh 去重后的组）。
   * @param loaded 本次实际装载的组（全部计数进 self_loads）
   * @param missed 其中关键词未命中的组（同时计数进 self_misses；必须是 loaded 的子集语义，多余项被忽略）
   */
  recordSelfLoads(loaded: ToolGroupId[], missed: ToolGroupId[]): void {
    if (loaded.length === 0) return
    const missedSet = new Set(missed)
    const now = Date.now()
    try {
      const db = dbService.getHandle()
      const upsert = db.prepare(
        `INSERT INTO agent_group_load_stats (group_id, self_loads, self_misses, updated_at)
         VALUES (?, 1, ?, ?)
         ON CONFLICT(group_id) DO UPDATE SET
           self_loads = self_loads + 1,
           self_misses = self_misses + excluded.self_misses,
           updated_at = excluded.updated_at`
      )
      const tx = db.transaction(() => {
        for (const g of loaded) upsert.run(g, missedSet.has(g) ? 1 : 0, now)
      })
      tx()
    } catch (e) {
      log.warn(`漏判统计落库失败（不影响 run）: ${e instanceof Error ? e.message : String(e)}`)
    }
  },

  /** 全量快照（行数 ≤ 组数，一次取完）；按自取次数倒序便于面板直接渲染 */
  list(): GroupLoadStatRow[] {
    try {
      return (
        dbService
          .getHandle()
          .prepare(
            'SELECT group_id, self_loads, self_misses, updated_at FROM agent_group_load_stats ORDER BY self_loads DESC'
          )
          .all() as Array<{ group_id: string; self_loads: number; self_misses: number; updated_at: number }>
      ).map((r) => ({
        groupId: r.group_id,
        selfLoads: r.self_loads,
        selfMisses: r.self_misses,
        updatedAt: r.updated_at
      }))
    } catch {
      return []
    }
  }
}
