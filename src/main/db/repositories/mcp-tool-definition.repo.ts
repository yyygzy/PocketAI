// MCP 工具定义指纹的持久化（U-02 / rug pull 防护）
//
// 这张表不存工具描述原文，也不存参数 schema 本体，只存“这个工具当时的稳定哈希”。
// 目的只有一个：下一次 tools/list 回来时能回答“和你上次确认过的一样吗？”——
// 答案不同就把这台 Server 的工具打回逐次确认，而不是把旧授权默默续期。
import { dbService } from '../database'
import { createLogger } from '../../logger'

const log = createLogger('mcp')

export interface McpToolDefinitionBaseline {
  /** server 是否已经建立过基线；false 表示“第一次见到这台 Server 的 tools/list” */
  hasBaseline: boolean
  /** toolName → definition_hash */
  fingerprints: Record<string, string>
}

export const mcpToolDefinitionRepo = {
  /** 读一个 server 的工具定义基线；没有基线时 hasBaseline=false，空指纹不等于没基线 */
  getBaseline(serverId: string): McpToolDefinitionBaseline {
    const db = dbService.getHandle()
    const baseline = db
      .prepare('SELECT 1 AS ok FROM mcp_tool_definition_baselines WHERE server_id=?')
      .get(serverId) as { ok?: number } | undefined
    const rows = db
      .prepare(
        'SELECT tool_name, definition_hash FROM mcp_tool_definitions WHERE server_id=? ORDER BY tool_name ASC'
      )
      .all(serverId) as Array<{ tool_name: string; definition_hash: string }>
    return {
      hasBaseline: baseline !== undefined,
      fingerprints: Object.fromEntries(rows.map((r) => [r.tool_name, r.definition_hash]))
    }
  },

  /**
   * 把一轮 tools/list 的指纹写回成新基线。
   * 只在两个地方调用：第一次见到该 server（建立初始基线），以及用户显式确认变更后（把当前定义固化为新基线）。
   * 其他情况绝不写，否则“变了”这个事实会被下一次启动悄悄抹掉。
   */
  replaceBaseline(serverId: string, fingerprints: Record<string, string>): void {
    const db = dbService.getHandle()
    const now = Date.now()
    db.transaction(() => {
      db.prepare('DELETE FROM mcp_tool_definitions WHERE server_id=?').run(serverId)
      const stmt = db.prepare(
        'INSERT INTO mcp_tool_definitions (server_id, tool_name, definition_hash, updated_at) VALUES (?, ?, ?, ?)'
      )
      for (const [toolName, hash] of Object.entries(fingerprints)) {
        stmt.run(serverId, toolName, hash, now)
      }
      db.prepare(
        `INSERT INTO mcp_tool_definition_baselines (server_id, updated_at) VALUES (?, ?)
         ON CONFLICT(server_id) DO UPDATE SET updated_at=excluded.updated_at`
      ).run(serverId, now)
    })()
    if (log.debug) log.debug(`MCP 工具定义基线已更新: ${serverId} (${Object.keys(fingerprints).length} 个工具)`)
  }
}
