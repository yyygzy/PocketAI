// 主进程 catch 异常收口（中性模块，services 层不应依赖 ipc/safe-handle）。
// errMsg：unknown 异常 → 可展示文本，禁止再用 (e as Error).message 不安全断言
//   （throw 字符串/非 Error 值时断言取到 undefined，错误信息直达用户或日志丢失）。
// isAbortError：AbortController 中止在 Node 与 fetch（undici）里抛出的错误
//   名字可能是 AbortError / TimeoutError / DOMException，统一判定。
/** fs 系统错误码 → 人话文案（key 为 Node fs 错误码） */
const CODE_MAP: Record<string, string> = {
  ENOSPC: '磁盘空间不足，请清理后再试',
  EPERM: '没有权限访问这个文件或目录',
  EACCES: '没有权限访问这个文件或目录',
  EBUSY: '文件被其他程序占用，请关闭后再试',
  ENOENT: '文件或目录不存在',
  EISDIR: '这是一个目录，不是文件',
}

/** SQLite message 关键词 → 人话文案（在 message 字符串里 includes 匹配） */
const SQLITE_MSG_MAP: Array<[string, string]> = [
  ['database is locked', '数据库忙，请稍后重试'],
  ['database disk image is malformed', '数据库文件已损坏'],
  ['file is not a database', '文件不是有效的数据库（可能加密方式不对）'],
]

/** 可选 path 截断：超过 80 字符砍尾部 */
function truncatePath(p: string): string {
  return p.length > 80 ? p.slice(0, 80) + '…' : p
}

/** unknown 异常 → 可展示的错误文本：Error 取 message，原始字符串直接用，其余走 fallback。
 * 两层人话翻译：① fs/code → 文案；② SQLite 关键词 → 文案。Error 可能是 SqliteError
 * 等跨 realm 对象（非 instanceof Error 但有 code/message/path 属性），也一并处理。 */
export function errMsg(e: unknown, fallback = '未知错误'): string {
  // 不管是不是 Error 实例，统一把 code / path / message 取出来，覆盖原生 SqliteError
  // 跨 realm、普通 Error、以及 vmThreads 池里诞生的任何带这几个属性的错误对象。
  const any = e as {
    code?: unknown
    path?: unknown
    message?: unknown
  } | null | undefined

  const code = typeof any?.code === 'string' ? any.code : undefined
  const path = typeof any?.path === 'string' ? any.path : undefined
  const msg = typeof any?.message === 'string' && any.message ? any.message : undefined

  // 1) fs 错误码优先命中（ENOSPC 附带 path，其余仅人话文案）
  // 查表只看自有属性：跨 realm 错误的 code 可能是 'constructor'/'toString' 等原型链属性
  const human = code && Object.prototype.hasOwnProperty.call(CODE_MAP, code) ? CODE_MAP[code] : undefined
  if (human) {
    if (code === 'ENOSPC' && path) return `${human}: ${truncatePath(path)}`
    return human
  }

  // 2) SQLite message 关键词匹配
  if (msg) {
    for (const [keyword, human] of SQLITE_MSG_MAP) {
      if (msg.includes(keyword)) return human
    }
    return msg
  }

  // 3) 兜底：原始字符串 / fallback
  if (typeof e === 'string' && e) return e
  return fallback
}

/** 是否为主动中止（AbortSignal.abort / 超时 abort）抛出的错误 */
export function isAbortError(e: unknown): boolean {
  // DOMException 在 Node/Chromium 里既可能是主动 AbortError，也可能是
  // AbortSignal.timeout() 到期的 TimeoutError。旧写法对 DOMException 只认前者，
  // 导致绘图 120s 超时的专用文案分支永远不可达、还会把所有 Key 重试一遍。
  if (e instanceof DOMException) return e.name === 'AbortError' || e.name === 'TimeoutError'
  return e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError')
}
