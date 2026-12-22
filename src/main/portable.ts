// 可移植性：路径锚定
// 数据默认跟着应用本体走；安装版（NSIS/dmg/deb）的安装目录会被覆盖安装整目录重建，
// 因此安装版的数据落到系统 appData 下，并在首次启动时从旧位置迁移过来。
import { app } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { isBrowserProfilePath } from '../shared/data-dirs'
import type { AppPaths, DataDirSource, DataMigrationProgress, DataRootInfo } from '../shared/types'
import { createLogger } from './logger'
import { errMsg } from './error'

const log = createLogger('portable')

/**
 * 可执行文件所在目录（打包后）或项目根（开发时）。
 *
 * 优先级：
 *   1. POCKETAI_APP_ROOT 环境变量（测试覆盖）
 *   2. APPIMAGE（Linux AppImage 便携版运行时注入，指向 AppImage 文件自身路径；
 *      挂载点 /tmp/.mount_* 只读，数据必须落在 AppImage 文件旁边）
 *   3. PORTABLE_EXECUTABLE_DIR（electron-builder portable 单文件自解压运行时注入，
 *      指向原 portable exe 所在目录；若锚定 app.getPath('exe') 会落到 %TEMP% 自解压
 *      目录，USB 拔出即丢、便携性破坏）
 *   4. app.isPackaged 时锚定 exe 所在目录（NSIS 安装版：exe 在真实安装目录）
 *   5. process.cwd()（开发环境）
 */
export const APP_ROOT = process.env.POCKETAI_APP_ROOT
  ?? (app.isPackaged
    ? (process.env.APPIMAGE
        ? path.dirname(process.env.APPIMAGE)
        : process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(app.getPath('exe')))
    : process.cwd())

/**
 * 旧版数据目录（≤1.2.8）：永远在应用本体旁边。
 *
 * NSIS 安装版的「安装目录」在覆盖安装时会被整个目录重建（electron-builder
 * 卸载段 `RMDir /r $INSTDIR`），所以安装目录里的数据不能当作长期落点，
 * 只能作为迁移来源。见 migrateInstalledDataDir()。
 */
export const LEGACY_DATA_DIR = path.join(APP_ROOT, 'data')

/** 安装版的数据根目录名（app.getPath('appData') 下的子目录） */
const INSTALLED_DATA_ROOT_NAME = 'Moxia'

/** 共享数据根标记：放在启动器所在目录或其父目录，插拔移动硬盘后所有平台共用同一份 data/ */
export const DATA_ROOT_MARKER = 'pocketai.json'

interface DataRootMarker {
  version: number
  dataDir?: string
  profileDir?: string
}

/**
 * 从启动器目录向上查找 pocketai.json，定位共享数据根。
 * 标记里的 dataDir 必须是相对路径且不能逃出标记所在目录，避免误配把数据写到盘外。
 */
