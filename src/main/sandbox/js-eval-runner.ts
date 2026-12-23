// js_eval 执行器（V2 批次八）
//
// 隐藏 sandbox BrowserWindow + webContents.executeJavaScript：
//  - sandbox:true 渲染进程无 Node 面（无 require / process / Node globals）
//  - 禁弹窗（setWindowOpenHandler deny）与禁导航（will-navigate preventDefault），
//    并在执行前校验仍处于初始 data: 空白页，防止代码把执行环境偷换到远程页面
//  - **执行层禁网（SEC-17）**：窗口跑在独立的临时 partition 上，该 session 的
//    onBeforeRequest 直接 cancel 一切非 data:/about: 请求。此前只靠 CSP 声明「无网络」，
//    而 CSP 是经 onHeadersReceived 注入的——data: 文档没有响应头，拿不到 CSP，
//    沙箱内 new Image().src / fetch 仍可作无审批外发通道
//  - 代码经 JSON.stringify 作为纯字符串字面量传给页面内 AsyncFunction 构造器执行
//    （语义与「异步 IIFE 函数体」一致：可用 return / await，且无任何结构逃逸面），
//    结果在页面内先做 JSON 序列化（不可克隆对象不出沙箱）
//  - 5s 超时：超时后 destroy 窗口并重建（防死循环与状态污染），下一次调用自动用新窗口
//  - 支持 AbortSignal（Agent 中止时立即销毁窗口）
//  - 结果截断 2000 字符（后缀计入预算）；并发调用经模块级队列串行执行
import { BrowserWindow, session } from 'electron'
import { errMsg } from '../error'

const EVAL_TIMEOUT_MS = 5_000
const MAX_RESULT_CHARS = 2000
/** 沙箱专用临时 partition（不加 persist: 前缀 = 内存态，不落盘、与主窗口 session 隔离） */
const SANDBOX_PARTITION = 'pocketai-sandbox'

/**
 * 沙箱窗口允许的资源 URL（纯函数，导出供单测钉住）：
 * 只放行自举用的 data: 空白页与 about:blank，其余（http/https/ws/file/blob:…）一律拒绝。
 */
export function isAllowedSandboxUrl(url: string): boolean {
  const u = String(url ?? '')
  return u.startsWith('data:') || u === 'about:blank' || u === ''
}

let networkGuardInstalled = false

/**
 * 给沙箱 partition 挂一次性网络守卫（幂等；partition 与窗口一一独立但 session 共享）。
 * 导出只为让用例能拿到**真注册进去的那个回调**去喂 URL——
 * 此前 `isAllowedSandboxUrl` 有 6 例，但"webRequest 真的被挂上、cancel 真的回给 Chromium"零覆盖。
 */
export function ensureNetworkGuard(): void {
  if (networkGuardInstalled) return
  const ses = session.fromPartition(SANDBOX_PARTITION)
  ses.webRequest.onBeforeRequest((details, callback) => {
    callback(isAllowedSandboxUrl(details.url) ? { cancel: false } : { cancel: true })
  })
  // 双保险：沙箱不需要任何 Chromium 权限（媒体/通知/剪贴板等）
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  ses.setPermissionCheckHandler(() => false)
  // 内存态 partition 在最后一个 WebContents 销毁后可能被 Electron 回收重建：
  // 不监听 destroyed 复位标志，下一次拿到的新 session 就没有守卫（SEC-17 静默失效）
  ;(ses as unknown as { on?: (event: string, listener: () => void) => void }).on?.('destroyed', () => {
    networkGuardInstalled = false
  })
  networkGuardInstalled = true
}

let win: BrowserWindow | null = null
let ready: Promise<void> | null = null

function ensureWindow(): { w: BrowserWindow; readyPromise: Promise<void> } {
  if (win && !win.isDestroyed() && ready) {
    return { w: win, readyPromise: ready }
  }
  // 先装守卫再建窗口：确保窗口发起的第一次资源加载就被纳入拦截
  ensureNetworkGuard()
  const w = new BrowserWindow({
    show: false,
    width: 1,
    height: 1,
    webPreferences: {
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
      // 独立 session 才能挂只属于沙箱的网络守卫（不影响主窗口的正常资源加载）
      partition: SANDBOX_PARTITION
      // 无 preload：纯空白沙箱页
    }
  })
  // 执行代码若能 window.open 或把窗口导航到远程页，
  // 后续 executeJavaScript 就会落入远程页主世界——必须双保险封死
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  w.webContents.on('will-navigate', (e) => e.preventDefault())
  win = w
  ready = w
    .loadURL('data:text/html;charset=utf-8,%3C!DOCTYPE%20html%3E%3Chtml%3E%3C%2Fhtml%3E')
    .then(
      () => undefined,
      (err) => {
        // loadURL 失败即销毁：避免坏窗口与 rejected promise 被永久缓存，导致 js_eval 从此不可用
        if (win === w) destroyWindow()
        throw err
      }
    )
  return { w, readyPromise: ready }
}

