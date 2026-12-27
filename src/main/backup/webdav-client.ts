// WebDAV 客户端封装 — 纯 JS，零原生依赖
// 支持 HTTP Basic / Digest 认证，兼容 Nextcloud / ownCloud / Nutstore / 坚果云等
//
// 注意：webdav 包是纯 ESM（"type":"module"），Electron 主进程构建输出为 CJS，
// 不能用顶层 require()。这里用运行时动态 import() 按需加载，externalizeDepsPlugin
// 会保留动态 import 语句，Node 在 CJS 中支持 import()。
import type { WebDAVClient, WebDAVClientOptions } from 'webdav'
import path from 'node:path'
import { sortBackupsNewestFirst } from '../../shared/backup-latest'

export interface WebDAVCredentials {
  url: string           // https://cloud.example.com/remote.php/dav/files/username
  username: string
  password: string
  directory?: string    // 远端子目录（可选）
}

export interface BackupFile {
  name: string          // pocketai-backup-20260917T032000Z.enc.zip / pocketai-inc-...json
  size: number          // bytes
  mtime: number         // ms timestamp
  encrypted: boolean    // 是否带 masterKey 加密
  kind: 'full' | 'incremental' // 全量 zip 包 / 增量索引
}

/**
 * webdav 模块动态导入后的形状（包是纯 ESM，仅按需 import()）。
 * 选项类型一律取包自带的声明，不再手写子集：原来手写的
 * `{ authType: 'basic', credentials: {...} }` 编译期没人校验，而包既不认 'basic'
 * （枚举只有 auto/digest/none/password/token）、也不读 credentials
 * （凭据必须是顶层 username/password）——两处一起错，等于每次调用都当场抛错。
 */
interface WebdavModule {
  createClient: (url: string, opts?: WebDAVClientOptions) => WebDAVClient
  /** 认证类型的值在运行时从模块取：写死字符串会把漂移留给线上 */
  AuthType: typeof import('webdav').AuthType
}

/** PROPFIND 目录条目（webdav FileStat 的用到字段子集） */
interface RemoteDirEntry {
  filename: string
  size?: number
  /**
   * 包装层原样透出 PROPFIND 的那一格：标准服务器给 RFC1123 串，
   * 空元素给 `''`，元素带属性（如 xml:lang）时给一个对象 ⇒ 三种都得防（见 toMtime）。
   */
  lastmod?: string | Record<string, unknown> | null
  type: 'file' | 'directory'
}

/** 懒加载 webdav 模块（缓存 promise，避免重复动态导入） */
let webdavModulePromise: Promise<WebdavModule> | null = null
function loadWebdav() {
  if (!webdavModulePromise) {
    webdavModulePromise = import('webdav') as Promise<WebdavModule>
  }
  return webdavModulePromise
}

// ─── 传输保护 ────────────────────────────────────────────────────
//
// 威胁模型说明：WebDAV 目标由用户本人在解锁后配置（内网 NAS 是合法场景，
// 故不做私网 IP 拦截）；底层 node-fetch 3.x 已会在跨域/跨协议重定向时
// 剥离 authorization 头。这里补的是可靠性/DoS 缺口：
// 1. webdav 包默认无任何超时 —— 挂死端点会让定时备份/恢复永久 pending
// 2. getFileContents 把整个响应缓冲进内存且无上限（包类型里的
//    maxContentLength/maxBodyLength 是死选项，运行时代码不读取）
//
// 另记一笔（SEC-36 修好认证构造之后才成立）：此前凭据从未真正发出，http 端点
// 上也就没携带过口令；修好后 http WebDAV 会以 Basic(base64) 明文携带。这条通道上
// 承载的是长期账号口令（不同于 safeFetch/图片抓取那类临时内容），按 SEC-16-06
// 与 provider 侧 assertProviderBaseUrlSafe 对齐：回环放行，非回环强制 https——
// 同一 Wi-Fi / 交换机镜像 / ARP 欺骗可直接解码 base64 拿到口令，明文 http 不再放行
// （内网 NAS 若必须明文 http，属产品决策项，见审计文档 SEC-16-06 的二次确认方案）。

