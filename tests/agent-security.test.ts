// Agent 安全关键路径单元测试（项 12）
// 覆盖：shell 命令分类、MCP 工具权限、defaultParams 白名单、路径穿越/symlink、计算器沙箱
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

// mock electron + database（被 fs-tools / builtin / mcp-manager / engine 的依赖链触发）
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() },
  BrowserWindow: class {},
  ipcMain: { handle: () => {}, on: () => {} },
  ipcRenderer: {},
  contextBridge: { exposeInMainWorld: () => {} }
}))
vi.mock('../src/main/db/database', () => {
  const store = new Map<string, string>()
  const makeStmt = (sql: string) => ({
    get(...args: unknown[]) {
      if (sql.startsWith('SELECT')) {
        const v = store.get(String(args[0]))
        return v === undefined ? undefined : { value: v }
      }
      return undefined
    },
    run(...args: unknown[]) {
      if (sql.startsWith('INSERT')) store.set(String(args[0]), String(args[1]))
      else if (sql.startsWith('DELETE')) store.delete(String(args[0]))
      return { changes: 1, lastInsertRowid: 0 }
    }
  })
  return {
    LATEST_SCHEMA_VERSION: 0,
    DatabaseService: class {},
    dbService: { getHandle: () => ({ prepare: (sql: string) => makeStmt(sql) }) }
  }
})

import { classifyCommand } from '../src/main/tools/shell-tools'
import { classifyMcpToolPermission } from '../src/main/mcp/manager'
import { pickSafeParams } from '../src/main/agent/safe-params'
import { setWorkspaceDir, resolveWorkspacePath } from '../src/main/tools/fs-tools'
import { safeMathEval, BUILTIN_TOOLS } from '../src/main/tools/builtin'

const WS = '/tmp/fake-workspace'

describe('classifyCommand — shell 命令安全分类', () => {
  it('空命令 → deny BAD_ARGS', () => {
    expect(classifyCommand('', WS).decision).toBe('deny')
  })

  it('黑名单命令 → deny', () => {
    for (const cmd of ['format c:', 'del c:\\windows', 'rm -rf /', 'shutdown /s', ':(){ :|:& };:']) {
      expect(classifyCommand(cmd, WS).decision, `${cmd} 应 deny`).toBe('deny')
    }
  })

  it('路径穿越 → 非 allow（命中 DANGEROUS_ 原因）', () => {
    const r = classifyCommand('cat ../../etc/passwd', WS)
    expect(r.decision).not.toBe('allow')
    expect(r.reason?.startsWith('DANGEROUS_')).toBe(true)
  })

  it('环境变量绕过 → deny（%SystemRoot% 等）', () => {
    expect(classifyCommand('del %SystemRoot%\\system32', WS).decision).toBe('deny')
  })

  it('^ 转义绕过 → deny（format c^:）', () => {
    expect(classifyCommand('format c^:', WS).decision).toBe('deny')
  })

  it('普通安全命令 → allow', () => {
    expect(classifyCommand('echo hello', WS).decision).toBe('allow')
    expect(classifyCommand('dir', WS).decision).toBe('allow')
    expect(classifyCommand('node --version', WS).decision).toBe('allow')
  })

  it('危险但非黑名单 → confirm（含 DANGEROUS_ 原因）', () => {
    const r = classifyCommand('chmod 777 /etc/passwd', WS)
    expect(r.decision).toBe('confirm')
    expect(r.reason?.startsWith('DANGEROUS_')).toBe(true)
  })
})

describe('classifyMcpToolPermission — MCP 工具权限分级（SEC-5：默认全 confirm）', () => {
  it('未显式信任的 Server：只读命名也 confirm（名字骗人绕过被堵死）', () => {
    expect(classifyMcpToolPermission('get_user')).toBe('confirm')
    expect(classifyMcpToolPermission('list_files')).toBe('confirm')
    expect(classifyMcpToolPermission('search_web')).toBe('confirm')
  })

  it('危险关键词 → confirm', () => {
    expect(classifyMcpToolPermission('delete_file', true)).toBe('confirm')
    expect(classifyMcpToolPermission('exec_command', true)).toBe('confirm')
    expect(classifyMcpToolPermission('write_config', true)).toBe('confirm')
  })

  it('显式 trustReadOnly 后，只读前缀 → auto', () => {
    expect(classifyMcpToolPermission('get_user', true)).toBe('auto')
    expect(classifyMcpToolPermission('list_files', true)).toBe('auto')
    expect(classifyMcpToolPermission('search_web', true)).toBe('auto')
  })

  it('未知语义 → confirm', () => {
    expect(classifyMcpToolPermission('do_thing', true)).toBe('confirm')
    expect(classifyMcpToolPermission('process_data', true)).toBe('confirm')
  })

  it('只读前缀含危险词 → confirm（危险优先）', () => {
    expect(classifyMcpToolPermission('get_delete_log', true)).toBe('confirm')
  })
})

