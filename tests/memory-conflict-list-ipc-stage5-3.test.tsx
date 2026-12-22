// 路线③延续范围（台账无单独条目）：记忆冲突只读审计视图与 IPC 接线。
// 钉住三件事：
//  1) 通道常量/preload/handler 三处都在，handler 只喂纯函数、不写库；
//  2) 设置页按需读取冲突清单，按 id 映射当前记忆内容，冲突行不编造处置动作；
//  3) 处置入口复用既有软删除（二次确认 + 可在已删除恢复），删后重读审计清单。
// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { screen, fireEvent, waitFor } from '@testing-library/react'
import { mountWithProviders, stubPocketai, pocketaiCalls } from './helpers/renderer'
import { UserMemoryPanel } from '../src/renderer/src/modules/settings/UserMemoryPanel'
import { zh } from '../src/renderer/src/i18n/zh'
import { IPC } from '../src/shared/types'
import type { MemoryConflictFinding, UserMemoryRecord } from '../src/shared/types'

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')

const BASE_TS = 1760000000000
const rec = (over: Partial<UserMemoryRecord> = {}): UserMemoryRecord => ({
  id: 'm1',
  content: '用户喜欢简洁回复',
  source: 'user',
  conversationId: null,
  deletedAt: null,
  createdAt: BASE_TS,
  updatedAt: BASE_TS,
  ...over
})

const finding = (over: Partial<MemoryConflictFinding> = {}): MemoryConflictFinding => ({
  leftId: 'm1',
  rightId: 'm2',
  kind: 'negation-flip',
  similarity: 0.72,
  ...over
})

describe('memory:list-conflicts 接线', () => {
  it('通道常量落在 shared，handler 只读调用 detectMemoryConflicts', () => {
    expect(IPC.MEMORY_LIST_CONFLICTS).toBe('memory:list-conflicts')
    const handler = read('src/main/ipc/handlers/memory.ts')
    expect(handler).toContain('IPC.MEMORY_LIST_CONFLICTS')
    expect(handler).toContain('detectMemoryConflicts(userMemoryRepo.list())')
    const conflictLine = handler.split('\n').find((l) => l.includes('MEMORY_LIST_CONFLICTS'))
    expect(conflictLine).toContain('detectMemoryConflicts(userMemoryRepo.list())')
    expect(conflictLine).not.toMatch(/remove|purge|update/)
  })

  it('preload 暴露同形失败信封的 listMemoryConflicts', () => {
    const preload = read('src/preload/api/system.ts')
    expect(preload).toContain('listMemoryConflicts:')
    expect(preload).toContain('IPC.MEMORY_LIST_CONFLICTS')
    expect(preload).toContain('MemoryConflictFinding[] | { ok: false; error: string')
  })

  it('MemoryConflictFinding 从 shared types 导出，main 侧只 re-export', () => {
    const shared = read('src/shared/types.ts')
    const policy = read('src/main/assistant/memory-policy.ts')
    expect(shared).toContain('export interface MemoryConflictFinding')
    expect(policy).toContain('export type { MemoryConflictFinding, MemoryRecallAudit }')
  })
})

describe('设置页冲突审计视图', () => {
  it('按需读取并按 id 显示两条记忆；删除入口复用软删除确认', async () => {
    stubPocketai({
      listMemories: () => [
        rec({ id: 'm1', content: '用户喜欢简洁回复' }),
        rec({ id: 'm2', content: '用户不喜欢简洁回复' })
      ],
      listDeletedMemories: () => [],
      listMemoryConflicts: () => [finding()],
      deleteMemory: () => ({ ok: true })
    })
    mountWithProviders(<UserMemoryPanel />)

    fireEvent.click(await screen.findByTestId('user-memory-tab-conflicts'))

    expect(await screen.findByTestId('memory-conflict-row')).toBeTruthy()
    expect(screen.getByText(zh['set.memoryConflictKind.negation-flip'])).toBeTruthy()
    expect(screen.getByText(zh['set.memoryConflictSimilarity'].replace('{percent}', '72'))).toBeTruthy()
    expect(screen.getByText('用户喜欢简洁回复')).toBeTruthy()
    expect(screen.getByText('用户不喜欢简洁回复')).toBeTruthy()
    expect(pocketaiCalls().filter((c) => c.fn === 'listMemoryConflicts')).toHaveLength(1)

    fireEvent.click(screen.getByTestId('memory-conflict-delete-left'))
    expect(await screen.findByText(zh['set.memoryDeleteConfirm'])).toBeTruthy()
    expect(pocketaiCalls().some((c) => c.fn === 'deleteMemory')).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: zh['common.confirm'] }))
    await waitFor(() =>
      expect(pocketaiCalls().find((c) => c.fn === 'deleteMemory')?.args[0]).toBe('m1')
    )
    // 删掉其中一条后审计清单重读，不留指向已删条目的僵尸行
    await waitFor(() => expect(pocketaiCalls().filter((c) => c.fn === 'listMemoryConflicts')).toHaveLength(2))
  })

  it('读取失败留在面板内，可重试，不把故障演成「无冲突」', async () => {
    stubPocketai({
      listMemories: () => [],
      listDeletedMemories: () => [],
      listMemoryConflicts: () => ({ ok: false, error: '审计通道不可用' })
    })
    mountWithProviders(<UserMemoryPanel />)

    fireEvent.click(await screen.findByTestId('user-memory-tab-conflicts'))

    await waitFor(() => expect(screen.getByText(/审计通道不可用/)).toBeTruthy())
    expect(screen.queryByTestId('user-memory-conflict-list')).toBeNull()
    expect(screen.queryByText(zh['set.memoryConflictEmpty'])).toBeNull()

    fireEvent.click(await screen.findByTestId('user-memory-conflict-retry'))
    await waitFor(() => expect(pocketaiCalls().filter((c) => c.fn === 'listMemoryConflicts')).toHaveLength(2))
  })

  it('空清单给明确空态', async () => {
    stubPocketai({
      listMemories: () => [],
      listDeletedMemories: () => [],
      listMemoryConflicts: () => []
    })
    mountWithProviders(<UserMemoryPanel />)

    fireEvent.click(await screen.findByTestId('user-memory-tab-conflicts'))
    expect(await screen.findByText(zh['set.memoryConflictEmpty'])).toBeTruthy()
  })
})
