// V4-Iter-546 模块加固回归：
// ① stale-cache-sweep：遗留暂存项只收真目录（文件/符号链接不再被反复改名成 xx.sweep-stale.sweep-stale）；
// ② stale-cache-sweep：isUnder 在 Windows 上大小写不敏感（活根大写路径不再被误判成遗留缓存）；
// ③ title-prompt：20/40/500 字截断不切开代理对；
// ④ title-gen：等待模型期间用户手改标题/删会话，升级结果不许覆盖。
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const BS = String.fromCharCode(92)
  const sep = base.indexOf(BS) >= 0 ? BS : '/'
  const root = base + sep + 'pocketai-546-test'
  process.env.POCKETAI_APP_ROOT = root
  const data = root + sep + 'data'
  return { root, data, userdata: data + sep + 'userdata' }
})

const T = vi.hoisted(() => ({
  calls: 0,
  renamed: [] as Array<{ id: string; title: string }>,
  broadcasts: [] as Array<{ channel: string; payload: unknown }>,
  titleDefault: true,
  currentTitle: '新对话',
  exists: true,
  duringStream: null as null | (() => void),
  response: '{"title":"模型标题"}'
}))

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => P.root,
    getPath: (name: string) => (name === 'userData' ? P.userdata : P.root)
  }
}))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../src/main/db/repositories/conversation.repo', () => ({
  conversationRepo: {
    get: () => (T.exists ? { titleDefault: T.titleDefault, title: T.currentTitle } : null),
    setTitleDefault: () => {},
    rename: (id: string, title: string) => {
      T.renamed.push({ id, title })
      T.currentTitle = title
    }
  }
}))
vi.mock('../src/main/providers/manager', () => ({
  providerManager: {
    getAdapter: () => ({
      streamChat: async () => {
        T.calls += 1
        T.duringStream?.()
        return { content: T.response }
      }
    })
  }
}))
vi.mock('../src/main/ipc/broadcast', () => ({
  broadcast: (channel: string, payload: unknown) => {
    T.broadcasts.push({ channel, payload })
  }
}))
vi.mock('../src/main/conversation/title-config', () => ({
  isSmartTitleEnabled: () => true
}))
vi.mock('../src/main/providers/local-slot', () => ({
  runInSlotKind: (_kind: string, fn: () => Promise<unknown>) => fn()
}))

import {
  findStagingLeftovers,
  pickStaleTargets,
  sweepStaleProfileCaches
} from '../src/main/steward/stale-cache-sweep'
import {
  PLACEHOLDER_TITLE,
  buildTitlePrompt,
  fallbackTitle,
  sanitizeTitle
} from '../src/main/conversation/title-prompt'
import { runFirstMessageTitle } from '../src/main/conversation/title-gen'

const DAY = 24 * 60 * 60 * 1000
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

const scratch = (name: string): string => path.join(P.data, name.split('/').join(path.sep))

function makeDirWithFile(dir: string, file = 'Cache_Data/data_0', size = 128): void {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
  fs.writeFileSync(path.join(dir, file), Buffer.alloc(size, 5))
}

function backdate(dir: string, daysAgo: number): void {
  const t = (Date.now() - daysAgo * DAY) / 1000
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) backdate(p, daysAgo)
    fs.utimesSync(p, t, t)
  }
  fs.utimesSync(dir, t, t)
}

beforeAll(() => {
  fs.rmSync(P.data, { recursive: true, force: true })
  // 活根必须有 Cache 标记，否则 pickStaleTargets 第一道闸直接全部跳过
  makeDirWithFile(path.join(P.userdata, 'Cache'))
})

afterAll(() => {
  fs.rmSync(P.root, { recursive: true, force: true })
})

beforeEach(() => {
  T.calls = 0
  T.renamed = []
  T.broadcasts = []
  T.titleDefault = true
  T.currentTitle = '新对话'
  T.exists = true
  T.duringStream = null
  T.response = '{"title":"模型标题"}'
})

describe('stale-cache-sweep — 暂存项只收真目录', () => {
  it('findStagingLeftovers 忽略普通文件与符号链接（只认目录）', async () => {
    fs.rmSync(scratch('session'), { recursive: true, force: true })
    const base = scratch('session')
    fs.mkdirSync(base, { recursive: true })
    const stagedDir = path.join(base, 'Cache.sweep-stale')
    makeDirWithFile(stagedDir, 'Cache_Data/data_0', 64)
    const stagedFile = path.join(base, 'Code Cache.sweep-stale')
    fs.writeFileSync(stagedFile, 'not a dir')
    let linkMade = false
    const stagedLink = path.join(base, 'Link.sweep-stale')
    try {
      fs.symlinkSync(stagedDir, stagedLink, 'dir')
      linkMade = true
    } catch {
      /* 非开发者模式可能没权限建符号链接 */
    }

    const leftovers = await findStagingLeftovers()
    expect(leftovers).toContain(stagedDir)
    expect(leftovers).not.toContain(stagedFile)
    if (linkMade) expect(leftovers).not.toContain(stagedLink)
  })

  it('错名文件不会被反复改名成 xx.sweep-stale.sweep-stale', async () => {
    fs.rmSync(scratch('session'), { recursive: true, force: true })
    const base = scratch('session')
    fs.mkdirSync(base, { recursive: true })
    const stagedFile = path.join(base, 'Cache.sweep-stale')
    fs.writeFileSync(stagedFile, 'stray')

    await sweepStaleProfileCaches()

    expect(fs.existsSync(stagedFile)).toBe(true)
    expect(fs.readFileSync(stagedFile, 'utf8')).toBe('stray')
    expect(fs.existsSync(`${stagedFile}.sweep-stale`)).toBe(false)
  })
})

