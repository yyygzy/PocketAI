// SEC-16-02 / U-03：生产 Ed25519 公钥必须已配置且可解析，否则所有 ed25519: 新证 fail-closed。
import { describe, it, expect } from 'vitest'
import { createPublicKey } from 'node:crypto'
import { ED25519_PUBLIC_KEY_B64, PUBLIC_KEY_DER_B64 } from '../src/main/license/public-key'

describe('许可证公钥配置（U-03 授权根收口）', () => {
  it('Ed25519 公钥非空、为 Ed25519 SPKI DER Base64', () => {
    expect(ED25519_PUBLIC_KEY_B64).not.toBe('')
    const key = createPublicKey({
      key: Buffer.from(ED25519_PUBLIC_KEY_B64, 'base64'),
      format: 'der',
      type: 'spki'
    })
    expect(key.asymmetricKeyType).toBe('ed25519')
  })

  it('历史 RSA 公钥仍在，老证验签路径不回退', () => {
    expect(PUBLIC_KEY_DER_B64).not.toBe('')
    const key = createPublicKey({
      key: Buffer.from(PUBLIC_KEY_DER_B64, 'base64'),
      format: 'der',
      type: 'spki'
    })
    expect(key.asymmetricKeyType).toBe('rsa')
  })
})
