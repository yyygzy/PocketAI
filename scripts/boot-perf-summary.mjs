// U-12⑤ 冷启动耗时汇总：从主进程日志（main.log / main.old.log）提取 [perf] 打点，
// 按启动会话分组输出，供冷启动前后对照（U-12 后续各项优化的量化前提）。
//
// 用法：node scripts/boot-perf-summary.mjs [日志目录] [--json] [-n N]
//   日志目录缺省时按平台探测默认数据目录（<DATA_DIR>/logs/main.log）：
//     win32  %APPDATA%/Moxia/logs
//     darwin ~/Library/Application Support/Moxia/logs
//     其余   ~/.config/Moxia/logs
//
// 口径：
// - 主进程打点（boot-perf.ts）：ms 相对主进程 BOOT_T0（模块加载时刻）累计；
// - 渲染端打点（boot: 前缀）：ms 相对渲染 bundle 求值起点（steward PERF_EVENT handler 落盘时带「渲染端相对时标」注记）；
// - 会话切分：以主进程首个打点「目录/日志初始化」为界，每次出现即开新会话。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** 会话切分标记：主进程 boot 的第一个打点（index.ts boot() 开头） */
export const SESSION_START_LABEL = '目录/日志初始化'

const PERF_RE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}).*?\[perf\] (.+?): (\d+)ms/

/**
 * 把日志行数组解析为启动会话列表。
 * @param lines 日志行（时间升序，即文件追加顺序）
 * @returns 会话数组；每项 { start, marks }，start 为该会话首条打点的时间戳
 */
export function parseBootSessions(lines) {
  const sessions = []
  let current = null
  for (const line of lines) {
    const m = PERF_RE.exec(line)
    if (!m) continue
    const [, ts, label, msStr] = m
    if (label === SESSION_START_LABEL || !current) {
      current = { start: ts, marks: [] }
      sessions.push(current)
    }
    current.marks.push({ label, ms: Number(msStr) })
  }
  return sessions
}

function defaultLogDir() {
  const base =
    process.platform === 'win32'
      ? process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
      : process.platform === 'darwin'
        ? path.join(os.homedir(), 'Library', 'Application Support')
        : path.join(os.homedir(), '.config')
  // 1.3.0 安装版数据目录带 data 段（appData/Moxia/data/logs）；便携/开发态在其后
  return path.join(base, 'Moxia', 'data', 'logs')
}

function readLines(logDir) {
  const lines = []
  for (const name of ['main.old.log', 'main.log']) {
    const file = path.join(logDir, name)
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    lines.push(...text.split('\n'))
  }
  return lines
}

function printSession(session, index, total) {
  console.log(`\n── 启动会话 ${index}/${total}（${session.start}）共 ${session.marks.length} 个打点 ──`)
  const width = Math.max(...session.marks.map((m) => m.label.length))
  for (const m of session.marks) {
    console.log(`  ${String(m.ms).padStart(6)}ms  ${m.label.padEnd(width)}`)
  }
}

async function main() {
  const argv = process.argv.slice(2)
  const json = argv.includes('--json')
  const nIdx = argv.indexOf('-n')
  const take = nIdx >= 0 ? Math.max(1, Number(argv[nIdx + 1]) || 1) : 1
  const dirArg = argv.find((a) => !a.startsWith('-') && a !== argv[nIdx + 1])
  const logDir = dirArg ?? defaultLogDir()

  const sessions = parseBootSessions(readLines(logDir))
  if (sessions.length === 0) {
    console.error(`[boot-perf-summary] ${logDir} 下未找到 [perf] 打点（main.log / main.old.log）`)
    process.exit(1)
  }
  const selected = sessions.slice(-take)
  if (json) {
    console.log(JSON.stringify(selected, null, 2))
  } else {
    console.log(`[boot-perf-summary] 日志目录: ${logDir}；会话总数 ${sessions.length}，输出最近 ${selected.length} 个`)
    selected.forEach((s, i) => printSession(s, sessions.length - selected.length + i + 1, sessions.length))
  }
}

// 直接运行才执行 main；被测试 import 时只取解析函数。
// 注意：argv[1] 在测试 runner 下不是本项目脚本路径，pathToFileURL 对任意路径都安全
const isMain = (() => {
  try {
    return !!process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
  } catch {
    return false
  }
})()
if (isMain) void main()