function discoverSharedDataRoot(startDir: string): string | null {
  let dir = path.resolve(startDir)
  for (;;) {
    const marker = path.join(dir, DATA_ROOT_MARKER)
    if (fs.existsSync(marker)) {
      try {
        const raw = JSON.parse(fs.readFileSync(marker, 'utf8')) as DataRootMarker
        if (raw.version !== 1) throw new Error(`不支持的标记版本: ${String(raw.version)}`)
        const rel = raw.dataDir ?? 'data'
        if (typeof rel !== 'string' || rel.trim() === '' || path.isAbsolute(rel)) {
          throw new Error(`dataDir 必须是相对路径: ${rel}`)
        }
        const resolved = path.resolve(dir, rel)
        if (resolved !== dir && !resolved.startsWith(dir + path.sep)) {
          throw new Error(`dataDir 逃出标记目录: ${rel}`)
        }
        return resolved
      } catch (e) {
        log.warn(`共享数据根标记无效（忽略）: ${marker}: ${errMsg(e)}`)
        return null
      }
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/**
 * 安装版「手动选择共享数据目录」的指针文件（U-13）。
 *
 * 只给非便携的安装版用：便携版「数据跟 exe 走」是它的语义，不做这个入口。
 * 指针落在安装版本机数据根（appData/Moxia/data-root.json）里，记录用户用 UI 选的
 * 绝对路径。它必须在本机、且早于 DATA_DIR 解析就能读到，所以不能放在共享目录本身。
 */
const UI_DATA_ROOT_POINTER = 'data-root.json'

interface UiDataRootPointer {
  version: number
  dataDir: string
}

/** 指针文件路径（安装版本机根下）；便携/开发态没有稳定 appData 根，返回 null */
function uiDataRootPointerPath(): string | null {
  if (!app.isPackaged || isPortableRuntime()) return null
  try {
    return path.join(app.getPath('appData'), INSTALLED_DATA_ROOT_NAME, UI_DATA_ROOT_POINTER)
  } catch {
    return null
  }
}

/**
 * 读取 UI 选择的共享数据目录。校验：绝对路径、非空、不是系统关键路径。
 * 读不到 / 无效一律返回 null（回退默认），有效性（存在/可写）在 boot 阶段再判。
 */
function readUiDataRoot(): string | null {
  const file = uiDataRootPointerPath()
  if (!file || !fs.existsSync(file)) return null
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as UiDataRootPointer
    if (raw.version !== 1) throw new Error(`不支持的指针版本: ${String(raw.version)}`)
    const dir = raw.dataDir
    if (typeof dir !== 'string' || dir.trim() === '' || !path.isAbsolute(dir)) {
      throw new Error(`dataDir 必须是绝对路径: ${String(dir)}`)
    }
    if (isSystemCriticalPath(dir)) throw new Error(`拒绝系统关键路径: ${dir}`)
    return path.resolve(dir)
  } catch (e) {
    log.warn(`共享数据目录指针无效（忽略）: ${file}: ${errMsg(e)}`)
    return null
  }
}

/** 写入 / 清除 UI 选择指针（供 IPC handler 调用）。dir=null 即清除。 */
export function setUiDataRootPointer(dir: string | null): void {
  const file = uiDataRootPointerPath()
  if (!file) throw new Error('当前运行形态不支持手动选择共享数据目录')
  if (dir === null) {
    fs.rmSync(file, { force: true })
    return
  }
  if (!path.isAbsolute(dir)) throw new Error('必须选择绝对路径')
  if (isSystemCriticalPath(dir)) throw new Error('不能选择系统关键路径')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const payload: UiDataRootPointer = { version: 1, dataDir: path.resolve(dir) }
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

/** 当前生效的指针目录（未选 / 无效返回 null） */
export function getUiDataRoot(): string | null {
  return readUiDataRoot()
}

/** 系统关键路径黑名单：绝不允许把数据目录设到这些地方（盘根、家目录、Program Files 等）。 */
function isSystemCriticalPath(dir: string): boolean {
  const resolved = path.resolve(dir)
  const parsed = path.parse(resolved)
  // 盘根 / POSIX 根
  if (resolved === parsed.root) return true
  if (process.platform === 'win32') {
    // 只到盘符一级（C:\Users、C:\Program Files）也算关键路径
    const segs = resolved.split(path.sep).filter(Boolean)
    if (segs.length <= 1) return true
  } else {
    const segs = resolved.split(path.sep).filter(Boolean)
    if (segs.length === 0) return true
  }
  try {
    const home = path.resolve(app.getPath('home'))
    const appData = path.resolve(app.getPath('appData'))
    // 家目录 / appData 本身，以及它们的父级（如 C:\Users、/home）都算关键路径
    for (const p of [home, appData, path.dirname(home), path.dirname(appData)]) {
      if (resolved === p) return true
    }
  } catch {
    /* 拿不到就只靠上面的盘根/层级判定 */
  }
  return false
}

/** 是否为网络盘（UNC / 以 \\ 或 // 开头）：允许但提示不建议。 */
export function isNetworkPath(dir: string): boolean {
  return /^\\\\/.test(dir) || /^\/\//.test(dir)
}

/**
 * 选择共享数据目录时的校验（IPC 侧调用，给出人话错误）。
 * 规则：目录必须可写；为空、或含可识别的 PocketAI 数据结构（app.db / config.json）才接受；
 * 拒绝系统关键路径。
 */
export function validateDataRootSelection(dir: string): { ok: boolean; error?: string; network?: boolean } {
  const resolved = path.resolve(dir)
  if (!path.isAbsolute(dir)) return { ok: false, error: '必须选择绝对路径' }
  if (isSystemCriticalPath(resolved)) return { ok: false, error: '不能选择系统关键路径（盘根 / 家目录 / Program Files 等）' }
  let st: fs.Stats
  try {
    st = fs.statSync(resolved)
  } catch {
    return { ok: false, error: '目录不存在或无法访问' }
  }
  if (!st.isDirectory()) return { ok: false, error: '所选路径不是目录' }
  // 可写性探测：建一个临时文件再删掉，比 accessSync(W_OK) 在网络盘上更可靠
  const probe = path.join(resolved, `.pocketai-writable-${Date.now()}-${process.pid}`)
  try {
    fs.writeFileSync(probe, '', 'utf8')
    fs.rmSync(probe, { force: true })
  } catch {
    return { ok: false, error: '目录不可写，请检查权限或换一个位置' }
  }
  // 为空 或 含可识别数据结构
  let entries: string[]
  try {
    entries = fs.readdirSync(resolved)
  } catch {
    return { ok: false, error: '无法读取目录内容' }
  }
  const looksLikeData =
    fs.existsSync(path.join(resolved, 'app.db')) || fs.existsSync(path.join(resolved, 'config.json'))
  if (entries.length > 0 && !looksLikeData) {
    return { ok: false, error: '目录非空且不是数据目录，请选一个空目录或已有的 PocketAI 数据目录' }
  }
  return { ok: true, network: isNetworkPath(resolved) }
}

/**
 * 数据目录落点：
 *   1. POCKETAI_DATA_DIR（显式指定）→ 该目录，最高优先级
 *   2. pocketai.json 标记           → 标记指定的共享 dataDir（跨系统共用）
 *   3. 安装版 UI 选择指针           → 设置页手动选的共享目录（U-13，仅非便携安装版）
 *   4. POCKETAI_APP_ROOT（测试隔离）→ APP_ROOT/data，保持旧语义、不迁移
 *   5. 开发态                       → 仓库根/data
 *   6. 便携形态（portable / AppImage）→ APP_ROOT/data（跟着应用本体，允许整体搬走）
 *   7. 安装版（NSIS / dmg / deb）    → appData/Moxia/data（兼容回退）
 */
function resolveDataDir(): { dir: string; source: DataDirSource } {
  if (process.env.POCKETAI_DATA_DIR) return { dir: path.resolve(process.env.POCKETAI_DATA_DIR), source: 'env' }
  const shared = discoverSharedDataRoot(APP_ROOT)
  if (shared) return { dir: shared, source: 'marker' }
  const ui = readUiDataRoot()
  if (ui) return { dir: ui, source: 'ui' }
  if (process.env.POCKETAI_APP_ROOT) return { dir: LEGACY_DATA_DIR, source: 'appRoot' }
  if (!app.isPackaged) return { dir: LEGACY_DATA_DIR, source: 'dev' }
  if (isPortableRuntime()) return { dir: LEGACY_DATA_DIR, source: 'portable' }
  return { dir: path.join(app.getPath('appData'), INSTALLED_DATA_ROOT_NAME, 'data'), source: 'installed' }
}

const resolvedDataDir = resolveDataDir()
export const DATA_DIR = resolvedDataDir.dir
/** 当前数据目录由哪条规则定的（设置页如实展示） */
export const DATA_DIR_SOURCE = resolvedDataDir.source
// 供 portable-paths 惰性读取：避免纯函数测试因顶层 import electron 链而崩。
// 这里只在真实 portable 模块加载后写入，路径解析函数优先读它，缺失时再退回环境变量。
;(globalThis as Record<string, unknown>).__POCKETAI_DATA_DIR__ = DATA_DIR
;(globalThis as Record<string, unknown>).__POCKETAI_APP_ROOT__ = APP_ROOT
;(globalThis as Record<string, unknown>).__POCKETAI_LEGACY_DATA_DIR__ = LEGACY_DATA_DIR

/** 平台 profile 根目录：P2 用于放 win32/linux 差异配置，P0 先建常量 */
export const PROFILE_ROOT = path.join(DATA_DIR, 'profiles')
export const PLATFORM_PROFILE_DIR = path.join(PROFILE_ROOT, process.platform)
export const DB_PATH = path.join(DATA_DIR, 'app.db')
// 向量索引没有独立文件：kb_vec_map 与按维度建的 kb_vec_<dim> 虚表都在 app.db 里
//（见 db/repositories/kb-vec.repo.ts）。这里曾有个 VECTOR_DB_PATH 常量，全仓无人使用，
// 却支撑着数据健康的「向量库」体积桶 ⇒ 那张卡片恒为空，已按真实指标改写（V4-Iter-107）。
export const CONFIG_PATH = path.join(DATA_DIR, 'config.json')
export const ATTACHMENTS_DIR = path.join(DATA_DIR, 'attachments')
/** 绘图模块落盘目录（images/yyyy-MM/*.png 与 .thumbs/ 缩略图），随备份一起打包 */
export const IMAGES_DIR = path.join(DATA_DIR, 'images')
/**
 * 内置数据（assistants/skills）目录：打包后跟随 asar 走（只读），
 * 不能用 APP_ROOT（exe 同级目录在 asar 外，找不到内置数据）。
 * dev 时 app.getAppPath() = cwd（仓库根）；prod 时 = resources/app.asar。
 * 注意：此目录只读，**不可**用于存放 MCP 服务器/venv 等可写数据。
 */
export const EXTENSIONS_DIR = path.join(app.getAppPath(), 'extensions')
/**
 * 用户可写扩展目录（MCP 服务器 + Python venv）。
 * 必须放在 DATA_DIR 下，跟随便携数据目录走；
 * 不能用 EXTENSIONS_DIR（asar 只读，便携模式下解压到 %Temp% 会被清理）。
 */
export const USER_EXTENSIONS_DIR = path.join(DATA_DIR, 'extensions')
export const MCP_EXTENSIONS_DIR = path.join(USER_EXTENSIONS_DIR, 'mcp')
export const LOGS_DIR = path.join(DATA_DIR, 'logs')

/**
 * 当前是否为便携运行形态（数据跟随应用本体）：
 * Windows portable 单文件 exe / Linux AppImage。
 */
export function isPortableRuntime(): boolean {
  if (process.platform === 'win32') return !!process.env.PORTABLE_EXECUTABLE_DIR
  if (process.platform === 'linux') return !!process.env.APPIMAGE
  return false
}

/**
 * 运行时目录（存放便携 Python/Ollama 等第三方运行时）。
 *   便携/开发态 → APP_ROOT/runtime（跟应用本体走）
 *   安装版      → appData/Moxia/runtime
 * 安装目录（/opt/Moxia、Program Files）归 root/管理员所有，普通用户不可写——
 * 1.3.0 deb 首启就崩在 `mkdir /opt/Moxia/runtime`（EACCES）。运行时是可重建的
 * 下载缓存，落 appData 与数据目录同级，权限无忧且覆盖安装不丢。
 */
export const RUNTIME_DIR =
  app.isPackaged && !isPortableRuntime()
    ? path.join(app.getPath('appData'), INSTALLED_DATA_ROOT_NAME, 'runtime')
    : path.join(APP_ROOT, 'runtime')

export function getPaths(): AppPaths {
  return {
    appRoot: APP_ROOT,
    dataDir: DATA_DIR,
    dbPath: DB_PATH,
    configPath: CONFIG_PATH,
    attachmentsDir: ATTACHMENTS_DIR,
    extensionsDir: USER_EXTENSIONS_DIR
  }
}

/** 设置页「共享数据目录」面板的数据快照 */
export function getDataRootInfo(): DataRootInfo {
  let defaultDir: string | null = null
  try {
    defaultDir = path.join(app.getPath('appData'), INSTALLED_DATA_ROOT_NAME, 'data')
  } catch {
    /* 拿不到 appData 就没有默认目录可言 */
  }
  return {
    dataDir: DATA_DIR,
    source: DATA_DIR_SOURCE,
    // 仅非便携安装版、且没被 env / pocketai.json 标记抢占时，UI 选择才真正生效
    selectable:
      app.isPackaged &&
      !isPortableRuntime() &&
      !process.env.POCKETAI_DATA_DIR &&
      !discoverSharedDataRoot(APP_ROOT),
    pointer: readUiDataRoot(),
    defaultDir
  }
}

/**
 * UI 选择的共享目录当前是否真的可用（boot fail-closed 判据）。
 * 拔盘 / 目录被删 / 不可读写都必须让启动明确失败，绝不静默回退本机造空库。
 */
export function inspectUiDataRoot(): { ok: boolean; reason: 'missing' | 'notdir' | 'inaccessible' | '' } {
  if (DATA_DIR_SOURCE !== 'ui') return { ok: true, reason: '' }
  try {
    const st = fs.statSync(DATA_DIR)
    if (!st.isDirectory()) return { ok: false, reason: 'notdir' }
    fs.accessSync(DATA_DIR, fs.constants.R_OK | fs.constants.W_OK)
    return { ok: true, reason: '' }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return { ok: false, reason: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'inaccessible' }
  }
}

/**
 * 确保所有**可写数据目录**存在。
 * 防御：若路径存在但不是目录（同名文件/快捷方式/损坏的符号链接），
 * 先删除再创建——旧版本可能误把文件留在此处。
 *
 * 注意：EXTENSIONS_DIR（打包进 asar 的只读内置数据）**不纳入**这里，
 * asar 是单文件，对 `resources/app.asar/extensions` 做 mkdirSync/rmSync
 * 会触发 ENOTDIR。
 */
export function ensureDirs(): void {
  const dirs = [DATA_DIR, ATTACHMENTS_DIR, LOGS_DIR, RUNTIME_DIR, USER_EXTENSIONS_DIR, MCP_EXTENSIONS_DIR]
  for (const dir of dirs) {
    try {
      const st = fs.statSync(dir)
      if (!st.isDirectory()) {
        log.warn(`路径存在但非目录，删除重建: ${dir}`)
        fs.rmSync(dir, { recursive: true, force: true })
      }
    } catch {
      // 路径不存在 → mkdirSync(recursive) 会创建
    }
    fs.mkdirSync(dir, { recursive: true })
  }
}

/**
 * 迁移历史 MCP 扩展目录：旧版本把 MCP 服务器/venv 放在 EXTENSIONS_DIR/mcp
 * （asar 解压目录，便携模式下为 %Temp%），现迁移到 USER_EXTENSIONS_DIR/mcp
 * （DATA_DIR 下，跟随便携数据目录）。幂等。
 */
export function migrateMcpExtensionsDir(): void {
  const oldDir = path.join(EXTENSIONS_DIR, 'mcp')
  if (oldDir === MCP_EXTENSIONS_DIR) return
  try {
    if (!fs.existsSync(oldDir)) return
    const entries = fs.readdirSync(oldDir)
    if (entries.length === 0) return
    fs.mkdirSync(MCP_EXTENSIONS_DIR, { recursive: true })
    for (const name of entries) {
      const src = path.join(oldDir, name)
      const dst = path.join(MCP_EXTENSIONS_DIR, name)
      if (fs.existsSync(dst)) continue // 目标已存在，跳过（不覆盖）
      try {
        fs.renameSync(src, dst)
      } catch {
        // rename 跨卷失败（如 Temp 在 C:，DATA_DIR 在 E:）→ 复制后删除
        fs.cpSync(src, dst, { recursive: true })
        fs.rmSync(src, { recursive: true, force: true })
      }
    }
    log.info(`MCP 扩展目录已迁移: ${oldDir} → ${MCP_EXTENSIONS_DIR}`)
  } catch (e) {
    log.warn('MCP 扩展目录迁移失败（不阻塞启动）:', errMsg(e))
  }
}

// ─── 安装版数据目录迁移（≤1.2.8 的安装目录 data/ → appData/Moxia/data） ─────

/** 迁移完成标记：存在即代表新位置是迁移产物（不再看 app.db 猜） */
const MIGRATION_MARKER = 'migrated-from.json'
/** 复制中的哨兵：存在即代表新位置是半成品，下次启动先清掉重来 */
const MIGRATING_SENTINEL = '.migrating'

export interface DataMigrationResult {
  from: string
  to: string
  files: number
  bytes: number
  removedLegacy: boolean
}

/** U-12③：迁移进度回调（copy/verify/done 三阶段，文件数为粒度） */
export type DataMigrationProgressCb = (p: DataMigrationProgress) => void

/**
 * U-12③：便宜探测「这轮启动会不会发生数据迁移」——只做 stat，不复制。
 * boot 据此决定是否先开迁移进度窗再迁移。判据与 migrateInstalledDataDir /
 * migrateInstalledDataToSharedDir 的早退分支逐条镜像，避免两处口径漂移。
 */
export function needsInstalledDataDirMigration(): boolean {
  if (DATA_DIR === LEGACY_DATA_DIR) return false
  if (!fs.existsSync(LEGACY_DATA_DIR)) return false
  if (fs.existsSync(path.join(DATA_DIR, MIGRATING_SENTINEL)) && hasLegacyUserData()) return true
  if (fs.existsSync(path.join(DATA_DIR, 'app.db'))) return false
  if (fs.existsSync(path.join(DATA_DIR, MIGRATION_MARKER))) return false
  return hasLegacyUserData()
}

export function needsSharedDataRootMigration(): boolean {
  if (!process.env.POCKETAI_DATA_DIR && !discoverSharedDataRoot(APP_ROOT) && DATA_DIR_SOURCE !== 'ui') return false
  let installed = ''
  try {
    installed = path.join(app.getPath('appData'), 'Moxia', 'data')
  } catch {
    return false
  }
  if (installed === DATA_DIR || !hasUserDataAt(installed)) return false
  if (fs.existsSync(path.join(DATA_DIR, 'app.db'))) return false
  if (fs.existsSync(path.join(DATA_DIR, MIGRATION_MARKER))) return false
  return true
}

/**
 * 迁移时必须跳过的顶层项。userData/sessionData 在本模块加载时就已被 Electron 建好，
 * 里面是正在写入且可能被独占的 Chromium 缓存；旧目录里的 .lock / 迁移标记同样是进程状态，
 * 拷进新根只会污染下一次幂等判断。
 */
function isMigrationRuntimeEntry(rel: string): boolean {
  const top = rel.replaceAll('\\', '/').split('/')[0] ?? ''
  return isBrowserProfilePath(top) || top === '.lock' || top === MIGRATION_MARKER || top === MIGRATING_SENTINEL
}

function listFiles(root: string, skipRuntime: boolean): Map<string, number> {
  const out = new Map<string, number>()
  const walk = (dir: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name)
      const rel = path.relative(root, abs)
      if (skipRuntime && isMigrationRuntimeEntry(rel)) continue
      if (ent.isDirectory()) walk(abs)
      else if (ent.isFile()) out.set(rel, fs.statSync(abs).size)
    }
  }
  walk(root)
  return out
}

/**
 * 逐顶层项复制，记录真正由本次迁移创建的路径，失败时只回滚这些路径。
 * U-12③：改为异步——每个顶层项之间让出事件循环（进度窗得以重绘，主进程不
 * 被长拷贝整段钉死）；每个顶层项复制完回调一次（调用方按预清点换算文件数）。
 */
async function copyMigrationEntries(
  src: string,
  dst: string,
  onEntryDone?: (entryName: string) => void
): Promise<string[]> {
  const created: string[] = []
  fs.mkdirSync(dst, { recursive: true })
  const names = fs.readdirSync(src)
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!
    if (isMigrationRuntimeEntry(name)) continue
    const from = path.join(src, name)
    const to = path.join(dst, name)
    // 目标已有同名项：不覆盖，交给后面的逐文件校验判定（保护当前进程已建的目录）
    if (fs.existsSync(to)) {
      log.warn(`目标已存在同名项，迁移跳过覆盖: ${to}`)
      continue
    }
    // 让出事件循环再复制下一项：单顶层级目录仍是一次 cpSync（回滚粒度不变），
    // 但顶层项之间的间隙足够进度窗完成重绘
    if (i > 0) await new Promise<void>((resolve) => setImmediate(resolve))
    fs.cpSync(from, to, { recursive: true })
    created.push(to)
    onEntryDone?.(name)
  }
  return created
}

