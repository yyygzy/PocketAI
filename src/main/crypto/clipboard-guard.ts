// 剪贴板敏感内容守卫
// 复制敏感文本（恢复码等）到剪贴板后启动定时清除：
//   - TTL 到期时仅当剪贴板内容仍是该敏感文本才清空（不覆盖用户后续复制的内容）
//   - 锁屏 / 应用隐藏 / 退出时立即清除仍在等待期的敏感内容
//
// 清空使用 clipboard.clear()；读取失败（个别 Linux 环境权限受限）时静默跳过，
// 保守起见此时不清空——避免误覆盖用户剪贴板。
//
// 体检第四批 G2：writeText 与登记必须串行 + await；purge 必须走同一条串行队列，
// 否则并发 purge 会在 writeText 真正落地前读到旧值、判断"剪贴板不是敏感文本"
// 就放过了。代次 token 让 purge 只处理自己那一代，write 永远是最新一代。

import { clipboard } from 'electron'
import { createLogger } from '../logger'
import { errMsg } from '../error'

export const SENSITIVE_CLIPBOARD_TTL_MS = 30_000

const log = createLogger('clipboard-guard')

class ClipboardGuard {
  private timer: ReturnType<typeof setTimeout> | null = null
  private pending: string | null = null
  /** 代次：每次 copy 递增；purge 只清理自己那一代，避免覆盖更晚写入 */
  private gen = 0
  /** 串行队列：所有 clipboard 操作按顺序执行 */
  private queue: Promise<void> = Promise.resolve()

  /** 把 op 放进串行队列；返回前一操作的 Promise 之后再跑 */
  private serial<T>(op: () => Promise<T>): Promise<T> {
    const p = this.queue.then(op)
    // queue 始终是 Promise<void>，catch 吞掉异常让后续串行链不因前面失败而断
    this.queue = p.then(() => undefined).catch(() => undefined)
    return p
  }

  /** 复制敏感文本并安排 TTL 后自动清除（同一时间只跟踪最近一次） */
  copySensitive(text: string, ttlMs: number = SENSITIVE_CLIPBOARD_TTL_MS): void {
    const ttl = Math.max(1000, ttlMs)
    const myGen = ++this.gen
    if (this.timer) clearTimeout(this.timer)
    // 体检第四批 G2：必须 await writeText 之后再登记 pending，否则并发 purge 会读到旧值
    void this.serial(async () => {
      try {
        await clipboard.writeText(text)
      } catch (e) {
        log.error('clipboard.writeText 失败:', errMsg(e))
        // 写失败，这一代不算了
        if (this.gen === myGen) this.pending = null
        return
      }
      // 写完才登记；但写之后 purge 可能已经进来了，检查代次
      if (myGen < this.gen) return // 已被更新的一代取代
      this.pending = text
      this.timer = setTimeout(() => {
        void this.purge()
      }, ttl)
    })
  }

  /** 立即清除等待期内的敏感内容（TTL 到期 / 锁屏 / 应用隐藏 / 退出联动） */
  async purge(): Promise<void> {
    await this.serial(async () => {
      if (this.timer) {
        clearTimeout(this.timer)
        this.timer = null
      }
      if (!this.pending) return
      const text = this.pending
      this.pending = null
      this.gen++ // purge 完了，后续 copy 重新起代
      try {
        // 用户已复制其他内容顶掉了敏感文本 → 无需再动剪贴板
        const current = await clipboard.readText()
        if (current === text) clipboard.clear()
      } catch {
        // 读取失败时不动剪贴板
      }
    })
  }
}

export const clipboardGuard = new ClipboardGuard()
