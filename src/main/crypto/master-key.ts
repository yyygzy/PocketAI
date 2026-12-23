// MasterKeyManager：主进程内存中的密钥管理器
//
// 职责：
// 1. 持有从用户主密码派生的 AES-256 密钥（进程内存中，不持久化）
// 2. 为 DB 级加密提供 masterKey（Buffer）
// 3. 为字段级加密提供 per-field 派生密钥
// 4. 提供 hasKey() / setKey() / clear() 状态查询
//
// 生命周期：
// - 启动时：app_config.encryption_mode 决定是否需要密码
//   - 'none'   → 无密码模式，init() 直接派生固定字段密钥并标记已解锁
//   - 'db'     → 显示解锁窗口 → 用户输入密码 → setKey(password, salt)
// - 运行时：锁/解锁可触发 clear() → 重新 deriveKey
// - 退出：进程销毁，密钥自动消失

import { randomBytes } from 'node:crypto'
import type { EncryptionMode } from '../db/database'
import { deriveKeySync, KDF_LEGACY, type KdfParams } from './index'

// 固定密钥（SEC-16-08）：none 模式下字段加密用的**固定可复现**密钥，
// 覆盖全部凭据（provider apiKeys / MCP env+headers / OAuth / 渠道 token / WebDAV 口令），
// 仅提供混淆而非机密性——派生输入（下方口令与盐）随源码公开，
// 任何拿到数据文件的人都能离线复现这把密钥并解出全部凭据。
// 实现上用 deriveKeySync（scrypt）从固定口令 + 固定盐派生，
// 避免源码里出现可直接使用的裸密钥字节；换口令/盐会使
// 已落盘的字段密文与 WebDAV 密码密文全部失效，勿随意改动。
const FIXED_KEY_PASSWORD = 'PocketAI-local-only'
const FIXED_KEY_SALT = Buffer.from('PocketAI-fixed-key-v1', 'utf8')

class MasterKeyManager {
  /** DB 级加密用的 master key（32 字节 Buffer），null = 无密码模式 */
  private masterKey: Buffer | null = null

  /** 无密码模式下字段加密用的固定密钥（只用于 apiKeys 等需要保护但没有主密码的场景） */
  private fixedFieldKey: Buffer | null = null

  /** U-01：OS 钥匙串解封出来的字段密钥；DB 仍是 none 模式 */
  private keychainFieldKey: Buffer | null = null

  /** 当前加密模式 */
  private mode: EncryptionMode = 'none'

  /** 是否已经解锁 */
  private unlocked = false

  /** 应用启动时调用，读取配置 */
  init(mode: EncryptionMode): void {
    this.mode = mode
    // 无密码模式：设置固定密钥，直接解锁。
    // 显式钉 KDF_LEGACY：none 模式下已落盘的 v1: 凭据全靠这把派生结果，改档位=全部作废
    if (mode === 'none') {
      // V4-Iter-195：切到无密码模式必须把 masterKey 一起清掉。留着它，getFieldKey() 就会继续
      // 返回旧主密钥（下面优先取 masterKey）——禁用加密时 restoreFieldCredentials 于是用**旧密钥**重加密
      // 落盘，而下次启动是按固定密钥解的 ⇒ 全部字段凭据 fail-closed 成空串（界面上像「Key 全没了」）。
      this.masterKey = null
      this.keychainFieldKey = null
      this.fixedFieldKey = deriveKeySync(FIXED_KEY_PASSWORD, FIXED_KEY_SALT, KDF_LEGACY).key
      this.unlocked = true
    }
    // 'db' 模式：等待解锁窗口传入密码后调用 setKey()。
    // 同时清掉 none/keychain 模式残留的字段密钥：否则锁屏后 getFieldKey() 仍可能拿到旧密钥。
    else {
      this.masterKey = null
      this.keychainFieldKey = null
      this.fixedFieldKey = null
      this.unlocked = false
    }
  }

