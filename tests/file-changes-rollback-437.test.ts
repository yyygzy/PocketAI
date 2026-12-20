// @vitest-environment node
// §437「文件变更集级回滚」：把 fs.write / fs.apply_patch 的快照聚合成一次回滚。
// 承重命题是**顺序**——同一路径被连写多次时，只有"最后写入的先退"才能逐级通过
// 『写入后没被改过』这道守卫；正序遍历第一笔就会撞 SNAPSHOT_DIVERGED 整批卡死。
// 反向对照：一笔分叉不许连累其余笔；已消费的快照不许二次还原；三道守卫逐笔照旧生效。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const tmp = vi.hoisted(() => {
  const sep = process.cwd().includes('\\') ? '\\' : '/'
  const appRoot = process.cwd() + sep + 'data' + sep + 'tmp-437' + sep + 'app'
  const workspace = process.cwd() + sep + 'data' + sep + 'tmp-437' + sep + 'ws'
  process.env.POCKETAI_APP_ROOT = appRoot
  return { appRoot, workspace }
})
fs.mkdirSync(tmp.appRoot, { recursive: true })
fs.mkdirSync(tmp.workspace, { recursive: true })

vi.mock('electron', () => ({
  ipcMain: { handle: () => true },
  BrowserWindow: class { static getAllWindows() { return [] } static fromWebContents() { return undefined } },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd(), quit: () => {} }
}))

vi.mock('../src/main/db/database', () => ({
  dbService: {
    getHandle: () => { throw new Error('本用例不碰库') },
    isOpen: () => true, open: () => {}, close: () => {},
    runMigrations: () => {}, getEncryptionMode: () => 'none'
  }
}))

const ws = { dir: '' }
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: (key: string) => (key === 'agent.workspace_dir' && ws.dir ? ws.dir : undefined),
    set: (key: string, value: string) => { if (key === 'agent.workspace_dir') ws.dir = value },
    delete: (key: string) => { if (key === 'agent.workspace_dir') ws.dir = '' }
  }
}))

import {
  defaultSnapshotRoot,
  readSnapshot,
  listRestorableSnapshots,
  type FileSnapshot
} from '../src/main/agent/file-snapshots'
import { restoreFileWrites, setWorkspaceDir } from '../src/main/tools/fs-tools'

// 固定合法 UUID 当 id，直接写快照文件——createdAt 由本用例指定，避免同一毫秒 capture 出来顺序不定
const IDS = {
  older: '11111111-1111-4111-8111-111111111111',
  newer: '22222222-2222-4222-8222-222222222222',
  other: '33333333-3333-4333-8333-333333333333',
  consumed: '44444444-4444-4444-8444-444444444444',
  corrupt: '55555555-5555-4555-8555-555555555555'
} as const

function putSnap(snap: FileSnapshot): void {
  fs.writeFileSync(path.join(defaultSnapshotRoot(), `${snap.id}.json`), JSON.stringify(snap), 'utf-8')
}

function snap(
  id: string,
  relPath: string,
  prevContent: string,
  wroteContent: string,
  createdAt: number,
  consumedAt: number | null = null,
  prevExists = true
): FileSnapshot {
  return { id, relPath, prevExists, prevContent, wroteContent, createdAt, consumedAt }
}

function read(pathInWs: string): string {
  return fs.readFileSync(path.join(tmp.workspace, pathInWs), 'utf-8')
}

beforeEach(() => {
  ws.dir = tmp.workspace
  setWorkspaceDir(tmp.workspace)
  fs.mkdirSync(defaultSnapshotRoot(), { recursive: true })
})

afterEach(() => {
  for (const f of fs.readdirSync(tmp.workspace)) fs.rmSync(path.join(tmp.workspace, f), { recursive: true, force: true })
  const root = defaultSnapshotRoot()
  if (fs.existsSync(root)) for (const f of fs.readdirSync(root)) fs.rmSync(path.join(root, f), { force: true })
})

describe('① 批量还原的倒序（承重命题）', () => {
  it('同一路径连写两次：先退最后那笔、再退前一笔，两步都过守卫，文件回到最初', () => {
    // 时间上 older 先写、newer 后写；当前磁盘是 newer 的 wroteContent
    putSnap(snap(IDS.older, 'a.txt', '', 'v1', 1000))
    putSnap(snap(IDS.newer, 'a.txt', 'v1', 'v2-final', 2000))
    fs.writeFileSync(path.join(tmp.workspace, 'a.txt'), 'v2-final', 'utf-8')

    // 故意按正序传 id，检验函数内部按 createdAt 倒序而非依赖调用方顺序
    const res = restoreFileWrites([IDS.older, IDS.newer])
    expect(res.failed).toHaveLength(0)
    expect(res.restored).toHaveLength(2)
    expect(res.restored.map((r) => r.id)).toEqual([IDS.newer, IDS.older])
    expect(read('a.txt')).toBe('')
  })

  it('若按正序退第一笔就会 DIVERGED——这条反向对照钉住"为什么必须倒序"', () => {
    putSnap(snap(IDS.older, 'a.txt', '', 'v1', 1000))
    putSnap(snap(IDS.newer, 'a.txt', 'v1', 'v2-final', 2000))
    fs.writeFileSync(path.join(tmp.workspace, 'a.txt'), 'v2-final', 'utf-8')

    // 只退旧的那笔：它的 wroteContent='v1' 与当前 'v2-final' 不符，守卫必须拒绝
    const single = restoreFileWrites([IDS.older])
    expect(single.restored).toHaveLength(0)
    expect(single.failed).toHaveLength(1)
    expect(single.failed[0]!.error).toContain('SNAPSHOT_DIVERGED')
    expect(read('a.txt')).toBe('v2-final')
  })
})

