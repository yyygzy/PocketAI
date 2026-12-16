// MCP 与 Channels 面板在设置页的挂载。面板组件直接复用 agent 模块实现，不另留副本；
// Agent 壳旧标签已移除，设置页是唯一入口。
import React from 'react'
import { McpPanel } from '../agent/mcp/McpPanel'
import { ChannelsPanel } from '../agent/channels/ChannelsPanel'

// 设置页是一条长滚动流：MCP 面板自带 `h-full` 与内部滚动区，给它们一个确定高度，
// 否则 `h-full` 会跟整页高度互相拉扯（内层滚动区失去边界）。
// 连接（IM 网关）面板已改为自然撑开，不再套固定高度，也不再有内层小滚动条。
const PANEL_HEIGHT = 'min(70vh, 640px)'

export const CapabilitySettingsPanel: React.FC = () => (
  <div data-testid="settings-mcp-panel" style={{ height: PANEL_HEIGHT }}>
    <McpPanel />
  </div>
)

export const ConnectionSettingsPanel: React.FC = () => (
  <div data-testid="settings-channels-panel">
    <ChannelsPanel />
  </div>
)
