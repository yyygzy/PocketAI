// 系统 Ollama 停止入口：端口反查、严格身份校验、杀树后复测
//
// 覆盖 src/main/ollama/ollama-runtime.ts 新增的 stopSystemOllama 路径：
//  - parseListenPid：netstat/lsof 的 LISTENING、远端端口干扰、IPv6、去重、多 PID 拒绝
//  - 严格失败面：探测非 up、PID 属于本应用、进程身份不符、权限不足、杀后仍 up
//  - 成功面：确认是 ollama → taskkill → 复测 down
//
// 与 ollama-runtime.test.ts 同款 mock 策略：child_process/fs/safeFetch 全桩，不碰真实进程。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const { execFileMock, readFileSyncMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
  readFileSyncMock: vi.fn()
}))

vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => ({
    pid: 1,
    stdout: { on: () => {} },
    stderr: { on: () => {} },
    on: () => {},
    kill: () => {},
    killed: false,
    exitCode: null
  })),
  execFile: execFileMock
}))

vi.mock('../src/main/portable', () => ({
  RUNTIME_DIR: 'C:\\pocketai-test-runtime',
  DATA_DIR: 'C:\\pocketai-test-data'
}))

vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: { get: () => null, set: () => {} }
}))

vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

vi.mock('../src/main/net/safe-fetch', () => ({
  safeFetch: vi.fn(),
  safeFetchResponse: vi.fn()
}))

vi.mock('unzipper', () => ({
  default: { Open: { file: vi.fn() }, Extract: vi.fn() }
}))

vi.mock('node:fs', () => {
  const fs = {
    existsSync: () => false,
    mkdirSync: () => {},
    rmSync: () => {},
    readFileSync: readFileSyncMock,
    createReadStream: () => ({ on: () => {}, pipe: () => ({ on: () => {} }) }),
    chmodSync: () => {}
  }
  return { ...fs, default: fs }
})

import { parseListenPid, stopSystemOllama } from '../src/main/ollama/ollama-runtime'
import { safeFetch } from '../src/main/net/safe-fetch'

const safeFetchMock = vi.mocked(safeFetch)
const origPlatform = process.platform

type Probe = 'up' | 'down' | 'unknown'
type ExecReply = { stdout?: string; stderr?: string; error?: Error }

function jsonResult(status: number, rawBody: string, finalUrl: string): {
  status: number
  headers: Record<string, string>
  body: Buffer
  finalUrl: string
} {
  return { status, headers: {}, body: Buffer.from(rawBody), finalUrl }
}

/** 按队列给出 /api/version 的应答；多出来的探测直接失败，免得测试悄悄走过头 */
function setupFetch(seq: Probe[]): void {
  const queue = [...seq]
  safeFetchMock.mockImplementation(async (url: unknown) => {
    const u = String(url)
    if (!u.endsWith('/api/version')) return jsonResult(404, '', u)
    const next = queue.shift()
    if (!next) throw new Error('多余的 /api/version 探测')
    if (next === 'down') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
    if (next === 'unknown') return jsonResult(503, '', u)
    return jsonResult(200, JSON.stringify({ version: '0.3.1' }), u)
  })
}

/** child_process.execFile 是回调风格；按队列回填 stdout/stderr/error */
function setupExec(replies: ExecReply[]): void {
  const queue = [...replies]
  execFileMock.mockImplementation((...args: unknown[]) => {
    const cb = args[args.length - 1] as (err: Error | null, stdout: string, stderr: string) => void
    const reply = queue.shift() ?? {}
    cb(reply.error ?? null, reply.stdout ?? '', reply.stderr ?? '')
  })
}

function netstatLine(pid: number, port = 11434): string {
  return `TCP    0.0.0.0:${port}          0.0.0.0:0              LISTENING       ${pid}`
}

function tasklistLine(pid: number, exe = 'ollama.exe'): string {
  return `"${exe}","${pid}",N/A`
}

function usePlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
}

execFileMock.mockImplementation(() => {})

beforeEach(() => {
  safeFetchMock.mockReset()
  execFileMock.mockReset()
  readFileSyncMock.mockReset()
  readFileSyncMock.mockReturnValue(Buffer.from(''))
})

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true })
})

