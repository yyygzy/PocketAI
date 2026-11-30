// @vitest-environment node
// U-07 第一步：单步静态开销探针（CI 可复算口径）。
//
// 度量对象 = 每一步都原样重发的固定载荷：
//   1) 系统提示词（DEFAULT_AGENT_PROMPT）
//   2) 原生 tools wire schema（口径与引擎历史窗口预算一致：JSON.stringify(tools)，
//      见 engine planHistoryWindow 的 staticTokens）
//   3) 「本轮可用工具」提示段（buildAvailableToolsHint，每步随 prompt 重发）
//
// 口径声明：estimateTokens 对中文为主文本比真分词器**高估 15–20%**（M14 真机实测，
// 见 docs/v4-iteration-ledger.md）。所以本探针只做两件事：量级对比 + 防回涨闸门，
// 不当账单用；≤2048 的最终验收仍需真机复测。
//
// 场景：full（云端默认全量）与 grouped（本地/小模型档）× 裸配（消息不命中任何
// 可裁剪组）与满命中（net/file/schedule 全命中，取分数前 2 组）。
import { describe, it, expect, vi } from 'vitest'

const WS = 'C:\\tmp\\pocketai-token-probe-test'

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
}))
vi.mock('../src/main/tools/shell-config', () => ({
  getShellConfig: () => ({ enabled: true, policy: 'confirm' })
}))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: (k: string) => (k === 'agent.workspace_dir' ? WS : null),
    set: () => {},
    delete: () => {}
  }
}))
vi.mock('../src/main/db/repositories/mcp-server.repo', () => ({
  mcpServerRepo: { list: () => [], get: () => undefined }
}))
vi.mock('../src/main/db/repositories/skill.repo', () => ({
  skillRepo: { list: () => [], listEnabledByIds: () => [], get: () => undefined }
}))
vi.mock('../src/main/mcp/manager', () => ({
  mcpManager: { listRuntimes: () => [], callTool: async () => ({ isError: false }) }
}))

import { toolRegistry } from '../src/main/tools/registry'
import { selectToolSurface } from '../src/shared/tool-groups'
import { buildAvailableToolsHint } from '../src/main/agent/tool-prompt-hint'
import { estimateTokens } from '../src/main/agent/token-estimate'
import { DEFAULT_AGENT_PROMPT, COMPACT_AGENT_PROMPT } from '../src/main/agent/default-agent-prompt'

const promptTokens = estimateTokens(DEFAULT_AGENT_PROMPT)
const compactPromptTokens = estimateTokens(COMPACT_AGENT_PROMPT)
const allBuiltin = toolRegistry.listAll().filter((t) => t.source === 'builtin')
const fullSurface = toolRegistry.filterByPermissions(['*'])

const bare = selectToolSurface({ tools: fullSurface, permissions: ['*'], message: '', mode: 'grouped' })
// net/file/schedule 的关键词各放一份 ⇒ 满命中，selectToolSurface 内部按分数取前 2 组
const fullMessage = '联网搜索天气汇率文件写入目录保存日程提醒闹钟 calendar'
const maxHit = selectToolSurface({ tools: fullSurface, permissions: ['*'], message: fullMessage, mode: 'grouped' })

function account(
  label: string,
  tools: ReturnType<typeof toolRegistry.listAll>,
  promptTokensForCase: number = promptTokens
): {
  schema: number
  hint: number
  total: number
} {
  const schema = estimateTokens(JSON.stringify(tools))
  const hint = estimateTokens(buildAvailableToolsHint(tools))
  const total = promptTokensForCase + schema + hint
  console.log(
    `[token-probe] ${label}: tools=${tools.length} prompt=${promptTokensForCase} schema=${schema} hint=${hint} 静态合计=${total}`
  )
  return { schema, hint, total }
}

const mFull = account('full 全量面', fullSurface)
const mBare = account('grouped 裸配（仅常驻组）', bare.tools)
const mMax = account('grouped 满命中（常驻+2 组）', maxHit.tools)
const mCompact = account(
  'grouped 裸配 + 精简提示词（U-07 第二步，默认关）',
  bare.tools,
  compactPromptTokens
)

describe('U-07 静态开销探针（estimateTokens 代理口径，防回涨闸门）', () => {
  it('注册表与分组表自洽：全量面非空、裸配面确实比全量小、满命中面介于两者之间', () => {
    expect(allBuiltin.length).toBeGreaterThan(0)
    expect(bare.heldBackTools).toBeGreaterThan(0)
    expect(bare.tools.length).toBeLessThan(fullSurface.length)
    expect(maxHit.tools.length).toBeGreaterThan(bare.tools.length)
    expect(maxHit.tools.length).toBeLessThanOrEqual(fullSurface.length)
    expect(maxHit.groups.length).toBeLessThanOrEqual(2)
  })

  it('防回涨上限：基线为 2026-11-30 本提交实测值（见台账 U-07 回写），超线必须显式抬门槛并记原因', () => {
    // 基线：full=12716 / grouped 裸配=5364 / grouped 满命中=9258（估算口径）。
    // 上限 = 基线四舍五入到百位再 +50 的松量。加工具/加提示词的人必须同时动这里。
    expect(mFull.total).toBeLessThanOrEqual(12800)
    expect(mBare.total).toBeLessThanOrEqual(5450)
    expect(mMax.total).toBeLessThanOrEqual(9350)
  })

  it('精简提示词有明显收益但不伪造达标：裸配从 5364 降到约 4350，离 2048 还差常驻组瘦身', () => {
    expect(mCompact.total).toBeLessThan(mBare.total - 800)
    expect(mCompact.total).toBeLessThanOrEqual(4450)
    // 剩余差额是常驻面工具 schema（3025）——那一步要动能力面，须单独决策
    expect(mCompact.schema).toBeGreaterThan(2000)
  })

  it('grouped 裸配面的工具面部分（schema+hint）显著小于全量面', () => {
    const bareFace = mBare.schema + mBare.hint
    const fullFace = mFull.schema + mFull.hint
    expect(bareFace).toBeLessThan(fullFace)
    // 收窄至少要省下一半：达不到就说明分组裁剪形同虚设
    expect(bareFace * 2).toBeLessThan(fullFace)
  })
})