function destroyWindow(): void {
  ready = null
  if (win && !win.isDestroyed()) win.destroy()
  win = null
}

export function cut(s: string, max = MAX_RESULT_CHARS): string {
  if (s.length <= max) return s
  const suffix = `\n…（截断，共 ${s.length} 字符）`
  let end = Math.max(0, max - suffix.length)
  // 截断点落在代理对高半区时退一位，避免切出孤立代理项（JSON/IPC 序列化会变乱码）
  const code = s.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end--
  return s.slice(0, end) + suffix
}

/**
 * 特殊值标注：JSON 原生会把 undefined 键丢掉、NaN/Infinity 变 null、BigInt 直接抛错。
 * 这里显式标注类型，避免"数据处理"场景下静默篡改结果。
 * 必须是无闭包的纯函数——源码会被 toString() 注入沙箱页面执行，因此不能引用模块级变量。
 */
export function tagSpecialValue(v: unknown): unknown {
  if (v === undefined) return { $type: 'undefined' }
  if (typeof v === 'number' && !Number.isFinite(v)) {
    return { $type: Number.isNaN(v) ? 'NaN' : v > 0 ? 'Infinity' : '-Infinity' }
  }
  if (typeof v === 'bigint') return { $type: 'bigint', value: v.toString() }
  if (typeof v === 'function') return { $type: 'function' }
  if (typeof v === 'symbol') return { $type: 'symbol', value: String(v) }
  return v
}

/**
 * 把执行结果序列化成 JSON 文本（同一份源码由 toString() 注入沙箱页面执行，必须无闭包）：
 * - 环只按**祖先链**判定：数组里同一对象引用两次（DAG）照常展开，不再被误标 circular；
 * - Map/Set/RegExp/TypedArray/DataView/ArrayBuffer/Error 显式 $type 标注（此前静默变 {} / 键值对象）；
 * - undefined / NaN / Infinity / BigInt / function / symbol 沿用既有 $type 口径；
 * - 超过 64 层标注 depth-limit，防深嵌套把页面栈打爆。
 */
export function serializeEvalResult(value: unknown): string {
  const ancestors: object[] = []
  const step = (v: unknown, depth: number): unknown => {
    if (v === undefined) return { $type: 'undefined' }
    if (typeof v === 'number') {
      return Number.isFinite(v)
        ? v
        : { $type: Number.isNaN(v) ? 'NaN' : v > 0 ? 'Infinity' : '-Infinity' }
    }
    if (typeof v === 'bigint') return { $type: 'bigint', value: v.toString() }
    if (typeof v === 'function') return { $type: 'function' }
    if (typeof v === 'symbol') return { $type: 'symbol', value: String(v) }
    if (v === null || typeof v !== 'object') return v
    if (depth > 64) return { $type: 'depth-limit' }
    const obj = v as Record<string, unknown>
    const kind = Object.prototype.toString.call(v)
    if (kind === '[object Date]') {
      const t = (v as Date).getTime()
      return Number.isFinite(t) ? (v as Date).toISOString() : { $type: 'date', value: 'Invalid Date' }
    }
    if (ancestors.indexOf(v) >= 0) return { $type: 'circular' }
    ancestors.push(v)
    try {
      if (kind === '[object Map]') {
        const entries: unknown[] = []
        ;(v as Map<unknown, unknown>).forEach((val, key) => {
          entries.push([step(key, depth + 1), step(val, depth + 1)])
        })
        return { $type: 'map', entries }
      }
      if (kind === '[object Set]') {
        const values: unknown[] = []
        ;(v as Set<unknown>).forEach((val) => {
          values.push(step(val, depth + 1))
        })
        return { $type: 'set', values }
      }
      if (kind === '[object RegExp]') return { $type: 'regexp', value: String(v) }
      if (kind === '[object ArrayBuffer]') {
        return { $type: 'arraybuffer', bytes: (v as ArrayBuffer).byteLength }
      }
      if (kind === '[object DataView]') return { $type: 'dataview', bytes: (v as DataView).byteLength }
      if (kind === '[object Promise]') return { $type: 'promise' }
      if (kind === '[object WeakMap]') return { $type: 'weakmap' }
      if (kind === '[object WeakSet]') return { $type: 'weakset' }
      if (kind === '[object Error]') {
        return {
          $type: 'error',
          name: String(obj.name ?? 'Error'),
          message: String(obj.message ?? '')
        }
      }
      if (ArrayBuffer.isView(v)) {
        const name =
          (v as { constructor?: { name?: string } }).constructor?.name ?? 'TypedArray'
        return {
          $type: 'typedarray',
          name,
          value: Array.from(v as unknown as ArrayLike<number>)
        }
      }
      if (typeof obj.toJSON === 'function') {
        return step((obj.toJSON as () => unknown)(), depth + 1)
      }
      if (Array.isArray(v)) return v.map((item) => step(item, depth + 1))
      const out: Record<string, unknown> = {}
      for (const k of Object.keys(obj)) out[k] = step(obj[k], depth + 1)
      return out
    } finally {
      ancestors.pop()
    }
  }
  const json = JSON.stringify(step(value, 0))
  return json === undefined ? '{"$type":"undefined"}' : json
}

