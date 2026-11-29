// vitest globalSetup：每轮测试启动时自愈清扫陈旧的 pocketai-* 临时目录。
//
// 背景：各测试夹具的清理挂在 afterAll（如 pocketai-auto-verify-／pocketai-mcp-symbol-／
// pocketai-ingest- 等），worker 被杀（超时、Ctrl+C、崩溃）时 afterAll 不跑 ⇒ 每次中断
// 都会在 %TEMP% 留一个残留目录，且下次运行不会自删（mkdtemp 随机后缀）。此前靠人手清。
//
// 规则刻意保守：
// - 只删**目录**，且 mtime 超过 7 天（7 天内的残留可能属于正在并行跑的另一轮测试，
//   不许碰；夹具自己的 beforeAll/afterAll 管得住新鲜的）；
// - 跳过 `pocketai-export`（客户端运行时的拖拽导出目录，归应用管，不归测试管）；
// - 单项失败静默跳过，清扫失败绝不影响测试启动。
import { readdirSync, statSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const RUNTIME_KEEP = new Set(['pocketai-export'])

export default function sweepStaleTestTempDirs(): void {
  const base = process.env.TEMP || process.env.TMP || tmpdir()
  let names: string[]
  try {
    names = readdirSync(base)
  } catch {
    return
  }
  const now = Date.now()
  for (const name of names) {
    if (!name.startsWith('pocketai-') || RUNTIME_KEEP.has(name)) continue
    try {
      const p = join(base, name)
      const st = statSync(p)
      if (!st.isDirectory()) continue
      if (now - st.mtimeMs < MAX_AGE_MS) continue
      rmSync(p, { recursive: true, force: true })
    } catch {
      // 单项失败（被另一进程占用等）跳过，不阻断
    }
  }
}