/** 轻请求（exists/PROPFIND/mkdir/delete）：20s */
const TIMEOUT_LIGHT_MS = 20_000
/** 连接测试：15s（用户在设置页等待，快速失败） */
const TIMEOUT_TEST_MS = 15_000
/** 上传/下载整包：10min（家用上行带宽传几十 MB 备份可能很慢） */
const TIMEOUT_TRANSFER_MS = 600_000
/** 单次传输体积上限 500MB：getFileContents 整包进内存，超过即用法异常 */
const MAX_TRANSFER_BYTES = 500 * 1024 * 1024

function timeoutSignal(ms: number): AbortSignal {
  return AbortSignal.timeout(ms)
}

/** 上传前体积预检（避免把超大缓冲推到一半才失败） */
export function assertUploadSize(data: Buffer): void {
  if (data.length > MAX_TRANSFER_BYTES) {
    throw new Error(`备份体积 ${(data.length / 1024 / 1024).toFixed(0)}MB 超过 ${MAX_TRANSFER_BYTES / 1024 / 1024}MB 上限`)
  }
}

/** 下载后体积校验（注：此时响应已缓冲，本检查防的是后续处理被错误巨文件拖垮） */
export function assertDownloadSize(buf: Buffer): Buffer {
  if (buf.length > MAX_TRANSFER_BYTES) {
    throw new Error(`远端文件体积 ${(buf.length / 1024 / 1024).toFixed(0)}MB 超过 ${MAX_TRANSFER_BYTES / 1024 / 1024}MB 上限，已中止`)
  }
  return buf
}

export function remotePath(dir: string | undefined, filename: string): string {
  const prefix = dir ? dir.replace(/\/+$/, '') : ''
  // uploadBuffer / downloadFile / deleteFile 都直接走这里（而非 fullRemotePath）：
  // '..' 不经过校验时 WebDAV DELETE 会以 Depth: infinity 删掉上级集合，必须在拼接前统一挡住。
  if (/^[/\\]/.test(filename)) throw new Error(`非法路径（绝对路径）: ${filename}`)
  const stripped = filename.replace(/^\/+/, '')
  // 先用原始段挡 '..'（归一化会把 'sub/../secret' 折叠成 'secret' 从而掩盖危险输入）
  if (stripped.split('/').some((seg) => seg === '..')) {
    throw new Error(`非法路径（.. 穿越）: ${filename}`)
  }
  const normalized = path.posix.normalize(stripped)
  if (!normalized || normalized === '.' || path.posix.isAbsolute(normalized) || normalized.startsWith('..')) {
    throw new Error(`非法路径（穿越或空名）: ${filename}`)
  }
  for (const seg of normalized.split('/').filter(Boolean)) validateRelPathSegment(seg, filename)
  return prefix ? `${prefix}/${normalized}` : normalized
}

/**
 * 体检第四批 F2：验证相对路径是受限的、不含穿越或编码穿越。
 * 允许的：正常段（'a', 'b-c', '中文'）、'.'（当前目录）。
 * 拒绝的：绝对路径、'..'、'%2e' / '%2E'（编码穿越）、空段（重复分隔符）。
 */
function validateRelPathSegment(seg: string, full: string): void {
  if (!seg) throw new Error(`非法路径（空段）: ${full}`)
  if (seg === '.') return
  if (seg === '..') throw new Error(`非法路径（.. 穿越）: ${full}`)
  // 编码穿越：%2e（点）/%2f（斜杠）/%5c（反斜杠），任意位置 + 大小写 + 双编码 %252e 等；
  // 此前只挡段首的 %2e/%3e，像 'a%2fb'（服务端解码成目录分隔）与 'x%252e%252e' 都能溜过去
  if (/%((?:25)*)(?:2e|2f|5c)/i.test(seg)) throw new Error(`非法路径（编码穿越）: ${full}`)
  // 段内也不能包含 / 或 \ 等分隔符
  if (/[/\\]/.test(seg)) throw new Error(`非法路径（含分隔符）: ${full}`)
}

