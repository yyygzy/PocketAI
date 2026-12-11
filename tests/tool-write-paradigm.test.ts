// @vitest-environment node
// 写入范式契约：精确修改（fs_apply_patch）是改已有文件的默认路径，fs_write 只负责新建/整文件重写。
//
// 为什么单独钉：两个工具的参数形状完全不同（fs_write={path,content}、fs_apply_patch={patches}），
// 模型只能靠描述与提示词选路。2026-12-11 之前默认提示词里只出现 fs_write，等于把"整文件重写"
// 写成了唯一范式——长文件既费 token 又容易改坏无关行。这里锁住三处文案，防止后续改动把
// fs_apply_patch 又悄悄挤出提示词。
import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
}))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: (k: string) => (k === 'agent.workspace_dir' ? 'C:\\tmp\\pocketai-write-paradigm' : null),
    set: () => {},
    delete: () => {}
  }
}))

import { getFsTools } from '../src/main/tools/fs-tools'
import { getPatchTools } from '../src/main/tools/patch-tools'
import { DEFAULT_AGENT_PROMPT } from '../src/main/agent/default-agent-prompt'

const descOf = (name: string): string => {
  const t = [...getFsTools(), ...getPatchTools()].find((x) => x.schema.name === name)
  if (!t) throw new Error(`${name} 未注册`)
  return t.schema.description ?? ''
}

describe('写入范式：描述层', () => {
  it('fs_write 说明自己只用于新建/整文件重写，并把局部修改指向 fs_apply_patch', () => {
    const d = descOf('fs_write')
    expect(d).toContain('新建')
    expect(d).toContain('整文件重写')
    expect(d).toContain('fs_apply_patch')
  })

  it('fs_apply_patch 说明自己是改已有文件的首选方式', () => {
    const d = descOf('fs_apply_patch')
    expect(d).toContain('已有文本')
    expect(d).toContain('首选')
    // 精确匹配的硬约束不能丢：找不到/多处出现都必须报错
    expect(d).toContain('恰好出现一次')
  })
})

describe('写入范式：默认提示词', () => {
  it('工具选择规则按写入场景分流，不再写成「写文件 → 只调用 fs_write」', () => {
    expect(DEFAULT_AGENT_PROMPT).not.toContain('写文件 → 只调用 fs_write')
    expect(DEFAULT_AGENT_PROMPT).toContain('新建或整文件重写 → fs_write')
    expect(DEFAULT_AGENT_PROMPT).toContain('改已有文件局部 → fs_apply_patch')
  })

  it('工具使用场景段把 fs_apply_patch 列进文件工具，模型才有机会看见它', () => {
    expect(DEFAULT_AGENT_PROMPT).toContain('fs_list / fs_read / fs_write / fs_apply_patch')
  })
})
