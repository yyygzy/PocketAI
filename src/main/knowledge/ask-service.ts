// KB 问答模式服务：知识库详情页内「选库即聊」——检索 → 编号引用上下文 → 流式生成。
// 轻量实现：对话不落库（内存态在前端），chunk/done/error 走独立 IPC 事件通道，
// 与 ChatService 的 conversation 链路完全解耦。
import { randomUUID } from 'node:crypto'
import type { BrowserWindow } from 'electron'
import { ragService } from './rag'
import { chunksToSources } from '../../shared/kb-sources'
import { providerManager } from '../providers/manager'
import { resolvePrivacyLocalTarget } from '../agent/privacy-divert'
import type { AdapterChatMessage } from '../providers/types'
import type { KbAskChunkEvent, KbAskDoneEvent, KbAskErrorEvent, KbAskMessage, MessageSource } from '../../shared/types'
import { IPC, KB_ASK_MAX_HISTORY } from '../../shared/types'

/**
 * 拼装问答消息序列（纯函数）：
 * [system(知识上下文)] + 最近 KB_ASK_MAX_HISTORY 条历史 + user(当前问题)
 */
export function buildAskMessages(
  question: string,
  kbContext: string,
  history: KbAskMessage[]
): AdapterChatMessage[] {
  const msgs: AdapterChatMessage[] = []
  if (kbContext) {
    msgs.push({ role: 'system', content: kbContext })
  }
  const trimmed = history
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .filter((m) => m.content.trim().length > 0)
    .slice(-KB_ASK_MAX_HISTORY)
  for (const m of trimmed) {
    msgs.push({ role: m.role, content: m.content })
  }
  msgs.push({ role: 'user', content: question })
  return msgs
}

type EmitFn = (channel: string, payload: unknown) => void

class KbAskService {
  private controllers = new Map<string, AbortController>()

  /**
   * 发起一轮问答：invoke 同步返回 requestId，检索与生成在后台异步执行；
   * delta 经 KB_ASK_CHUNK_EVENT 推送，结束经 done（含实际注入的 sources）/error 事件。
   */
  ask(
    sender: BrowserWindow['webContents'],
    args: {
      kbIds: string[]
      providerId: string
      model: string
      question: string
      history: KbAskMessage[]
    }
  ): { requestId: string; sources: MessageSource[] } {
    const requestId = randomUUID()
    const { kbIds, providerId, model, question, history } = args

    // 检索失败直接走 error 事件（与生成失败同一通道），不 reject invoke
    void (async () => {
      const emit: EmitFn = (channel, payload) => {
        if (!sender.isDestroyed()) sender.send(channel, payload)
      }
      const controller = new AbortController()
      this.controllers.set(requestId, controller)

      let accumulated = ''
      let sources: MessageSource[] = []
      // 只认「本请求的 controller 被 abort」：不能按错误文案含 abort 判定，
      // 否则网关/代理返回 "request was aborted" 之类错误会被当成用户停止，错误事件被吞掉
      const isAbort = (): boolean => controller.signal.aborted

      try {
        const { chunks } = await ragService.retrieve(kbIds, question, { source: 'ask' })
        // 路线③ 阶段3：按字符预算注入，sources 只对实际注入的分块
        const budgeted = ragService.buildContextWithinBudget(chunks)
        sources = chunksToSources(budgeted.chunks)
        const kbContext = budgeted.text
        const messages = buildAskMessages(question, kbContext, history)

        // 路线④深化：隐私开关开启且问题/知识正文命中敏感内容、本地过硬门禁 ⇒ 本轮改走本地 Ollama
        const divert = resolvePrivacyLocalTarget({
          userInput: question,
          extraText: kbContext,
          currentProviderId: providerId
        })
        const effectiveProviderId = divert?.target.providerId ?? providerId
        const effectiveModel = divert?.target.model ?? model

        const adapter = providerManager.getAdapter(effectiveProviderId)
        if (!adapter) throw new Error(`未找到 Provider：${effectiveProviderId}`)
        const result = await adapter.streamChat(
          messages,
          { model: effectiveModel, signal: controller.signal },
          {
            onDelta: (delta: string) => {
              accumulated += delta
              const e: KbAskChunkEvent = { requestId, delta }
              emit(IPC.KB_ASK_CHUNK_EVENT, e)
            }
          }
        )
        const e: KbAskDoneEvent = {
          requestId,
          fullContent: result.content,
          sources
        }
        emit(IPC.KB_ASK_DONE_EVENT, e)
      } catch (err) {
        if (isAbort()) {
          // 用户主动停止：保留已生成的部分内容与已检索引用，按 done 收尾
          const e: KbAskDoneEvent = { requestId, fullContent: accumulated, sources }
          emit(IPC.KB_ASK_DONE_EVENT, e)
        } else {
          const e: KbAskErrorEvent = {
            requestId,
            error: err instanceof Error ? err.message : String(err)
          }
          emit(IPC.KB_ASK_ERROR_EVENT, e)
        }
      } finally {
        this.controllers.delete(requestId)
      }
    })()

    return { requestId, sources: [] }
  }

  abort(requestId: string): void {
    this.controllers.get(requestId)?.abort()
    this.controllers.delete(requestId)
  }
}

export const kbAskService = new KbAskService()
