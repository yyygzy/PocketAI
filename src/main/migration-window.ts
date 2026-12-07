// U-12③：数据目录迁移进度窗。
//
// 过去迁移在 boot 最前同步整段复制，用户面对的是无响应黑屏（大附件目录可达数十秒）。
// 现在 boot 先探测「这轮会不会迁移」，需要就先开这扇小窗再异步迁移——语义不变
// （迁移完成前不进入后续启动、失败 fail-closed 退出），变的只是「看得见」。
//
// 实现要点：
//  - 复用主 preload（同一 contextBridge 通道 onMigrationProgress），零新增构建产物；
//  - 页面是内联 data: URL，不依赖数据库/渲染层服务（迁移完成前它们都不可用）；
//  - 文案自带中英双份（读不到用户语言配置：语言配置本身就在待迁移的数据里）；
//  - 不设关闭按钮/最小化——迁移未完成就退出等于半成品，下次启动哨兵会清理重来，
//    用户唯一正确操作是等它完成（失败时主进程会弹错误框并退出）。
import { BrowserWindow } from 'electron'
import path from 'node:path'

/** 导出供渲染契约测试用（运行时仍只通过 data: URL 加载，不依赖构建产物） */
export const PAGE_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; height: 100%; background: #f5f5f4; }
  body { display: flex; align-items: center; justify-content: center; }
  .wrap { width: 320px; font-family: system-ui, sans-serif; color: #44403c; }
  .title { font-size: 15px; font-weight: 600; margin-bottom: 12px; }
  .bar { height: 8px; border-radius: 4px; background: #e7e5e4; overflow: hidden; }
  .fill { height: 100%; width: 0%; background: #0f766e; transition: width .25s ease; }
  .fill.indeterminate { width: 35%; animation: slide 1.2s ease-in-out infinite alternate; }
  @keyframes slide { from { margin-left: 0; } to { margin-left: 65%; } }
  .detail { font-size: 12px; color: #78716c; margin-top: 10px; min-height: 16px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="title">正在迁移数据 / Migrating data&hellip;</div>
  <div class="bar"><div id="fill" class="fill indeterminate"></div></div>
  <div id="detail" class="detail"></div>
</div>
<script>
  var fill = document.getElementById('fill')
  var detail = document.getElementById('detail')
  function detailText(p) {
    if (p.stage === 'db') {
      // U-12④：版本行是 DB 回填的迁移名（中英混排由 database.ts 给定），不读 i18n（语言配置尚在待迁移数据里）
      return 'v' + (p.version || '') + ' · ' + (p.label || '') + ' · ' +
        p.doneFiles + ' / ' + p.totalFiles + '  ·  回填索引 / Rebuilding indexes'
    }
    if (p.stage === 'copy') return '复制数据 / Copying'
    if (p.stage === 'verify') return '校验数据 / Verifying'
    return '完成 / Done'
  }
  function render(p) {
    if (!p) return
    if (p.totalFiles > 0) {
      fill.classList.remove('indeterminate')
      fill.style.width = Math.max(2, Math.min(100, Math.round((p.doneFiles / p.totalFiles) * 100))) + '%'
      detail.textContent = p.doneFiles + ' / ' + p.totalFiles + '  ·  ' + detailText(p)
    } else {
      detail.textContent = p.stage === 'done' || p.stage === 'verify' || p.stage === 'db'
        ? detailText(p)
        : ''
    }
  }
  if (window.pocketai && window.pocketai.onMigrationProgress) {
    window.pocketai.onMigrationProgress(render)
  }
</script>
</body>
</html>`

export function createMigrationProgressWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 420,
    height: 168,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    title: '数据迁移 / Data migration',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  win.once('ready-to-show', () => {
    win.show()
  })
  // data: URL 常规字符即可（无用户输入插值），base64 免转义
  void win.loadURL(
    'data:text/html;charset=utf-8;base64,' + Buffer.from(PAGE_HTML, 'utf8').toString('base64')
  )
  return win
}
