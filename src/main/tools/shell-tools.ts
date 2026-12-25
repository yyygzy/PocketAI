// 受限终端工具（shell_exec）
//
// 安全边界：
//  1. 仅在「已设置 Agent 工作目录 + 策略开关开启」时动态注册；
//  2. cwd 锚定工作目录，子目录参数复用 fs 工具同款穿越守卫；
//  3. 命令经分类器三档判定：allow 直跑 / confirm 需用户审批 / deny 黑名单硬拒；
//  4. 超时杀整个进程树（Win taskkill /T，POSIX 进程组）；输出按 32KB 截断。
// 本工具不是 OS 沙箱：批准的命令以应用自身权限运行。
import { spawn } from 'node:child_process'
import type { BuiltinTool } from './builtin'
import type { ShellPolicy } from '../../shared/types'
import type { ToolPolicyReasonCode } from '../../shared/tool-policy-reasons'
import { getWorkspaceDir, resolveWorkspacePath } from './fs-tools'
import { getShellConfig } from './shell-config'
import { errMsg } from '../error'

export type CommandDecision = 'allow' | 'confirm' | 'deny'

export interface CommandClassification {
  decision: CommandDecision
  /** 稳定 reason code，渲染端映射 i18n */
  reason?: string
  /** confirm 时的风险档；danger 会禁用「本次会话总是允许」 */
  risk?: 'danger'
  /** 强制逐次确认：跳过会话白名单，且弹窗不提供「总是允许」 */
  forceConfirm?: boolean
}

/**
 * 策略屏与分类器共用的原因码：这里定义一次，`classifyCommand`／`classifyShellArgs` 只引用常量，
 * 屏上列出的事项因此不可能与真正执行用的规则漂开。
 */
const REASON_ROOT_DELETE: ToolPolicyReasonCode = 'BLOCKED_ROOT_DELETE'
const REASON_OUTSIDE: ToolPolicyReasonCode = 'DANGEROUS_OUTSIDE'
const REASON_REQUIRES_CONFIRM: ToolPolicyReasonCode = 'REQUIRES_CONFIRM'
// SEC-16-05 两条新规则各有独立原因码（裸设备抹除 / 删卷影副本），
// 与「整盘擦除」「删系统目录」在策略屏上分开呈现；联合类型 + 四语映射同步收口。
const REASON_RAW_DEVICE: ToolPolicyReasonCode = 'BLOCKED_RAW_DEVICE'
const REASON_SHADOW_DELETE: ToolPolicyReasonCode = 'BLOCKED_SHADOW_DELETE'

const DEFAULT_TIMEOUT_MS = 30_000
const MIN_TIMEOUT_MS = 10_000
const MAX_TIMEOUT_MS = 120_000
const MAX_OUTPUT_CHARS = 32 * 1024 // stdout/stderr 各自上限（字符）
// 采集阶段按字节截断的上限：UTF-8 每字符最多 4 字节，留足余量后在解码侧按字符二次截断
const MAX_OUTPUT_BYTES = MAX_OUTPUT_CHARS * 4

/**
 * 解码子进程输出。
 * 中文 Windows 无控制台（管道重定向）时，cmd 内建命令与老程序固定输出 GBK(936)，
 * chcp 65001 对重定向句柄无效；现代程序（node/git/Python UTF-8 模式）输出 UTF-8。
 * 策略：严格 UTF-8 试解，失败则回退 GBK。截断可能落在多字节字符中间，试解前
 * 允许砍掉末尾最多 3 个残字节；GBK 双字节流几乎不可能是合法 UTF-8，判定可靠。
 */
function decodeOutput(buf: Buffer): string {
  const len = buf.length
  for (let cut = 0; cut <= 3 && cut <= len; cut++) {
    const candidate = cut === 0 ? buf : buf.subarray(0, len - cut)
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(candidate)
    } catch {
      // 末尾残字节或整体非 UTF-8：继续砍 / 最终回退 GBK
    }
  }
  return new TextDecoder('gbk').decode(buf)
}

/** 按字节上限累积单个流的输出 */
class OutputCollector {
  private chunks: Buffer[] = []
  private bytes = 0
  private truncated = false

  push(chunk: Buffer): void {
    if (this.bytes >= MAX_OUTPUT_BYTES) {
      this.truncated = true
      return
    }
    let b = chunk
    if (this.bytes + b.length > MAX_OUTPUT_BYTES) {
      b = b.subarray(0, MAX_OUTPUT_BYTES - this.bytes)
      this.truncated = true
    }
    this.chunks.push(b)
    this.bytes += b.length
  }

  /** 解码 + 按字符截断 */
  finish(): { text: string; truncated: boolean } {
    let text = decodeOutput(Buffer.concat(this.chunks))
    if (text.length > MAX_OUTPUT_CHARS) {
      text = text.slice(0, MAX_OUTPUT_CHARS)
      this.truncated = true
    }
    return { text, truncated: this.truncated }
  }
}

/** 复合命令分隔符（&& / || / | / ; / Win 的 & / POSIX 换行）。朴素拆分，不做引号感知——
 *  误拆分只会造成「多一次确认」（安全方向），而 deny 级检查同时对整条命令生效。 */
const SEGMENT_SPLIT_RE = /&&|\|\||[|&;\r\n]/

