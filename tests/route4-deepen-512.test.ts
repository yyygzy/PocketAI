// 路线④深化：隐私敏感内容识别（纯函数）回归用例
import { describe, it, expect } from 'vitest'
import {
  buildPrivacyScanText,
  detectPrivacySignal,
  hasSensitiveContent,
  MAX_PRIVACY_SCAN_CHARS
} from '../src/shared/privacy-signal'

describe('隐私敏感内容识别', () => {
  it('各类敏感信号均能命中并返回类别', () => {
    expect(detectPrivacySignal('-----BEGIN RSA PRIVATE KEY-----\nMIIE...')?.kind).toBe('private_key')
    expect(detectPrivacySignal('key 是 sk-abcdefghijklmnopqrstuvwxyz123456')?.kind).toBe('api_key')
    expect(detectPrivacySignal('api_key: my-secret-value-123')?.kind).toBe('credential')
    expect(detectPrivacySignal('Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9')?.kind).toBe('credential')
    expect(detectPrivacySignal('客户身份证号 110105199003071234')?.kind).toBe('id_card')
    // 4111 1111 1111 1111 为经典 Luhn 合法测试卡号
    expect(detectPrivacySignal('卡号 4111 1111 1111 1111 请核对')?.kind).toBe('bank_card')
    expect(detectPrivacySignal('联系我 13800138000')?.kind).toBe('phone')
    expect(detectPrivacySignal('这是一份保密协议，请帮我润色')?.kind).toBe('keyword')
    expect(detectPrivacySignal('This is confidential, please rewrite')?.kind).toBe('keyword')
  })

  it('普通技术文本与未过 Luhn 的长数字不误报', () => {
    expect(detectPrivacySignal('帮我总结一下这段话')).toBeNull()
    expect(detectPrivacySignal('把这段翻译成英文：Hello world')).toBeNull()
    expect(detectPrivacySignal('订单号 1234567890123456')).toBeNull()
    expect(detectPrivacySignal('')).toBeNull()
    expect(detectPrivacySignal(undefined)).toBeNull()
    expect(hasSensitiveContent('请解释一下闭包')).toBe(false)
    expect(hasSensitiveContent('我的手机号 13912345678')).toBe(true)
  })
})

describe('隐私扫描文本拼接（用户输入 + 文本附件）', () => {
  it('只并入文本型附件：图片 base64 与知识库引用都不扫', () => {
    const scan = buildPrivacyScanText('帮我看看附件', [
      { type: 'text', data: '客户身份证号 110105199003071234' },
      { type: 'image', data: 'data:image/png;base64,13800138000' },
      { type: 'kb', data: '' }
    ])
    expect(scan).toContain('帮我看看附件')
    expect(scan).toContain('110105199003071234')
    expect(scan).not.toContain('base64')
    expect(detectPrivacySignal(scan)?.kind).toBe('id_card')

    // 图片里的数字串不并入 ⇒ 不误报
    expect(
      detectPrivacySignal(buildPrivacyScanText('看图', [{ type: 'image', data: 'data:image/png;base64,13800138000' }]))
    ).toBeNull()
  })

  it('超长附件截断到扫描上限，不把整份文件拖进正则', () => {
    const huge = 'x'.repeat(MAX_PRIVACY_SCAN_CHARS + 50_000)
    const scan = buildPrivacyScanText('摘要', [{ type: 'text', data: huge }])
    expect(scan.length).toBe(MAX_PRIVACY_SCAN_CHARS)
  })
})
