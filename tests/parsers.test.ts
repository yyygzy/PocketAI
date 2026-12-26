// knowledge/parsers detectSourceType 源类型推断测试
//
// 覆盖 src/main/knowledge/parsers/index.ts 的 detectSourceType：
// 根据文件路径或 URL 推断知识库源类型。
//
// 策略：纯函数，直接导入测试。
import { describe, it, expect } from 'vitest'
import { decodeTextWithNotice, detectSourceType, isProbablyBinary, parseDocumentBytes } from '../src/main/knowledge/parsers'

describe('detectSourceType — 源类型推断', () => {
  it('http:// URL → url', () => {
    expect(detectSourceType('http://example.com/doc')).toBe('url')
  })

  it('https:// URL → url', () => {
    expect(detectSourceType('https://example.com/doc.pdf')).toBe('url')
  })

  it('大写 HTTP → url（不区分大小写）', () => {
    expect(detectSourceType('HTTPS://example.com/doc')).toBe('url')
  })

  it('.pdf → pdf', () => {
    expect(detectSourceType('/docs/report.pdf')).toBe('pdf')
  })

  it('.docx → docx', () => {
    expect(detectSourceType('/docs/report.docx')).toBe('docx')
  })

  it('.xlsx → xlsx', () => {
    expect(detectSourceType('/data/sheet.xlsx')).toBe('xlsx')
  })

  it('.xls → xlsx', () => {
    expect(detectSourceType('/data/sheet.xls')).toBe('xlsx')
  })

  it('.html → html', () => {
    expect(detectSourceType('/web/page.html')).toBe('html')
  })

  it('.htm → html', () => {
    expect(detectSourceType('/web/page.htm')).toBe('html')
  })

  it('.md → md', () => {
    expect(detectSourceType('/notes/readme.md')).toBe('md')
  })

  it('.markdown → md', () => {
    expect(detectSourceType('/notes/readme.markdown')).toBe('md')
  })

  it('.txt → txt', () => {
    expect(detectSourceType('/data/log.txt')).toBe('txt')
  })

  it('.csv → csv（结构化表格）', () => {
    expect(detectSourceType('/data/data.csv')).toBe('csv')
  })

  it('.json → txt（文本类）', () => {
    expect(detectSourceType('/data/config.json')).toBe('txt')
  })

  it('图片扩展名 → image（OCR 链路）', () => {
    expect(detectSourceType('/data/shot.png')).toBe('image')
    expect(detectSourceType('/data/scan.JPG')).toBe('image')
    expect(detectSourceType('/data/pic.jpeg')).toBe('image')
    expect(detectSourceType('/data/pic.webp')).toBe('image')
    expect(detectSourceType('/data/anim.gif')).toBe('image')
  })

  it('未知扩展名 → null（不支持，不再兜底成 txt）', () => {
    expect(detectSourceType('/data/unknown.xyz')).toBeNull()
    expect(detectSourceType('/data/legacy.doc')).toBeNull()
    expect(detectSourceType('/data/slides.ppt')).toBeNull()
    expect(detectSourceType('/data/archive.zip')).toBeNull()
  })

  it('无扩展名 → txt（README 这类文件仍按文本处理，可解码性由解析阶段兜住）', () => {
    expect(detectSourceType('/data/notes')).toBe('txt')
  })
})

describe('isProbablyBinary — 可解码性检测', () => {
  it('正常 UTF-8 文本（含中文/Emoji）→ false', () => {
    expect(isProbablyBinary(Buffer.from('这是一段正常的中文文本，abc 123\n', 'utf8'))).toBe(false)
    expect(isProbablyBinary(Buffer.from('', 'utf8'))).toBe(false)
  })

  it('含 NUL 字节（旧版 Office / 压缩包）→ true', () => {
    const doc = Buffer.concat([Buffer.from('PK\u0003\u0004', 'latin1'), Buffer.alloc(64)])
    expect(isProbablyBinary(doc)).toBe(true)
  })

  it('非法 UTF-8 序列大量出现（GBK 等非 UTF-8 编码）→ true', () => {
    expect(isProbablyBinary(Buffer.alloc(200, 0xff))).toBe(true)
  })
})

describe('decodeTextWithNotice — 非 UTF-8 文本的兜底解码', () => {
  it('合法 UTF-8 → 原样返回，不带提示', () => {
    const r = decodeTextWithNotice(Buffer.from('这是一段正常的中文文本', 'utf8'))
    expect(r.text).toBe('这是一段正常的中文文本')
    expect(r.notice).toBeUndefined()
  })

  it('GB18030/GBK 字节 → 回落解码并带提示（按 UTF-8 硬读会是整篇 U+FFFD）', () => {
    // 「中文测试」的 GBK 编码：D6D0 CEC4 B2E2 CAD4
    const gb = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4])
    const r = decodeTextWithNotice(gb)
    expect(r.text).toBe('中文测试')
    expect(r.notice).toContain('GB18030')
  })

  it('二进制（GB18030 也解不出）→ 保持 UTF-8 原样，不谎报「按 GB18030 解码」', () => {
    const r = decodeTextWithNotice(Buffer.alloc(200, 0xff))
    expect(r.notice).toBeUndefined()
  })

  it('V4-Iter-601：纯 GB18030 中文 txt 不被误判为二进制，入库/附件链路走兜底解码；真二进制仍拒绝', async () => {
    // 「中文测试」的 GBK 编码：D6D0 CEC4 B2E2 CAD4
    const gb = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4])
    expect(isProbablyBinary(gb)).toBe(false)
    const r = await parseDocumentBytes('gbk.txt', gb)
    expect(r.text).toBe('中文测试')
    expect(r.notice).toContain('GB18030')
    await expect(parseDocumentBytes('bin.txt', Buffer.alloc(200, 0xff))).rejects.toThrow(/不像 UTF-8 纯文本/)
  })
})