/**
 * 清掉上一次失败留下的半成品，但绝不递归删整个 DATA_DIR（Electron 缓存可能正被占用）。
 *
 * 额外硬边界：DATA_DIR 若被误配成仓库根/应用根/文件系统根，readdir + rmSync
 * 会把源码、.git、node_modules 全部当成"迁移残留"删掉。这里在删除前做
 * 目标边界 + 仓库特征文件双重校验，命中就直接抛错，宁可迁移失败也不能删工作目录。
 */
function clearPartialMigration(dst: string): void {
  if (!fs.existsSync(dst)) return

  const target = path.resolve(dst)
  const cwd = path.resolve(process.cwd())
  const appRoot = path.resolve(APP_ROOT)
  const root = path.parse(target).root
  if (target === cwd || target === appRoot || target === root) {
    throw new Error(`拒绝清理迁移残留：目标不是数据目录 (${target})`)
  }

  const names = new Set(fs.readdirSync(target))
  const repoMarkers = ['.git', 'package.json', 'src', 'tests', 'tsconfig.json']
  const hit = repoMarkers.find((name) => names.has(name))
  if (hit) {
    throw new Error(`拒绝清理迁移残留：目标包含仓库特征文件 ${hit} (${target})`)
  }
  if (!fs.existsSync(path.join(target, MIGRATING_SENTINEL))) {
    throw new Error(`拒绝清理迁移残留：目标缺少迁移哨兵 (${target})`)
  }

  for (const name of fs.readdirSync(target)) {
    if (isMigrationRuntimeEntry(name)) continue
    fs.rmSync(path.join(target, name), { recursive: true, force: true })
  }
}

