// V4-Iter-541：非法 XML 数字实体不让整份 PPTX 大纲归零
import { describe, it, expect, vi, beforeEach } from 'vitest'

const M = vi.hoisted(() => ({ slides: [] as Array<{ path: string; xml: string }> }))
vi.mock('unzipper', () => ({
  Open: {
    buffer: vi.fn(async () => ({
      files: M.slides.map((s) => ({
        path: s.path,
        buffer: async () => Buffer.from(s.xml, 'utf8')
      }))
    }))
  }
}))
vi.mock('mammoth', () => ({ default: { convertToHtml: vi.fn() } }))
vi.mock('xlsx', () => ({}))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../src/main/artifacts/artifact-service', () => ({
  getArtifact: () => ({ id: 'a-541', kind: 'pptx' }),
  readArtifact: () => ({ meta: { id: 'a-541', kind: 'pptx' }, bytes: Buffer.from('PK') })
}))

import { buildArtifactPreview } from '../src/main/artifacts/artifact-preview'

beforeEach(() => {
  M.slides = []
})

describe('PPTX 大纲 XML 实体解码（V4-Iter-541）', () => {
  it('&#x110000; / &#xD800; / &#x9999999999999999999999; 等非法码点被丢弃，其余幻灯片文本仍可读', async () => {
    M.slides = [
      {
        path: 'ppt/slides/slide1.xml',
        xml: '<p><a:t>标题&#x110000;越界</a:t><a:t>正文&#xD800;代理</a:t><a:t>合法&#x4E2D;&#65;</a:t></p>'
      },
      {
        path: 'ppt/slides/slide2.xml',
        xml: '<p><a:t>第二页&#x9999999999999999999999;&#0;</a:t></p>'
      }
    ]
    const preview = await buildArtifactPreview('a-541')
    expect(preview?.kind).toBe('pptx')
    if (preview?.kind !== 'pptx' || !preview.slides) throw new Error('预期 pptx 预览')
    expect(preview.slides).toHaveLength(2)
    expect(preview.slides[0]?.title).toBe('标题越界')
    expect(preview.slides[0]?.lines).toEqual(['正文代理', '合法中A'])
    expect(preview.slides[1]?.title).toBe('第二页')
  })
})
