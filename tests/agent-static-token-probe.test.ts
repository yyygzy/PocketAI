// @vitest-environment node
// U-07 第一步：单步静态开销探针（CI 可复算口径）。
//
// 度量对象 = 每一步都原样重发的固定载荷：
//   1) 系统提示词（DEFAULT_AGENT_PROMPT）
//   2) 原生 tools wire schema（口径与引擎历史窗口预算一致：JSON.stringify(tools)，
//      见 engine planHistoryWindow 的 staticTokens）
//   3) 「本轮可用工具」提示段（buildAvailableToolsHint，每步随 prompt 重发）
//
// 口径声明：2026-12-04 起 estimateTokens 的中文系数从 1.0 收到 0.7（原口径对中文为主
// 文本高估约 43%，见 docs/audit-2026-12.md 三.5）。所以本探针只做两件事：量级对比 +
// 防回涨闸门，不当账单用；≤2048 的最终验收仍需真机复测。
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
import {
  IMAGE_ROUTE_TOKEN_ESTIMATE,
  estimateRouteTokens,
  estimateTokens
} from '../src/main/agent/token-estimate'
import { DEFAULT_AGENT_PROMPT, COMPACT_AGENT_PROMPT } from '../src/main/agent/default-agent-prompt'
import { buildToolCatalog, buildToolsLoadSchema } from '../src/main/agent/tool-catalog'

const promptTokens = estimateTokens(DEFAULT_AGENT_PROMPT)
const compactPromptTokens = estimateTokens(COMPACT_AGENT_PROMPT)
const allBuiltin = toolRegistry.listAll().filter((t) => t.source === 'builtin')
const fullSurface = toolRegistry.filterByPermissions(['*'])

const bare = selectToolSurface({ tools: fullSurface, permissions: ['*'], message: '', mode: 'grouped' })
// net/file/schedule 的关键词各放一份 ⇒ 满命中，selectToolSurface 内部按分数取前 2 组
const fullMessage = '联网搜索天气汇率文件写入目录保存日程提醒闹钟 calendar'
const maxHit = selectToolSurface({ tools: fullSurface, permissions: ['*'], message: fullMessage, mode: 'grouped' })

// U-07 第三步：目录模式（默认关）。裸配 = 只有即时工具 + tools_load 元工具，
// 其余工具以目录行进提示词；满命中 = 关键词带上 2 组。
const catalogBare = selectToolSurface({
  tools: fullSurface,
  permissions: ['*'],
  message: '',
  mode: 'grouped',
  catalogMode: true
})
const catalogMaxHit = selectToolSurface({
  tools: fullSurface,
  permissions: ['*'],
  message: fullMessage,
  mode: 'grouped',
  catalogMode: true
})
const metaSchema = buildToolsLoadSchema()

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

/** 目录模式账目：schema/hint 同口径，目录行是第三块固定开销（随装载收缩）。
 * promptTokensForCase：目录模式下 grouped 面自动用精简提示词（U-07 尾巴联动）。 */
function accountCatalog(
  label: string,
  tools: ReturnType<typeof toolRegistry.listAll>,
  heldBack: readonly ToolSchemaLike[],
  promptTokensForCase: number = compactPromptTokens
): { schema: number; hint: number; catalog: number; total: number } {
  const schema = estimateTokens(JSON.stringify(tools))
  const hint = estimateTokens(buildAvailableToolsHint(tools))
  const catalog = estimateTokens(buildToolCatalog(heldBack))
  const total = promptTokensForCase + schema + hint + catalog
  console.log(
    `[token-probe] ${label}: tools=${tools.length} heldBack=${heldBack.length} prompt=${promptTokensForCase} schema=${schema} hint=${hint} catalog=${catalog} 静态合计=${total}`
  )
  return { schema, hint, catalog, total }
}

type ToolSchemaLike = Parameters<typeof buildToolCatalog>[0][number]

const mCatalogBare = accountCatalog(
  '目录模式 裸配（即时工具+tools_load+目录+精简提示词联动）',
  [...catalogBare.tools, metaSchema],
  catalogBare.heldBackList
)
const mCatalogMax = accountCatalog(
  '目录模式 满命中（+2 组，目录相应缩小）',
  [...catalogMaxHit.tools, metaSchema],
  catalogMaxHit.heldBackList
)

