// 窗口行为：开机自启只在安装版生效，便携版绝不写系统登录项。
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const P = vi.hoisted(() => ({
  isPackaged: true,
  setLoginItemSettings: vi.fn(),
  isPortableRuntime: vi.fn(() => false),
  isLaunchAtLogin: vi.fn(() => false),
  setLaunchAtLogin: vi.fn(),
  isCloseToTray: vi.fn(() => false),
  setCloseToTray: vi.fn(),
  get: vi.fn(() => 'off'),
  set: vi.fn()
}))

vi.mock('electron', () => ({
  app: {
    get isPackaged() { return P.isPackaged },
    setLoginItemSettings: P.setLoginItemSettings
  },
  ipcMain: { handle: vi.fn() }
}))
vi.mock('../src/main/portable', () => ({ isPortableRuntime: P.isPortableRuntime }))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    isLaunchAtLogin: P.isLaunchAtLogin,
    setLaunchAtLogin: P.setLaunchAtLogin,
    isCloseToTray: P.isCloseToTray,
    setCloseToTray: P.setCloseToTray,
    get: P.get,
    set: P.set
  }
}))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })
}))

import { applyLaunchAtLogin, getWindowBehaviorSettings, setLaunchAtLogin } from '../src/main/window-behavior'

beforeEach(() => {
  P.isPackaged = true
  P.setLoginItemSettings.mockClear()
  P.isPortableRuntime.mockReset()
  P.isPortableRuntime.mockReturnValue(false)
  P.isLaunchAtLogin.mockReset()
  P.isLaunchAtLogin.mockReturnValue(false)
  P.isCloseToTray.mockReset()
  P.isCloseToTray.mockReturnValue(false)
  P.setLaunchAtLogin.mockClear()
  P.get.mockClear()
  P.get.mockReturnValue('off')
})

describe('窗口行为 / 开机自启', () => {
  it('dev 环境跳过，不写登录项', () => {
    P.isPackaged = false
    P.isLaunchAtLogin.mockReturnValue(true)
    expect(applyLaunchAtLogin()).toBe(false)
    expect(P.setLoginItemSettings).not.toHaveBeenCalled()
  })

  it('安装版按配置写入', () => {
    P.isLaunchAtLogin.mockReturnValue(true)
    expect(applyLaunchAtLogin()).toBe(true)
    expect(P.setLoginItemSettings).toHaveBeenCalledWith({ openAtLogin: true })

    P.setLoginItemSettings.mockClear()
    P.isLaunchAtLogin.mockReturnValue(false)
    expect(applyLaunchAtLogin()).toBe(true)
    expect(P.setLoginItemSettings).toHaveBeenCalledWith({ openAtLogin: false })
  })

  // 体检第三批 E7：便携版即便把 isPackaged 写成 true，也绝不能拿临时解压目录污染登录项
  it('便携版不写登录项，applied 也是 false', () => {
    P.isPortableRuntime.mockReturnValue(true)
    P.isLaunchAtLogin.mockReturnValue(true)

    expect(getWindowBehaviorSettings().launchAtLoginApplied).toBe(false)
    expect(applyLaunchAtLogin()).toBe(false)
    expect(setLaunchAtLogin(true)).toBe(false)
    expect(P.setLaunchAtLogin).toHaveBeenCalledWith(true)
    expect(P.setLoginItemSettings).not.toHaveBeenCalled()
  })
})
