// ollama handler 的本地回环识别：WHATWG URL 对 IPv6 的 hostname 带方括号 '[::1]'。
// 修复前只认 '::1'，导致已有的 http://[::1]:11434/v1 provider 去重失败、重复建 provider。
// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'

// ollama handler 的 import 链会拉入 electron app（portable.ts），mock 掉以便加载纯函数
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '/fake', getAppPath: () => '/fake' }
}))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, debug: () => {}, error: () => {} })
}))

import { isLocalOllamaUrl } from '../src/main/ipc/handlers/ollama'

describe('isLocalOllamaUrl 本地回环识别', () => {
  it('三种回环写法都认，包括 IPv6 方括号', () => {
    expect(isLocalOllamaUrl('http://127.0.0.1:11434/v1')).toBe(true)
    expect(isLocalOllamaUrl('http://localhost:11434/v1')).toBe(true)
    expect(isLocalOllamaUrl('http://[::1]:11434/v1')).toBe(true)
  })

  it('非本地 host、非 11434 端口、坏 URL 都不认', () => {
    expect(isLocalOllamaUrl('http://192.168.1.9:11434/v1')).toBe(false)
    expect(isLocalOllamaUrl('http://ollama.example.com:11434/v1')).toBe(false)
    expect(isLocalOllamaUrl('http://127.0.0.1:11435/v1')).toBe(false)
    // 端口嵌在路径里不能误命中（U-12）
    expect(isLocalOllamaUrl('http://example.com/path/11434')).toBe(false)
    expect(isLocalOllamaUrl('not a url')).toBe(false)
  })
})