/** 远端完整相对路径（directory 前缀 + 相对名，相对名可含子目录） */
export function fullRemotePath(creds: WebDAVCredentials, relName: string): string {
  // 体检第四批 F2：先规范化再校验，把所有穿越/编码穿越/绝对路径都拒掉。
  const stripped = relName.replace(/^\/+/, '')
  // V4-Iter-613：与 remotePath 同口径，归一化前先用原始段挡 '..'（否则 'blobs/../secret'
  // 会被 normalize 折叠成 'secret'，绕过穿越校验后访问/删除目录前缀下的任意文件）
  if (stripped.split('/').some((seg) => seg === '..')) {
    throw new Error(`非法路径（.. 穿越）: ${relName}`)
  }
  const normalized = path.posix.normalize(stripped)
  if (path.posix.isAbsolute(normalized)) throw new Error(`非法路径（绝对路径）: ${relName}`)
  if (normalized.startsWith('..')) throw new Error(`非法路径（.. 穿越）: ${relName}`)
  const parts = normalized.split('/').filter(Boolean)
  for (const seg of parts) validateRelPathSegment(seg, relName)
  return remotePath(creds.directory, normalized)
}

async function buildClient(creds: WebDAVCredentials): Promise<WebDAVClient> {
  // 显式协议白名单：node-fetch 本身只支持 http(s)，提前校验给出可读错误，
  // 也防止未来底层更换后 file:/自定义协议被意外放行
  let parsed: URL
  try {
    parsed = new URL(creds.url)
  } catch {
    throw new Error('WebDAV 地址无效')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`WebDAV 仅支持 http/https 协议（收到 ${parsed.protocol}）`)
  }
  // SEC-16-06：Basic(base64) 在明文 http 上等于把账号口令公开传输（口令是长期凭据，
  // 不是临时内容），与 provider 侧口径对齐——仅本机回环放行 http，其余强制 https。
  const isLoopback = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(parsed.hostname)
  if (parsed.protocol === 'http:' && !isLoopback) {
    throw new Error('WebDAV 地址必须使用 https（仅本机回环允许 http）：明文 http 会以 Basic(base64) 明文携带账号口令')
  }
  const { createClient, AuthType } = await loadWebdav()
  // AuthType.Auto：先带 Basic 头发出；服务端若回 401 + `WWW-Authenticate: Digest`
  // 由包自动改用 Digest 重发同一请求（坚果云等只认 digest，内网 NAS 多为 basic）。
  // 凭据一律走顶层 username/password——包里不存在 credentials 这个选项。
  return createClient(creds.url, {
    username: creds.username,
    password: creds.password,
    authType: AuthType.Auto
  })
}

// ─── 导出 API ────────────────────────────────────────────────────

export async function testConnection(
  creds: WebDAVCredentials
): Promise<{ ok: boolean; message?: string }> {
  try {
    const client = await buildClient(creds)
    const exists = await client.exists('/', { signal: timeoutSignal(TIMEOUT_TEST_MS) })
    return exists ? { ok: true } : { ok: false, message: '目录不可访问' }
  } catch (e) {
    const name = e instanceof Error ? e.name : ''
    const msg = name === 'TimeoutError' || name === 'AbortError'
      ? '连接超时（15s）'
      : (e instanceof Error && e.message ? e.message : '连接失败')
    return { ok: false, message: msg }
  }
}

export async function uploadBuffer(
  creds: WebDAVCredentials,
  data: Buffer,
  filename: string
): Promise<void> {
  const client = await buildClient(creds)
  assertUploadSize(data)
  // 先校验路径拼接，再做 createDirectory 的远端副作用：此前非法文件名会在拒之前先打一发建目录请求
  const p = remotePath(creds.directory, filename)
  // 确保远端目录存在
  if (creds.directory) {
    try { await client.createDirectory(creds.directory, { signal: timeoutSignal(TIMEOUT_LIGHT_MS) }) } catch { /* 已存在 */ }
  }
  await client.putFileContents(p, data, { overwrite: true, signal: timeoutSignal(TIMEOUT_TRANSFER_MS) })
}

export async function downloadFile(
  creds: WebDAVCredentials,
  filename: string
): Promise<Buffer> {
  const client = await buildClient(creds)
  const p = remotePath(creds.directory, filename)
  // 未启用 details 选项，返回体只可能是 Buffer / string / ArrayBuffer
  const content = (await client.getFileContents(p, { signal: timeoutSignal(TIMEOUT_TRANSFER_MS) })) as
    | Buffer
    | string
    | ArrayBuffer
  if (Buffer.isBuffer(content)) return assertDownloadSize(content)
  if (typeof content === 'string') return assertDownloadSize(Buffer.from(content))
  return assertDownloadSize(Buffer.from(content))
}

