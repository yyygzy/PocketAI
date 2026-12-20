// @vitest-environment jsdom
// §437 渲染层：apply_patch 结果卡要能整批还原，本轮变更面板要能一键回滚。
// 本用例刻意用「显式注入」的入口（snapshotsAvailable / initialChanges）让渲染同步完成，
// 断言不依赖异步轮询；点击后的异步落定用 act 冲刷，不新增 await waitFor(。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import { mountWithProviders, stubPocketai, pocketaiCalls } from './helpers/renderer'
import { AgentMessageCard } from '../src/renderer/src/components/agent/AgentMessageCard'
import { readPatchSnapshotRefs } from '../src/renderer/src/components/agent/ApplyPatchActions'
import { FileChangesPanel, type FileChangeEntry } from '../src/renderer/src/components/agent/FileChangesPanel'
import { zh } from '../src/renderer/src/i18n/zh'
import type { AgentMessage } from '../src/renderer/src/components/agent/agent-shared'

const L = (key: string, params?: Record<string, string | number>): string => {
  const raw = (zh as unknown as Record<string, string>)[key] ?? key
  return raw.replace(/\{(\w+)\}/g, (_, k: string) => String(params?.[k] ?? `{${k}}`))
}

const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const patchMsg = (content: string): AgentMessage =>
  ({ id: 'p-1', role: 'tool', text: '', toolResult: { name: 'fs_apply_patch', content } }) as unknown as AgentMessage

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

describe('① 补丁结果里挑可还原的快照 id（纯函数）', () => {
  it('只收带字符串 snapshotId 的文件；null 的那份跳过', () => {
    const content = JSON.stringify({
      files: [
        { path: 'a.ts', bytes: 12, snapshotId: ID_A },
        { path: 'big.bin', bytes: 999, snapshotId: null },
        { path: 'b.ts', bytes: 3, snapshotId: ID_B }
      ],
      count: 3
    })
    expect(readPatchSnapshotRefs(content)).toEqual([
      { path: 'a.ts', id: ID_A },
      { path: 'b.ts', id: ID_B }
    ])
  })

  it('JSON 坏掉或不是补丁结果 ⇒ 空清单，不把卡片渲染打崩', () => {
    expect(readPatchSnapshotRefs('{不是 JSON')).toEqual([])
    expect(readPatchSnapshotRefs('{"count":0}')).toEqual([])
  })
})

describe('② apply_patch 结果卡挂还原按钮', () => {
  it('挂到 AgentMessageCard 的 fs_apply_patch 分支，点击走批量还原通道', async () => {
    let received: unknown = null
    stubPocketai({
      restoreFileChanges: (ids: string[]) => {
        received = ids
        return {
          ok: true,
          restored: [{ id: ids[0], ok: true, result: { path: 'a.ts', bytes: 3, removed: false } }],
          failed: []
        }
      },
      deleteMessage: () => ({ ok: true }),
      createReminder: () => ({ ok: true }),
      reportPerf: () => undefined
    })
    const content = JSON.stringify({
      files: [{ path: 'a.ts', bytes: 3, snapshotId: ID_A }],
      count: 1
    })
    mountWithProviders(<AgentMessageCard m={patchMsg(content)} snapshotAvailable={true} />)

    const button = screen.getByText(L('agent.fsWrite.restorePatch'))
    expect(button).toBeTruthy()
    await act(async () => {
      fireEvent.click(button)
    })
    expect(received).toEqual([ID_A])
    expect(calledRestore()).toBe(1)
  })

  it('反向对照：没有 snapshotId 的补丁结果不长出还原按钮', () => {
    stubPocketai({
      deleteMessage: () => ({ ok: true }),
      createReminder: () => ({ ok: true }),
      reportPerf: () => undefined
    })
    const content = JSON.stringify({ files: [{ path: 'x', snapshotId: null }], count: 1 })
    mountWithProviders(<AgentMessageCard m={patchMsg(content)} snapshotAvailable={true} />)
    expect(screen.queryByText(L('agent.fsWrite.restorePatch'))).toBeNull()
  })
})

