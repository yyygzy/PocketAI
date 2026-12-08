// 系统托盘（Tray）
//
// 提供任务栏右下角的常驻图标 + 右键菜单（显示主窗口 / 退出）+
// 单击切换主窗口可见性。语言切换由 setTrayLang() 触发重建菜单。
//
// 设计要点：
// - 只在主窗口创建后初始化一次（boot 阶段 5 之后调用 initTray）
// - 退出时（will-quit）必须 destroy，否则 Windows 上残留图标
// - icon 用 256px PNG 作源，nativeImage 按 DPI 缩放到 16/32/48px，高清屏不糊
// - 路径必须走 appIconDir()（asarUnpack 解包目录）；打包版原生图标加载读不到 asar 内资源
// - 关窗行为由 index.ts 的 close 钩子决定（close_to_tray 开则 hide、关则二次确认后退出）；
//   托盘只在应用运行期间提供快捷入口，不自行拦截 close
import { Tray, Menu, BrowserWindow, nativeImage } from 'electron'
import path from 'node:path'
import { requestQuit } from './quit-manager'
import { appIconDir } from './windows/boot-guards'
import type { MenuLang } from './menu'
import { createLogger } from './logger'

const log = createLogger('tray')

let tray: Tray | null = null
let lang: MenuLang = 'zh'

function labelText(zh: string, en: string): string {
  return lang !== 'en' ? zh : en
}

function findMainWindow(): BrowserWindow | null {
  return BrowserWindow.getAllWindows().find((w) => !w.isDestroyed()) ?? null
}

function rebuildMenu(): void {
  if (!tray) return
  const contextMenu = Menu.buildFromTemplate([
    {
      label: labelText('显示主窗口', 'Show main window'),
      click: () => {
        const win = findMainWindow()
        if (!win) return
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
      }
    },
    { type: 'separator' },
    {
      label: labelText('退出墨匣', 'Quit Moxia'),
      click: () => requestQuit()
    }
  ])
  tray.setContextMenu(contextMenu)
}

/** 初始化系统托盘（主窗口创建后调用一次） */
export function initTray(currentLang: MenuLang): void {
  if (tray) return // 防止重复初始化
  lang = currentLang
  // 用 appIconDir() 指向 asarUnpack 解包目录，打包版才能读到图标
  const iconPath = path.join(appIconDir(), 'icon-256.png')
  const img = nativeImage.createFromPath(iconPath)
  if (img.isEmpty()) {
    log.warn('icon not found, skip tray init:', iconPath)
    return
  }
  tray = new Tray(img)
  tray.setToolTip('墨匣')
  rebuildMenu()
  // 单击 = 切换主窗口可见性（Windows 常见交互）
  tray.on('click', () => {
    const win = findMainWindow()
    if (!win) return
    if (win.isVisible() && !win.isMinimized() && win.isFocused()) {
      win.hide()
    } else {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }
  })
}

/** 切换托盘菜单语言（与 buildAppLang 联动） */
export function setTrayLang(newLang: MenuLang): void {
  lang = newLang
  rebuildMenu()
}

/** 销毁托盘（app will-quit 时调用） */
export function destroyTray(): void {
  if (tray) {
    tray.destroy()
    tray = null
  }
}