// ---------- deny（黑名单：毁灭性/不可逆系统命令，永不执行） ----------
// 每条 [正则, reason]，对整条命令（大小写不敏感）匹配
const DENY_RULES: Array<[RegExp, ToolPolicyReasonCode]> = [
  // format 必须带盘符才算（避免误杀 "npm run format"）
  [/\bformat(?:\.com)?\b[^\n]*\b[a-z]:/i, 'BLOCKED_FORMAT'],
  [/\bdiskpart\b/i, 'BLOCKED_DISKPART'],
  [/\bmkfs(?:\.\w+)?\b/i, 'BLOCKED_MKFS'],
  [/\b(?:shutdown|reboot|halt|poweroff|stop-computer|restart-computer)\b/i, 'BLOCKED_SHUTDOWN'],
  [/\bbcdedit\b/i, 'BLOCKED_BOOTCFG'],
  [/\bcipher\b[^|&;\r\n]*\/w\b/i, 'BLOCKED_CIPHER_WIPE'],
  // 删除注册表关键蜂巢
  [
    /\breg(?:\.exe)?\b[^|&;\r\n]*\bdelete\b[^|&;\r\n]*\b(?:HKLM|HKCU|HKEY_LOCAL_MACHINE|HKEY_CURRENT_USER)\\(?:SAM|SECURITY|SYSTEM)(?:\\|\b)/i,
    'BLOCKED_REG_HIVE'
  ],
  // 递归删除 Windows 系统目录：盘符路径（del /f /s c:\windows）、
  // WSL 挂载点（rm -rf /mnt/c/Windows）、环境变量展开（del %SystemRoot%）
  [
    /\b(?:rm|del|erase|rd|rmdir)\b[^|&;\r\n]*(?:\b[a-z]:[\\/]windows(?:[\\/]|\b)|\/mnt\/[a-z][\\/]windows(?:[\\/]|\b)|%(?:SYSTEMROOT|WINDIR)%(?:[\\/]|\b))/i,
    'BLOCKED_SYSTEM_DELETE'
  ],
  // POSIX fork 炸弹  :(){ :|:& };:
  [/:\s*\(\s*\)\s*\{[^}]*:\s*\|[^}]*\}\s*;/, 'BLOCKED_FORKBOMB'],
  // Windows %0|%0 自启动炸弹
  [/%0\s*\|%0/, 'BLOCKED_FORKBOMB'],
  // ── SEC-16-05 补齐：裸设备抹除 / 卷影删除（此前落 allow，无审批直跑）──
  // dd 覆盖块设备：匹配 of= 后任意引号包裹的 /dev/ 目标（含 by-id/by-path/mapper 别名）。
  // 旧规则只认裸 /dev/sda 这类字面量，of="/dev/sda"、of=/dev/disk/by-id/... 会落到 allow 直跑。
  // dd if=/dev/sda of=backup.img（读出来做备份）仍不命中，由下面的 of= 确认规则兜住。
  [/\bdd\b[^|&;\r\n]*\bof\s*=\s*["']?\/dev\//i, REASON_RAW_DEVICE],
  // Windows 抹盘：fsutil 的 setZeroData 子命令
  [/\bfsutil\b[^|&;\r\n]*\bsetzerodata\b/i, REASON_RAW_DEVICE],
  // POSIX 抹盘三件套：wipefs（抹文件系统签名）、shred（覆写文件）、blkdiscard（丢弃块设备扇区）
  [/\b(?:wipefs|shred|blkdiscard)\b/i, REASON_RAW_DEVICE],
  // 删卷影副本（勒索软件删除本地备份的前摇）
  [/\bvssadmin\b[^|&;\r\n]*\bdelete\b[^|&;\r\n]*\bshadows\b/i, REASON_SHADOW_DELETE]
]

// 裸根递归删除（rm -rf / 及其变体、del/rd/remove-item C:\ 盘符根或根通配 c:\*）
// SEC-16-05：原表只认字面量 `rm -rf /`，加个 `2>/dev/null` 就降级成 confirm；裸 `~` 变体
// 和 PowerShell 的 remove-item 动词也不在列——一并补齐。
const ROOT_DELETE_RE = [
  // POSIX: rm 带 r/f 且目标为裸 /、~、~/、$HOME、/.、/..、//（裸 ~ 不带斜杠也算；尾随目标
  // 只认空白/结尾/通配符/`.`，`rm -rf ~/projects` 这类子路径仍走 confirm 档）
  /\brm\b[^|&;\r\n]*-[^|&;\r\n]*[rf][^|&;\r\n]*\s(?:\/|~(?:\/)?|\$HOME|\/\.|\/\.\.|\/\/)(?:\s|$|\*|\.)/i,
  // 任意删除工具指向盘符根（C:\ 后直接结束、空白或通配符）；remove-item 为 PowerShell 等效动词
  /\b(?:rm|del|erase|rd|rmdir|remove-item)\b[^|&;\r\n]*\b[a-z]:[\\/](?:\s|$|\*)/i
]

// ---------- confirm（危险特征：需用户审批） ----------
// 对拆分后的每个片段匹配；命中即确认
const CONFIRM_RULES: Array<[RegExp, ToolPolicyReasonCode]> = [
  // dd 的 of= 若是变量展开，静态规则猜不出最终设备，至少强制确认。
  // 普通 `dd if=x of=backup.img` 仍保持 allow，测试与既有备份用法不受影响。
  [/\bdd\b[^|&;\r\n]*\bof\s*=\s*["']?[$%]/i, 'DANGEROUS_WRITE'],
  [/\b(?:rm|del|erase|rd|rmdir|remove-item)\b/i, 'DANGEROUS_DELETE'],
  // 绕开 rm/del 词表的等效删除：git clean -f（-n 干跑不含 f，不误伤）、find -delete、rsync --delete
  [/\bgit\b[^|&;\r\n]*\bclean\b[^|&;\r\n]*(?:\s-[a-zA-Z]*f|--force\b)/i, 'DANGEROUS_DELETE'],
  [/\bfind\b[^|&;\r\n]*\s-delete\b/i, 'DANGEROUS_DELETE'],
  [/\brsync\b[^|&;\r\n]*--delete\b/i, 'DANGEROUS_DELETE'],
  // 移动 / 强制复制 / 镜像复制 / 输出重定向写文件
  [/\b(?:move|mv|move-item)\b/i, 'DANGEROUS_OVERWRITE'],
  [/\bcp\b[^|&;\r\n]*-f\b/i, 'DANGEROUS_OVERWRITE'],
  [/\b(?:copy|xcopy)\b[^|&;\r\n]*\/y\b/i, 'DANGEROUS_OVERWRITE'],
  // robocopy 默认覆盖、/MIR 还会镜像删除
  [/\brobocopy\b/i, 'DANGEROUS_OVERWRITE'],
  [/>+?/, 'DANGEROUS_OVERWRITE'],
  [/\b(?:taskkill|kill|pkill|stop-process)\b/i, 'DANGEROUS_KILL'],
  [/\b(?:chmod|chown|attrib|icacls|takeown)\b/i, 'DANGEROUS_PERMISSION'],
  // 账号管理
  [/\bnet\b[^|&;\r\n]*\buser\b/i, 'DANGEROUS_ACCOUNT'],
  [/\b(?:useradd|usermod|userdel|passwd|new-localuser|add-user)\b/i, 'DANGEROUS_ACCOUNT'],
  // 写入/导入注册表
  [/\breg(?:\.exe)?\b[^|&;\r\n]*\b(?:add|import)\b/i, 'DANGEROUS_REGISTRY'],
  [/\bgit\b[^|&;\r\n]*\bpush\b/i, 'DANGEROUS_PUBLISH'],
  // 下载即执行（curl|sh/bash/python/node、iex(iwr ...)、Invoke-Expression）
  [
    /(?:curl|wget|iwr|invoke-webrequest)[^|;&\r\n]*\|[^|;&\r\n]*(?:sh|bash|cmd|powershell|pwsh|python(?:3)?|node|deno|perl)/i,
    'DANGEROUS_PIPE_EXEC'
  ],
  [/\b(?:iex|invoke-expression)\b/i, 'DANGEROUS_PIPE_EXEC'],
  // PowerShell 编码命令
  [/-(?:enc|encodedcommand)\b/i, 'DANGEROUS_ENCODED'],
  // ── SEC-9 绕过特征补全（此前这些在 auto-safe 下会被判 allow 直跑）──
  // 解释器一行式/模块式执行：代码直接写在命令行里，静态特征无法判断意图
  [/\b(?:python|python3|pypy|py)\b[^|&;\r\n]*\s-(?:c|m)\b/i, 'DANGEROUS_INTERPRETER_INLINE'],
  [/\b(?:node|deno|bun|tsx)\b[^|&;\r\n]*\s-(?:e|r|eval|import)\b/i, 'DANGEROUS_INTERPRETER_INLINE'],
  // deno/bun 的行内执行是子命令形式（无短横线）：deno eval "…" / bun eval
  [/\b(?:deno|bun)\s+eval\b/i, 'DANGEROUS_INTERPRETER_INLINE'],
  [/\b(?:perl|ruby|php)\b[^|&;\r\n]*\s-[erR]\b/i, 'DANGEROUS_INTERPRETER_INLINE'],
  [/\b(?:powershell|pwsh)\b[^|&;\r\n]*\s-(?:c|e|f|command|execute-command|file)\b/i, 'DANGEROUS_INTERPRETER_INLINE'],
  // Windows 执行宿主与解码落盘工具（脚本解释器之外常被用作间接执行）
  [/\b(?:mshta|rundll32|regsvr32|cscript|wscript|msiexec|certutil)\b/i, 'DANGEROUS_EXEC_HOST'],
  // 间接创建进程 / 持久化：计划任务、服务、WMI 方法调用、Start-Process
  [/\bschtasks\b/i, 'DANGEROUS_PERSISTENCE'],
  [/\bwmic\b[^|&;\r\n]*\bprocess\b[^|&;\r\n]*\bcall\b/i, 'DANGEROUS_PERSISTENCE'],
  [/\bsc(?:\.exe)?\b[^|&;\r\n]*\b(?:create|start|config|delete)\b/i, 'DANGEROUS_PERSISTENCE'],
  [/\bstart-process\b/i, 'DANGEROUS_PERSISTENCE'],
  // 下载落盘（管道执行已被 DANGEROUS_PIPE_EXEC 覆盖，落盘后另行执行是绕过路径）
  [/\b(?:curl|wget)\b[^|&;\r\n]*(?:-o|-O|--output(?:-document)?)\b/i, 'DANGEROUS_DOWNLOAD_WRITE'],
  [/\b(?:iwr|invoke-webrequest|invoke-restmethod)\b[^|&;\r\n]*-out(?:file|path)\b/i, 'DANGEROUS_DOWNLOAD_WRITE'],
  // ── P0-3b 盘点纠错：会写盘、此前却落在 allow 的命令 ──
  // 直接写文件：tee（`-a` 只是追加，同样改盘）、sed -i / --in-place（原地改写）
  [/\btee\b/i, 'DANGEROUS_WRITE'],
  [/\bsed\b[^|&;\r\n]*\s(?:-[a-zA-Z]*i\b|--in-place\b)/i, 'DANGEROUS_WRITE'],
  // 解包展开：tar 的提取形态（-x / -xf / --extract / 旧式 `tar xf`；-t 列表不命中）、unzip
  [/\btar\s+x[a-zA-Z]*\b|\btar\b[^|&;\r\n]*\s-[a-zA-Z]*x[a-zA-Z]*\b|\btar\b[^|&;\r\n]*--extract\b/i, 'DANGEROUS_WRITE'],
  [/\bunzip\b/i, 'DANGEROUS_WRITE'],
  // 执行脚本文件：脚本内容不在命令行里，运行时可能写任意路径（只认带扩展名的脚本形态；
  // `python -V`／`node --version` 这类无脚本参数的调用不命中）
  [/\b(?:python|python3|pypy|py)\b[^|&;\r\n]*\.py\b/i, 'DANGEROUS_WRITE'],
  [/\bnode\b[^|&;\r\n]*\.(?:c|m)?js\b/i, 'DANGEROUS_WRITE'],
  [/\b(?:sh|bash|zsh|dash)\b[^|&;\r\n]*\.(?:sh|bash|zsh)\b/i, 'DANGEROUS_WRITE'],
  // git 覆盖工作区：checkout 的路径模式（`-- 路径` / `.` / `*`；切分支不命中）
  [/\bgit\b[^|&;\r\n]*\bcheckout\b[^|&;\r\n]*\s--(?=\s|$)|\bgit\b[^|&;\r\n]*\bcheckout\b[^|&;\r\n]*\s(?:\.|\*)(?=\s|$)/i, 'DANGEROUS_WRITE'],
  // restore 默认回写工作区；仅动索引（--staged / -S）且没有 --worktree 时豁免。
  // 注意本规则**不加 /i**：`-S`（暂存区）与 `-s`（指定来源，仍回写工作区）是两回事。
  [/\bgit\b[^|&;\r\n]*\brestore\b(?![^|&;\r\n]*(?:--staged|\s-S\b))/, 'DANGEROUS_WRITE'],
  [/\bgit\b[^|&;\r\n]*\brestore\b[^|&;\r\n]*(?:--worktree|\s-W\b)/, 'DANGEROUS_WRITE'],
  // 提权动词
  [/\b(?:sudo|runas)\b/i, 'DANGEROUS_PRIVILEGE'],
  // 目录穿越：cd .. 、../ 、..\ 、a/../b、sub\..\..（前导允许 / 与 \；
  // git 的 A..B 区间语法中 .. 紧邻字母/波浪线，不会命中）
  [/(?:^|[\s=:'"([\\/])\.\.(?:[\\/]|\s|$)/, 'DANGEROUS_TRAVERSAL'],
  // 环境变量家目录（工作目录之外）
  [/(?:~[\\/]|\$HOME\b|\$TMPDIR\b|\$TMP\b|%(?:USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|TEMP|TMP)%)/i, 'DANGEROUS_OUTSIDE']
]

// ---------- 审批弹窗展示：危险片段高亮 ----------
// 与 classifyCommand 的片段拆分判定相互独立：此处对整条命令做近似匹配收集命中区间，
// 仅供审批弹窗标红展示；判定结论仍以 classifyCommand 的 reason 为准。
// 注意不做 ^ 归一化：区间下标必须与弹窗展示的原始命令逐字符对齐。
const MAX_HIGHLIGHT_RANGES = 20

/** 收集命令中命中 CONFIRM_RULES 的字符区间（排序 + 合并重叠），纯函数可单测 */
export function findDangerRanges(command: string): Array<{ start: number; end: number }> {
  const cmd = String(command ?? '')
  if (!cmd.trim()) return []
  const ranges: Array<{ start: number; end: number }> = []
  for (const [re] of CONFIRM_RULES) {
    const flags = re.flags.includes('g') ? re.flags : re.flags + 'g'
    const g = new RegExp(re.source, flags)
    let m: RegExpExecArray | null
    while ((m = g.exec(cmd)) !== null) {
      if (m[0].length === 0) {
        g.lastIndex++ // 防零宽匹配死循环
        continue
      }
      ranges.push({ start: m.index, end: m.index + m[0].length })
    }
  }
  if (ranges.length === 0) return []
  ranges.sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: Array<{ start: number; end: number }> = []
  for (const r of ranges) {
    const last = merged[merged.length - 1]
    if (last && r.start <= last.end) {
      if (r.end > last.end) last.end = r.end
    } else {
      if (merged.length >= MAX_HIGHLIGHT_RANGES) break
      merged.push({ ...r })
    }
  }
  return merged
}

// 盘符前须为起始/分隔符（含 cmd 紧贴的 & && | 链，否则 `echo ok&C:\Windows\...` 绕过工作区外确认闸），
// 避免把 URL 里的 "http://"（末字母 p 恰好像盘符）误判为路径
const WIN_ABS_PATH_RE = /(?:^|[\s"'`=(,;&|])([a-zA-Z]:[\\/][^\s"'`|&;<>]*)/g

/**
 * 命令分类（纯函数，导出供走查/测试）。
 * 复合命令任一片段命中更高风险则整体取最严：deny > confirm > allow。
 */
export function classifyCommand(command: string, workspaceAbs: string): CommandClassification {
  const raw = String(command ?? '')
  if (!raw.trim()) return { decision: 'deny', reason: 'BAD_ARGS' }

  // Windows cmd 中 ^ 是转义符（"format c^:" 实际等同 "format c:"），
  // 判定前归一化去除，防止用脱字符绕过黑名单；POSIX 下 ^ 有语义，不处理。
  const cmd = process.platform === 'win32' ? raw.replace(/\^/g, '') : raw

  // 1) 黑名单：对整条命令生效（不依赖拆分，防引号绕过）
  for (const [re, reason] of DENY_RULES) {
    if (re.test(cmd)) return { decision: 'deny', reason }
  }
  for (const re of ROOT_DELETE_RE) {
    if (re.test(cmd)) return { decision: 'deny', reason: REASON_ROOT_DELETE }
  }

  // 2) 工作目录之外的绝对路径（盘符路径；POSIX 绝对路径误伤面大，仅对明显系统目录确认）
  const wsWin = workspaceAbs.toLowerCase().replace(/[\\/]+$/, '').replace(/\//g, '\\')
  for (const m of cmd.matchAll(WIN_ABS_PATH_RE)) {
    const p = m[1]!
    const normWin = p.replace(/[\\/]+$/, '').toLowerCase().replace(/\//g, '\\')
    if (normWin !== wsWin && !normWin.startsWith(wsWin + '\\')) {
      return { decision: 'confirm', reason: REASON_OUTSIDE, risk: 'danger', forceConfirm: true }
    }
  }
  // POSIX 风格系统目录（SEC-16-05 补齐 dev/home/root/opt/boot/srv；~ 开头的路径也展开覆盖，
  // 否则 `cat ~/…` 只能靠后面的危险特征表兜底）。`2>/dev/null` 这类紧贴重定向符的写法前缀是
  // `>`，不在前缀字符类里，不命中本条。
  if (/(?:^|[\s="'`(]|~)\/(?:etc|usr|bin|sbin|dev|home|root|opt|boot|srv|System|private|var\/root|var\/tmp|tmp)(?:[\\/]|\b)/.test(cmd)) {
    return { decision: 'confirm', reason: REASON_OUTSIDE, risk: 'danger', forceConfirm: true }
  }

  // 3) 危险特征：整条命令（覆盖管道跨段模式，如 curl|sh）+ 每个片段各判一遍
  const segments = cmd.split(SEGMENT_SPLIT_RE)
  for (const [re, reason] of CONFIRM_RULES) {
    if (re.test(cmd)) return { decision: 'confirm', reason, risk: 'danger', forceConfirm: true }
    for (const seg of segments) {
      if (re.test(seg)) return { decision: 'confirm', reason, risk: 'danger', forceConfirm: true }
    }
  }

  return { decision: 'allow' }
}

/**
 * 仅黑名单判定（deny 级）：毁灭性/不可逆命令永不执行。
 * 供用户手动终端使用——用户即操作者，不需要 confirm 审批层，但仍硬拒 deny 规则。
 * 返回 null=放行；否则返回稳定 reason code。
 */
export function classifyDenyOnly(command: string): ToolPolicyReasonCode | null {
  const raw = String(command ?? '')
  if (!raw.trim()) return null
  const cmd = process.platform === 'win32' ? raw.replace(/\^/g, '') : raw
  for (const [re, reason] of DENY_RULES) {
    if (re.test(cmd)) return reason
  }
  for (const re of ROOT_DELETE_RE) {
    if (re.test(cmd)) return REASON_ROOT_DELETE
  }
  return null
}

/**
 * 用户手动终端的判定口径（SEC-16-04）。
 *
 * 取舍（与 shell_exec 的三档模型有意不同，写在这里供走查）：
 *  - deny 档硬拒：与 shell_exec 共享同一张 DENY_RULES + ROOT_DELETE_RE，SEC-16-05 补的
 *    规则（dd/fsutil/vssadmin/wipefs…）在此自动生效，不需要终端另维护一份名单；
 *  - 工作目录外路径（REASON_OUTSIDE：盘符绝对路径 + POSIX 系统目录白名单，含 ~ 展开）一并硬拒；
 *  - 其余 confirm 档（删除/移动/kill 等危险特征）**放行**——用户手动终端没有审批 UI，
 *    而用户本身就有能力打开系统终端（「用户即操作者」），弹审批没有意义，直接拦截
 *    反而破坏合法使用。这与审计文档「终端复用 classifyCommand 完整判定」的差异点所在。
 *
 * 返回 null=放行；否则返回硬拒的稳定 reason code。
 */
export function classifyTerminalCommand(command: string, workspaceAbs: string): ToolPolicyReasonCode | null {
  const deny = classifyDenyOnly(command)
  if (deny) return deny
  const verdict = classifyCommand(command, workspaceAbs)
  // 只额外硬拒外部路径类；其余 confirm 原因（DANGEROUS_DELETE 等）放行，见上方取舍说明
  if (verdict.decision !== 'allow' && verdict.reason === REASON_OUTSIDE) return verdict.reason
  return null
}

// ---------- 执行 ----------
interface ShellExecArgs {
  command?: unknown
  timeoutMs?: unknown
  cwd?: unknown
}

interface ShellExecResult {
  command: string
  cwd: string
  platform: NodeJS.Platform
  shell: 'cmd' | 'sh'
  shellPath: string
  exitCode: number | null
  signal: string | null
  stdout: string
  stderr: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
  timedOut: boolean
  durationMs: number
  /** stderr 被命令里的 2>/2>>/2>&1 重定向；为空不代表没有错误 */
  stderrRedirected: boolean
  /** 删除类命令执行后要求模型必须用 fs_list 复查，不能只凭 exitCode 声称成功 */
  requiresVerification?: boolean
  verification?: ShellDeleteVerification | null
}

export interface ShellInfo {
  shell: 'cmd' | 'sh'
  shellPath: string
}

/** 当前平台实际使用的壳；回传给模型，避免把 Windows cmd 误当成 sh。 */
export function getShellInfo(platform: NodeJS.Platform = process.platform): ShellInfo {
  return platform === 'win32'
    ? { shell: 'cmd', shellPath: process.env.ComSpec || 'cmd.exe' }
    : { shell: 'sh', shellPath: '/bin/sh' }
}

// Windows 下这些写法会被 cmd 静默改义：rm 的 -f 会吞掉不存在目标，分号也不会拆出 echo。
// 只拦高精度模式，避免把字符串里的普通分号或合法 cmd 命令误伤。
const WINDOWS_POSIX_SYNTAX_RULES: Array<[RegExp, string]> = [
  [/\brm\b[^|&;\r\n]*(?:\s-[a-z]*f[a-z]*\b|\s--force\b)/i, 'rm -f / rm -rf'],
  [/;\s*(?:echo|ls|cd|cat|rm|cp|mv|mkdir|rmdir|tar|unzip|git|npm|node|python|powershell|pwsh)\b/i, '; 连接命令'],
  [/\becho\b[^|&;\r\n]*\$\?/i, 'echo $?'],
  [/\bunzip\b/i, 'unzip']
]

const NESTED_CMD_QUOTE_RE = /\bcmd(?:\.exe)?\b[^\r\n]*\/c\s*"/i
const STDERR_REDIRECT_RE = /(^|[\s&|(])2\s*>>?/

/** stderr 被 2>/2>>/2>&1 重定向时，stderr 为空不代表命令没有报错。 */
export function hasStderrRedirect(command: string): boolean {
  return STDERR_REDIRECT_RE.test(command)
}

/** cmd 里再套一层 cmd /c "..." 且内部还有引号时，/s /c 会改写引号，路径常被解析错。 */
function nestedCmdQuoteError(command: string): string | null {
  const match = command.match(NESTED_CMD_QUOTE_RE)
  if (!match) return null
  const from = match.index ?? 0
  const quoteCount = (command.slice(from).match(/"/g) ?? []).length
  // 单层 cmd /c "echo hi" 只有两个引号，不改义；内部再出现引号才拦。
  if (quoteCount < 3) return null
  return (
    '当前 shell 已经是 cmd.exe，不要再套一层 cmd /c "..."；' +
    '本工具执行链会把嵌套引号按 cmd /s /c 规则改写，容易报“系统找不到指定的路径”。' +
    '直接用 &&/||/& 串联命令，Python 一行式写 python -c "print(1)" 即可。'
  )
}

/** Windows cmd 下检测到写法问题时返回结构化提示，否则返回 null。 */
export function checkWindowsShellSyntax(
  command: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (platform !== 'win32') return null
  const nested = nestedCmdQuoteError(command)
  if (nested) return nested
  const hit = WINDOWS_POSIX_SYNTAX_RULES.find(([re]) => re.test(command))?.[1]
  if (!hit) return null
  return (
    `当前 shell 是 cmd.exe，命令中的 "${hit}" 属于 POSIX/Git Bash 写法，cmd 不会按预期解释，可能静默不生效。` +
    '请改用 cmd 语法：删除用 del /q <文件>，多命令用 &&/||/&，查看结果用 &&/|| 或 echo %ERRORLEVEL%，解压用 Expand-Archive。' +
    '删除后请用 fs_list 复查目标是否仍存在。'
  )
}

/** 删除类命令执行后的复查标记：只做流程约束，不自动替模型判断目标是否已删除。 */
export interface ShellDeleteVerification {
  command: string
  reason: 'DANGEROUS_DELETE'
  hint: string
}

const SHELL_DELETE_HINT =
  '请用 fs_list 复查删除目标所在目录，确认目标是否仍存在；不要只凭 exitCode 或命令回显声称删除成功。'

/**
 * 识别会改变磁盘内容、可能因 shell 语法/路径/权限问题“假成功”的删除类命令。
 * 这里只判断是否需要在最终回答前复查，不改变 classifyCommand 的 allow/confirm/deny 判定。
 */
const DELETE_VERIFICATION_RE =
  /\b(?:rm|del|erase|rd|rmdir|remove-item|git\s+clean|find\b[^\n]*\s-delete\b|rsync\b[^\n]*\s--delete\b)/i

export function shellDeleteVerification(command: string): ShellDeleteVerification | null {
  const trimmed = command.trim()
  if (!trimmed || !DELETE_VERIFICATION_RE.test(trimmed)) return null
  return { command: trimmed, reason: 'DANGEROUS_DELETE', hint: SHELL_DELETE_HINT }
}

/** 从 shell_exec 工具结果里还原复查标记；失败/格式不符时返回 null。 */
export function parseShellDeleteVerification(content: string): ShellDeleteVerification | null {
  let obj: unknown
  try {
    obj = JSON.parse(content)
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object') return null
  const raw = obj as Record<string, unknown>
  if (raw.requiresVerification !== true) return null
  const value = raw.verification
  if (!value || typeof value !== 'object') return null
  const verification = value as Record<string, unknown>
  if (typeof verification.command !== 'string' || verification.reason !== 'DANGEROUS_DELETE') return null
  return {
    command: verification.command,
    reason: 'DANGEROUS_DELETE',
    hint: typeof verification.hint === 'string' ? verification.hint : SHELL_DELETE_HINT
  }
}

/** final 前一次性提醒：要求模型先 fs_list 复查，或如实说明未验证。 */
export function buildShellDeleteVerificationReminder(
  verification: ShellDeleteVerification | null,
  reminded: boolean
): string | null {
  if (!verification || reminded) return null
  return (
    `删除复查检查：本轮执行过删除命令：${verification.command}\n` +
    `但你还没有用 fs_list 复查删除目标是否仍存在。请先调用 fs_list 复查；` +
    `如果无法复查，不要声称删除成功，并在最终回答中说明未验证。${verification.hint}`
  )
}

/** 杀掉整个进程树（Windows 用系统自带 taskkill，POSIX 杀进程组） */
function killProcessTree(pid: number): void {
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        detached: true,
        stdio: 'ignore'
      })
      killer.on('error', () => { /* taskkill 失败退回单进程杀 */ })
      killer.unref()
    } catch {
      // taskkill 不可用时退回单进程杀
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        /* 已退出 */
      }
    }
  } else {
    try {
      process.kill(-pid, 'SIGKILL') // 同进程组
    } catch {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        /* 已退出 */
      }
    }
  }
}

/** 在途 shell 子进程的 pid 登记（V4-Iter-202）。
 *  POSIX 那一支 spawn 时带 `detached: true`（独立进程组，便于整组杀）⇒ 主进程退出时 OS 不会代收，
 *  而退出链原本只有 killAllTerminals（pty 会话），在途 shell_exec 没人管。
 *  Windows 那支不 detached，实测随父进程被收，所以这里是补 POSIX 的账。 */
const liveShellJobs = new Set<number>()

/** 当前在途 shell 子进程数（退出链的日志与用例都读它） */
export function inFlightShellJobCount(): number {
  return liveShellJobs.size
}

/** 杀掉全部在途 shell 子进程（退出链调用），返回本次处理的数量 */
export function killInFlightShellJobs(): number {
  const pids = [...liveShellJobs]
  for (const pid of pids) {
    try {
      killProcessTree(pid)
    } catch {
      /* 已退出 */
    }
  }
  return pids.length
}

/** 执行单条 shell 命令（异步，不阻塞主进程）。
 *  abortSignal 触发时立即杀整个进程树（用户点「停止」时不留孤儿进程）。 */
function runCommand(
  command: string,
  cwdAbs: string,
  timeoutMs: number,
  abortSignal?: AbortSignal
): Promise<ShellExecResult> {
  return new Promise((resolve) => {
    const { shell, shellPath } = getShellInfo()
    const isWin = shell === 'cmd'
    const file = shellPath
    const args = isWin ? ['/d', '/s', '/c', command] : ['-c', command]
    // Python 输出到管道时默认按区域编码（中文系统为 GBK）写字节，强制 UTF-8。
    // 其余 Windows 程序（cmd 内建命令、老程序）仍会输出 GBK，由 decodeOutput 回退解码。
    const childEnv: NodeJS.ProcessEnv = isWin
      ? { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
      : process.env

    // 收集原始字节（编码在结束时统一判定，见 decodeOutput）
    const stdoutBuf = new OutputCollector()
    const stderrBuf = new OutputCollector()
    let timedOut = false
    let settled = false
    const startedAt = Date.now()

    const child = spawn(file, args, {
      cwd: cwdAbs,
      windowsHide: true, // 不弹控制台窗口
      detached: !isWin, // POSIX 独立进程组，便于整组杀掉
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Windows 下 Node 默认会给 args 里的引号加反斜杠转义（cmd /s 不会还原），
      // 于是 echo "x" 会输出 \"x\"。verbatim 让命令行按原样交给 CreateProcess；
      // POSIX 的 ['-c', command] 本来就没有这个问题，不动。
      ...(isWin ? { windowsVerbatimArguments: true } : {})
    })

    const jobPid = child.pid
    if (jobPid) {
      liveShellJobs.add(jobPid)
      const forget = (): void => {
        if (jobPid) liveShellJobs.delete(jobPid)
      }
      child.once('exit', forget)
      child.once('error', forget)
    }

    // 超时定时器独立于外部 Promise 竞态：即使外层 30s race 放弃本 Promise，
    // 到点仍会杀进程树，避免孤儿长驻进程。
    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child.pid!)
    }, timeoutMs)
    timer.unref?.()

    // Agent 中止 → 立即杀进程树（本 Promise 即使已被外层 race 放弃，清理仍生效）
    const onAbort = () => {
      killProcessTree(child.pid!)
    }
    abortSignal?.addEventListener('abort', onAbort, { once: true })
    if (abortSignal?.aborted) killProcessTree(child.pid!)

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      abortSignal?.removeEventListener('abort', onAbort)
      const out = stdoutBuf.finish()
      const err = stderrBuf.finish()
      resolve({
        command,
        cwd: cwdAbs,
        platform: process.platform,
        shell,
        shellPath,
        exitCode,
        signal: signal ?? null,
        stdout: out.text,
        stderr: err.text,
        stdoutTruncated: out.truncated,
        stderrTruncated: err.truncated,
        timedOut,
        durationMs: Date.now() - startedAt,
        stderrRedirected: hasStderrRedirect(command)
      })
    }

    // 不设 encoding：保留原始 Buffer，交给 decodeOutput 判编码（GBK/UTF-8）
    child.stdout?.on('data', (chunk: Buffer) => stdoutBuf.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stderrBuf.push(chunk))
    child.on('error', (e) => {
      // spawn 失败（shell 不存在等）：错误信息放 stderr（ASCII + 中文消息统一 UTF-8 编码）
      stderrBuf.push(Buffer.from(`\n[spawn 失败] ${errMsg(e)}`, 'utf-8'))
      finish(null, null)
    })
    child.on('close', (code, signal) => finish(code, signal))
  })
}

/** shell_exec 的动态判定：开关 / 黑名单 / 策略 / 命令内容 */
function classifyShellArgs(args: Record<string, unknown>): CommandClassification {
  const config = getShellConfig()
  if (!config.enabled) return { decision: 'deny', reason: 'SHELL_DISABLED' }

  const command = String((args as ShellExecArgs)?.command ?? '').trim()
  if (!command) return { decision: 'deny', reason: 'BAD_ARGS' }
  // Windows 下 sh 写法可能静默改义（rm -f 吞掉不存在目标、分号不拆命令），先按参数错误处理。
  if (checkWindowsShellSyntax(command)) return { decision: 'deny', reason: 'BAD_ARGS' }

  // 黑名单在任何策略下都硬拒（deny 最高优先，先于策略分支）
  const verdict = classifyCommand(command, getWorkspaceDir() || process.cwd())
  if (verdict.decision === 'deny') return verdict

  // 逐条确认：非黑名单命令也一律弹窗，但保留 classifyCommand 的具体危险原因，
  // 避免审批展示层再次调用 classifyCommand 造成重复分类。
  if (config.policy === 'confirm') {
    // 危险命令保留 forceConfirm/risk；普通命令只是「逐条确认」，仍允许会话级总是允许
    if (verdict.decision === 'confirm' && verdict.forceConfirm) return verdict
    return { decision: 'confirm', reason: verdict.reason ?? REASON_REQUIRES_CONFIRM }
  }
  // 仅危险确认：沿用分类器结果（confirm/allow）
  return verdict
}

export const shellExecTool: BuiltinTool = {
  schema: {
    id: 'shell.exec',
    name: 'shell_exec',
    description:
      '在 Agent 工作目录内执行一条 shell 命令（Windows 默认 cmd.exe，macOS/Linux 用 /bin/sh；不会自动改用 bash/PowerShell）。' +
      'Windows 请使用 cmd 语法：多命令用 &&/||/&，删除用 del /q，查看上一步结果用 &&/|| 或 echo %ERRORLEVEL%，解压用 Expand-Archive；' +
      '不要直接使用 rm -f、;、echo $?、unzip 等 POSIX/Git Bash 写法。不要再套一层 cmd /c "..."（本工具已经在 cmd.exe 中，嵌套引号会被改义）。' +
      '删除后请用 fs_list 复查目标是否仍存在，不能只凭 exitCode 判断成功。' +
      '每次调用是独立进程，不支持交互式/TTY 程序（如 vim、python REPL）。' +
      '参数：command (string, 命令全文), timeoutMs (number, 可选 10000-120000，默认 30000), cwd (string, 可选，相对工作目录的子目录，默认根)。' +
      '返回 JSON：shell/shellPath/platform/exitCode/stdout/stderr/timedOut/durationMs/stderrRedirected 等；stderrRedirected=true 表示命令用了 2>/2>>/2>&1，此时 stderr 为空不代表无错误。' +
      '删除类命令额外返回 requiresVerification/verification，模型在最终回答前必须用 fs_list 复查。危险命令会被拒绝或要求用户确认。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的命令，如 "git status" 或 "python build.py"' },
        timeoutMs: { type: 'number', minimum: MIN_TIMEOUT_MS, maximum: MAX_TIMEOUT_MS, description: '超时毫秒，10000-120000，默认 30000' },
        cwd: { type: 'string', description: '相对工作目录的子目录，默认 "."（根）' }
      },
      required: ['command'],
      additionalProperties: false
    },
    source: 'builtin',
    // 基线 auto：实际判定全部交给 classify（策略关闭→deny，逐条确认→confirm）
    permission: 'auto',
    timeoutMs: 120_000 // shell 命令可能耗时较长（如编译、下载），给 120s
  },

  /** 工具级判定（与 registry 的 schema 基线取更严） */
  classify(args: Record<string, unknown>): CommandClassification {
    return classifyShellArgs(args)
  },

  async execute(
    args: Record<string, unknown>,
    ctx?: import('./builtin').ToolExecuteContext
  ): Promise<string> {
    const a = args as ShellExecArgs
    const command = String(a.command ?? '').trim()
    if (!command) throw new Error('command 不能为空')

    // Windows 下的 sh 写法给出可操作替代方案，而不是等 cmd 静默改义后再让用户猜原因
    const syntaxError = checkWindowsShellSyntax(command)
    if (syntaxError) throw new Error(syntaxError)

    // 执行前再次以当前策略分类（防止「判定后、执行前」配置被改松）
    const classification = classifyShellArgs(args)
    if (classification.decision === 'deny') {
      throw new Error(`命令被安全策略拒绝（${classification.reason ?? 'BLOCKED'}）`)
    }

    let timeoutMs = Number(a.timeoutMs)
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) timeoutMs = DEFAULT_TIMEOUT_MS
    timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, timeoutMs))

    const cwdAbs = resolveWorkspacePath(String(a.cwd ?? '.'))
    const result = await runCommand(command, cwdAbs, timeoutMs, ctx?.signal)
    const verification = shellDeleteVerification(command)
    return JSON.stringify({
      ...result,
      requiresVerification: verification !== null,
      verification
    })
  }
}

/** 已设置工作目录且开关开启时才注册（否则模型看不到该工具） */
export function getShellTools(): BuiltinTool[] {
  if (!getWorkspaceDir()) return []
  if (!getShellConfig().enabled) return []
  return [shellExecTool]
}

export interface ShellPolicyInfo {
  enabled: boolean
  policy: ShellPolicy
  confirmReasons: ToolPolicyReasonCode[]
  denyReasons: ToolPolicyReasonCode[]
}

/**
 * 策略屏的终端那段：开关/策略来自 `getShellConfig`，原因码直接取自下面两张规则表
 * （含 classifyCommand 里工作目录之外的两处判定）——屏不另写名单。
 * 开关关掉时 `getShellTools()` 不注册该工具，所以这里必须独立于工具清单返回。
 */
export function getShellPolicyInfo(): ShellPolicyInfo {
  const { enabled, policy } = getShellConfig()
  const confirmReasons = [
    ...new Set([...CONFIRM_RULES.map(([, reason]) => reason), REASON_OUTSIDE, REASON_REQUIRES_CONFIRM])
  ]
  const denyReasons = [...new Set([...DENY_RULES.map(([, reason]) => reason), REASON_ROOT_DELETE])]
  return { enabled, policy, confirmReasons, denyReasons }
}