function rollbackMigration(dst: string, created: string[], dstExisted: boolean): void {
  for (const p of [...created].reverse()) {
    try { fs.rmSync(p, { recursive: true, force: true }) } catch { /* 退出路径只告警，不影响原错误 */ }
  }
  if (!dstExisted) {
    try {
      if (fs.readdirSync(dst).length === 0) fs.rmSync(dst, { recursive: false })
    } catch { /* 目录不空或已被清理：保持原错误 */ }
  }
}

function sha256File(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/** 给定目录是否真的有用户数据（没有就不迁，避免搬一个空目录） */
function hasUserDataAt(root: string): boolean {
  return fs.existsSync(path.join(root, 'app.db')) || fs.existsSync(path.join(root, 'config.json'))
}

function hasLegacyUserData(): boolean {
  return hasUserDataAt(LEGACY_DATA_DIR)
}

/**
 * 安装版首次启动时把安装目录里的旧数据搬到新位置。
 *
 * 语义（必须早于 ensureDirs / 开库）：
 *  - 只对「非便携的打包安装版」生效；便携版与开发态什么都不做；
 *  - 先整目录复制，再逐文件比对相对路径与字节数，并对 app.db / config.json 做
 *    SHA-256 比对，确认新位置可读后才清理旧副本；
 *  - 任一步失败：删掉新位置的半成品（原数据完整留在旧位置）并抛错，由调用方
 *    弹窗告知并退出——不能带着空库继续启动，把「丢数据」演成「全新安装」；
 *  - 成功写 migrated-from.json 作为幂等标记；旧目录删不掉只告警（数据已在新位置）。
 */
export async function migrateInstalledDataDir(
  onProgress?: DataMigrationProgressCb
): Promise<DataMigrationResult | null> {
  if (DATA_DIR === LEGACY_DATA_DIR) return null
  if (!fs.existsSync(LEGACY_DATA_DIR)) return null

  // 上次复制中途退出（进程被杀/断电）：新位置只是半成品，清掉重来。
  // 只删迁移产物，不碰 Electron 已经建好的 userData/sessionData。
  if (fs.existsSync(path.join(DATA_DIR, MIGRATING_SENTINEL)) && hasLegacyUserData()) {
    log.warn(`检测到未完成的数据迁移，清理半成品后重试: ${DATA_DIR}`)
    clearPartialMigration(DATA_DIR)
  }

  const newHasDb = fs.existsSync(path.join(DATA_DIR, 'app.db'))
  const newHasMarker = fs.existsSync(path.join(DATA_DIR, MIGRATION_MARKER))
  if (newHasDb || newHasMarker) {
    // 新位置已有数据（例如用户先装过 1.3.0）：保留新位置，不动旧目录，只记一笔
    if (!newHasMarker && hasLegacyUserData()) {
      log.warn(`新旧两处都有数据，保留新位置并跳过迁移；旧数据仍在 ${LEGACY_DATA_DIR}`)
    }
    return null
  }
  if (!hasLegacyUserData()) return null

  // U-12③：预先清点待迁移文件（浏览器档案树不参与），作为进度分母与逐顶层项进度换算
  const preList = listFiles(LEGACY_DATA_DIR, true)
  const totalFiles = preList.size
  const filesPerEntry = new Map<string, number>()
  for (const rel of preList.keys()) {
    const top = rel.replaceAll('\\', '/').split('/')[0] ?? ''
    filesPerEntry.set(top, (filesPerEntry.get(top) ?? 0) + 1)
  }
  let doneFiles = 0
  onProgress?.({ stage: 'copy', doneFiles: 0, totalFiles })

  const startedAt = Date.now()
  const dataDirExisted = fs.existsSync(DATA_DIR)
  let created: string[] = []
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    const sentinel = path.join(DATA_DIR, MIGRATING_SENTINEL)
    fs.writeFileSync(sentinel, JSON.stringify({ at: new Date().toISOString() }), 'utf8')
    created.push(sentinel)
    created.push(
      ...(await copyMigrationEntries(LEGACY_DATA_DIR, DATA_DIR, (entryName) => {
        doneFiles += filesPerEntry.get(entryName) ?? 0
        onProgress?.({ stage: 'copy', doneFiles, totalFiles })
      }))
    )

    // 校验：文件集合与大小逐项一致（浏览器档案树不参与比对）
    onProgress?.({ stage: 'verify', doneFiles: totalFiles, totalFiles })
    const src = preList
    const dst = listFiles(DATA_DIR, true)
    dst.delete(MIGRATING_SENTINEL)
    if (src.size !== dst.size) {
      throw new Error(`复制后文件数不一致：源 ${src.size}，目标 ${dst.size}`)
    }
    for (const [rel, size] of src) {
      const got = dst.get(rel)
      if (got === undefined) throw new Error(`目标缺少文件：${rel}`)
      if (got !== size) throw new Error(`文件大小不一致：${rel}（源 ${size}，目标 ${got}）`)
    }
    // 强校验：库与配置做 SHA-256 比对（这两份坏了就等于数据丢了）
    for (const name of ['app.db', 'config.json']) {
      const from = path.join(LEGACY_DATA_DIR, name)
      if (!fs.existsSync(from)) continue
      if (sha256File(from) !== sha256File(path.join(DATA_DIR, name))) {
        throw new Error(`校验和不一致：${name}`)
      }
    }
    // 确认新库可读（能打开并读出开头字节）
    const fd = fs.openSync(path.join(DATA_DIR, 'app.db'), 'r')
    try {
      const buf = Buffer.alloc(16)
      fs.readSync(fd, buf, 0, 16, 0)
    } finally {
      fs.closeSync(fd)
    }

    const marker = {
      from: LEGACY_DATA_DIR,
      to: DATA_DIR,
      at: new Date().toISOString(),
      files: src.size,
      bytes: [...src.values()].reduce((a, b) => a + b, 0),
      elapsedMs: Date.now() - startedAt
    }
    fs.writeFileSync(path.join(DATA_DIR, MIGRATION_MARKER), JSON.stringify(marker, null, 2), 'utf8')
    fs.rmSync(path.join(DATA_DIR, MIGRATING_SENTINEL), { force: true })
    onProgress?.({ stage: 'done', doneFiles: totalFiles, totalFiles })

    let removedLegacy = false
    try {
      fs.rmSync(LEGACY_DATA_DIR, { recursive: true, force: true })
      removedLegacy = true
    } catch (e) {
      log.warn(`旧数据目录清理失败（新位置已可用，旧副本保留）: ${LEGACY_DATA_DIR}: ${errMsg(e)}`)
    }
    log.info(`安装版数据目录已迁移：${LEGACY_DATA_DIR} → ${DATA_DIR}（${marker.files} 个文件 / ${marker.bytes} 字节）`)
    return { from: marker.from, to: marker.to, files: marker.files, bytes: marker.bytes, removedLegacy }
  } catch (e) {
    // 半成品不能留：只回滚本次创建的文件/目录，目标里原有（含 Electron 缓存）必须原样保留
    rollbackMigration(DATA_DIR, created, dataDirExisted)
    throw new Error(`数据迁移失败（原数据仍在 ${LEGACY_DATA_DIR}）：${errMsg(e)}`)
  }
}