describe('② 单笔失败不中断整批', () => {
  it('一笔被人改过（分叉）+ 一笔干净：干净那笔照样退回去，分叉那笔单独报原因', () => {
    putSnap(snap(IDS.other, 'clean.txt', 'old-clean', 'new-clean', 2000))
    putSnap(snap(IDS.older, 'dirty.txt', 'old-dirty', 'new-dirty', 1000))
    fs.writeFileSync(path.join(tmp.workspace, 'clean.txt'), 'new-clean', 'utf-8')
    fs.writeFileSync(path.join(tmp.workspace, 'dirty.txt'), '别人改过的内容', 'utf-8')

    const res = restoreFileWrites([IDS.older, IDS.other])
    expect(res.restored.map((r) => r.result.path)).toEqual(['clean.txt'])
    expect(res.failed).toHaveLength(1)
    expect(res.failed[0]!.error).toContain('SNAPSHOT_DIVERGED')
    expect(read('clean.txt')).toBe('old-clean')
    expect(read('dirty.txt')).toBe('别人改过的内容')
  })

  it('已消费的快照判 SNAPSHOT_CONSUMED，不会被第二批次重复还原', () => {
    putSnap(snap(IDS.consumed, 'used.txt', 'orig', 'wrote', 1000, 12345))
    fs.writeFileSync(path.join(tmp.workspace, 'used.txt'), 'wrote', 'utf-8')

    const res = restoreFileWrites([IDS.consumed])
    expect(res.restored).toHaveLength(0)
    expect(res.failed[0]!.error).toContain('SNAPSHOT_CONSUMED')
    expect(read('used.txt')).toBe('wrote')
  })

  it('同一 id 重复传入只还原一次（去重），第二次不再报已消费', () => {
    putSnap(snap(IDS.other, 'x.txt', 'orig', 'wrote', 1000))
    fs.writeFileSync(path.join(tmp.workspace, 'x.txt'), 'wrote', 'utf-8')

    const res = restoreFileWrites([IDS.other, IDS.other, IDS.other])
    expect(res.restored).toHaveLength(1)
    expect(res.failed).toHaveLength(0)
    expect(read('x.txt')).toBe('orig')
    expect(readSnapshot(defaultSnapshotRoot(), IDS.other)!.consumedAt).not.toBeNull()
  })
})

describe('④ 未消费清单（面板用）', () => {
  it('只回未消费的快照，按创建时间倒序，且只含元数据不含内容', () => {
    putSnap(snap(IDS.older, 'a.txt', 'old-a', 'new-a', 1000))
    putSnap(snap(IDS.newer, 'b.txt', 'old-b', 'new-b', 2000))
    putSnap(snap(IDS.consumed, 'c.txt', 'old-c', 'new-c', 3000, 9999))

    const list = listRestorableSnapshots()
    expect(list.map((s) => s.id)).toEqual([IDS.newer, IDS.older])
    expect(list.every((s) => s.consumedAt === null)).toBe(true)
    // 元数据齐全（面板据此显示路径 + 时间 + 新建/修改）
    expect(list[0]).toMatchObject({ relPath: 'b.txt', prevExists: true, createdAt: 2000 })
    // 内容虽然读得到，但不作为"面板该展示什么"的一部分——这里只钉顺序与过滤
  })

  it('损坏的快照不进清单，但不妨碍其余快照列出来', () => {
    putSnap(snap(IDS.older, 'ok.txt', 'old', 'new', 1000))
    fs.writeFileSync(path.join(defaultSnapshotRoot(), `${IDS.corrupt}.json`), '{不是合法 JSON', 'utf-8')

    const list = listRestorableSnapshots()
    expect(list.map((s) => s.id)).toEqual([IDS.older])
  })
})

describe('③ 新建文件还原 = 删除', () => {
  it('prevExists=false 的快照还原后文件消失，restored 项带 removed=true', () => {
    putSnap(snap(IDS.other, 'created.txt', '', 'brand-new', 1000, null, false))
    fs.writeFileSync(path.join(tmp.workspace, 'created.txt'), 'brand-new', 'utf-8')

    const res = restoreFileWrites([IDS.other])
    expect(res.restored).toHaveLength(1)
    expect(res.restored[0]!.result.removed).toBe(true)
    expect(fs.existsSync(path.join(tmp.workspace, 'created.txt'))).toBe(false)
  })
})
