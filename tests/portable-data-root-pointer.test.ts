// @vitest-environment node
// U-13：安装版「设置页手动选择共享数据目录」的指针文件。
// 优先级：POCKETAI_DATA_DIR > pocketai.json 标记 > UI 指针 > POCKETAI_APP_ROOT > 开发态 > 便携 > appData 回退。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const roots = vi.hoisted(() => ({ appData: '', exeDir: '', appPath: '', home: '' }))

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getPath: (name: string) => {
      if (name === 'appData') return roots.appData
      if (name === 'home') return roots.home
      if (name === 'exe') return path.join(roots.exeDir, 'Moxia.exe')
      return roots.appData
    },
    getAppPath: () => roots.appPath,
    getVersion: () => '1.3.0'
  }
}))

const savedEnv = {
  appRoot: process.env.POCKETAI_APP_ROOT,
  portable: process.env.PORTABLE_EXECUTABLE_DIR,
  appimage: process.env.APPIMAGE,
  dataDir: process.env.POCKETAI_DATA_DIR
}
let tmp: string
/** 指针文件固定落 appData/Moxia/data-root.json */
function pointerFile(): string {
  return path.join(roots.appData, 'Moxia', 'data-root.json')
}
function writePointer(dir: string): void {
  fs.mkdirSync(path.dirname(pointerFile()), { recursive: true })
  fs.writeFileSync(pointerFile(), JSON.stringify({ version: 1, dataDir: dir }), 'utf8')
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moxia-ui-root-'))
  roots.appData = path.join(tmp, 'appdata')
  roots.home = path.join(tmp, 'home')
  roots.exeDir = path.join(tmp, 'drive', 'apps', 'Moxia')
  roots.appPath = path.join(tmp, 'app')
  fs.mkdirSync(roots.exeDir, { recursive: true })
  fs.mkdirSync(roots.appPath, { recursive: true })
  fs.mkdirSync(roots.home, { recursive: true })
  delete process.env.POCKETAI_APP_ROOT
  delete process.env.PORTABLE_EXECUTABLE_DIR
  delete process.env.APPIMAGE
  delete process.env.POCKETAI_DATA_DIR
  vi.resetModules()
})

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
  const restore = (key: 'appRoot' | 'portable' | 'appimage' | 'dataDir', name: string) => {
    if (savedEnv[key] === undefined) delete process.env[name]
    else process.env[name] = savedEnv[key]
  }
  restore('appRoot', 'POCKETAI_APP_ROOT')
  restore('portable', 'PORTABLE_EXECUTABLE_DIR')
  restore('appimage', 'APPIMAGE')
  restore('dataDir', 'POCKETAI_DATA_DIR')
})

async function loadPortable() {
  return await import('../src/main/portable')
}

describe('UI 指针参与数据目录解析', () => {
  it('安装版有指针时数据落指针目录，来源标 ui', async () => {
    const shared = path.join(tmp, 'usb', 'data')
    writePointer(shared)
    const m = await loadPortable()
    expect(m.DATA_DIR).toBe(shared)
    expect(m.DATA_DIR_SOURCE).toBe('ui')
  })

  it('POCKETAI_DATA_DIR 环境变量优先于指针', async () => {
    writePointer(path.join(tmp, 'usb', 'data'))
    process.env.POCKETAI_DATA_DIR = path.join(tmp, 'explicit')
    const m = await loadPortable()
    expect(m.DATA_DIR).toBe(path.join(tmp, 'explicit'))
    expect(m.DATA_DIR_SOURCE).toBe('env')
  })

  it('pocketai.json 标记优先于指针', async () => {
    writePointer(path.join(tmp, 'usb', 'data'))
    fs.writeFileSync(path.join(roots.exeDir, 'pocketai.json'), JSON.stringify({ version: 1, dataDir: 'data' }), 'utf8')
    const m = await loadPortable()
    expect(m.DATA_DIR).toBe(path.join(roots.exeDir, 'data'))
    expect(m.DATA_DIR_SOURCE).toBe('marker')
  })

  it('便携形态忽略指针（数据跟 exe 走是它的语义）', async () => {
    writePointer(path.join(tmp, 'usb', 'data'))
    process.env.PORTABLE_EXECUTABLE_DIR = roots.exeDir
    process.env.APPIMAGE = path.join(roots.exeDir, 'Moxia.AppImage')
    const m = await loadPortable()
    expect(m.DATA_DIR).toBe(path.join(roots.exeDir, 'data'))
    expect(m.DATA_DIR_SOURCE).toBe('portable')
  })

  it('无效指针（版本不对 / 相对路径 / 系统关键路径）被忽略，回退 appData 默认', async () => {
    fs.mkdirSync(path.dirname(pointerFile()), { recursive: true })
    fs.writeFileSync(pointerFile(), JSON.stringify({ version: 2, dataDir: path.join(tmp, 'a') }), 'utf8')
    let m = await loadPortable()
    expect(m.DATA_DIR).toBe(path.join(roots.appData, 'Moxia', 'data'))
    expect(m.DATA_DIR_SOURCE).toBe('installed')

    vi.resetModules()
    fs.writeFileSync(pointerFile(), JSON.stringify({ version: 1, dataDir: 'relative/path' }), 'utf8')
    m = await loadPortable()
    expect(m.DATA_DIR_SOURCE).toBe('installed')

    vi.resetModules()
    fs.writeFileSync(pointerFile(), JSON.stringify({ version: 1, dataDir: roots.home }), 'utf8')
    m = await loadPortable()
    expect(m.DATA_DIR_SOURCE).toBe('installed')
  })
})