  /**
   * 设置主密码派生的密钥
   *  @param password 用户输入的主密码（空字符串 = 禁用加密）
   *  @param salt 已有的 salt（从 app-config 的 salt 双通道读，config.json 优先）；不传则新建
   */
  setKey(password: string, salt?: Buffer, params: KdfParams = KDF_LEGACY): Buffer {
    if (!password) {
      // 空密码 = 禁用加密（与 init('none') 一致地恢复固定字段密钥）
      this.masterKey = null
      this.mode = 'none'
      this.keychainFieldKey = null
      this.fixedFieldKey = deriveKeySync(FIXED_KEY_PASSWORD, FIXED_KEY_SALT, KDF_LEGACY).key
      this.unlocked = true
      return Buffer.alloc(32)
    }
    const keyMat = deriveKeySync(password, salt, params)
    this.masterKey = keyMat.key
    this.unlocked = true
    return this.masterKey
  }

  /** 直接设置密钥（用于密码校验失败后的回滚） */
  setRawKey(key: Buffer): void {
    this.masterKey = key
    this.mode = 'db'
    this.unlocked = true
  }

  /** 设置 OS 钥匙串保护的字段密钥（DB 仍为 none 模式） */
  setKeychainKey(key: Buffer): void {
    if (key.length !== 32) throw new Error('字段密钥长度无效')
    // DB 已切主密码加密时，字段密钥归主密码派生：不能清掉 masterKey（否则重开加密库失败），
    // 也不能装钥匙串密钥（否则锁屏后 getFieldKey 会绕过主密钥）。
    if (this.mode === 'db') return
    this.masterKey = null
    this.keychainFieldKey = key
    this.unlocked = true
  }

  /** 退回固定混淆密钥；调用方须先用旧密钥搬完字段凭据 */
  clearKeychainKey(): void {
    this.keychainFieldKey = null
    this.fixedFieldKey = deriveKeySync(FIXED_KEY_PASSWORD, FIXED_KEY_SALT, KDF_LEGACY).key
  }

  /** 清除密钥（隐私锁/加密锁触发）。db 模式下字段加密走 masterKey，随之失效；
   *  none 模式的 fixedFieldKey 与 keychainFieldKey 保留以维持后台功能 */
  clear(): void {
    this.masterKey = null
    this.unlocked = this.mode === 'db'
      ? false
      : this.fixedFieldKey !== null || this.keychainFieldKey !== null
  }

  /** 是否已解锁 */
  hasKey(): boolean {
    return this.unlocked
  }

  /** 是否已有 OS 钥匙串解封出的字段密钥 */
  hasKeychainKey(): boolean {
    return this.keychainFieldKey !== null
  }

  /** 是否启用了 DB 级加密 */
  isDbEncrypted(): boolean {
    return this.mode === 'db' && this.masterKey !== null
  }

  /** 获取 DB 级加密 master key（传给 dbService.open()） */
  getDbKey(): Buffer | null {
    return this.masterKey
  }

  /**
   * 获取字段加密密钥：db 模式=主密钥，keychain 模式=OS 解封密钥，
   * 其余 none 库=固定混淆密钥。db 模式锁定期间三者皆空 → 抛错，
   * 杜绝「用错误密钥加密落盘」；此状态下调用方应已被锁网关挡住。
   */
  getFieldKey(): Buffer {
    if (this.masterKey) return this.masterKey
    // db 模式锁定期间不得退回 none/keychain 模式的遗留密钥，否则隐私锁形同虚设
    if (this.mode === 'db') throw new Error('字段加密密钥不可用：加密模式已锁定')
    if (this.keychainFieldKey) return this.keychainFieldKey
    if (this.fixedFieldKey) return this.fixedFieldKey
    throw new Error('字段加密密钥不可用：加密模式已锁定')
  }

  /** 当前加密模式 */
  getMode(): EncryptionMode {
    return this.mode
  }

  /** 生成新 salt（设置主密码时调用） */
  generateSalt(): Buffer {
    return randomBytes(16)
  }
}

export const masterKeyManager = new MasterKeyManager()
