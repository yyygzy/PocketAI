// U-01：OS 钥匙串只保护字段密钥，凭据仍走字段密文；keychain 模式必须被视为「有保护」。
import { beforeEach, describe, expect, it, vi } from 'vitest'

const keychain = vi.hoisted(() => ({
  sealed: new Map<string, string>(),
  available: true
}))

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => keychain.available,
    encryptString: (v: Buffer | string) => {
      const plain = Buffer.isBuffer(v) ? v.toString('utf8') : v
      const sealed = `sealed:${Buffer.from(plain).toString('base64').split('').reverse().join('')}`
      keychain.sealed.set(sealed, plain)
      return Buffer.from(sealed, 'utf8')
    },
    decryptString: (v: Buffer) => {
      const sealed = v.toString('utf8')
      const plain = keychain.sealed.get(sealed)
      if (plain === undefined) throw new Error('key not found')
      return plain
    }
  }
}))

import { masterKeyManager } from '../src/main/crypto/master-key'
import { isNoneMode, noneModeSecretBlock } from '../src/main/crypto/none-mode-gate'
import { newFieldKey, openFieldKey, sealFieldKey } from '../src/main/crypto/os-keychain'

beforeEach(() => {
  keychain.sealed.clear()
  keychain.available = true
  masterKeyManager.init('none')
})

describe('U-01 OS 钥匙串字段密钥', () => {
  it('封装后不暴露明文，解封拿回同一把 32 字节密钥；篡改后 fail-closed', () => {
    const key = newFieldKey()
    const sealed = sealFieldKey(key)
    expect(sealed).not.toContain(key.toString('base64'))
    expect(openFieldKey(sealed)).toEqual(key)
    const tampered = Buffer.from(sealed, 'base64')
    tampered[0] = tampered[0]! ^ 1
    expect(() => openFieldKey(tampered.toString('base64'))).toThrow(/无法解开/)
  })

  it('keychain 模式下 getFieldKey 走解封密钥，且 none-mode gate 视为已保护', () => {
    expect(isNoneMode()).toBe(true)
    expect(noneModeSecretBlock([{ field: 'apiKeys', next: { k: 'v' } }])).toContain('未设置主密码')

    const key = newFieldKey()
    masterKeyManager.setKeychainKey(openFieldKey(sealFieldKey(key)))
    expect(isNoneMode()).toBe(false)
    expect(masterKeyManager.getFieldKey()).toEqual(key)
    expect(noneModeSecretBlock([{ field: 'apiKeys', next: { k: 'v' } }])).toBeNull()

    masterKeyManager.clearKeychainKey()
    expect(isNoneMode()).toBe(true)
    expect(masterKeyManager.getFieldKey()).not.toEqual(key)
  })

  it('safeStorage 不可用时解封直接失败，不静默回落固定混淆密钥', () => {
    const sealed = sealFieldKey(newFieldKey())
    keychain.available = false
    expect(() => openFieldKey(sealed)).toThrow(/不支持系统钥匙串/)
  })
})
