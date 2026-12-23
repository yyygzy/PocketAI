// UnlockPage：解锁窗口渲染组件
// 三种模式：
// - unlock：DB 已加密，输入密码解锁
// - setPassword：首次加密明文 DB，设置新密码
// - recovery：忘记密码，用恢复码 + 新密码重置
import { useCallback, useEffect, useState } from 'react'
import { useI18n } from '../../i18n'
import { useCopyFeedback } from '../../hooks/useCopyFeedback'
import { errText } from '../../utils/error'
import { hasIpcFailed, ipcFailText, logIpcError } from '../../utils/ipc'
import { NEW_MASTER_PASSWORD_MIN } from '../../../../shared/schemas/encryption'

type UnlockMode = 'unlock' | 'setPassword' | 'recovery'

export function UnlockPage() {
  const { t } = useI18n()
  const [mode, setMode] = useState<UnlockMode>('unlock')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [recoveryCode, setRecoveryCode] = useState('')
  const [newCode, setNewCode] = useState('') // 恢复成功后服务端签发的新恢复码
  // §385：恢复码重置密码同样是一次换钥——没能跟着重写的凭据条数要在成功页说一句，别等用户下次用到才发现
  const [rotatedUndecryptable, setRotatedUndecryptable] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  // 恢复码走主进程敏感剪贴板（30s 自动过期），反馈态 2s 后自动复位
  const sensitiveWriter = useCallback(async (text: string) => {
    const r = await window.pocketai.copySensitiveToClipboard(text)
    return r.ok
  }, [])
  const { copied, copy } = useCopyFeedback(2000, sensitiveWriter)

  useEffect(() => {
    // 从 URL 参数读取模式：unlock.html?mode=setPassword
    const params = new URLSearchParams(window.location.search)
    if (params.get('mode') === 'setPassword') {
      setMode('setPassword')
    }
  }, [])

  // ── 防暴力破解：失败计数与退避锁定均在主进程（auth-ratelimit），
  //    渲染层只负责拉取状态并展示倒计时；刷新/重开解锁窗无法绕过 ──
  const [showPwd, setShowPwd] = useState(false)
  const [lockedUntil, setLockedUntil] = useState(0) // 0 = 未锁定；否则退避结束时间戳
  const [remainingMs, setRemainingMs] = useState(0)
  /** 锁定状态那一读失败的原因（§264 第五面）：读不到时 `lockedUntil` 停在 0＝"可以试"，这句要说出来 */
  const [lockUnread, setLockUnread] = useState<{ error?: string } | null>(null)

  useEffect(() => {
    if (!lockedUntil) return
    const tick = () => {
      const left = lockedUntil - Date.now()
      if (left <= 0) {
        setRemainingMs(0)
        setLockedUntil(0)
      } else {
        setRemainingMs(left)
      }
    }
    tick()
    const id = window.setInterval(tick, 200)
    return () => window.clearInterval(id)
  }, [lockedUntil])

  /** 挂载 / 切换 unlock↔recovery 模式时，从主进程同步对应桶的锁定态 */
  const syncLockState = useCallback(async (m: UnlockMode) => {
    if (m === 'setPassword') {
      setLockedUntil(0)
      setRemainingMs(0)
      return
    }
    try {
      const s = await window.pocketai.getAuthLockState()
      // §219：不判就往下算 ⇒ ms 变 0，界面显示现在可以试，而它可能正被锁着（下面那句注释的『不阻断』是刻意的，但『不阻断』不等于谎报没锁）
      // §264 第五面：判了、也只 `return` 同样不够——`lockedUntil` 停在初值 0，主按钮就写着「进入应用」，
      // 等于替这次失败报了"没锁"。不阻断（不拦用户输入）与说实话是两件事，现在两件都做。
      if (hasIpcFailed(s)) {
        setLockUnread({ error: s.error })
        return
      }
      setLockUnread(null)
      const ms = (m === 'recovery' ? s.recover : s.unlock)?.retryAfterMs ?? 0
      if (ms > 0) {
        setLockedUntil(Date.now() + ms)
        setRemainingMs(ms)
      } else {
        setLockedUntil(0)
        setRemainingMs(0)
      }
    } catch (e: unknown) {
      // 状态拉取失败不阻断解锁流程（主进程仍会在提交时强制拦截），但那句话要说，也要留痕
      setLockUnread({ error: errText(e, '') })
      logIpcError('unlock.getAuthLockState', e)
    }
  }, [])

  useEffect(() => { void syncLockState(mode) }, [mode, syncLockState])

  /** 主进程认证失败返回：带 retryAfterMs 时进入锁定倒计时，否则仅展示错误 */
  function applyAuthResult(r: { retryAfterMs?: number }) {
    if (r.retryAfterMs && r.retryAfterMs > 0) {
      setLockedUntil(Date.now() + r.retryAfterMs)
      setRemainingMs(r.retryAfterMs)
      // §264：主进程亲口说"锁到什么时候"——那比"读不到"新，那句要退场（§256 陈旧谎报要收回）
      setLockUnread(null)
    }
  }

  function clearLock() {
    setLockedUntil(0)
    setRemainingMs(0)
    setLockUnread(null)
  }

  /**
   * §264 第五面：这一发读不到时屏上留下的是"未锁定"（主按钮写着「进入应用」／「解锁」），
   * 属于"替这次失败报了个安全方向的反话"。不阻断输入照旧（主进程提交时仍会拦），但那句要常驻，
   * 旁边给一次重试——这一发本来就有现成的重拉路（`syncLockState`）。
   */
  const lockNotice = lockUnread && (
    <div role="alert" className="unlock-error">
      {t('unlock.lockStateUnread', { msg: ipcFailText(lockUnread, t('common.unknownError')) })}
      <button type="button" onClick={() => void syncLockState(mode)}>{t('agent.retryRead')}</button>
    </div>
  )

  // 密码输入框 + 显隐按钮（unlock/setPassword/recovery 三处复用）
  const renderPwd = (opts: {
    value: string
    onChange: (v: string) => void
    placeholder?: string
    autoFocus?: boolean
    disabled?: boolean
  }) => (
    <div style={{ position: 'relative' }}>
      <input
        type={showPwd ? 'text' : 'password'}
        value={opts.value}
        onChange={(e) => opts.onChange(e.target.value)}
        placeholder={opts.placeholder}
        autoFocus={opts.autoFocus}
        disabled={opts.disabled}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) handleSubmit() }}
        style={{ paddingRight: 32 }}
      />
      <button
        type="button"
        onClick={() => setShowPwd((v) => !v)}
        aria-label={showPwd ? t('unlock.hidePwd') : t('unlock.showPwd')}
        title={showPwd ? t('unlock.hidePwd') : t('unlock.showPwd')}
        style={{
          position: 'absolute',
          right: 4,
          top: '50%',
          transform: 'translateY(-50%)',
          background: 'transparent',
          border: 'none',
          cursor: 'pointer',
          padding: 4,
          fontSize: 16,
          color: 'var(--color-text-muted)'
        }}
      >
        {showPwd ? '🙈' : '👁'}
      </button>
    </div>
  )

  // 恢复成功后的「进入应用」：rekey 已完成，用新密码走正常解锁收尾
  // （boot：提交协调器继续启动；运行时：重开 DB 探针 + 关闭解锁窗 + 解锁状态机）
  async function finishAfterRecovery() {
    setBusy(true)
    try {
      const res = await window.pocketai.unlockEncryption(password)
      if (!res.ok) {
        setError(t('unlock.recoverFinishFail'))
        applyAuthResult(res)
      } else {
        clearLock()
      }
    } catch (e) {
      setError(errText(e, t('unlock.submitFailed')))
    } finally {
      setBusy(false)
    }
  }

  async function saveCodeFile(code: string) {
    try {
      const r = await window.pocketai.saveRecoveryFile(code)
      // 取消选择文件是正常分支；写盘失败走 {ok:false} 信封（resolve 不 reject），必须显式报错
      if (r.canceled) return
      if (hasIpcFailed(r)) {
        setError(ipcFailText(r, t('common.unknownError')))
      }
    } catch (e) {
      setError(errText(e, t('common.unknownError')))
    }
  }

  async function handleSubmit() {
    setError('')

    if (mode === 'recovery') {
      if (!recoveryCode.trim()) {
        setError(t('unlock.enterRecovery'))
        return
      }
      if (password.length < NEW_MASTER_PASSWORD_MIN) {
        setError(t('unlock.pwdTooShort'))
        return
      }
      if (password !== confirm) {
        setError(t('unlock.pwdMismatch'))
        return
      }
      setBusy(true)
      try {
        const r = await window.pocketai.recoverWithCode(recoveryCode, password)
        if (!r.ok || !r.recoveryCode) {
          setError(r.error ?? t('unlock.recoverFailed'))
          applyAuthResult(r)
          return
        }
        // 重置成功，清空本地锁定态（主进程两桶已随密码重置清零）
        clearLock()
        // 停在成功页展示新恢复码，用户确认保存后再进入应用
        setNewCode(r.recoveryCode)
        setRotatedUndecryptable(r.undecryptableCount ?? 0)
      } catch (e) {
        setError(errText(e, t('unlock.recoverFailed')))
      } finally {
        setBusy(false)
      }
      return
    }

    if (!password) {
      setError(t('unlock.enterPwd'))
      return
    }

    if (mode === 'setPassword') {
      if (password.length < NEW_MASTER_PASSWORD_MIN) {
        setError(t('unlock.pwdTooShort'))
        return
      }
      if (password !== confirm) {
        setError(t('unlock.pwdMismatch'))
        return
      }
    }

    setBusy(true)
    try {
      let res: { ok: boolean; error?: string; retryAfterMs?: number }
      if (mode === 'unlock') {
        res = await window.pocketai.unlockEncryption(password)
      } else {
        res = await window.pocketai.setMasterPassword(password)
      }
      if (!res.ok) {
        setError(res.error ?? t('unlock.submitFailed'))
        applyAuthResult(res)
        return
      }
      // 成功：清锁定态（unlock 后窗口由主进程关闭）
      clearLock()
      // 提交后窗口会被主进程关闭
    } catch (e) {
      setError(errText(e, t('unlock.submitFailed')))
    } finally {
      setBusy(false)
    }
  }

  // ─── 恢复成功页：强制展示并要求保存新恢复码 ───
  if (newCode) {
    return (
      <div className="unlock-page">
        <div className="unlock-card">
          <h1 className="unlock-title">{t('unlock.recoveredTitle')}</h1>
          <p className="unlock-subtitle">{t('unlock.recoveredSubtitle')}</p>
          <div className="unlock-field">
            <label>{t('unlock.newRecoveryLabel')}</label>
            <textarea
              className="recovery-code-box"
              readOnly
              value={newCode}
              rows={3}
              onFocus={(e) => e.currentTarget.select()}
            />
          </div>
          <div className="flex gap-2 mb-3">
            <button
              className="unlock-btn-secondary"
              onClick={async () => {
                try {
                  if (!(await copy(newCode))) setError(t('common.copyFailed'))
                } catch {
                  // 恢复码复制失败必须提示：用户误以为已复制会导致无法找回数据
                  setError(t('common.copyFailed'))
                }
              }}
            >
              {t('unlock.copyCode')}
            </button>
            <button className="unlock-btn-secondary" onClick={() => saveCodeFile(newCode)}>
              {t('unlock.saveCodeFile')}
            </button>
          </div>
          {copied && <p className="unlock-recovery-warn">{t('enc.clipboardAutoClear', { s: 30 })}</p>}
          {rotatedUndecryptable > 0 && (
            <p className="unlock-recovery-warn">{t('enc.rotateUndecryptable', { n: rotatedUndecryptable })}</p>
          )}
          <p className="unlock-recovery-warn">{t('unlock.recoveryWarn')}</p>
          {error && <div className="unlock-error">{error}</div>}
          {lockNotice}
          <button className="unlock-btn" onClick={finishAfterRecovery} disabled={busy || remainingMs > 0}>
            {remainingMs > 0
              ? t('unlock.tooManyAttempts', { s: Math.ceil(remainingMs / 1000) })
              : busy
              ? t('common.processing')
              : t('unlock.enterApp')}
          </button>
        </div>
      </div>
    )
  }

  const btnText =
    mode === 'recovery'
      ? t('unlock.recoverBtn')
      : mode === 'unlock'
      ? t('unlock.btn')
      : t('unlock.setBtn')

  return (
    <div className="unlock-page">
      <div className="unlock-card">
        <h1 className="unlock-title">
          {mode === 'unlock'
            ? t('unlock.title')
            : mode === 'setPassword'
            ? t('unlock.setTitle')
            : t('unlock.recoveryTitle')}
        </h1>
        <p className="unlock-subtitle">
          {mode === 'unlock'
            ? t('unlock.subtitle')
            : mode === 'setPassword'
            ? t('unlock.setSubtitle')
            : t('unlock.recoverySubtitle')}
        </p>

        {mode === 'recovery' && (
          <div className="unlock-field">
            <label>{t('unlock.recoveryCode')}</label>
            <input
              type="text"
              autoFocus
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              className="recovery-code-input"
              value={recoveryCode}
              onChange={(e) => setRecoveryCode(e.target.value)}
              placeholder={t('unlock.phRecovery')}
              disabled={busy}
            />
          </div>
        )}

        {mode !== 'recovery' && (
          <div className="unlock-field">
            <label>{t('unlock.password')}</label>
            {renderPwd({
              value: password,
              onChange: setPassword,
              // 解锁态输入的是「已有密码」，最短长度只对 6~9 位的历史密码生效，
              // 提示里写死下限会让人误以为自己密码不合格；新设/重置才是 10 位下限。
              placeholder:
                mode === 'setPassword' ? t('unlock.phNewPwd') : t('lock.pwdPlaceholder'),
              autoFocus: true,
              disabled: busy || remainingMs > 0
            })}
          </div>
        )}

        {(mode === 'setPassword' || mode === 'recovery') && (
          <>
            {mode === 'recovery' && (
              <div className="unlock-field">
                <label>{t('unlock.newPassword')}</label>
                {renderPwd({
                  value: password,
                  onChange: setPassword,
                  placeholder: t('unlock.phNewPwd'),
                  disabled: busy || remainingMs > 0
                })}
              </div>
            )}
            <div className="unlock-field">
              <label>{t('unlock.confirm')}</label>
              {renderPwd({
                value: confirm,
                onChange: setConfirm,
                placeholder: t('unlock.phConfirm'),
                disabled: busy || remainingMs > 0
              })}
            </div>
          </>
        )}

        {error && <div className="unlock-error">{error}</div>}
        {lockNotice}

        <button className="unlock-btn" onClick={handleSubmit} disabled={busy || remainingMs > 0}>
          {remainingMs > 0
            ? t('unlock.tooManyAttempts', { s: Math.ceil(remainingMs / 1000) })
            : busy
            ? t('common.processing')
            : btnText}
        </button>

        <div className="unlock-switch">
          {mode === 'unlock' && (
            <button type="button" onClick={() => { setMode('recovery'); setError('') }} disabled={busy}>
              {t('unlock.useRecovery')}
            </button>
          )}
          {mode === 'recovery' && (
            <button type="button" onClick={() => { setMode('unlock'); setError('') }} disabled={busy}>
              {t('unlock.backToPwd')}
            </button>
          )}
        </div>

        <div className="unlock-hint">
          <p>
            {t('unlock.kdf')}<code>scrypt</code>
          </p>
          <p>
            {t('unlock.enc')}<code>AES-256-GCM</code>
          </p>
          <p>
            {t('unlock.warn')}
          </p>
        </div>
      </div>
    </div>
  )
}
