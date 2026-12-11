// @vitest-environment node
// shell_exec Windows 引号回归：Node 默认会把 args 里的 " 转义成 \"，cmd /s 不还原。
// 这里跑真实 cmd.exe（仅 Windows），断言 stdout 不再带反斜杠转义。
import { describe, it, expect, vi } from 'vitest'

vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: (key: string) => {
      if (key === 'agent.shell_enabled') return '1'
      if (key === 'agent.shell_policy') return 'auto-safe'
      if (key === 'agent.workspace_dir') return process.cwd()
      return null
    }
  }
}))

// fs-tools → file-snapshots → portable 顶层要用 app.isPackaged
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
}))

import { shellExecTool } from '../src/main/tools/shell-tools'

const run = describe.runIf(process.platform === 'win32')

run('shell_exec Windows 引号传递', () => {
  it('echo "---DIR---" 输出不含字面反斜杠', async () => {
    const out = JSON.parse(await shellExecTool.execute({ command: 'echo "---DIR---"' }))
    expect(out.exitCode).toBe(0)
    expect(out.stdout).toContain('---DIR---')
    expect(out.stdout).not.toContain('\\"')
  })

  it('带空格的引号路径与管道照常工作', async () => {
    const out = JSON.parse(
      await shellExecTool.execute({ command: 'echo "hello world" | findstr hello' })
    )
    expect(out.exitCode).toBe(0)
    expect(out.stdout).toContain('hello world')
    expect(out.stdout).not.toContain('\\"')
  })
})
