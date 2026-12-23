// V4-Iter-545 应用工坊加固回归：
// ① 主窗口子 frame（预览 iframe）导航守卫：只放行内联文档，挡掉 location.href 外跳；
// ② sandbox-service 落盘改原子写（无半份 .html，不留 .pocketai-tmp，入库失败仍回滚）；
// ③ js_eval 结果序列化：DAG 不误标循环、Map/Set/TypedArray/RegExp/Date/Error 显式 $type、
//    深嵌套有界、注入源码自包含；cut 不切代理对。
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const TMP = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.includes('\\') ? '\\' : '/'
  return `${base}${sep}pocketai-545-test-${process.pid}`
})

const R = vi.hoisted(() => ({
  insertThrows: false,
  inserted: [] as unknown[],
  reset(): void {
    this.insertThrows = false
    this.inserted = []
  }
}))

vi.mock('electron', () => ({
  shell: { openExternal: async () => {} },
  BrowserWindow: class {},
  session: { fromPartition: () => ({}) }
}))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../src/main/portable', () => ({ DATA_DIR: TMP }))
vi.mock('../src/main/db/repositories/sandbox.repo', () => ({
  sandboxRepo: {
    list: () => [],
    get: () => null,
    insert: (meta: unknown): void => {
      if (R.insertThrows) throw new Error('SQLITE_BUSY: database is locked')
      R.inserted.push(meta)
    },
    updateMeta: () => {},
    delete: () => {}
  }
}))

import { denyNewWindows, isAllowedSubframeUrl } from '../src/main/net/external-links'
import {
  cut,
  serializeEvalResult
} from '../src/main/sandbox/js-eval-runner'
import { createSandboxFile } from '../src/main/sandbox/sandbox-service'

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

beforeEach(() => {
  R.reset()
})

afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('子 frame 导航守卫（预览 iframe 防自导航外跳）', () => {
  it('isAllowedSubframeUrl 只放行内联文档', () => {
    for (const ok of ['about:srcdoc', 'about:blank', 'data:text/html,<p>x</p>', '']) {
      expect(isAllowedSubframeUrl(ok), ok).toBe(true)
    }
    for (const bad of [
      'https://evil.example/phish',
      'http://127.0.0.1:11434/',
      'file:///C:/Users/x/secret.html',
      'blob:null/123',
      'javascript:alert(1)'
    ]) {
      expect(isAllowedSubframeUrl(bad), bad).toBe(false)
    }
  })

  it('will-frame-navigate：子 frame 外跳 preventDefault，内联导航与主 frame 放行', () => {
    const handlers: Record<string, (e: { preventDefault: () => void }, d?: unknown) => void> = {}
    const wc = {
      setWindowOpenHandler: () => {},
      getURL: () => 'file:///C:/app/index.html',
      on: (ev: string, fn: (e: { preventDefault: () => void }, d?: unknown) => void) => {
        handlers[ev] = fn
      }
    } as unknown as Electron.WebContents
    denyNewWindows(wc)
    const frameGuard = handlers['will-frame-navigate']
    expect(typeof frameGuard).toBe('function')

    const block = (url: string, isMainFrame: boolean) => {
      const e = { preventDefault: vi.fn() }
      frameGuard!(e, { url, isMainFrame })
      return e.preventDefault.mock.calls.length > 0
    }

    // 应用工坊预览里 location.href / <a target=_self> 的自导航 → 拦
    expect(block('https://evil.example/phish', false)).toBe(true)
    expect(block('file:///C:/Windows/win.ini', false)).toBe(true)
    // 初始 srcdoc / 数据处理 → 放行
    expect(block('about:srcdoc', false)).toBe(false)
    expect(block('data:text/html,<p>ok</p>', false)).toBe(false)
    // 主 frame 归 will-navigate 管，本守卫不重复拦
    expect(block('https://example.com/', true)).toBe(false)
  })
})

describe('sandbox-service 原子写', () => {
  it('落盘成功：内容完整、sandbox 目录下不留 .pocketai-tmp 临时文件', () => {
    const meta = createSandboxFile('原子页', '<html><body>ok</body></html>')
    const dir = path.join(TMP, 'sandbox')
    const abs = path.join(dir, `${meta.id}.html`)
    expect(fs.existsSync(abs)).toBe(true)
    expect(fs.readFileSync(abs, 'utf8')).toBe('<html><body>ok</body></html>')
    const leftovers = fs.readdirSync(dir).filter((n) => n.includes('.pocketai-tmp'))
    expect(leftovers).toEqual([])
    expect(R.inserted).toHaveLength(1)
  })

  it('入库失败：已落盘的正式文件被回滚删除，不留孤儿', () => {
    const dir = path.join(TMP, 'sandbox')
    const before = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []
    R.insertThrows = true
    expect(() => createSandboxFile('回滚页', '<p>x</p>')).toThrow('SQLITE_BUSY')
    const after = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []
    // 本次失败不许新增任何 .html 或 .pocketai-tmp（前一条用例成功落盘的产物照旧在）
    expect(after).toEqual(before)
    expect(after.filter((n) => n.includes('.pocketai-tmp'))).toEqual([])
  })
})

