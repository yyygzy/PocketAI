// U-01：用 Electron safeStorage（Windows DPAPI / macOS Keychain / Linux Secret Service）
// 封装字段加密密钥。这里只管密钥的封装/解封，不直接存任何凭据值：
// provider / MCP env+headers / OAuth / 渠道 token / WebDAV 口令仍以 AES-GCM 密文落库。
import { randomBytes } from 'node:crypto'
import { safeStorage } from 'electron'
import { errMsg } from '../error'

const FIELD_KEY_BYTES = 32

/** 当前平台能否用 OS 钥匙串保护字段密钥 */
export function isOsKeychainAvailable(): boolean {
  try {
    return safeStorage.isEncryptionAvailable()
  } catch {
    return false
  }
}

/** 生成一把新的字段密钥 */
export function newFieldKey(): Buffer {
  return randomBytes(FIELD_KEY_BYTES)
}

/** 用 safeStorage 封装字段密钥；返回值只放 config.json，不放数据库和日志 */
export function sealFieldKey(key: Buffer): string {
  if (key.length !== FIELD_KEY_BYTES) throw new Error('字段密钥长度无效')
  if (!isOsKeychainAvailable()) throw new Error('当前平台不支持系统钥匙串')
  try {
    return safeStorage.encryptString(key.toString('base64')).toString('base64')
  } catch (e) {
    throw new Error(`系统钥匙串封装字段密钥失败: ${errMsg(e)}`)
  }
}

/** 解开字段密钥；解不开或格式不对一律抛错，调用方必须 fail-closed */
export function openFieldKey(sealed: string): Buffer {
  if (!sealed) throw new Error('字段密钥不存在')
  if (!isOsKeychainAvailable()) throw new Error('当前平台不支持系统钥匙串')
  let plain: string
  try {
    plain = safeStorage.decryptString(Buffer.from(sealed, 'base64'))
  } catch (e) {
    throw new Error(`系统钥匙串无法解开字段密钥: ${errMsg(e)}`)
  }
  const key = Buffer.from(plain, 'base64')
  if (key.length !== FIELD_KEY_BYTES) throw new Error('系统钥匙串中的字段密钥格式无效')
  return key
}