/**
 * 把包名里那串时间戳还原成毫秒。两个世代的名字都要认：
 * 现在产出的 `pocketai-backup-2026-10-25T031200123Z.zip`（`toISOString().replace(/[:.]/g,'')`）、
 * 早期与注释里的紧凑写法 `pocketai-backup-20260920T032000Z.zip`，以及用户手放的 `...-2026-10-25.zip`。
 * 越界的月／日一律拒（`Date.UTC` 会静默进位，进位＝编一个不存在的时间）。
 */
export function mtimeFromBackupName(name: string): number {
  const m = /(\d{4})-?(\d{2})-?(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?(\d{1,3})?Z?/.exec(name)
  if (!m) return NaN
  const [, y, mo, d, hh, mm, ss, ms] = m
  const [Y, MO, D, H, MI, S] = [Number(y), Number(mo), Number(d), Number(hh ?? 0), Number(mm ?? 0), Number(ss ?? 0)]
  if (MO < 1 || MO > 12 || D < 1 || D > 31 || H > 23 || MI > 59 || S > 60) return NaN
  // 月内天数校验：Date.UTC(2026,1,31) 会静默进位成 3 月 3 日（2 月 30/31、4 月 31 日、平年 2/29 都造出假时间）
  const probe = new Date(Date.UTC(Y, MO - 1, D))
  if (probe.getUTCFullYear() !== Y || probe.getUTCMonth() !== MO - 1 || probe.getUTCDate() !== D) return NaN
  return Date.UTC(Y, MO - 1, D, H, MI, S, Number((ms ?? '0').padEnd(3, '0')))
}

/**
 * §327：服务器那格 GetLastModified 有三种形状（探针 `data/tmp/probe-327.mjs` 走的是仓里真 webdav@5.11 的解析器）：
 * 标准串、**空元素**（解析成 `''`）、**带属性的元素**（RFC 里 `xml:lang` 合法，解析成对象）——
 * 后两种 `new Date(...)` 得 NaN，而一条 NaN 会被 sort 当成"与谁都相等"，
 * 于是轮转把**最新的两份**列进删除名单、「恢复最新一份」指向最旧那份。
 * 所以：解析不出来就用我们自己写进包名的时间戳兜；还兜不住才留 NaN，交给下游"不可判就不删"那道闸。
 */
function toMtime(lastmod: unknown, name: string): number {
  const fromServer = typeof lastmod === 'string' ? Date.parse(lastmod) : NaN
  return Number.isFinite(fromServer) ? fromServer : mtimeFromBackupName(name)
}

/**
 * 同一族的第二条：包装层是 `parseInt(rawSize,10)`，元素带属性时它也是 NaN。
 * `?? 0` 只挡 null／undefined，挡不住 NaN ⇒ 界面上会出现「NaN KB」（§217 那句「已打包 NaN MB」的同族）。
 * 这里把 NaN 原样留给界面（那一格空着），不贴一个假的 0。
 */
function toSize(size: number | undefined): number {
  return typeof size === 'number' && Number.isFinite(size) ? size : NaN
}

export async function listFiles(creds: WebDAVCredentials): Promise<BackupFile[]> {
  const client = await buildClient(creds)
  const dir = creds.directory ?? '/'
  const entries = (await client.getDirectoryContents(dir, {
    signal: timeoutSignal(TIMEOUT_LIGHT_MS)
  })) as RemoteDirEntry[]
  // §353：顺序走 shared 那一份唯一口径（判不出时间的那份沉底）。裸 `b.mtime - a.mtime` 一遇 NaN 就返回
  // NaN ⇒ 引擎按"相等"处理，整表顺序悄悄交给服务器返回顺序；下游两处各自守过（完整性校验走
  // pickLatestBackup、轮转先剔 NaN），唯独设置页那张列表把返回顺序当"从新到旧"显示，所以在这里就排对。
  return sortBackupsNewestFirst(
    entries
      // 真实服务器的 filename 是相对站点根的路径（如 /PocketAI/pocketai-backup-….zip），
      // 前缀必须按末段文件名判定，否则 listFiles 恒为空（轮转/完整性校验/设置页全部失效）
      .map((e) => ({ e, name: e.filename.split(/[\\/]/).pop() ?? e.filename }))
      .filter(
        ({ e, name }) =>
          e.type === 'file' &&
          (name.startsWith('pocketai-backup-') || name.startsWith('pocketai-inc-'))
      )
      .map(({ e, name }) => {
        const encrypted = name.endsWith('.enc.zip') || name.endsWith('.json.enc')
        return {
          name,
          size: toSize(e.size),
          mtime: toMtime(e.lastmod, name),
          encrypted,
          kind: name.startsWith('pocketai-inc-') ? ('incremental' as const) : ('full' as const)
        }
      })
  )
}

// ─── 增量备份：内容寻址 blob 存取 ──────────────────────────────────

/**
 * 远端相对路径（可含 blobs/ 子目录）的对象存在性（HEAD/PROPFIND）。
 *
 * §381：原来任何错都塌成 `false`（＝「远端没有」），于是「没问出来」被记成「问过了、没有」
 * ⇒ 去重整片失效、已存在的 blob 重传，而账面上只留一句「跳过 0 个」，看着像云端一份都没有。
 * 所以「不知道」单独留一档，交给消费面表态（它并没有谎报哪个数字——上传确实发生了）。
 */
export type RemoteExistence = 'exists' | 'absent' | 'unknown'

export async function remoteExists(
  creds: WebDAVCredentials,
  relName: string
): Promise<RemoteExistence> {
  const client = await buildClient(creds)
  try {
    return (await client.exists(fullRemotePath(creds, relName), { signal: timeoutSignal(TIMEOUT_LIGHT_MS) }))
      ? 'exists'
      : 'absent'
  } catch {
    return 'unknown'
  }
}

/**
 * 上传到相对路径（可含子目录，如 blobs/att-xxx.enc）；
 * 自动创建配置目录与所有父级子目录
 */
export async function uploadRemoteBuffer(
  creds: WebDAVCredentials,
  data: Buffer,
  relName: string
): Promise<void> {
  const client = await buildClient(creds)
  assertUploadSize(data)
  // 先校验完整路径（.. 穿越 / 绝对路径 / 编码穿越全拒），再逐级建目录：
  // 此前先拿未校验的 relName 去 createDirectory，`../evil/blob` 会在 putFileContents 报错前先发出建目录请求
  const target = fullRemotePath(creds, relName)
  const relNormalized = path.posix.normalize(relName.replace(/^\/+/, ''))
  const dirs: string[] = []
  if (creds.directory) dirs.push(creds.directory)
  const slashIdx = relNormalized.lastIndexOf('/')
  if (slashIdx >= 0) {
    const subParts = relNormalized.slice(0, slashIdx).split('/').filter(Boolean)
    let acc = creds.directory ? creds.directory.replace(/\/+$/, '') : ''
    for (const part of subParts) {
      acc = acc ? `${acc}/${part}` : part
      dirs.push(acc)
    }
  }
  for (const d of dirs) {
    try {
      await client.createDirectory(d, { signal: timeoutSignal(TIMEOUT_LIGHT_MS) })
    } catch {
      /* 已存在 */
    }
  }
  await client.putFileContents(target, data, {
    overwrite: true,
    signal: timeoutSignal(TIMEOUT_TRANSFER_MS)
  })
}

/** 下载相对路径（可含子目录）的对象 */
export async function downloadRemoteFile(
  creds: WebDAVCredentials,
  relName: string
): Promise<Buffer> {
  const client = await buildClient(creds)
  // 未启用 details 选项，返回体只可能是 Buffer / string / ArrayBuffer
  const content = (await client.getFileContents(fullRemotePath(creds, relName), {
    signal: timeoutSignal(TIMEOUT_TRANSFER_MS)
  })) as Buffer | string | ArrayBuffer
  if (Buffer.isBuffer(content)) return assertDownloadSize(content)
  if (typeof content === 'string') return assertDownloadSize(Buffer.from(content))
  return assertDownloadSize(Buffer.from(content))
}

export async function deleteFile(creds: WebDAVCredentials, filename: string): Promise<void> {
  const client = await buildClient(creds)
  const p = remotePath(creds.directory, filename)
  await client.deleteFile(p, { signal: timeoutSignal(TIMEOUT_LIGHT_MS) })
}
