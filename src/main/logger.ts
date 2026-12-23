// 主进程统一日志
//
// - 级别：debug < info < warn < error
//   开发（未打包）默认 debug，打包后默认 info；可用环境变量 MOXIA_LOG_LEVEL 覆盖
// - 输出：控制台带级别标签与时间戳；打包后同步落盘 userData/logs/main.log
//   文件超过 1MB 时滚动（main.log → main.old.log），避免无限增长
// - 落盘内容统一经 security/log-redact 处理：敏感键名的值替换为 [redacted]，
//   字符串参数再跑一遍 audit-redact 的文本级规则（errMsg(e) 这类自由文本），
//   超长字符串按长度截断（日志目录可能在便携盘上，见 SEC-14）
// - 日志路径解析失败（如 electron 未就绪、测试环境打桩）时自动禁落盘，绝不抛错影响业务

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { inspect } from 'node:util'
import { capLogString, redactLogValue } from './security/log-redact'
import { redactSecretsInText } from './security/audit-redact'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const LEVEL_ORDER: readonly LogLevel[] = ['debug', 'info', 'warn', 'error']
const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

const MAX_LOG_BYTES = 1024 * 1024 // main.log 达到 1MB 时滚动

// ANSI 颜色（仅 TTY 控制台使用，不写入文件）
const COLORS: Record<LogLevel, string> = {
  debug: '\x1b[90m', // 灰
  info: '\x1b[36m', // 青
  warn: '\x1b[33m', // 黄
  error: '\x1b[31m' // 红
}
const RESET = '\x1b[0m'

function resolveInitialLevel(): LogLevel {
  const env = process.env.MOXIA_LOG_LEVEL
  if (env && (LEVEL_ORDER as readonly string[]).includes(env)) return env as LogLevel
  try {
    return app.isPackaged ? 'info' : 'debug'
  } catch {
    return 'info'
  }
}

let currentLevel: LogLevel = resolveInitialLevel()

/** 运行时调整日志级别（设置页/调试开关可复用） */
export function setLogLevel(level: LogLevel): void {
  currentLevel = level
}

export interface Logger {
  debug(...args: unknown[]): void
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

/**
 * 创建带模块标签的 logger，输出形如：
 *   2026-09-23 16:46:39 INFO  [backup] 本地备份完成
 */
export function createLogger(scope: string): Logger {
  const tag = `[${scope}]`
  return {
    debug: (...args: unknown[]) => emit('debug', tag, args),
    info: (...args: unknown[]) => emit('info', tag, args),
    warn: (...args: unknown[]) => emit('warn', tag, args),
    error: (...args: unknown[]) => emit('error', tag, args)
  }
}

// ─── 内部实现 ────────────────────────────────────────────────────────────

function timestamp(): string {
  const d = new Date()
  const p = (n: number, len = 2) => String(n).padStart(len, '0')
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  )
}

function formatArgs(args: unknown[]): string {
  return args
    .map((a) => {
      // 先脱敏再截断：反过来的话跨在 2000 边界的密钥会被切半截，规则再也拼不回原形态。
      if (typeof a === 'string') return capLogString(redactSecretsInText(a))
      if (a instanceof Error) {
        return capLogString(redactSecretsInText(a.stack ?? `${a.name}: ${a.message}`))
      }
      try {
        // 结构体参数先按敏感键名脱敏 + 长串封顶再序列化（SEC-14，日志可能落在便携盘）。
        // redactLogValue 对 Buffer/Map/Set 原样保留交给 inspect，故序列化结果须再脱敏 + 封顶，
        // 防止藏在 Map/Set/Buffer 中的凭据或未有界的大 buffer 直落磁盘。
        return capLogString(
          redactSecretsInText(inspect(redactLogValue(a), { depth: 4, breakLength: 120 })),
          10000
        )
      } catch {
        return capLogString(redactSecretsInText(String(a)))
      }
    })
    .join(' ')
}

