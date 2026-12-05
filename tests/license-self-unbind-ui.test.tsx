// @vitest-environment jsdom
// U-11 卡密自助解绑 UI 回归：
// - changed=true：确认后调 onlineUnbindLicense，成功提示 + onChange（父页重拉授权）
// - changed=false：服务端本就无绑定 → 「本机授权保持不变」提示
// - FINGERPRINT_MISMATCH → 按稳定错误码走 i18n 差异化提示
// - 取消确认弹窗 → 不发任何请求
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { act } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { LicensePanel } from '../src/renderer/src/modules/settings/SettingsModule'
import { zh } from '../src/renderer/src/i18n/zh'
import type { LicenseStatus, UnbindOnlineResult } from '../src/shared/types'

const L = (key: string): string => (zh as unknown as Record<string, string>)[key]!
const settle = (): Promise<void> => act(async () => { await new Promise((r) => setTimeout(r, 0)) })

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {
    /* jsdom 没有布局 */
  }
})

const lic = (): LicenseStatus =>
  ({ valid: true, payload: { owner: '墨匣用户', plan: 'pro', expires_at: Date.now() + 86400000, features: [] } }) as unknown as LicenseStatus

const CODE = 'PA-AAAA-BBBB-CCCC'

/** 挂载面板并展开解绑区、填入卡密（每条用例从这里开始） */
async function mountAndOpenUnbind(impl: (code: string) => Promise<UnbindOnlineResult>): Promise<void> {
  stubPocketai({
    getLicenseFingerprint: () => 'fp-1234',
    onlineUnbindLicense: impl
  })
  mountWithProviders(<LicensePanel lic={lic()} err={null} onChange={() => {}} />)
  fireEvent.click(screen.getByRole('button', { name: new RegExp(L('lic.unbind')) }))
  const input = screen.getByPlaceholderText(L('lic.codePlaceholder'))
  fireEvent.change(input, { target: { value: CODE } })
  await settle()
}

describe('LicensePanel 自助解绑（U-11）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('解绑成功（changed=true）→ 提示已解绑，且触发 onChange 重拉授权', async () => {
    const onChange = vi.fn()
    const unbind = vi.fn(async (): Promise<UnbindOnlineResult> => ({ ok: true, changed: true }))
    stubPocketai({
      getLicenseFingerprint: () => 'fp-1234',
      onlineUnbindLicense: unbind
    })
    mountWithProviders(<LicensePanel lic={lic()} err={null} onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(L('lic.unbind')) }))
    fireEvent.change(screen.getByPlaceholderText(L('lic.codePlaceholder')), { target: { value: CODE } })
    await settle()

    fireEvent.click(screen.getByRole('button', { name: L('lic.unbind') }))
    // 确认弹窗出现后点「确认」
    await waitFor(() => expect(screen.getByText(L('lic.unbindConfirm'))).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: L('common.confirm') }))
    await waitFor(() => expect(screen.getByText(L('lic.unbound'))).toBeTruthy())
    expect(unbind).toHaveBeenCalledWith(CODE)
    expect(onChange).toHaveBeenCalled()
  })

  it('changed=false（服务端本就无绑定）→ 「本机授权保持不变」', async () => {
    await mountAndOpenUnbind(async () => ({ ok: true, changed: false }))
    fireEvent.click(screen.getByRole('button', { name: L('lic.unbind') }))
    await waitFor(() => expect(screen.getByText(L('lic.unbindConfirm'))).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: L('common.confirm') }))
    await waitFor(() => expect(screen.getByText(L('lic.unboundNoChange'))).toBeTruthy())
  })

  it('FINGERPRINT_MISMATCH → 按稳定错误码出差异化提示', async () => {
    await mountAndOpenUnbind(async () => ({ ok: false, code: 'FINGERPRINT_MISMATCH' }))
    fireEvent.click(screen.getByRole('button', { name: L('lic.unbind') }))
    await waitFor(() => expect(screen.getByText(L('lic.unbindConfirm'))).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: L('common.confirm') }))
    await waitFor(() => expect(screen.getByText(L('lic.err.FINGERPRINT_MISMATCH'))).toBeTruthy())
  })

  it('取消确认弹窗 → 不发任何解绑请求', async () => {
    const unbind = vi.fn(async (): Promise<UnbindOnlineResult> => ({ ok: true, changed: true }))
    await mountAndOpenUnbind(unbind)
    fireEvent.click(screen.getByRole('button', { name: L('lic.unbind') }))
    await waitFor(() => expect(screen.getByText(L('lic.unbindConfirm'))).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: L('common.cancel') }))
    await settle()
    expect(unbind).not.toHaveBeenCalled()
  })
})

describe('LicensePanel 在线状态显示（U-11「未复核」拍板）', () => {
  it('unknown ⇒ 显示「在线授权 / 未复核」，不把未复核当成没有状态', () => {
    stubPocketai({ getLicenseFingerprint: () => 'fp-1234' })
    const onlineLic = { ...lic(), online: { status: 'unknown' } } as LicenseStatus
    mountWithProviders(<LicensePanel lic={onlineLic} err={null} onChange={() => {}} />)
    expect(screen.getByText(L('lic.onlineStatus'))).toBeTruthy()
    expect(screen.getByText(L('lic.onlineUnknown'))).toBeTruthy()
  })
})