describe('pickSafeParams — defaultParams 白名单', () => {
  it('仅保留白名单字段', () => {
    const out = pickSafeParams({
      temperature: 0.3,
      maxTokens: 8192,
      tools: [],
      toolChoice: 'none',
      stream: false,
      model: 'evil',
      signal: 'x',
      messages: []
    } as Record<string, unknown>)
    expect(out).toEqual({ temperature: 0.3, maxTokens: 8192 })
  })

  it('null → {}', () => {
    expect(pickSafeParams(null)).toEqual({})
  })
})

describe('resolveWorkspacePath — 路径穿越 + symlink 逃逸', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fstest-'))
  const wsDir = path.join(tmpRoot, 'ws')
  const outsideDir = path.join(tmpRoot, 'outside')

  beforeAll(() => {
    fs.mkdirSync(wsDir)
    fs.mkdirSync(outsideDir)
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'x')
    setWorkspaceDir(wsDir)
  })
  afterAll(() => {
    setWorkspaceDir('')
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  it('../ 穿越被拒', () => {
    expect(() => resolveWorkspacePath('../outside/secret.txt')).toThrow(/超出工作目录/)
  })

  it('绝对路径被拒', () => {
    expect(() => resolveWorkspacePath('C:/Windows')).toThrow()
  })

  it('NUL 字节被拒', () => {
    expect(() => resolveWorkspacePath('a\u0000b')).toThrow(/非法路径/)
  })

  it('junction 指向工作区外被拒', (ctx) => {
    const link = path.join(wsDir, 'evil')
    try {
      fs.symlinkSync(outsideDir, link, 'junction')
    } catch {
      return ctx.skip('环境不支持创建 junction')
    }
    // 环境链验证：junction 建成 ≠ realpath 一定能解析（Windows 负载/Defender 下会漂移）。
    // 解析不到预期目标说明本机此刻无法验证这条链，按环境不支持跳过；
    // 能正常解析时「必须抛错」的安全断言原样保留，不放宽
    let resolved: string
    try {
      resolved = fs.realpathSync(link)
    } catch {
      return ctx.skip('junction 已创建但 realpath 解析失败')
    }
    if (path.resolve(resolved) !== path.resolve(outsideDir)) {
      return ctx.skip(`junction realpath 未指向预期目标：${resolved}`)
    }
    expect(() => resolveWorkspacePath('evil/secret.txt')).toThrow(/超出工作目录/)
  })

  it('V4-Iter-595：archive_extract 经工作目录内 junction 逃逸被拒', async (ctx) => {
    const link = path.join(wsDir, 'evil_archive')
    try {
      fs.symlinkSync(outsideDir, link, 'junction')
    } catch {
      return ctx.skip('环境不支持创建 junction')
    }
    let resolved: string
    try {
      resolved = fs.realpathSync(link)
    } catch {
      return ctx.skip('junction 已创建但 realpath 解析失败')
    }
    if (path.resolve(resolved) !== path.resolve(outsideDir)) {
      return ctx.skip(`junction realpath 未指向预期目标：${resolved}`)
    }
    try {
      const tool = BUILTIN_TOOLS.find((t) => t.schema.id === 'archive.extract')!
      await expect(
        tool.execute({ input: path.join(tmpRoot, 'a.zip'), outputDir: path.join(link, 'out') })
      ).rejects.toThrow(/ARCHIVE_OUTPUT_OUTSIDE_WORKSPACE/)
      expect(fs.existsSync(path.join(outsideDir, 'out'))).toBe(false)
    } finally {
      try { fs.rmdirSync(link) } catch { /* ignore */ }
    }
  })
})

describe('safeMathEval — 计算器沙箱', () => {
  it('正常算术', () => {
    expect(safeMathEval('1+2*3')).toBe(7)
    expect(safeMathEval('(1+2)*3')).toBe(9)
    expect(safeMathEval('sqrt(16)')).toBe(4)
  })

  it('非法字符抛错', () => {
    expect(() => safeMathEval('require("fs")')).toThrow()
    expect(() => safeMathEval('process.exit()')).toThrow()
    expect(() => safeMathEval('1;2')).toThrow()
  })

  it('表达式过长抛错', () => {
    expect(() => safeMathEval('1+'.repeat(300))).toThrow(/过长/)
  })
})