async function doRunEval(code: string, signal?: AbortSignal): Promise<string> {
  const src = String(code ?? '')
  if (!src.trim()) throw new Error('code 不能为空')

  // 页面内执行脚本：JSON.stringify(src) 把用户代码嵌入为纯字符串字面量（无结构逃逸面），
  // AsyncFunction 保持「异步函数体」语义；执行 → 序列化 → { ok, text | error }
  const pageScript = `(async () => {
    try {
      const __AsyncFunction = (async function () {}).constructor;
      const __serialize = ${serializeEvalResult.toString()};
      const __fn = new __AsyncFunction(${JSON.stringify(src)});
      const __result = await __fn();
      return { ok: true, text: __serialize(__result) };
    } catch (__err) {
      return { ok: false, error: String((__err && __err.message) || __err) };
    }
  })()`

  return new Promise<string>((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void) => {
      if (!settled) {
        settled = true
        cleanup()
        fn()
      }
    }
    const timer = setTimeout(() => {
      // 超时销毁窗口：防死循环占用与状态污染；下次调用重建
      destroyWindow()
      finish(() => reject(new Error(`执行超时（${EVAL_TIMEOUT_MS / 1000}s），沙箱已重置`)))
    }, EVAL_TIMEOUT_MS)
    const onAbort = () => {
      destroyWindow()
      finish(() => reject(new Error('已中止')))
    }
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    if (signal?.aborted) {
      finish(() => reject(new Error('已中止')))
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      const { w, readyPromise } = ensureWindow()
      readyPromise
        .then(() => {
          // 兜底校验：确认仍在初始 data: 空白页（will-navigate 已拦截导航，此处防漏网）
          const url = w.webContents.getURL()
          if (url && !url.startsWith('data:')) {
            destroyWindow()
            throw new Error('沙箱窗口状态异常，已重置')
          }
          return w.webContents.executeJavaScript(pageScript, false)
        })
        .then((r) => {
          const res = r as { ok: boolean; text?: string; error?: string } | null
          if (res && res.ok) {
            finish(() => resolve(cut(String(res.text ?? 'undefined'))))
          } else {
            finish(() => reject(new Error(res?.error || '沙箱执行失败')))
          }
        })
        .catch((err) => {
          // 窗口被超时/中止销毁时 executeJavaScript 会 reject——settle 已被占用则无副作用
          finish(() => reject(new Error(`沙箱执行失败: ${errMsg(err)}`)))
        })
    } catch (err) {
      finish(() => reject(new Error(`沙箱执行失败: ${errMsg(err)}`)))
    }
  })
}

// 模块级互斥队列：并发调用串行执行，
// 避免共享窗口时一次超时/中止连带销毁他人在途执行
let evalQueue: Promise<unknown> = Promise.resolve()

export function runJsEval(code: string, signal?: AbortSignal): Promise<string> {
  const run = evalQueue.then(() => doRunEval(code, signal))
  // 队尾吞错：一次失败不阻塞后续调用
  evalQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}
