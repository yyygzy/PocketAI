// @vitest-environment node
// 2026-12-04：会话列表数百条时的窗口化与行 memo 闸门。
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const src = fs.readFileSync(
  path.resolve(__dirname, '../src/renderer/src/modules/chat/ConversationList.tsx'),
  'utf-8'
)

describe('会话列表窗口化与行 memo 闸门', () => {
  it('引入 useVirtualizer，且只在行数够多 + 容器高度可测时启用', () => {
    expect(src).toMatch(/import \{ useVirtualizer \} from '@tanstack\/react-virtual'/)
    expect(src).toMatch(/rows\.length >= 80 && viewportHeight > 0/)
  })

  it('虚拟项有稳定 key 并接动态测量', () => {
    expect(src).toMatch(/getItemKey:/)
    expect(src).toMatch(/ref=\{virtualizer\.measureElement\}/)
  })

  it('会话行经 React.memo 包装，比较器只看值型 props', () => {
    expect(src).toMatch(/const MemoConvItem = React\.memo\(ConvItem/)
    expect(src).toMatch(/a\.conv === b\.conv/)
    expect(src).toMatch(/a\.isActive === b\.isActive/)
  })
})
