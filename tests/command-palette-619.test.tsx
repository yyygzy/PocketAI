// @vitest-environment jsdom
// V4-Iter-619：命令面板的三发数据源里，safeHandle 失败回的是 `{ok:false}` 信封而不是数组。
// chat 一支原本就有 Array.isArray 兜底，assistants/kbs 没有——`for (const a of {ok:false})`
// 抛 TypeError 会把整段 .then 打断：面板永远停在「加载中」，连不依赖 IPC 的模块组也一起消失。
import { describe, it, expect } from 'vitest'
import { screen } from '@testing-library/react'
import { stubPocketai, mountWithProviders } from './helpers/renderer'
import { CommandPalette } from '../src/renderer/src/components/CommandPalette'
import { COMMAND_PALETTE_EVENT } from '../src/renderer/src/hooks/useGlobalShortcuts'

describe('CommandPalette 数据源失败信封（V4-Iter-619）', () => {
  it('listAssistants/listKnowledgeBases 回 {ok:false}：不卡「加载中」，模块组照常渲染', async () => {
    stubPocketai({
      listConversations: () => [],
      listAssistants: () => ({ ok: false, error: 'boom' }),
      listKnowledgeBases: () => ({ ok: false, error: 'boom' })
    })
    mountWithProviders(<CommandPalette />)
    window.dispatchEvent(new Event(COMMAND_PALETTE_EVENT))
    // 修复前：.then 抛错 → setLoading(false) 永不执行，'设置' 也永远不出现
    await screen.findByText('设置')
    expect(screen.queryByText('加载中…')).toBeNull()
    expect(screen.queryByText('boom')).toBeNull()
  })

  it('三源成功时各组照常渲染（反向对照：兜底没把正常数据也吞掉）', async () => {
    stubPocketai({
      listConversations: () => [],
      listAssistants: () => [{ id: 'a1', name: '助手一', description: '' }],
      listKnowledgeBases: () => [{ id: 'k1', name: '库一', description: '', documentCount: 0 }]
    })
    mountWithProviders(<CommandPalette />)
    window.dispatchEvent(new Event(COMMAND_PALETTE_EVENT))
    await screen.findByText('助手一')
    expect(screen.getByText('库一')).toBeTruthy()
    expect(screen.getByText('设置')).toBeTruthy()
  })
})
