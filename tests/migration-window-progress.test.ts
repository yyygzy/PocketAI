// @vitest-environment jsdom
// U-12④：迁移进度窗内联页面的渲染契约。
// 在 jsdom 环境里真跑 PAGE_HTML 里的 <script>（不是读源码字符串做形状闸门），
// 确保 copy/verify/done 旧口径不回退，db 阶段显示版本/迁移名/行数进度。
import { describe, it, expect, beforeEach } from 'vitest'
import { PAGE_HTML } from '../src/main/migration-window'

interface Progress {
  stage: 'copy' | 'verify' | 'done' | 'db'
  doneFiles: number
  totalFiles: number
  label?: string
  version?: number
}

const INLINE_SCRIPT = PAGE_HTML.match(/<script>([\s\S]*?)<\/script>/)![1]!
let handler: ((p: Progress) => void) | null = null

beforeEach(() => {
  document.body.innerHTML = PAGE_HTML.slice(PAGE_HTML.indexOf('<body>'), PAGE_HTML.indexOf('</body>'))
  handler = null
  ;(window as unknown as { pocketai: unknown }).pocketai = {
    onMigrationProgress: (h: (p: Progress) => void) => {
      handler = h
    }
  }
  // eslint-disable-next-line no-new-func
  new Function(INLINE_SCRIPT)()
})

function emit(p: Progress): void {
  expect(handler, '页面必须订阅 onMigrationProgress').not.toBeNull()
  handler!(p)
}

function detail(): string {
  return document.getElementById('detail')!.textContent ?? ''
}

function width(): string {
  return (document.getElementById('fill') as HTMLElement).style.width
}

function indeterminate(): boolean {
  return document.getElementById('fill')!.classList.contains('indeterminate')
}

describe('迁移进度窗：copy/verify/done 旧口径 + U-12④ db 阶段', () => {
  it('copy 阶段仍显示「复制数据 / Copying」并按比例走进度条', () => {
    emit({ stage: 'copy', doneFiles: 1, totalFiles: 4 })
    expect(detail()).toContain('复制数据 / Copying')
    expect(width()).toBe('25%')
    expect(indeterminate()).toBe(false)
  })

  it('done 阶段仍显示「完成 / Done」', () => {
    emit({ stage: 'done', doneFiles: 4, totalFiles: 4 })
    expect(detail()).toContain('完成 / Done')
    expect(width()).toBe('100%')
  })

  it('db 阶段显示版本号、迁移名、回填行数与「回填索引 / Rebuilding indexes」，不再误显示 Done', () => {
    emit({ stage: 'db', doneFiles: 250, totalFiles: 1000, label: 'kb_chunks_fts rowid 重灌', version: 84 })
    expect(detail()).toContain('v84')
    expect(detail()).toContain('kb_chunks_fts rowid 重灌')
    expect(detail()).toContain('250 / 1000')
    expect(detail()).toContain('回填索引 / Rebuilding indexes')
    expect(detail()).not.toContain('完成 / Done')
    expect(width()).toBe('25%')
  })

  it('db 阶段空表（total=0）只靠文案不画百分比，仍保留版本与迁移名', () => {
    emit({ stage: 'db', doneFiles: 0, totalFiles: 0, label: 'kb_chunks_fts(trigram)', version: 18 })
    expect(detail()).toContain('v18')
    expect(detail()).toContain('kb_chunks_fts(trigram)')
    expect(indeterminate()).toBe(true)
  })
})
