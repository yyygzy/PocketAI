// Provider 管理器：从 DB 加载配置 → 构造适配器 → 缓存
import { providerRepo } from '../db/repositories/provider.repo'
import { OpenAICompatibleAdapter } from './openai-compatible'
import { AnthropicNativeAdapter } from './anthropic-native'
import { GeminiNativeAdapter } from './gemini-native'
import { normalizeBaseUrl, type ProviderAdapter } from './types'
import { errMsg } from '../error'
import { redactSecretsInText } from '../security/audit-redact'
import { safeFetchResponse } from '../net/safe-fetch'
import { invalidateModelCapabilities } from '../agent/model-capability-cache'
import type { ProviderRecord } from '../../shared/types'

class ProviderManager {
  private adapters = new Map<string, ProviderAdapter>()
  /**
   * Ollama keep_alive 读取器，由主进程入口注入（避免本模块顶层拉入 app_config → portable → electron
   * 依赖链，那会让纯 manager 测试在无 electron mock 时崩）。未注入时返回 undefined＝不下发。
   */
  private keepAliveResolver: () => string | undefined = () => undefined

  setKeepAliveResolver(fn: () => string | undefined): void {
    this.keepAliveResolver = fn
    // 已缓存的 ollama adapter 拿不到新配置：清掉让下次 getAdapter 重建
    this.adapters.clear()
  }

  /** 获取（或创建）某 Provider 的适配器 */
  getAdapter(id: string): ProviderAdapter {
    const cached = this.adapters.get(id)
    if (cached) return cached

    const record = providerRepo.get(id)
    if (!record) throw new Error(`Provider 不存在: ${id}`)
    if (!record.enabled) throw new Error(`Provider 已禁用: ${record.name}`)
    // §2026-12-10: Ollama 类型做 hostname 归一化 —— Windows 上 localhost 默认解析 ::1（IPv6），
    // 但 Ollama 只监听 127.0.0.1（OLLAMA_HOST=127.0.0.1:11434），两者不连。
    // 数据库里可能有历史记录写 localhost 或 [::1]，这里统一折成 127.0.0.1 再交给 adapter。
    let baseUrl = normalizeBaseUrl(record.baseUrl)
    if (record.type === 'ollama') {
      try {
        const u = new URL(baseUrl)
        if (u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]') {
          u.hostname = '127.0.0.1'
          baseUrl = u.toString()
        }
      } catch { /* 坏 URL 不在这里吞，让下游报 */ }
    }
    // Anthropic / Gemini 走各自原生协议：真实 tool_use / functionCall 形状与 token 用量，
    // 不再靠 OpenAI 兼容层猜字段。其余类型（含 ollama）仍走 OpenAI 兼容端点。
    let adapter: ProviderAdapter
    if (record.type === 'anthropic') {
      adapter = new AnthropicNativeAdapter(baseUrl, record.apiKeys)
    } else if (record.type === 'gemini') {
      adapter = new GeminiNativeAdapter(baseUrl, record.apiKeys)
    } else {
      adapter = new OpenAICompatibleAdapter(
        baseUrl,
        record.apiKeys,
        false,
        // 只有本地 Ollama 才带 keep_alive（让模型驻留内存命中 prefix cache）；
        // 其他 OpenAI 兼容端点不认这个字段，绝不污染。
        record.type === 'ollama' ? this.keepAliveResolver() : undefined
      )
    }
    this.adapters.set(id, adapter)
    return adapter
  }

  getRecord(id: string): ProviderRecord {
    const record = providerRepo.get(id)
    if (!record) throw new Error(`Provider 不存在: ${id}`)
    return record
  }

  /** 拉取远端模型列表并写回 DB 缓存 */
  async fetchModels(id: string): Promise<string[]> {
    const adapter = this.getAdapter(id)
    const models = await adapter.listModels()
    providerRepo.updateModels(id, models)
    this.invalidate(id) // 模型列表变化不影响 adapter，但保险起见刷新
    return models
  }

  /** 测试连通性 */
  async test(
    id: string
  ): Promise<{ ok: boolean; modelCount?: number; error?: string }> {
    try {
      const models = await this.fetchModels(id)
      return { ok: true, modelCount: models.length }
    } catch (e) {
      // test 结果直接回渲染层：上游错误体可能回显 API Key
      return { ok: false, error: redactSecretsInText(errMsg(e)) }
    }
  }

  invalidate(id?: string): void {
    if (id) this.adapters.delete(id)
    else this.adapters.clear()
    invalidateModelCapabilities(id)
  }

  /**
   * 轻量可达性探测：给跟进推荐 / 摘要 / 规划这类独立调用加一道前置守卫。
   * - ollama 类型：GET /api/tags 超时 1.5s，2xx 即算可达
   * - 云端类型：假设可达（有网就行；API key 错了会在实际调用时报，别在这探测）
   * 纯静默：失败不抛、不写日志，上游据此决定要不要跳过该 provider 的调用。
   */
  async isProviderReachable(id: string): Promise<boolean> {
    try {
      const record = providerRepo.get(id)
      if (!record) return false
      if (record.type !== 'ollama') return true
      // Ollama provider 的 baseUrl 固定存 /v1（ensureOllamaProvider 写死的），
      // 但 Ollama 原生 HTTP 端点（/api/tags、/api/version）不走 /v1，需要剥掉。
      // LM Studio / TabbyAPI 等本地兼容层也走原生端点，统一剥 v1 更安全。
      const rawBase = normalizeBaseUrl(record.baseUrl).replace(/\/$/, '')
      const stripped = rawBase.replace(/\/v1$/i, '')
      const url = stripped + '/api/tags'
      // U-12 可达性探测也必须走 safeFetch，绕 SSRF 防护链会让恶意 baseUrl 探测到内网端点
      const origin = new URL(url).origin
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 1500)
      try {
        const res = await safeFetchResponse(url, {
          method: 'GET',
          signal: ctrl.signal,
          timeoutMs: 1500,
          allowPrivateOrigin: origin
        })
        // 探测只需要状态码：未消费/未取消的 Response body 会占住底层连接造成句柄泄漏
        await res.body?.cancel().catch(() => {})
        return res.status >= 200 && res.status < 300
      } finally {
        clearTimeout(timer)
      }
    } catch {
      return false
    }
  }
}

export const providerManager = new ProviderManager()
