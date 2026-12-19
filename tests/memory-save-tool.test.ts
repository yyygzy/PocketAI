// memory_save 内置工具测试：LLM 主动记忆写入（去重 / 截断 / 入参校验）
import { describe, it, expect, vi, beforeEach } from 'vitest'

const listMock = vi.fn(() => [] as Array<{ id: string; content: string; createdAt: number; updatedAt: number }>)
const addMock = vi.fn()
const updateMock = vi.fn()

vi.mock('../src/main/db/repositories/user-memory.repo', () => ({
  userMemoryRepo: {
    list: (...args: unknown[]) => listMock(...(args as [])),
    add: (...args: unknown[]) => addMock(...(args as [string])),
    update: (...args: unknown[]) => updateMock(...(args as [string, string]))
  }
}))

import { memorySaveTool } from '../src/main/tools/memory-save'

describe('memory_save 工具', () => {
  beforeEach(() => {
    listMock.mockClear()
    addMock.mockClear()
    updateMock.mockClear()
    listMock.mockImplementation(() => [])
  })

  it('schema：名称/权限/参数定义正确', () => {
    expect(memorySaveTool.schema.name).toBe('memory_save')
    expect(memorySaveTool.schema.permission).toBe('auto')
    expect(memorySaveTool.schema.parameters.required).toEqual(['content'])
  })

  it('保存新记忆：来源记为 agent，调用 repo.add 并返回 ok', async () => {
    addMock.mockImplementation(() => ({ id: 'm1', content: '用户偏好简洁回复', createdAt: 1, updatedAt: 1 }))
    const out = JSON.parse(
      await memorySaveTool.execute(
        { content: '用户偏好简洁回复' },
        { agent: { requestId: 'req-1', conversationId: 'conv-1', emit: () => {} } }
      )
    )
    expect(out.ok).toBe(true)
    expect(out.id).toBe('m1')
    expect(addMock).toHaveBeenCalledWith('用户偏好简洁回复', {
      source: 'agent',
      conversationId: 'conv-1'
    })
  })

  it('没有会话上下文时 conversationId 落 null', async () => {
    addMock.mockImplementation(() => ({ id: 'm2', content: 'X', createdAt: 1, updatedAt: 1 }))
    await memorySaveTool.execute({ content: 'X' })
    expect(addMock).toHaveBeenCalledWith('X', { source: 'agent', conversationId: null })
  })

  it('完全重复的内容：跳过保存返回 duplicate', async () => {
    listMock.mockImplementation(() => [{ id: 'm1', content: '已有记忆', createdAt: 1, updatedAt: 1 }])
    const out = JSON.parse(await memorySaveTool.execute({ content: '已有记忆' }))
    expect(out.ok).toBe(true)
    expect(out.duplicate).toBe(true)
    expect(addMock).not.toHaveBeenCalled()
  })

  it('规范化同义（标点/空格/「用户」前缀差异）：仍判重复，不新增不覆盖', async () => {
    listMock.mockImplementation(() => [{ id: 'm1', content: '用户偏好简洁回复', createdAt: 1, updatedAt: 1 }])
    const out = JSON.parse(await memorySaveTool.execute({ content: '偏好简洁回复。' }))
    expect(out.ok).toBe(true)
    expect(out.duplicate).toBe(true)
    expect(out.id).toBe('m1')
    expect(addMock).not.toHaveBeenCalled()
    expect(updateMock).not.toHaveBeenCalled()
  })

  it('近似改写（只差虚词）：覆盖旧条目而不是新增重复行，并回传被覆盖内容', async () => {
    listMock.mockImplementation(() => [{ id: 'm1', content: '用户偏好简洁回复', createdAt: 1, updatedAt: 1 }])
    updateMock.mockImplementation(() => ({ id: 'm1', content: '用户偏好简洁的回复', createdAt: 1, updatedAt: 2 }))
    const out = JSON.parse(await memorySaveTool.execute({ content: '用户偏好简洁的回复' }))
    expect(out.ok).toBe(true)
    expect(out.updated).toBe(true)
    expect(out.conflict).toBe(false)
    expect(out.id).toBe('m1')
    expect(out.superseded).toBe('用户偏好简洁回复')
    expect(updateMock).toHaveBeenCalledWith('m1', '用户偏好简洁的回复')
    expect(addMock).not.toHaveBeenCalled()
  })

  it('否定极性翻转（喜欢 → 不喜欢）：判冲突并覆盖旧条目', async () => {
    listMock.mockImplementation(() => [{ id: 'm1', content: '用户喜欢简洁回复', createdAt: 1, updatedAt: 1 }])
    updateMock.mockImplementation(() => ({ id: 'm1', content: '用户不喜欢简洁回复', createdAt: 1, updatedAt: 2 }))
    const out = JSON.parse(await memorySaveTool.execute({ content: '用户不喜欢简洁回复' }))
    expect(out.ok).toBe(true)
    expect(out.updated).toBe(true)
    expect(out.conflict).toBe(true)
    expect(out.superseded).toBe('用户喜欢简洁回复')
    expect(updateMock).toHaveBeenCalledWith('m1', '用户不喜欢简洁回复')
    expect(addMock).not.toHaveBeenCalled()
  })

  it('只是措辞相近的不同事实（喜欢猫 / 喜欢狗）：不覆盖旧记忆，按新条目保存', async () => {
    listMock.mockImplementation(() => [{ id: 'm1', content: '用户喜欢猫', createdAt: 1, updatedAt: 1 }])
    addMock.mockImplementation(() => ({ id: 'm2', content: '用户喜欢狗', createdAt: 2, updatedAt: 2 }))
    const out = JSON.parse(await memorySaveTool.execute({ content: '用户喜欢狗' }))
    expect(out.ok).toBe(true)
    expect(out.updated).toBeUndefined()
    expect(addMock).toHaveBeenCalledWith('用户喜欢狗', { source: 'agent', conversationId: null })
    expect(updateMock).not.toHaveBeenCalled()
  })

  it('空内容 / 纯空白 / 非字符串 → 抛错', async () => {
    await expect(memorySaveTool.execute({ content: '' })).rejects.toThrow()
    await expect(memorySaveTool.execute({ content: '   ' })).rejects.toThrow()
    await expect(memorySaveTool.execute({ content: 123 })).rejects.toThrow()
    await expect(memorySaveTool.execute({})).rejects.toThrow()
  })

  it('保存前 trim，首尾空白不落库', async () => {
    addMock.mockImplementation(() => ({ id: 'm2', content: 'X', createdAt: 1, updatedAt: 1 }))
    await memorySaveTool.execute({ content: '  X  ' })
    expect(addMock).toHaveBeenCalledWith('X', { source: 'agent', conversationId: null })
  })

  it('拒绝把工具 ID / JSON 回执当成记忆', async () => {
    await expect(memorySaveTool.execute({ content: 'e410d24a-740c-4635-8e2e-b0ff526b6153' })).rejects.toThrow()
    await expect(
      memorySaveTool.execute({
        content: '{"ok":true,"id":"e410d24a-740c-4635-8e2e-b0ff526b6153","message":"已保存"}'
      })
    ).rejects.toThrow()
    expect(addMock).not.toHaveBeenCalled()
  })

  it('拒绝寒暄/确认词（历史污染数据形态）', async () => {
    for (const content of ['用户继续', '用户你好', '你好', '继续', ' 好的， ', '收到']) {
      await expect(memorySaveTool.execute({ content })).rejects.toThrow()
    }
    expect(addMock).not.toHaveBeenCalled()
  })

  it('拒绝 memory_save 自己的工具回执文案', async () => {
    await expect(
      memorySaveTool.execute({ content: '该记忆已存在，未重复保存；id 仅用于定位/删除，不是记忆内容，不要再次保存' })
    ).rejects.toThrow()
    await expect(
      memorySaveTool.execute({ content: '已保存；id 仅用于定位/删除，不是记忆内容，不要再次保存' })
    ).rejects.toThrow()
    await expect(
      memorySaveTool.execute({ content: '已覆盖与新内容冲突的旧记忆；id 仅用于定位/删除，不是记忆内容，不要再次保存' })
    ).rejects.toThrow()
    await expect(
      memorySaveTool.execute({ content: '已更新相近的旧记忆，未新增重复条目；id 仅用于定位/删除，不是记忆内容，不要再次保存' })
    ).rejects.toThrow()
    expect(addMock).not.toHaveBeenCalled()
  })

  it('拒绝明显凭据（API key / 密码），不写入长期记忆', async () => {
    const attempts = [
      '用户的 API 密钥是 sk-1234567890abcdef，密码是 hunter2',
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      '密码: hunter2',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----'
    ]
    for (const content of attempts) {
      await expect(memorySaveTool.execute({ content })).rejects.toThrow(/敏感信息/)
    }
    expect(addMock).not.toHaveBeenCalled()
  })

  it('不误伤"不要保存密码"这类元偏好', async () => {
    addMock.mockImplementation(() => ({ id: 'm4', content: 'X', createdAt: 1, updatedAt: 1 }))
    await memorySaveTool.execute({ content: '用户要求不要在记忆中保存密码和密钥' })
    expect(addMock).toHaveBeenCalledWith('用户要求不要在记忆中保存密码和密钥', {
      source: 'agent',
      conversationId: null
    })
  })

  it('超 500 字符截断到 500', async () => {
    addMock.mockImplementation(() => ({ id: 'm3', content: 'x', createdAt: 1, updatedAt: 1 }))
    await memorySaveTool.execute({ content: 'y'.repeat(600) })
    expect(addMock).toHaveBeenCalledWith('y'.repeat(500), { source: 'agent', conversationId: null })
  })
})
