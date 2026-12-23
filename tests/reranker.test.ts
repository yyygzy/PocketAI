// RAG reranker 测试：parseRerankScores 纯函数 + rerankChunks 的降级回调（A3）
import { describe, it, expect, vi, afterEach } from 'vitest'

/** 可控 adapter 桩：rerankChunks 的三条降级路都靠它触发 */
const H = vi.hoisted(() => ({
  adapter: null as { streamChat: (...args: unknown[]) => Promise<{ content: string }> } | null,
  /** 模拟 getAdapter 对「不存在/已禁用」Provider 的真实行为：抛错而非返回 null */
  adapterThrows: false,
  // 路线④深化：隐私分流可操控返回值与实际调用的 provider
  target: null as null | { target: { providerId: string; model: string } },
  ids: [] as string[]
}))

vi.mock('../src/main/providers/manager', () => ({
  providerManager: {
    getAdapter: (providerId: string) => {
      H.ids.push(providerId)
      if (H.adapterThrows) throw new Error('Provider 已禁用: 测试渠道')
      return H.adapter
    }
  }
}))
vi.mock('../src/main/agent/privacy-divert', () => ({
  resolvePrivacyLocalTarget: () => H.target,
  resolvePrivacyImageLocalTarget: () => null
}))

import {
  parseRerankScores,
  rerankChunks,
  sampleChunkForRerank,
  RERANK_MAX_CANDIDATES,
  RERANK_MAX_CHUNK_CHARS,
  RERANK_TOTAL_CHARS,
  RERANK_TIMEOUT_MS
} from '../src/main/knowledge/reranker'
import type { RetrievedChunk } from '../src/shared/types'

describe('parseRerankScores', () => {
  it('正常 JSON 数组 → 按 id 映射到 scores', () => {
    const text = '[{"id":1,"score":0.9},{"id":2,"score":0.3},{"id":3,"score":0.7}]'
    expect(parseRerankScores(text, 3)).toEqual([0.9, 0.3, 0.7])
  })

  it('LLM 输出带 markdown 代码块 → 仍能提取数组', () => {
    const text = '```json\n[{"id":1,"score":0.8},{"id":2,"score":0.6}]\n```'
    expect(parseRerankScores(text, 2)).toEqual([0.8, 0.6])
  })

  it('LLM 输出带前后解释文字 → 提取中间数组', () => {
    const text = '好的，评分如下：\n[{"id":1,"score":1.0},{"id":2,"score":0.0}]\n以上是结果。'
    expect(parseRerankScores(text, 2)).toEqual([1.0, 0.0])
  })

  it('部分 id 缺失 → 对应位置填 0', () => {
    const text = '[{"id":2,"score":0.5}]'
    expect(parseRerankScores(text, 3)).toEqual([0, 0.5, 0])
  })

  it('全部为 0 分 → 返回 null（视为无效）', () => {
    const text = '[{"id":1,"score":0},{"id":2,"score":0}]'
    expect(parseRerankScores(text, 2)).toBeNull()
  })

  it('无效 JSON → null', () => {
    expect(parseRerankScores('not json at all', 2)).toBeNull()
    expect(parseRerankScores('[{id:1,score:0.5}]', 2)).toBeNull()
  })

  it('非数组 JSON → null', () => {
    expect(parseRerankScores('{"id":1,"score":0.5}', 2)).toBeNull()
  })

  it('分数超出 0-1 范围 → 忽略该项', () => {
    const text = '[{"id":1,"score":1.5},{"id":2,"score":0.8}]'
    expect(parseRerankScores(text, 2)).toEqual([0, 0.8])
  })

  it('id 为字符串数字 → 正常解析', () => {
    const text = '[{"id":"1","score":0.9},{"id":"2","score":0.4}]'
    expect(parseRerankScores(text, 2)).toEqual([0.9, 0.4])
  })

  it('id 越界 → 忽略', () => {
    const text = '[{"id":99,"score":0.9},{"id":1,"score":0.5}]'
    expect(parseRerankScores(text, 2)).toEqual([0.5, 0])
  })
})