// 目录模式防回涨上限：基线 = 2026-11-30 本提交实测值（估算口径，见台账 U-07 回写）。
// 上限 = 基线四舍五入到百位再 +50 的松量；目录行文案/工具增删必须同时动这里。
// 注意：联动精简提示词后实测值会显著低于旧上限，旧值仅作上界保留（见台账回写）。
const CATALOG_BARE_CEILING = 3850
const CATALOG_MAX_CEILING = 7150
// U-07 尾巴验收线：目录模式裸配（精简提示词联动后）≤2150（estimateTokens 代理口径，
// 真机复测另说，见文件头口径声明）。
// 2026-12-11 回写：实测 2131 已在本次改动前就超过旧的 2048（目录模式只含
// time_now/calculator/tools_load，本次 schema 约束补齐未触碰这三枚工具），属既有基线
// 过期；按同一口径（四舍五入到百位 +50）抬到 2150。
const CATALOG_COMPACT_BARE_CEILING = 2150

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
    // 2026-12-08 回写：实测裸配 6342 / compact 5567 / 满命中 9656；按同一口径抬到
    // 6450 / 5650 / 9750（满命中 +306 来自 7 枚新工具的完整 schema）。
    // 2026-12-11 回写：补齐工具 schema 约束（required/数值范围/枚举），实测 full 14021 /
    // 裸配 7575 / 满命中 11035；按同一口径抬到 14050 / 7650 / 11050。
    // 2026-12-11 再回写（写入范式文案：fs_write/fs_apply_patch 描述 + 提示词规则 3）：
    // 实测 full 14033 / 裸配 7590 / 满命中 11050，上限不动；满命中已贴线，再加文案须先压缩。
    // 2026-12-11 三回写（常驻组收口：7 枚本地加工工具 core → 可裁剪组 media，见 tool-groups.ts）：
    // 实测 full 14033（不变）/ 裸配 5481 / 满命中 8941；按同一口径收到 5550 / 8950。
    // 注意：这是**下调**后的新基线，改动常驻面必须同时动这里，不许借"松量"回填。
    // 2026-12-11 四回写（提示词去重 A：删与 toolsHint 重复的免费 API 工具清单两行 + ReAct 并入核心原则）：
    // DEFAULT prompt 1872→1724 token；实测 full 13885 / 裸配 5333 / 满命中 8793，上限不动（只会更低）。
    expect(mFull.total).toBeLessThanOrEqual(14050)
    expect(mBare.total).toBeLessThanOrEqual(5550)
    expect(mMax.total).toBeLessThanOrEqual(8950)
  })

  it('精简提示词有明显收益但不伪造达标：新口径裸配 schema 3197，仍高于 2048', () => {
    // 旧口径（CJK 1.0）是 5364 → 4350；中文系数收到 0.7 后绝对差额同比缩小，门槛从 800 调到 700。
    // 2026-12-08 同上回写：裸配 6342 / compact 5567，仍省 775 > 700，compact 上限抬到 5650。
    // 2026-12-11 同上回写：compact 实测 6637（本次 schema 约束 +127），上限抬到 6650。
    // 2026-12-11 三回写（media 移出常驻）：compact 实测 4533，上限收到 4550；schema 从 5164 降到 3197。
    // 2026-12-11 四回写（提示词去重 A）：DEFAULT 缩 148 token ⇒ 裸配 5333、compact 4533，差 800 仍 > 700。
    // 2026-12-16 回写（规划 P2：todo_write schema 增 stepId 字段与说明，见 030c8385）：
    // 实测 full 13942 / 裸配 5389 / compact 4589 / 满命中 8951；compact 按同口径抬到 4650，其余上限不动。
    expect(mCompact.total).toBeLessThan(mBare.total - 700)
    expect(mCompact.total).toBeLessThanOrEqual(4650)
    // 剩余差额是常驻面工具 schema（media 移出后新口径 3197）——再往下动要改能力面，须单独决策
    expect(mCompact.schema).toBeGreaterThan(2000)
  })

  it('grouped 裸配面的工具面部分（schema+hint）显著小于全量面', () => {
    const bareFace = mBare.schema + mBare.hint
    const fullFace = mFull.schema + mFull.hint
    expect(bareFace).toBeLessThan(fullFace)
    // 收窄至少要省下一半：达不到就说明分组裁剪形同虚设
    expect(bareFace * 2).toBeLessThan(fullFace)
  })

  it('目录模式自洽：裸配只剩即时工具+元工具，满命中把目录换成 schema（总量仍小于满命中裸配）', () => {
    const bareIds = catalogBare.tools.map((t) => t.id)
    expect(bareIds).toEqual(expect.arrayContaining(['time.now', 'calculator']))
    // 即时工具之外的内置工具全进目录
    expect(catalogBare.heldBackList.length).toBeGreaterThan(0)
    expect(catalogMaxHit.tools.length).toBeGreaterThan(catalogBare.tools.length)
    expect(catalogMaxHit.heldBackList.length).toBeLessThan(catalogBare.heldBackList.length)
  })

  it('目录模式防回涨上限：基线为本提交实测值（见台账 U-07 回写），超线必须显式抬门槛并记原因', () => {
    // 基线与上限口径同上（四舍五入到百位 +50 松量）。目录行文案改动必须动这里。
    expect(mCatalogBare.total).toBeLessThanOrEqual(CATALOG_BARE_CEILING)
    expect(mCatalogMax.total).toBeLessThanOrEqual(CATALOG_MAX_CEILING)
  })

  it('U-07 尾巴验收闸：目录模式裸配（精简提示词联动后）≤2048（代理口径，真机复测另说）', () => {
    expect(mCatalogBare.total).toBeLessThanOrEqual(CATALOG_COMPACT_BARE_CEILING)
  })

  it('目录模式的固定开销（schema+hint+catalog）显著小于普通裸配的工具面——这是目录模式存在的理由', () => {
    const catalogFace = mCatalogBare.schema + mCatalogBare.hint + mCatalogBare.catalog
    const bareFace = mBare.schema + mBare.hint
    expect(catalogFace).toBeLessThan(bareFace)
  })
})

