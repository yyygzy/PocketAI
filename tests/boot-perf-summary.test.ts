// @vitest-environment node
// U-12⑤ 冷启动汇总脚本的解析口径看门：
// - [perf] 行提取（时间戳 + 标签 + ms）
// - 会话切分（「目录/日志初始化」开新会话）
// - 渲染端 boot: 前缀打点与主进程打点同表
// - 非 [perf] 行 / 缺 ms 的行忽略
import { describe, it, expect } from 'vitest'
import { parseBootSessions, SESSION_START_LABEL } from '../scripts/boot-perf-summary.mjs'

describe('boot-perf-summary 解析', () => {
  const t = (s: string) => `2026-12-01 10:00:${s}`

  it('按「目录/日志初始化」切分会话，打点按行序归入', () => {
    const lines = [
      `${t('00')} INFO  [boot] [perf] ${SESSION_START_LABEL}: 120ms`,
      `${t('01')} INFO  [boot] [perf] DB 无密码打开+迁移: 340ms`,
      `${t('02')} INFO  [boot] [perf] 主窗口已创建（渲染 bundle 开始加载）: 500ms`,
      `${t('03')} INFO  [boot] [perf] ${SESSION_START_LABEL}: 110ms`,
      `${t('04')} INFO  [boot] [perf] DB 加密探测: 260ms`
    ]
    const sessions = parseBootSessions(lines)
    expect(sessions).toHaveLength(2)
    expect(sessions[0]!.marks.map((m) => m.ms)).toEqual([120, 340, 500])
    expect(sessions[1]!.marks.map((m) => m.ms)).toEqual([110, 260])
    expect(sessions[0]!.start).toBe(t('00'))
  })

  it('渲染端 boot: 前缀打点与主进程打点同表收录', () => {
    const lines = [
      `${t('00')} INFO  [boot] [perf] ${SESSION_START_LABEL}: 120ms`,
      `${t('05')} INFO  [perf] boot:renderer:module-loaded: 87ms（渲染端相对时标）`,
      `${t('06')} INFO  [perf] boot:renderer:react-submitted: 640ms（渲染端相对时标）`,
      `${t('07')} INFO  [boot] [perf] 渲染层 ready-to-show: 700ms`,
      `${t('08')} INFO  [boot] [perf] 主窗口已显示（渲染层首帧可见）: 710ms`
    ]
    const sessions = parseBootSessions(lines)
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.marks).toHaveLength(5)
    expect(sessions[0]!.marks[1]!.label).toBe('boot:renderer:module-loaded')
    expect(sessions[0]!.marks.at(-1)!.label).toBe('主窗口已显示（渲染层首帧可见）')
  })

  it('非 [perf] 行与畸形行被忽略；无打点行时返回空', () => {
    const lines = [
      `${t('00')} INFO  [chat] 普通日志`,
      '乱糟糟的一行 [perf] 没有毫秒',
      `${t('01')} INFO  [boot] [perf] 凭据迁移 + provider 去重: 480ms`
    ]
    const sessions = parseBootSessions(lines)
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.marks).toHaveLength(1)
    expect(parseBootSessions(['完全无关的行'])).toEqual([])
  })
})
