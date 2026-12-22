// @vitest-environment node
// 脚手架能力档位——统一判定层与阶段 2 接线契约。
//
// 钉住三件事：
//  1) resolveScaffoldingTier 的判据优先级与边界值（用户配置 > 窗口 > B 数 > 端点），
//     阈值改动必须先改这里，避免"调个数字悄悄改变全平台脚手架”。
//  2) 档位→工具面映射的三参数调用仍与改造前逐条一致（≤13B grouped / ≥14B full /
//     认不出走端点 / 用户配置优先），防止阶段 2 接线悄悄改变老行为。
//  3) 传入真实窗口后，工具面按窗口优先于 B 数判定；引擎确实把探测值传了进去。
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveScaffoldingTier } from '../src/shared/scaffolding-tier'
import { resolveToolSurfacePlan } from '../src/shared/tool-groups'

describe('resolveScaffoldingTier — 判据优先级', () => {
  it('用户显式配置最高优先，不被 B 数或窗口覆盖', () => {
    expect(resolveScaffoldingTier({ userPref: 'full', paramsB: 3, contextTokens: 4096, endpointLocal: true })).toBe('strong')
    expect(resolveScaffoldingTier({ userPref: 'grouped', paramsB: 235, contextTokens: 131072, endpointLocal: false })).toBe('small')
  })

  it('上下文窗口优先于 B 数（阶段 2 接入的口径，判定函数现在就钉住）', () => {
    // 大窗口 + 小 B 数 → 强档（窗口说了算）
    expect(resolveScaffoldingTier({ userPref: null, paramsB: 3, contextTokens: 32768, endpointLocal: true })).toBe('strong')
    // 小窗口 + 大 B 数 → 弱档
    expect(resolveScaffoldingTier({ userPref: null, paramsB: 70, contextTokens: 8191, endpointLocal: false })).toBe('small')
  })

  it('中间窗口不单独定档，回落到 B 数', () => {
    expect(resolveScaffoldingTier({ userPref: null, paramsB: 70, contextTokens: 16384, endpointLocal: false })).toBe('strong')
    expect(resolveScaffoldingTier({ userPref: null, paramsB: 4, contextTokens: 16384, endpointLocal: false })).toBe('small')
  })

  it('B 数分档边界：14 强 / 9-13 中 / ≤8 弱', () => {
    expect(resolveScaffoldingTier({ userPref: null, paramsB: 14, endpointLocal: true })).toBe('strong')
    expect(resolveScaffoldingTier({ userPref: null, paramsB: 13, endpointLocal: true })).toBe('standard')
    expect(resolveScaffoldingTier({ userPref: null, paramsB: 9, endpointLocal: true })).toBe('standard')
    expect(resolveScaffoldingTier({ userPref: null, paramsB: 8, endpointLocal: true })).toBe('small')
  })

  it('认不出参数量时按端点兜底：云端强 / 本地弱', () => {
    expect(resolveScaffoldingTier({ userPref: null, paramsB: null, endpointLocal: false })).toBe('strong')
    expect(resolveScaffoldingTier({ userPref: null, paramsB: null, endpointLocal: true })).toBe('small')
  })

  it('窗口边界值：32768 为大档、8192 进入中间带', () => {
    expect(resolveScaffoldingTier({ userPref: null, paramsB: null, contextTokens: 32768, endpointLocal: true })).toBe('strong')
    expect(resolveScaffoldingTier({ userPref: null, paramsB: null, contextTokens: 8192, endpointLocal: false })).toBe('strong')
    expect(resolveScaffoldingTier({ userPref: null, paramsB: null, contextTokens: 8191, endpointLocal: false })).toBe('small')
  })
})

describe('resolveToolSurfacePlan — 接入档位层后行为等价', () => {
  it('≤13B（standard + small 两档）→ grouped + 兜底', () => {
    for (const m of ['qwen3:8b', 'Qwen2.5:7b', 'gemma-3-9b', 'mistral:13b']) {
      expect(resolveToolSurfacePlan(null, false, m)).toMatchObject({ mode: 'grouped', fallbackToFull: true })
    }
  })

  it('≥14B（strong 档）→ full，无兜底', () => {
    for (const m of ['deepseek-r1:14b', 'gemma-3-27b', 'llama-3.1-70b']) {
      expect(resolveToolSurfacePlan(null, true, m)).toMatchObject({ mode: 'full', fallbackToFull: false })
    }
  })

  it('认不出参数量 → 沿用云端 full / 本地 grouped', () => {
    expect(resolveToolSurfacePlan(null, false, 'gpt-4o')).toMatchObject({ mode: 'full', fallbackToFull: false })
    expect(resolveToolSurfacePlan(null, true, 'deepseek-v3')).toMatchObject({ mode: 'grouped', fallbackToFull: true })
  })

  it('用户手动配置优先，不被档位覆盖', () => {
    expect(resolveToolSurfacePlan('full', true, 'qwen3:8b')).toMatchObject({ mode: 'full', fallbackToFull: false })
    expect(resolveToolSurfacePlan('grouped', false, 'llama-3.1-70b')).toMatchObject({
      mode: 'grouped',
      fallbackToFull: true
    })
  })
})

describe('resolveToolSurfacePlan — 真实窗口优先于 B 数（阶段 2 接线）', () => {
  it('大窗口 + 小 B 数 → full，小窗口 + 大 B 数 → grouped', () => {
    expect(resolveToolSurfacePlan(null, true, 'qwen3:8b', 65536)).toMatchObject({
      mode: 'full',
      fallbackToFull: false
    })
    expect(resolveToolSurfacePlan(null, false, 'llama-3.1-70b', 4096)).toMatchObject({
      mode: 'grouped',
      fallbackToFull: true
    })
  })

  it('用户手动配置仍最高优先，不被真实窗口覆盖', () => {
    expect(resolveToolSurfacePlan('grouped', false, 'gpt-4o', 131072)).toMatchObject({
      mode: 'grouped',
      fallbackToFull: true
    })
    expect(resolveToolSurfacePlan('full', true, 'deepseek-v3', 4096)).toMatchObject({
      mode: 'full',
      fallbackToFull: false
    })
  })

  it('引擎把 getModelCapabilitiesSync 探测到的 contextTokens 传入工具面计划', () => {
    const src = fs
      .readFileSync(path.resolve(__dirname, '..', 'src', 'main', 'agent', 'engine.ts'), 'utf-8')
      .replace(/\r\n/g, '\n')
    const call = src.match(/resolveToolSurfacePlan\([\s\S]*?\n\s*\)/)?.[0] ?? ''
    expect(src).toContain('const scaffoldingCaps = getModelCapabilitiesSync(target.providerId, target.model)')
    expect(call).toContain('scaffoldingCaps?.contextTokens ?? null')
  })
})