describe('① parseListenPid：只认本地监听端口，多个 PID 一律拒绝', () => {
  it('Windows：LISTENING / IPv6 / 重复 PID 收敛成一个；ESTABLISHED 与远端 11434 干扰被排除', () => {
    const out = [
      'Proto  Local Address          Foreign Address        State           PID',
      netstatLine(4242),
      'TCP    [::]:11434             [::]:0                 LISTENING       4242',
      'TCP    127.0.0.1:11434        127.0.0.1:5555         ESTABLISHED     9999',
      netstatLine(8888, 11435),
      'TCP    127.0.0.1:5555         127.0.0.1:11434        ESTABLISHED     7777'
    ].join('\n')
    expect(parseListenPid(out, 'win32')).toBe(4242)
  })

  it('Windows：两个不同 PID 同时监听 11434 ⇒ null（不猜）', () => {
    const out = [netstatLine(4242), 'TCP    [::]:11434    [::]:0    LISTENING    5252'].join('\n')
    expect(parseListenPid(out, 'win32')).toBeNull()
  })

  it('POSIX：lsof 多行 PID 去重后唯一才返回；不同 PID 或非数字行一律拒绝', () => {
    expect(parseListenPid('4242\n4242\nlsof: warning: blah\n', 'linux')).toBe(4242)
    expect(parseListenPid('4242\n5252\n', 'darwin')).toBeNull()
    expect(parseListenPid('', 'linux')).toBeNull()
  })
})

describe('② stopSystemOllama：严格校验链，任一环不符都不杀', () => {
  it('探测已经不是 up：直接失败，连端口查询都不发', async () => {
    usePlatform('win32')
    setupFetch(['down'])
    setupExec([])

    const r = await stopSystemOllama()

    expect(r).toEqual({ ok: false, error: 'Ollama 当前未运行，无需停止' })
    expect(execFileMock).not.toHaveBeenCalled()
  })

  it('监听 PID 是本应用：按便携版口径拒绝，不查身份也不杀', async () => {
    usePlatform('win32')
    setupFetch(['up'])
    setupExec([{ stdout: netstatLine(process.pid) }])

    const r = await stopSystemOllama()

    expect(r.ok).toBe(false)
    expect(r.error).toContain('便携版')
    expect(execFileMock.mock.calls.map((c: unknown[]) => c[0])).toEqual(['netstat'])
  })

  it('进程身份不符：tasklist 查到 notepad，绝不 taskkill', async () => {
    usePlatform('win32')
    setupFetch(['up'])
    setupExec([
      { stdout: netstatLine(4242) },
      { stdout: tasklistLine(4242, 'notepad.exe') }
    ])

    const r = await stopSystemOllama()

    expect(r.ok).toBe(false)
    expect(r.error).toContain('无法确认是 Ollama')
    expect(execFileMock.mock.calls.map((c: unknown[]) => c[0])).toEqual(['netstat', 'tasklist'])
  })

  it('权限不足：如实给出提权/托盘手动停止的提示，不谎报成功', async () => {
    usePlatform('win32')
    setupFetch(['up'])
    setupExec([
      { stdout: netstatLine(4242) },
      { stdout: tasklistLine(4242) },
      { error: Object.assign(new Error('拒绝访问'), { code: 'EPERM' }) }
    ])

    const r = await stopSystemOllama()

    expect(r.ok).toBe(false)
    expect(r.error).toContain('没有权限')
    expect(r.error).toContain('系统托盘')
    expect(execFileMock.mock.calls.map((c: unknown[]) => c[0])).toEqual(['netstat', 'tasklist', 'taskkill'])
  })

  it('确认身份后杀树并复测 down：成功', async () => {
    usePlatform('win32')
    setupFetch(['up', 'down'])
    setupExec([
      { stdout: netstatLine(4242) },
      { stdout: tasklistLine(4242) },
      { stdout: '' }
    ])

    const r = await stopSystemOllama()

    expect(r).toEqual({ ok: true })
    expect(execFileMock.mock.calls.map((c: unknown[]) => c[0])).toEqual(['netstat', 'tasklist', 'taskkill'])
    expect(safeFetchMock).toHaveBeenCalledTimes(2)
  })

  it('杀树后 API 仍应答：返回失败，不把 unknown 当成功', async () => {
    usePlatform('win32')
    setupFetch(['up', 'up', 'up', 'up', 'up'])
    setupExec([
      { stdout: netstatLine(4242) },
      { stdout: tasklistLine(4242) },
      { stdout: '' }
    ])

    const r = await stopSystemOllama()

    expect(r.ok).toBe(false)
    expect(r.error).toContain('仍在运行')
    expect(safeFetchMock).toHaveBeenCalledTimes(5)
  })
})