function emit(level: LogLevel, tag: string, args: unknown[]): void {
  if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[currentLevel]) return
  const time = timestamp()
  const text = formatArgs(args)
  const label = level.toUpperCase().padEnd(5)

  // 控制台：TTY 下着色
  const sink =
    level === 'warn' ? console.warn : level === 'error' ? console.error : console.log
  if (process.stdout?.isTTY) {
    sink(`${time} ${COLORS[level]}${label}${RESET} ${tag} ${text}`)
  } else {
    sink(`${time} ${label} ${tag} ${text}`)
  }

  appendToFile(`${time} ${label} ${tag} ${text}`)
}

// ─── 文件落盘（惰性初始化，失败自禁用） ──────────────────────────────────

let configuredDir: string | null = null
let logFilePath: string | null | undefined
let fileFailures = 0

/**
 * 指定日志目录（主进程 boot 阶段 ensureDirs 后用 portable.LOGS_DIR 注入，
 * 保证便携版日志落在 exe 同级 data/logs，而非 %APPDATA%）。
 * 未注入时回退 userData/logs。
 */
export function configureLogDir(dir: string): void {
  configuredDir = dir
  logFilePath = undefined
  fileFailures = 0
}

function resolveLogFile(): string | null {
  if (logFilePath !== undefined) return logFilePath
  try {
    const dir = configuredDir ?? path.join(app.getPath('userData'), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    logFilePath = path.join(dir, 'main.log')
  } catch {
    // electron 未就绪 / userData 不可用（测试打桩等）：禁落盘，仅控制台
    logFilePath = null
  }
  return logFilePath
}

function rotateIfNeeded(file: string): void {
  let size = 0
  try {
    size = fs.statSync(file).size
  } catch {
    return // 文件尚不存在，无需滚动
  }
  if (size < MAX_LOG_BYTES) return
  const oldFile = file.replace(/\.log$/, '.old.log')
  try {
    fs.rmSync(oldFile, { force: true })
    fs.renameSync(file, oldFile)
  } catch {
    // 滚动失败（权限/占用）不影响本次写入
  }
}

function appendToFile(line: string): void {
  if (fileFailures >= 3) return
  const file = resolveLogFile()
  if (!file) return
  try {
    rotateIfNeeded(file)
    fs.appendFileSync(file, `${line}\n`)
  } catch {
    fileFailures++
  }
}

// ─── 日志尾部读取 ────────────────────────────────────────────────

/** 单次读取每个文件的字节上限：够覆盖最近的慢事件，又不至于把整块日志读进内存 */
const MAX_TAIL_BYTES = 256 * 1024

/**
 * 读日志尾部若干行，按时间先后返回（先 main.old.log 再 main.log）。
 * 只读尾部 maxBytes 字节，并丢弃首行（截断行）；文件缺失或不可读时返回空数组，绝不抛错。
 * 供主进程内解析使用——日志原文可能含用户数据，不得直接下发渲染层。
 */
export function readLogTail(maxBytes = MAX_TAIL_BYTES): string[] {
  const file = resolveLogFile()
  if (!file) return []
  const limit = Math.min(Math.max(1, maxBytes), MAX_TAIL_BYTES)
  const lines: string[] = []
  for (const logPath of [file.replace(/\.log$/, '.old.log'), file]) {
    let chunk: string
    let start = 0
    try {
      const size = fs.statSync(logPath).size
      if (size === 0) continue
      start = Math.max(0, size - limit)
      const fd = fs.openSync(logPath, 'r')
      try {
        const buf = Buffer.alloc(size - start)
        fs.readSync(fd, buf, 0, buf.length, start)
        chunk = buf.toString('utf8')
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      continue // 文件不存在 / 无权限：跳过该来源
    }
    if (start > 0) {
      const firstNewline = chunk.indexOf('\n')
      if (firstNewline < 0) continue // 尾部只剩一条截断行，无完整行可用
      chunk = chunk.slice(firstNewline + 1)
    }
    for (const line of chunk.split('\n')) {
      if (line.trim() !== '') lines.push(line)
    }
  }
  return lines
}