function calledRestore(): number {
  return pocketaiCalls().filter((c) => c.fn === 'restoreFileChanges').length
}

const CHANGES: FileChangeEntry[] = [
  { id: ID_B, path: 'b.ts', createdAt: 2000, prevExists: true, bytes: 9 },
  { id: ID_A, path: 'a.ts', createdAt: 1000, prevExists: false, bytes: 4 }
]

describe('③ 本轮文件变更面板', () => {
  it('注入清单后同步渲染路径与新建/修改标记，scope 文案点明 shell/MCP 不可回滚', () => {
    stubPocketai({})
    mountWithProviders(<FileChangesPanel initialChanges={CHANGES} />)
    expect(screen.getByText('b.ts')).toBeTruthy()
    expect(screen.getByText('a.ts')).toBeTruthy()
    expect(screen.getByText(/新建/)).toBeTruthy()
    expect(screen.getByText(L('agent.fsWrite.restoreAll', { count: 2 }))).toBeTruthy()
    expect(screen.getByText(L('agent.fsWrite.changesScope'))).toBeTruthy()
  })

  it('一键回滚把整批 id 交给批量通道，并把"退回几个/哪几个没退"分开说清', async () => {
    let received: unknown = null
    stubPocketai({
      restoreFileChanges: (ids: string[]) => {
        received = ids
        return {
          ok: true,
          restored: [{ id: ids[0], ok: true, result: { path: 'b.ts', bytes: 9, removed: false } }],
          failed: [{ id: ids[1], ok: false, error: 'SNAPSHOT_DIVERGED:这笔写入之后文件又被改过' }]
        }
      },
      // 回滚成功后面板会重新拉一次清单（已消费的从列表里消失）
      listFileChanges: () => ({ changes: [] })
    })
    mountWithProviders(<FileChangesPanel initialChanges={CHANGES} />)
    await act(async () => {
      fireEvent.click(screen.getByText(L('agent.fsWrite.restoreAll', { count: 2 })))
    })
    expect(received).toEqual([ID_B, ID_A])
    expect(screen.getByText(L('agent.fsWrite.batchDone', { done: 1, failed: 1 }))).toBeTruthy()
    // 失败项路径与四语原因都露出来，不把失败混进"已退回"
    expect(screen.getByText(/a\.ts:/)).toBeTruthy()
    expect(pocketaiCalls().filter((c) => c.fn === 'listFileChanges').length).toBe(1)
  })

  it('反向对照：空清单不渲染面板（没有变更时不占一屏）', () => {
    stubPocketai({})
    mountWithProviders(<FileChangesPanel initialChanges={[]} />)
    expect(screen.queryByText(L('agent.fsWrite.changesTitle'))).toBeNull()
  })
})

describe('④ fs_write 卡在没人传可用性时自检（生产链路修复）', () => {
  it('挂载即查一次 snapshotsExist，走通道而不是永远不显示按钮', () => {
    stubPocketai({
      snapshotsExist: () => ({ existing: [ID_A] }),
      restoreFileWrite: () => ({ ok: true, path: 'a.md', bytes: 4, removed: false }),
      deleteMessage: () => ({ ok: true }),
      createReminder: () => ({ ok: true }),
      reportPerf: () => undefined
    })
    const content = JSON.stringify({ path: 'a.md', bytes: 4, snapshotId: ID_A })
    const msg = ({ id: 'w-1', role: 'tool', text: '', toolResult: { name: 'fs_write', content } }) as unknown as AgentMessage
    mountWithProviders(<AgentMessageCard m={msg} />)
    const calls = pocketaiCalls().filter((c) => c.fn === 'snapshotsExist')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.args).toEqual([[ID_A]])
  })
})
