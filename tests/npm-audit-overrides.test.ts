// npm audit 两项 override 的回归钉：防止后续 npm install / 手动改依赖把修复悄悄回退。
// 覆盖：katex 原型污染修复（GHSA-238p-pmpm-9mq7，范围 >=0.11.0 <0.18.2）与
// webdav 内嵌 minimatch 的多条 DoS / escape 失准（范围命中 11.0.3）。
//
// 口径：直接读 package.json / package-lock.json，断言声明 + 实际解析版本同时达标；
// 再跑一次 katex 真实渲染，确认 trust 默认收紧（危险 href 不生成可执行 <a>）。
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import katex from 'katex'

const root = resolve(__dirname, '..')
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const lock = JSON.parse(readFileSync(resolve(root, 'package-lock.json'), 'utf8'))

function parseVersion(v: string | undefined): number[] {
  if (!v) return []
  return v.split('.').map((x) => Number.parseInt(x, 10) || 0)
}

function atLeast(v: string | undefined, min: string): boolean {
  const a = parseVersion(v)
  const b = parseVersion(min)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x !== y) return x > y
  }
  return true
}

describe('npm audit overrides — 声明与实际解析版本', () => {
  it('overrides 声明存在且指向修复版本线', () => {
    expect(pkg.overrides?.katex).toBe('^0.18.2')
    expect(pkg.overrides?.webdav?.minimatch).toBe('^11.0.8')
  })

  it('lock 中 katex 实际版本 ≥0.18.2（覆盖 mermaid/rehype-katex/micromark 的传递依赖）', () => {
    const top = lock.packages?.['node_modules/katex']?.version
    expect(atLeast(top, '0.18.2')).toBe(true)
    const nested = Object.keys(lock.packages || {}).filter(
      (k) => k.endsWith('/node_modules/katex') && k !== 'node_modules/katex'
    )
    for (const k of nested) expect(atLeast(lock.packages[k]?.version, '0.18.2')).toBe(true)
  })

  it('lock 中 webdav 内嵌 minimatch 实际版本 ≥11.0.8（dev 链的 10.2.6 不在 override 范围）', () => {
    const embedded = lock.packages?.['node_modules/webdav/node_modules/minimatch']?.version
    expect(atLeast(embedded, '11.0.8')).toBe(true)
    expect(lock.packages?.['node_modules/minimatch']?.version).toBe('10.2.6')
  })

  it('全树无残留 0.16.x katex（老版本才是原型污染载体）', () => {
    const stale = Object.entries(lock.packages || {}).filter(
      ([k, v]: [string, any]) =>
        /(^|\/)katex$/.test(k) &&
        !k.includes('@types/') &&
        (v?.version || '').startsWith('0.16.')
    )
    expect(stale).toEqual([])
  })
})

describe('katex override 后真实渲染回归', () => {
  it('公式正常渲染为 katex DOM', () => {
    const html = katex.renderToString('E = mc^2')
    expect(html).toContain('class="katex"')
    expect(html).toContain('katex-mathml')
  })

  it('trust 默认收紧：危险协议不生成可执行 href 属性', () => {
    const html = katex.renderToString('\\href{javascript:alert(1)}{click}')
    expect(html).not.toMatch(/href="javascript:/i)
    expect(html).not.toMatch(/<a\s[^>]*href=/i)
  })
})
