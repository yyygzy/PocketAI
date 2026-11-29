// C-2（workbuddy adoption）：终端策略读不出来 ≠ 参数不合法
//
// 覆盖 docs/plan-workbuddy-adoptions.md §C.2：
// - `getShellConfig` 在 app_config 读库失败时抛类型化 `PolicyUnavailableError`（cause 进消息，供日志）；
// - `registry.classify` 捕获后按「继续询问」返回 `{ confirm, POLICY_UNAVAILABLE }`，
//   不再落 `deny(BAD_ARGS)`；无人值守侧无需新分支（engine 把一切 confirm 统一转
//   `policy_deny(UNATTENDED)`，由 approval-events-engine-e2e 覆盖）；
// - 参数 JSON 解析失败等其余异常仍维持 `deny(BAD_ARGS)`（回归）；
// - 审批文案四语都有 `agent.approval.reason.POLICY_UNAVAILABLE`（approvalReasonText 动态拼 key）。
//
// 策略：app-config mock 可切换抛错；registry 走真类但所有工具提供方 mock 成空，
// builtin 用受控假工具触发 classify 的两条异常路径。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const probe = vi.hoisted(() => ({
  repoGetThrow: false,
  classifyThrow: 'none' as 'none' | 'policy' | 'generic'
}))

vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: () => {
      if (probe.repoGetThrow) throw new Error('app_config 读库失败（模拟）')
      return null
    },
    set: () => {},
    delete: () => {}
  }
}))

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
}))
vi.mock('../src/main/tools/fs-tools', () => ({ getFsTools: () => [] }))
vi.mock('../src/main/tools/patch-tools', () => ({ getPatchTools: () => [] }))
vi.mock('../src/main/tools/run-tests', () => ({ getRunTestsTools: () => [] }))
vi.mock('../src/main/tools/symbol-tools', () => ({ getSymbolTools: () => [] }))
vi.mock('../src/main/tools/mcp-symbol-tools', () => ({ getMcpSymbolTools: () => [] }))
vi.mock('../src/main/tools/skill-tools', () => ({ getSkillTools: () => [] }))
vi.mock('../src/main/tools/skill-script-tools', () => ({ getSkillScriptTools: () => [] }))
vi.mock('../src/main/tools/artifact-tools', () => ({ getArtifactTools: () => [] }))
vi.mock('../src/main/tools/project-tools', () => ({ getProjectTools: () => [] }))
vi.mock('../src/main/tools/shell-tools', () => ({
  getShellTools: () => [],
  getShellPolicyInfo: () => ({ enabled: false })
}))
vi.mock('../src/main/mcp/manager', () => ({
  mcpManager: { listRuntimes: () => [], listRuntimeTools: () => [] }
}))

// 受控假 builtin：classify 按探针分别抛 PolicyUnavailableError / 普通异常 / 正常放行
vi.mock('../src/main/tools/builtin', async () => {
  const { PolicyUnavailableError } = await import('../src/main/tools/shell-config')
  return {
    BUILTIN_TOOLS: [
      {
        schema: {
          id: 'shell.exec',
          name: 'shell_exec',
          description: '受控假工具：classify 按探针抛错',
          parameters: { type: 'object', properties: {} },
          source: 'builtin',
          permission: 'auto'
        },
        execute: async () => 'ok',
        classify: () => {
          if (probe.classifyThrow === 'policy') throw new PolicyUnavailableError(new Error('db down'))
          if (probe.classifyThrow === 'generic') throw new Error('some other bug')
          return { decision: 'allow' }
        }
      }
    ]
  }
})

import { getShellConfig, PolicyUnavailableError } from '../src/main/tools/shell-config'
import { toolRegistry } from '../src/main/tools/registry'
import { zh } from '../src/renderer/src/i18n/zh'
import { en } from '../src/renderer/src/i18n/en'
import { ja } from '../src/renderer/src/i18n/ja'
import { ko } from '../src/renderer/src/i18n/ko'

const KEY = 'agent.approval.reason.POLICY_UNAVAILABLE'

beforeEach(() => {
  probe.repoGetThrow = false
  probe.classifyThrow = 'none'
})

describe('getShellConfig — 读库失败抛类型化错误', () => {
  it('app_config 读库失败 → PolicyUnavailableError，消息带原始 cause 文本', () => {
    probe.repoGetThrow = true
    try {
      getShellConfig()
      expect.unreachable('必须抛错')
    } catch (err) {
      expect(err).toBeInstanceOf(PolicyUnavailableError)
      expect((err as Error).name).toBe('PolicyUnavailableError')
      expect((err as Error).message).toContain('app_config 读库失败（模拟）')
    }
  })

  it('读库正常时不抛（安全默认仍然成立）', () => {
    expect(getShellConfig()).toEqual({ enabled: false, policy: 'confirm' })
  })
})

describe('registry.classify — 策略失败按「继续询问」', () => {
  it('classify 抛 PolicyUnavailableError → confirm / POLICY_UNAVAILABLE（不是 deny BAD_ARGS）', () => {
    probe.classifyThrow = 'policy'
    expect(toolRegistry.classify('shell_exec', '{}', new Set(['*']))).toEqual({
      decision: 'confirm',
      reason: 'POLICY_UNAVAILABLE'
    })
  })

  it('classify 抛其他异常（参数解析/校验类 bug）→ 仍 deny / BAD_ARGS', () => {
    probe.classifyThrow = 'generic'
    expect(toolRegistry.classify('shell_exec', '{}', new Set(['*']))).toEqual({
      decision: 'deny',
      reason: 'BAD_ARGS'
    })
  })

  it('参数 JSON 解析失败 → deny / BAD_ARGS（回归：两条路径不许漂）', () => {
    expect(toolRegistry.classify('shell_exec', '{oops', new Set(['*']))).toEqual({
      decision: 'deny',
      reason: 'BAD_ARGS'
    })
  })
})

describe('i18n — POLICY_UNAVAILABLE 四语齐', () => {
  it('zh/en/ja/ko 都有且互不相同、非空', () => {
    const texts = [zh[KEY], en[KEY], ja[KEY], ko[KEY]]
    for (const text of texts) {
      expect(typeof text).toBe('string')
      expect(text.length).toBeGreaterThan(0)
    }
    expect(new Set(texts).size).toBe(4)
  })
})