describe('stale-cache-sweep — Windows 活根判断大小写不敏感', () => {
  it('活根大写写法的候选路径仍被判在活根之下，闲置再久也不删', async () => {
    if (process.platform !== 'win32') return
    fs.rmSync(scratch('elsewhere'), { recursive: true, force: true })
    const liveCodeCache = path.join(P.userdata, 'Code Cache')
    makeDirWithFile(liveCodeCache, 'js/index', 512)
    backdate(liveCodeCache, 8)
    const upperCandidate = path.join(P.userdata.toUpperCase(), 'Code Cache')
    expect(upperCandidate).not.toBe(liveCodeCache)

    const picked = await pickStaleTargets([upperCandidate], Date.now(), P.userdata)
    expect(picked).toEqual([])
    expect(fs.existsSync(liveCodeCache)).toBe(true)
    // 反向对照：真正在活根之外的旧缓存照常入选
    const legacy = scratch('session/Cache')
    fs.rmSync(legacy, { recursive: true, force: true })
    makeDirWithFile(legacy, 'Cache_Data/data_0', 256)
    backdate(legacy, 8)
    expect(await pickStaleTargets([legacy], Date.now(), P.userdata)).toEqual([legacy])
  })
})

describe('title-prompt — 截断不切开代理对', () => {
  it('fallbackTitle 20 字边界：emoji 落半对时退一位，完整 emoji 保留', () => {
    const cutHalf = fallbackTitle(`${'a'.repeat(19)}😀tail`)
    expect(cutHalf).toBe('a'.repeat(19))
    expect(LONE_SURROGATE.test(cutHalf)).toBe(false)
    const kept = fallbackTitle(`${'a'.repeat(18)}😀tail`)
    expect(kept).toBe(`${'a'.repeat(18)}😀`)
    expect(LONE_SURROGATE.test(kept)).toBe(false)
    expect(fallbackTitle('')).toBe(PLACEHOLDER_TITLE)
  })

  it('sanitizeTitle 40 字边界：不产生孤立代理项', () => {
    const cutHalf = sanitizeTitle(`${'字'.repeat(39)}😀tail`, 'fb')
    expect(cutHalf).toBe('字'.repeat(39))
    expect(LONE_SURROGATE.test(cutHalf)).toBe(false)
    const kept = sanitizeTitle(`${'字'.repeat(38)}😀tail`, 'fb')
    expect(kept).toBe(`${'字'.repeat(38)}😀`)
    expect(LONE_SURROGATE.test(kept)).toBe(false)
  })

  it('buildTitlePrompt 500 字输入边界：不把 emoji 切半送进 prompt', () => {
    const p = buildTitlePrompt(`${'a'.repeat(499)}😀tail`)
    expect(LONE_SURROGATE.test(p)).toBe(false)
    expect(p.endsWith('a'.repeat(499))).toBe(true)
  })
})

describe('title-gen — 模型升级不得覆盖用户等待期内的手改/删除', () => {
  const USER_CONTENT = '帮我翻译这份英文合同里的关键条款和风险提示'
  const FALLBACK = USER_CONTENT.slice(0, 20)

  async function runAndWait(): Promise<void> {
    runFirstMessageTitle({
      conversationId: 'c1',
      userContent: USER_CONTENT,
      providerId: 'p1',
      model: 'm1'
    })
    await vi.waitFor(() => expect(T.calls).toBe(1))
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  it('等待期间用户手动改名 ⇒ 保留手改标题、不广播', async () => {
    T.duringStream = () => {
      T.currentTitle = '用户手改的标题'
    }
    await runAndWait()
    expect(T.renamed).toEqual([{ id: 'c1', title: FALLBACK }])
    expect(T.broadcasts).toHaveLength(0)
  })

  it('等待期间会话被删 ⇒ 不复活改名、不广播', async () => {
    T.duringStream = () => {
      T.exists = false
    }
    await runAndWait()
    expect(T.renamed).toEqual([{ id: 'c1', title: FALLBACK }])
    expect(T.broadcasts).toHaveLength(0)
  })

  it('正向对照：标题仍是本次截断标题 ⇒ 正常升级并广播', async () => {
    T.response = '{"title":"合同条款翻译"}'
    await runAndWait()
    expect(T.renamed).toEqual([
      { id: 'c1', title: FALLBACK },
      { id: 'c1', title: '合同条款翻译' }
    ])
    expect(T.broadcasts).toHaveLength(1)
  })
})