/**
 * 共享数据根场景：把本机 appData/Moxia/data 迁到移动硬盘共享 data/（P3 双向迁移的一半）。
 * 只在显式配置共享根（POCKETAI_DATA_DIR 或 pocketai.json）时生效；成功后保留本机副本，
 * 避免拔盘后用户在本机启动时找不到数据。
 */
export async function migrateInstalledDataToSharedDir(
  onProgress?: DataMigrationProgressCb
): Promise<DataMigrationResult | null> {
  if (!process.env.POCKETAI_DATA_DIR && !discoverSharedDataRoot(APP_ROOT) && DATA_DIR_SOURCE !== 'ui') return null
  let installed = ''
  try {
    installed = path.join(app.getPath('appData'), 'Moxia', 'data')
  } catch {
    return null
  }
  if (installed === DATA_DIR || !hasUserDataAt(installed)) return null
  if (fs.existsSync(path.join(DATA_DIR, 'app.db')) || fs.existsSync(path.join(DATA_DIR, MIGRATION_MARKER))) return null

  if (fs.existsSync(path.join(DATA_DIR, MIGRATING_SENTINEL))) {
    log.warn(`检测到未完成的共享根迁移，清理半成品后重试: ${DATA_DIR}`)
    clearPartialMigration(DATA_DIR)
  }

  // U-12③：进度分母与逐顶层项换算（与安装版迁移同一套）
  const preList = listFiles(installed, true)
  const totalFiles = preList.size
  const filesPerEntry = new Map<string, number>()
  for (const rel of preList.keys()) {
    const top = rel.replaceAll('\\', '/').split('/')[0] ?? ''
    filesPerEntry.set(top, (filesPerEntry.get(top) ?? 0) + 1)
  }
  let doneFiles = 0
  onProgress?.({ stage: 'copy', doneFiles: 0, totalFiles })

  const startedAt = Date.now()
  const dataDirExisted = fs.existsSync(DATA_DIR)
  let created: string[] = []
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    const sentinel = path.join(DATA_DIR, MIGRATING_SENTINEL)
    fs.writeFileSync(sentinel, JSON.stringify({ at: new Date().toISOString() }), 'utf8')
    created.push(sentinel)
    created.push(
      ...(await copyMigrationEntries(installed, DATA_DIR, (entryName) => {
        doneFiles += filesPerEntry.get(entryName) ?? 0
        onProgress?.({ stage: 'copy', doneFiles, totalFiles })
      }))
    )

    onProgress?.({ stage: 'verify', doneFiles: totalFiles, totalFiles })
    const src = preList
    const dst = listFiles(DATA_DIR, true)
    dst.delete(MIGRATING_SENTINEL)
    if (src.size !== dst.size) throw new Error(`复制后文件数不一致：源 ${src.size}，目标 ${dst.size}`)
    for (const [rel, size] of src) {
      const got = dst.get(rel)
      if (got === undefined || got !== size) throw new Error(`文件校验失败：${rel}`)
    }
    for (const name of ['app.db', 'config.json']) {
      const from = path.join(installed, name)
      if (fs.existsSync(from) && sha256File(from) !== sha256File(path.join(DATA_DIR, name))) {
        throw new Error(`校验和不一致：${name}`)
      }
    }

    const marker = {
      from: installed,
      to: DATA_DIR,
      at: new Date().toISOString(),
      files: src.size,
      bytes: [...src.values()].reduce((a, b) => a + b, 0),
      elapsedMs: Date.now() - startedAt,
      kind: 'installed-to-shared'
    }
    fs.writeFileSync(path.join(DATA_DIR, MIGRATION_MARKER), JSON.stringify(marker, null, 2), 'utf8')
    fs.rmSync(path.join(DATA_DIR, MIGRATING_SENTINEL), { force: true })
    onProgress?.({ stage: 'done', doneFiles: totalFiles, totalFiles })
    log.info(`本机数据已复制到共享数据根：${installed} → ${DATA_DIR}（${marker.files} 个文件）`)
    return { from: marker.from, to: marker.to, files: marker.files, bytes: marker.bytes, removedLegacy: false }
  } catch (e) {
    // 只回滚本次迁移写下的东西；Electron 已建的 userData/sessionData 不能被递归删掉
    rollbackMigration(DATA_DIR, created, dataDirExisted)
    throw new Error(`共享数据根迁移失败（本机原数据仍在 ${installed}）：${errMsg(e)}`)
  }
}
