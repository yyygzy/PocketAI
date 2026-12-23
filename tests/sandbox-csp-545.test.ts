// V4-Iter-545：预览 CSP 补齐 form-action / base-uri（两条不回落 default-src）+ meta-refresh 剥离
// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { PREVIEW_CSP, injectCsp } from '../src/renderer/src/lib/html-csp'

describe('PREVIEW_CSP 口径', () => {
  it('包含 default-src none、内联脚本样式、data/blob 图片，并显式封 form-action 与 base-uri', () => {
    expect(PREVIEW_CSP).toContain("default-src 'none'")
    expect(PREVIEW_CSP).toContain("script-src 'unsafe-inline'")
    expect(PREVIEW_CSP).toContain("style-src 'unsafe-inline'")
    expect(PREVIEW_CSP).toContain('img-src data: blob:')
    expect(PREVIEW_CSP).toContain("form-action 'none'")
    expect(PREVIEW_CSP).toContain("base-uri 'none'")
  })
})

describe('injectCsp — 注入与剥离', () => {
  it('CSP meta 插到 head 首位、DOCTYPE 补齐、正文与内联脚本保留', () => {
    const out = injectCsp(
      '<html><head><title>t</title></head><body><p>hello</p><script>document.title="x"</script></body></html>'
    )
    expect(out.startsWith('<!DOCTYPE html>')).toBe(true)
    const doc = new DOMParser().parseFromString(out, 'text/html')
    const csp = doc.querySelector('meta[http-equiv="Content-Security-Policy"]')
    expect(csp).not.toBeNull()
    expect(csp!.getAttribute('content')).toBe(PREVIEW_CSP)
    expect(doc.head.firstElementChild).toBe(csp)
    expect(doc.body.textContent).toContain('hello')
    expect(doc.body.querySelector('script')?.textContent).toBe('document.title="x"')
  })

  it('剥离 meta refresh（含大小写与属性空白变体）', () => {
    const out = injectCsp(
      '<html><head><meta http-equiv=" Refresh " content="0;url=https://evil.example"></head><body>ok</body></html>'
    )
    const doc = new DOMParser().parseFromString(out, 'text/html')
    expect(doc.querySelectorAll('meta[http-equiv="refresh" i]')).toHaveLength(0)
    expect(out.toLowerCase()).not.toContain('evil.example')
    expect(doc.querySelector('meta[http-equiv="Content-Security-Policy"]')).not.toBeNull()
  })
})
