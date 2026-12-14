import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'

export interface SelectOption {
  value: string
  label: string
  disabled?: boolean
}

interface SelectProps {
  value: string | number
  onChange: (value: string) => void
  options: SelectOption[]
  className?: string
  disabled?: boolean
  id?: string
  title?: string
  'aria-label'?: string
  placeholder?: string
  /** 弹层最小宽度（触发按钮过窄时用），默认 140 */
  minWidth?: number
  'data-testid'?: string
}

/**
 * 纸墨风格下拉：原生 <select> 的展开列表由系统绘制（灰底 + 系统蓝高亮），
 * CSS 无法改到弹层，所以这里自绘。触发按钮沿用调用方的 class（.input / .select-mini
 * 或 Tailwind 宽度类），布局与原生 select 一致；弹层 portal 到 body 并用 fixed 定位，
 * 避免被弹窗/滚动容器的 overflow 裁掉。
 */
export function Select({
  value,
  onChange,
  options,
  className = '',
  disabled = false,
  id,
  title,
  'aria-label': ariaLabel,
  placeholder,
  minWidth = 140,
  'data-testid': dataTestId
}: SelectProps) {
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const [rect, setRect] = useState<{
    /** 向下展开用 top，向上展开用 bottom（避免按估算高度反推 top 把弹层顶出窗口） */
    mode: 'below' | 'above'
    top?: number
    bottom?: number
    left: number
    width: number
    maxHeight: number
  } | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  const strValue = String(value)
  const currentIndex = useMemo(
    () => options.findIndex((o) => o.value === strValue),
    [options, strValue]
  )
  const current = currentIndex >= 0 ? options[currentIndex] : undefined

  const close = useCallback(() => {
    setOpen(false)
    setActive(-1)
  }, [])

  const openList = useCallback(() => {
    const el = triggerRef.current
    if (!el || disabled) return
    const r = el.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    // 宽度跟着触发器走，但不许超出窗口（否则右侧选项会被裁掉）
    const width = Math.min(Math.max(r.width, minWidth), Math.max(minWidth, vw - 16))
    const left = Math.min(Math.max(8, r.left), Math.max(8, vw - width - 8))
    const spaceBelow = vh - r.bottom - 8
    const spaceAbove = r.top - 8
    // 下方不足一屏四分之一、且上方更宽裕时才翻上去；否则一律向下（向下更符合直觉）
    const openUp = spaceBelow < 160 && spaceAbove > spaceBelow
    const maxHeight = Math.max(120, Math.min(280, openUp ? spaceAbove : spaceBelow))
    setRect(
      openUp
        ? { mode: 'above', bottom: vh - r.top + 4, left, width, maxHeight }
        : { mode: 'below', top: r.bottom + 4, left, width, maxHeight }
    )
    setActive(currentIndex >= 0 ? currentIndex : firstEnabled(options))
    setOpen(true)
  }, [currentIndex, disabled, minWidth, options])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node
      if (triggerRef.current?.contains(t) || popoverRef.current?.contains(t)) return
      close()
    }
    const onScrollOrResize = () => close()
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('resize', onScrollOrResize)
    window.addEventListener('scroll', onScrollOrResize, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('resize', onScrollOrResize)
      window.removeEventListener('scroll', onScrollOrResize, true)
    }
  }, [close, open])

  useEffect(() => {
    if (!open || active < 0) return
    // 列表限高后，当前项可能在折叠线以下：展开时先把它滚进可视区
    document.getElementById(`${listId}-${active}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [active, listId, open])

  const commit = useCallback(
    (index: number) => {
      const opt = options[index]
      if (!opt || opt.disabled) return
      onChange(opt.value)
      close()
      triggerRef.current?.focus()
    },
    [close, onChange, options]
  )

  const move = (from: number, step: 1 | -1) => {
    if (options.length === 0) return -1
    let i = from
    for (let n = 0; n < options.length; n++) {
      i = (i + step + options.length) % options.length
      if (!options[i]?.disabled) return i
    }
    return from
  }

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        openList()
      }
      return
    }
    if (e.key === 'Escape' || e.key === 'Tab') {
      if (e.key === 'Escape') e.preventDefault()
      close()
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActive((i) => move(i, 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((i) => move(i, -1))
    } else if (e.key === 'Home') {
      e.preventDefault()
      setActive(move(-1, 1))
    } else if (e.key === 'End') {
      e.preventDefault()
      setActive(move(options.length, -1))
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      commit(active)
    }
  }

  return (
    <>
      <button
        type="button"
        ref={triggerRef}
        id={id}
        title={title}
        data-testid={dataTestId}
        aria-label={ariaLabel}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
        disabled={disabled}
        onClick={() => (open ? close() : openList())}
        onKeyDown={onKeyDown}
        className={`inline-flex items-center justify-between gap-1.5 text-left ${disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'} ${className}`}
      >
        <span className="min-w-0 truncate" title={current?.label ?? placeholder ?? ''}>{current?.label ?? placeholder ?? ''}</span>
        <svg
          aria-hidden="true"
          width="10"
          height="10"
          viewBox="0 0 10 10"
          className="shrink-0 opacity-55"
        >
          <path
            d="M2 3.5 5 6.5 8 3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      {open &&
        rect &&
        createPortal(
          <div
            ref={popoverRef}
            id={listId}
            role="listbox"
            aria-label={ariaLabel}
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            style={{
              position: 'fixed',
              ...(rect.mode === 'above' ? { bottom: rect.bottom } : { top: rect.top }),
              left: rect.left,
              width: rect.width,
              maxHeight: rect.maxHeight,
              // 面板可能被嵌在 z-[9999] 的浮窗里，弹层 portal 到 body 后必须更高才不被盖住
              zIndex: 10000
            }}
            className="overflow-y-auto overflow-x-hidden rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-bg-elevated)] p-1 shadow-[var(--shadow-soft)]"
          >
            {options.map((opt, i) => {
              const selected = opt.value === strValue
              return (
                <div
                  key={opt.value}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={selected}
                  aria-disabled={opt.disabled || undefined}
                  onPointerEnter={() => !opt.disabled && setActive(i)}
                  onClick={() => commit(i)}
                  className={`flex items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-xs ${
                    opt.disabled
                      ? 'cursor-not-allowed text-[var(--color-text-muted)]'
                      : active === i
                        ? 'cursor-pointer bg-[var(--color-surface-hover)] text-[var(--color-text)]'
                        : 'cursor-pointer text-[var(--color-text)]'
                  }`}
                >
                  <span className="min-w-0 truncate" title={opt.label}>{opt.label}</span>
                  {selected && (
                    <svg
                      aria-hidden="true"
                      width="11"
                      height="11"
                      viewBox="0 0 12 12"
                      className="shrink-0 text-[var(--color-text-weak)]"
                    >
                      <path
                        d="M2.5 6.2 4.8 8.5 9.5 3.8"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  )}
                </div>
              )
            })}
          </div>,
          document.body
        )}
    </>
  )
}

function firstEnabled(options: SelectOption[]): number {
  const i = options.findIndex((o) => !o.disabled)
  return i
}