describe('serializeEvalResult — 不静默失真 / 不误标循环', () => {
  const parse = (v: unknown) => JSON.parse(serializeEvalResult(v))

  it('共享引用（DAG，非环）照常展开，不再被误标 circular', () => {
    const shared = { a: 1 }
    expect(parse([shared, shared])).toEqual([{ a: 1 }, { a: 1 }])
    expect(parse({ x: shared, y: shared })).toEqual({ x: { a: 1 }, y: { a: 1 } })
  })

  it('真环（对象自引用 / 数组互引）按祖先链标 circular', () => {
    const o: Record<string, unknown> = { name: 'x' }
    o.self = o
    expect(parse(o)).toEqual({ name: 'x', self: { $type: 'circular' } })
    const a: unknown[] = []
    a.push(a)
    expect(parse(a)).toEqual([{ $type: 'circular' }])
  })

  it('Map / Set / RegExp / TypedArray / Error 显式标注，不再静默变 {}', () => {
    expect(parse(new Map<unknown, unknown>([['k', 1]]))).toEqual({
      $type: 'map',
      entries: [['k', 1]]
    })
    expect(parse(new Set([1, 2]))).toEqual({ $type: 'set', values: [1, 2] })
    expect(parse(/ab+/gi)).toEqual({ $type: 'regexp', value: '/ab+/gi' })
    expect(parse(new Uint8Array([1, 2, 3]))).toEqual({
      $type: 'typedarray',
      name: 'Uint8Array',
      value: [1, 2, 3]
    })
    const err = new Error('boom')
    err.name = 'RangeError'
    expect(parse(err)).toEqual({ $type: 'error', name: 'RangeError', message: 'boom' })
  })

  it('Date 仍按 JSON 惯例转 ISO 串；非法 Date 标 type', () => {
    expect(serializeEvalResult(new Date(0))).toBe('"1970-01-01T00:00:00.000Z"')
    expect(parse(new Date(Number.NaN))).toEqual({ $type: 'date', value: 'Invalid Date' })
  })

  it('特殊值口径不变：undefined / NaN / Infinity / BigInt / function / symbol', () => {
    expect(parse(undefined)).toEqual({ $type: 'undefined' })
    expect(parse({ a: 1, b: undefined })).toEqual({ a: 1, b: { $type: 'undefined' } })
    expect(parse(Number.NaN)).toEqual({ $type: 'NaN' })
    expect(parse(Infinity)).toEqual({ $type: 'Infinity' })
    expect(parse(BigInt(10))).toEqual({ $type: 'bigint', value: '10' })
    expect(parse(() => 1)).toEqual({ $type: 'function' })
    expect(parse(Symbol('s'))).toEqual({ $type: 'symbol', value: 'Symbol(s)' })
  })

  it('超 64 层嵌套标 depth-limit（不爆栈）', () => {
    let deep: unknown = { leaf: true }
    for (let i = 0; i < 70; i++) deep = { next: deep }
    const text = serializeEvalResult(deep)
    expect(text).toContain('"$type":"depth-limit"')
  })

  it('toString() 注入到隔离作用域后仍可独立运行（无闭包依赖）', () => {
    // eslint-disable-next-line no-new-func
    const isolated = new Function(`return (${serializeEvalResult.toString()})`)() as (
      v: unknown
    ) => string
    const out = isolated([1, undefined, new Set([2])])
    expect(JSON.parse(out)).toEqual([
      1,
      { $type: 'undefined' },
      { $type: 'set', values: [2] }
    ])
  })
})

describe('cut — 截断不切开代理对', () => {
  it('截断点恰落在 emoji 高代理项时退一位，不产生孤立代理项', () => {
    const suffix = '\n…（截断，共 2001 字符）'
    const bodyLen = 2000 - suffix.length
    const s = 'a'.repeat(bodyLen - 1) + '😀' + 'b'.repeat(2001 - (bodyLen - 1) - 2)
    expect(s.length).toBe(2001)
    const result = cut(s)
    expect(result.length).toBeLessThanOrEqual(2000)
    expect(LONE_SURROGATE.test(result)).toBe(false)
    expect(result.endsWith(suffix)).toBe(true)
    expect(result).toBe('a'.repeat(bodyLen - 1) + suffix)
  })
})