// A3：重排失败以前与「重排后恰好还是这个顺序」外部无法区分，于是注入质量掉一档没人知道。
// rerankChunks 的第 5 个参数就是为了把原因说出来——这几条钉住「说了什么」和「什么时候不该说」。
describe('rerankChunks 的降级回调', () => {
  const chunks: RetrievedChunk[] = [
    { chunkId: 'a', docId: 'd1', kbId: 'k1', seq: 0, docTitle: 'T1', content: '甲', score: 0.1 },
    { chunkId: 'b', docId: 'd2', kbId: 'k1', seq: 1, docTitle: 'T2', content: '乙', score: 0.2 }
  ]

  it('没有 adapter ⇒ 报「找不到服务商」，顺序原样退回', async () => {
    H.adapter = null
    const reasons: string[] = []
    const out = await rerankChunks('q', chunks, 'pX', 'm1', (r) => reasons.push(r))
    expect(out.map((c) => c.chunkId)).toEqual(['a', 'b'])
    expect(reasons).toEqual(['找不到服务商 adapter：pX'])
  })

  it('模型输出解析不出分 ⇒ 报解析失败，顺序原样退回', async () => {
    H.adapter = { streamChat: async () => ({ content: '我觉得都挺相关的' }) }
    const reasons: string[] = []
    const out = await rerankChunks('q', chunks, 'p1', 'm1', (r) => reasons.push(r))
    expect(out.map((c) => c.chunkId)).toEqual(['a', 'b'])
    expect(reasons[0]).toContain('解析不出任何非零分')
  })

  it('调用抛错 ⇒ 把错误信息带进原因（不是只说「失败了」）', async () => {
    H.adapter = {
      streamChat: async () => {
        throw new Error('429 too many requests')
      }
    }
    const reasons: string[] = []
    const out = await rerankChunks('q', chunks, 'p1', 'm1', (r) => reasons.push(r))
    expect(out.map((c) => c.chunkId)).toEqual(['a', 'b'])
    expect(reasons[0]).toContain('429 too many requests')
  })

  it('调用超时 ⇒ 中止底层请求、报「重排超时」，顺序原样退回', async () => {
    vi.useFakeTimers()
    try {
      let seenSignal: AbortSignal | undefined
      H.adapter = {
        streamChat: (...args: unknown[]) => {
          seenSignal = (args[1] as { signal?: AbortSignal }).signal
          return new Promise(() => {}) // 永不返回，模拟本地模型卡住
        }
      }
      const reasons: string[] = []
      const p = rerankChunks('q', chunks, 'p1', 'm1', (r) => reasons.push(r))
      await vi.advanceTimersByTimeAsync(RERANK_TIMEOUT_MS)
      const out = await p
      expect(out.map((c) => c.chunkId)).toEqual(['a', 'b'])
      expect(reasons).toEqual([`重排超时（${RERANK_TIMEOUT_MS}ms）`])
      expect(seenSignal?.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('反向对照：正常打分既不改回调顺序也不报降级', async () => {
    H.adapter = { streamChat: async () => ({ content: '[{"id":1,"score":0.1},{"id":2,"score":0.9}]' }) }
    const reasons: string[] = []
    const out = await rerankChunks('q', chunks, 'p1', 'm1', (r) => reasons.push(r))
    expect(out.map((c) => c.chunkId)).toEqual(['b', 'a'])
    expect(reasons).toEqual([])
  })

  it('只有一条候选时无需重排，这不算降级（别把面板刷出假警报）', async () => {
    H.adapter = null
    const reasons: string[] = []
    await rerankChunks('q', [chunks[0]!], 'p1', 'm1', (r) => reasons.push(r))
    expect(reasons).toEqual([])
  })
})

// 块长默认 800，只取前 400 字会让「答案在块尾」的片段在重排眼里变成不相关（正确片段反被压下去）。
// 取样改为头部 480 + 尾部 320，并把实际送入长度回报给检索诊断。
describe('sampleChunkForRerank / onSent', () => {
  const chunks: RetrievedChunk[] = [
    { chunkId: 'a', docId: 'd1', kbId: 'k1', seq: 0, docTitle: 'T1', content: '甲', score: 0.1 },
    { chunkId: 'b', docId: 'd2', kbId: 'k1', seq: 1, docTitle: 'T2', content: '乙', score: 0.2 }
  ]
  const tail = '【答案在这里】'

  it('短块原样返回（不额外加省略号）', () => {
    expect(sampleChunkForRerank('短内容')).toBe('短内容')
  })

  it('长块保留头部与尾部，只丢中段', () => {
    const content = `头部关键字${'填'.repeat(800)}${tail}`
    const sampled = sampleChunkForRerank(content)
    expect(sampled.length).toBeLessThanOrEqual(RERANK_MAX_CHUNK_CHARS + 3)
    expect(sampled.startsWith('头部关键字')).toBe(true)
    expect(sampled.endsWith(tail)).toBe(true)
    expect(sampled).toContain('…')
  })

  it('真正送给模型的候选文本里包含块尾（不再是只看前半段）', async () => {
    let prompt = ''
    H.adapter = {
      streamChat: async (...args: unknown[]) => {
        prompt = JSON.stringify(args)
        return { content: '[{"id":1,"score":0.9},{"id":2,"score":0.1}]' }
      }
    }
    const content = `头部${'填'.repeat(800)}${tail}`
    await rerankChunks('q', [{ ...chunks[0]!, content }, chunks[1]!], 'p1', 'm1')
    expect(prompt).toContain(tail)
  })

  it('rerankChunks 回报实际送入的单块字符预算（进诊断）', async () => {
    H.adapter = { streamChat: async () => ({ content: '[{"id":1,"score":0.9},{"id":2,"score":0.1}]' }) }
    const sent: number[] = []
    await rerankChunks('q', chunks, 'p1', 'm1', undefined, (info) => sent.push(info.chunkChars))
    expect(sent).toEqual([RERANK_MAX_CHUNK_CHARS])
  })

  it('自定义预算：头尾比例仍保留，长度不超预算', () => {
    const content = `头${'填'.repeat(500)}${tail}`
    const sampled = sampleChunkForRerank(content, 100)
    expect(sampled.length).toBeLessThanOrEqual(103)
    expect(sampled.startsWith('头')).toBe(true)
    expect(sampled.endsWith(tail)).toBe(true)
  })

  it('候选超过上限：只送前 8 条，单块预算按候选数收紧，剩余候选保持原序接在后面', async () => {
    const many: RetrievedChunk[] = Array.from({ length: 10 }, (_, i) => ({
      chunkId: `c${i}`,
      docId: `d${i}`,
      kbId: 'k1',
      seq: i,
      docTitle: 'T',
      content: `正文${i}${'填'.repeat(300)}`,
      score: 1 - i * 0.01
    }))
    let prompt = ''
    H.adapter = {
      streamChat: async (...args: unknown[]) => {
        prompt = JSON.stringify(args)
        return {
          content: JSON.stringify(
            Array.from({ length: RERANK_MAX_CANDIDATES }, (_, i) => ({
              id: i + 1,
              score: i === 0 ? 0.1 : 0.9
            }))
          )
        }
      }
    }
    const sent: Array<{ chunkChars: number; candidates: number }> = []
    const out = await rerankChunks('q', many, 'p1', 'm1', undefined, (info) => sent.push(info))
    expect(sent).toEqual([
      {
        chunkChars: Math.floor(RERANK_TOTAL_CHARS / RERANK_MAX_CANDIDATES),
        candidates: RERANK_MAX_CANDIDATES
      }
    ])
    expect(prompt).not.toContain('正文8')
    expect(prompt).not.toContain('正文9')
    expect(out.map((c) => c.chunkId)).toEqual([
      'c1',
      'c2',
      'c3',
      'c4',
      'c5',
      'c6',
      'c7',
      'c0',
      'c8',
      'c9'
    ])
  })
})

// 结构化契约层的接线证据：严格 schema 失败后只修复一次，修复仍失败才退回旧兼容解析；
// 旧解析也拿不到非零分时才真正放弃重排。
describe('rerankChunks 的结构化契约接线', () => {
  const chunks: RetrievedChunk[] = [
    { chunkId: 'a', docId: 'd1', kbId: 'k1', seq: 0, docTitle: 'T1', content: '甲', score: 0.1 },
    { chunkId: 'b', docId: 'd2', kbId: 'k1', seq: 1, docTitle: 'T2', content: '乙', score: 0.2 }
  ]

  /** 按顺序返回响应；第 N 次之后一直重复最后一条。返回当前调用次数。 */
  function queueAdapter(responses: Array<string | Error>): () => number {
    let index = 0
    H.adapter = {
      streamChat: async () => {
        const next = responses[index] ?? responses[responses.length - 1]
        index++
        if (next instanceof Error) throw next
        return { content: next ?? '' }
      }
    }
    return () => index
  }

  it('首轮不合规、修复轮给出合法 JSON ⇒ 用第二份打分重排，不报降级', async () => {
    const calls = queueAdapter([
      '我觉得都挺相关的',
      '[{"id":1,"score":0.2},{"id":2,"score":0.9}]'
    ])
    const reasons: string[] = []
    const out = await rerankChunks('q', chunks, 'p1', 'm1', (r) => reasons.push(r))

    expect(out.map((c) => c.chunkId)).toEqual(['b', 'a'])
    expect(reasons).toEqual([])
    expect(calls()).toBe(2)
  })

  it('严格契约失败但旧解析能救（多余字段）⇒ 保留重排结果，并报出不合规路径', async () => {
    const output = '[{"id":1,"score":0.1,"extra":true},{"id":2,"score":0.9}]'
    const calls = queueAdapter([output, output])
    const reasons: string[] = []
    const out = await rerankChunks('q', chunks, 'p1', 'm1', (r) => reasons.push(r))

    expect(out.map((c) => c.chunkId)).toEqual(['b', 'a'])
    expect(calls()).toBe(2)
    expect(reasons[0]).toContain('兼容解析')
    expect(reasons[0]).toContain('[0].extra')
  })

  it('严格契约失败且旧解析也拿不到非零分 ⇒ 原序退回，保留原降级文案', async () => {
    queueAdapter(['我觉得都挺相关的', '我觉得都挺相关的'])
    const reasons: string[] = []
    const out = await rerankChunks('q', chunks, 'p1', 'm1', (r) => reasons.push(r))

    expect(out.map((c) => c.chunkId)).toEqual(['a', 'b'])
    expect(reasons[0]).toContain('解析不出任何非零分')
    expect(reasons[0]).toContain('[BAD_OUTPUT]')
  })
})

// 路线③ 阶段2：onFallback 只在「真正放弃 LLM 重排、退回原顺序」时触发，
// 上层据此决定是否改用本地词面重排兜底；兼容解析救回结果不算放弃。
describe('rerankChunks 的 onFallback 回调', () => {
  const chunks: RetrievedChunk[] = [
    { chunkId: 'a', docId: 'd1', kbId: 'k1', seq: 0, docTitle: 'T1', content: '甲', score: 0.1 },
    { chunkId: 'b', docId: 'd2', kbId: 'k1', seq: 1, docTitle: 'T2', content: '乙', score: 0.2 }
  ]

  it('没有 adapter ⇒ 触发 onFallback', async () => {
    H.adapter = null
    let fellBack = 0
    await rerankChunks('q', chunks, 'pX', 'm1', undefined, undefined, () => fellBack++)
    expect(fellBack).toBe(1)
  })

  it('模型输出解析不出分 ⇒ 触发 onFallback', async () => {
    H.adapter = { streamChat: async () => ({ content: '我觉得都挺相关的' }) }
    let fellBack = 0
    await rerankChunks('q', chunks, 'p1', 'm1', undefined, undefined, () => fellBack++)
    expect(fellBack).toBe(1)
  })

  it('调用抛错 ⇒ 触发 onFallback', async () => {
    H.adapter = {
      streamChat: async () => {
        throw new Error('boom')
      }
    }
    let fellBack = 0
    await rerankChunks('q', chunks, 'p1', 'm1', undefined, undefined, () => fellBack++)
    expect(fellBack).toBe(1)
  })

  it('正常打分 ⇒ 不触发 onFallback', async () => {
    H.adapter = { streamChat: async () => ({ content: '[{"id":1,"score":0.1},{"id":2,"score":0.9}]' }) }
    let fellBack = 0
    const out = await rerankChunks('q', chunks, 'p1', 'm1', undefined, undefined, () => fellBack++)
    expect(out.map((c) => c.chunkId)).toEqual(['b', 'a'])
    expect(fellBack).toBe(0)
  })

  it('严格契约失败但兼容解析救回 ⇒ 报降级但不触发 onFallback', async () => {
    const output = '[{"id":1,"score":0.1,"extra":true},{"id":2,"score":0.9}]'
    let calls = 0
    H.adapter = {
      streamChat: async () => {
        calls++
        return { content: output }
      }
    }
    let fellBack = 0
    const reasons: string[] = []
    const out = await rerankChunks('q', chunks, 'p1', 'm1', (r) => reasons.push(r), undefined, () => fellBack++)
    expect(calls).toBe(2)
    expect(out.map((c) => c.chunkId)).toEqual(['b', 'a'])
    expect(reasons[0]).toContain('兼容解析')
    expect(fellBack).toBe(0)
  })

  it('只有一条候选时直接返回，不触发 onFallback', async () => {
    H.adapter = null
    let fellBack = 0
    await rerankChunks('q', [chunks[0]!], 'p1', 'm1', undefined, undefined, () => fellBack++)
    expect(fellBack).toBe(0)
  })
})

describe('rerankChunks 的隐私分流（路线④深化）', () => {
  const chunks: RetrievedChunk[] = [
    { chunkId: 'a', docId: 'd1', kbId: 'k1', seq: 0, docTitle: 'T1', content: '甲', score: 0.1 },
    { chunkId: 'b', docId: 'd2', kbId: 'k1', seq: 1, docTitle: 'T2', content: '乙', score: 0.2 }
  ]

  afterEach(() => {
    H.target = null
    H.ids.length = 0
  })

  it('查询/候选命中敏感内容 ⇒ 用本地 provider/model 重排', async () => {
    H.target = { target: { providerId: 'ollama-local', model: 'qwen-local' } }
    let seenModel = ''
    H.adapter = {
      streamChat: async (...args: unknown[]) => {
        seenModel = String((args[1] as { model?: string })?.model ?? '')
        return { content: '[{"id":1,"score":0.9},{"id":2,"score":0.1}]' }
      }
    }

    const out = await rerankChunks('身份证号 110105199003071234', chunks, 'p1', 'm1')

    expect(H.ids.at(-1), '敏感查询/正文不得再发往用户选的云端').toBe('ollama-local')
    expect(seenModel).toBe('qwen-local')
    expect(out.map((c) => c.chunkId)).toEqual(['a', 'b'])
  })
})

describe('rerankChunks：Provider 失效（getAdapter 抛错）按降级处理', () => {
  const chunks: RetrievedChunk[] = [
    { chunkId: 'a', docId: 'd1', kbId: 'k1', seq: 0, docTitle: 'T1', content: '甲', score: 0.1 },
    { chunkId: 'b', docId: 'd2', kbId: 'k1', seq: 1, docTitle: 'T2', content: '乙', score: 0.2 }
  ]

  afterEach(() => {
    H.adapterThrows = false
    H.ids.length = 0
  })

  it('getAdapter 抛错 → 返回原顺序并走 onDegrade/onFallback，不 reject', async () => {
    H.adapterThrows = true
    H.adapter = null
    const degrades: string[] = []
    let fallbacks = 0
    const out = await rerankChunks(
      '查询',
      chunks,
      'disabled-provider',
      'm1',
      (r) => degrades.push(r),
      undefined,
      () => {
        fallbacks++
      }
    )
    expect(out).toBe(chunks)
    expect(degrades).toHaveLength(1)
    expect(degrades[0]).toContain('找不到服务商 adapter：disabled-provider')
    expect(degrades[0]).toContain('Provider 已禁用')
    expect(fallbacks).toBe(1)
  })
})