describe('指针读写', () => {
  it('setUiDataRootPointer 写入后重读生效，传 null 清除', async () => {
    const m = await loadPortable()
    const shared = path.join(tmp, 'usb', 'data')
    m.setUiDataRootPointer(shared)
    expect(fs.existsSync(pointerFile())).toBe(true)
    expect(m.getUiDataRoot()).toBe(shared)
    m.setUiDataRootPointer(null)
    expect(fs.existsSync(pointerFile())).toBe(false)
    expect(m.getUiDataRoot()).toBeNull()
  })

  it('写入相对路径 / 系统关键路径直接抛错', async () => {
    const m = await loadPortable()
    expect(() => m.setUiDataRootPointer('relative/dir')).toThrow()
    expect(() => m.setUiDataRootPointer(roots.home)).toThrow()
  })
})

describe('validateDataRootSelection 选择校验', () => {
  it('空目录接受', async () => {
    const m = await loadPortable()
    const dir = path.join(tmp, 'empty')
    fs.mkdirSync(dir)
    expect(m.validateDataRootSelection(dir).ok).toBe(true)
  })

  it('含 app.db 的目录接受（接管已有数据）', async () => {
    const m = await loadPortable()
    const dir = path.join(tmp, 'have-data')
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'app.db'), 'x')
    expect(m.validateDataRootSelection(dir).ok).toBe(true)
  })

  it('非空且不是数据目录 → 拒绝', async () => {
    const m = await loadPortable()
    const dir = path.join(tmp, 'misc')
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x')
    const r = m.validateDataRootSelection(dir)
    expect(r.ok).toBe(false)
    expect(r.error).toBeTruthy()
  })

  it('目录不存在 → 拒绝', async () => {
    const m = await loadPortable()
    expect(m.validateDataRootSelection(path.join(tmp, 'nope')).ok).toBe(false)
  })

  it('系统关键路径（家目录 / appData 根）→ 拒绝', async () => {
    const m = await loadPortable()
    expect(m.validateDataRootSelection(roots.home).ok).toBe(false)
    expect(m.validateDataRootSelection(roots.appData).ok).toBe(false)
  })

  it('UNC 网络路径标记 network（可写前提下）', async () => {
    const m = await loadPortable()
    expect(m.isNetworkPath('\\\\nas\\share')).toBe(true)
    expect(m.isNetworkPath('E:\\data')).toBe(false)
  })
})

describe('UI 指针场景的迁移探测', () => {
  it('指针指向空目录且本机默认目录有数据 → needsSharedDataRootMigration=true', async () => {
    // 本机默认目录 appData/Moxia/data 放一份 app.db 模拟已有数据
    const installed = path.join(roots.appData, 'Moxia', 'data')
    fs.mkdirSync(installed, { recursive: true })
    fs.writeFileSync(path.join(installed, 'app.db'), 'x')
    const shared = path.join(tmp, 'usb', 'data')
    fs.mkdirSync(shared, { recursive: true })
    writePointer(shared)
    const m = await loadPortable()
    expect(m.DATA_DIR_SOURCE).toBe('ui')
    expect(m.needsSharedDataRootMigration()).toBe(true)
  })

  it('指针目录已有 app.db → 不需要迁移', async () => {
    const installed = path.join(roots.appData, 'Moxia', 'data')
    fs.mkdirSync(installed, { recursive: true })
    fs.writeFileSync(path.join(installed, 'app.db'), 'x')
    const shared = path.join(tmp, 'usb', 'data')
    fs.mkdirSync(shared, { recursive: true })
    fs.writeFileSync(path.join(shared, 'app.db'), 'y')
    writePointer(shared)
    const m = await loadPortable()
    expect(m.needsSharedDataRootMigration()).toBe(false)
  })
})

describe('inspectUiDataRoot（boot fail-closed 判据）', () => {
  it('非 ui 来源一律 ok', async () => {
    const m = await loadPortable()
    expect(m.inspectUiDataRoot()).toEqual({ ok: true, reason: '' })
  })

  it('指针目录不存在 → missing', async () => {
    writePointer(path.join(tmp, 'usb', 'gone'))
    const m = await loadPortable()
    expect(m.DATA_DIR_SOURCE).toBe('ui')
    const r = m.inspectUiDataRoot()
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('missing')
  })

  it('指针目录存在 → ok', async () => {
    const shared = path.join(tmp, 'usb', 'data')
    fs.mkdirSync(shared, { recursive: true })
    writePointer(shared)
    const m = await loadPortable()
    expect(m.inspectUiDataRoot().ok).toBe(true)
  })
})