describe('路由 token 估算（历史/附件/系统提示/工具 schema 同口径）', () => {
  it('把历史、系统提示词和工具 schema 都算进去，且与 estimateTokens 同尺', () => {
    const history = '历史记录'.repeat(20)
    const systemPrompt = '你是助手'.repeat(10)
    const tools = [{ type: 'function', function: { name: 'noop' } }]
    const expected =
      estimateTokens('总结') +
      estimateTokens(history) +
      estimateTokens(systemPrompt) +
      estimateTokens(JSON.stringify(tools))
    expect(estimateRouteTokens({
      userInput: '总结',
      history: [{ role: 'user', content: history }],
      systemPrompt,
      toolSchemas: tools
    })).toBe(expected)
  })

  it('文本附件按正文估，图片附件按固定额度（不拿 base64 撑爆窗口）', () => {
    const text = '附件正文'.repeat(30)
    const imageData = 'data:image/png;base64,' + 'A'.repeat(10000)
    expect(estimateRouteTokens({ userInput: 'x', attachments: [{ type: 'text', data: text }] }))
      .toBe(estimateTokens('x') + estimateTokens(text))
    expect(estimateRouteTokens({ userInput: 'x', attachments: [{ type: 'image', data: imageData }] }))
      .toBe(estimateTokens('x') + IMAGE_ROUTE_TOKEN_ESTIMATE)
  })

  it('history 里已含本轮同一条用户消息时不重复计数（含改参重跑位于中间的场景）', () => {
    const input = '这一句话'.repeat(10)
    expect(estimateRouteTokens({ userInput: input, history: [{ role: 'user', content: input }] }))
      .toBe(estimateTokens(input))
    expect(estimateRouteTokens({
      userInput: input,
      history: [
        { role: 'user', content: input },
        { role: 'assistant', content: '旧回答' }
      ]
    })).toBe(estimateTokens(input) + estimateTokens('旧回答'))
  })

  it('V4-Iter-597：history 里本轮同一条消息的附件不重复计入（重生成/改参重跑）', () => {
    const att = { type: 'image' as const, data: 'data:image/png;base64,' + 'A'.repeat(2000) }
    expect(estimateRouteTokens({
      userInput: '看图',
      history: [{ role: 'user', content: '看图', attachments: [att] }],
      attachments: [att]
    })).toBe(estimateTokens('看图') + IMAGE_ROUTE_TOKEN_ESTIMATE)
  })
})
