import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { clsx } from 'clsx'
import { useOverlay } from './overlay'

const VIEWPORT_MARGIN = 8

export interface ContextMenuProps {
  /** Pointer position (clientX/clientY of the contextmenu event). */
  x: number
  y: number
  onClose: () => void
  className?: string
  children: ReactNode
}

/**
 * Point-anchored context menu on the shared overlay machinery (escape stack,
 * focus restore) — replaces the bespoke fixed-position divs that could render
 * off-screen near window edges and ignored Escape.
 */
export function ContextMenu({ x, y, onClose, className, children }: ContextMenuProps) {
  const panelRef = useOverlay({ onDismiss: onClose, trapFocus: false, lockScroll: false })
  const [style, setStyle] = useState<CSSProperties>({ position: 'fixed', top: 0, left: -9999 })
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useLayoutEffect(() => {
    const panel = panelRef.current
    if (!panel) return
    const rect = panel.getBoundingClientRect()
    // Flip each axis when the menu would overflow that edge, then clamp.
    let left = x
    if (left + rect.width > window.innerWidth - VIEWPORT_MARGIN) left = x - rect.width
    left = Math.max(VIEWPORT_MARGIN, Math.min(left, window.innerWidth - rect.width - VIEWPORT_MARGIN))
    let top = y
    if (top + rect.height > window.innerHeight - VIEWPORT_MARGIN) top = y - rect.height
    top = Math.max(VIEWPORT_MARGIN, Math.min(top, window.innerHeight - rect.height - VIEWPORT_MARGIN))
    setStyle({ position: 'fixed', top, left })
  }, [x, y, panelRef])

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target || panelRef.current?.contains(target)) return
      onCloseRef.current()
    }
    // Any scroll/resize under a point-anchored menu detaches it — just close.
    const onScroll = () => onCloseRef.current()
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('resize', onScroll)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('resize', onScroll)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [panelRef])

  return createPortal(
    <div
      ref={panelRef}
      role="menu"
      tabIndex={-1}
      style={style}
      className={clsx(
        'glass-panel-raised z-50 min-w-44 rounded-md border border-white/[0.1] py-1 shadow-xl focus:outline-none',
        className
      )}
      onContextMenu={(event) => event.preventDefault()}
    >
      {children}
    </div>,
    document.body
  )
}

export function ContextMenuItem({
  disabled,
  title,
  danger,
  onSelect,
  children
}: {
  disabled?: boolean
  title?: string
  danger?: boolean
  onSelect: () => void
  children: ReactNode
}) {
  return (
    <button
      role="menuitem"
      className={clsx(
        'block w-full px-3 py-1.5 text-left text-xs hover:bg-white/[0.08] disabled:opacity-40 disabled:hover:bg-transparent',
        danger ? 'text-red-300' : 'text-neutral-200'
      )}
      disabled={disabled}
      title={title}
      onClick={onSelect}
    >
      {children}
    </button>
  )
}

export function ContextMenuSeparator() {
  return <div className="mx-3 my-1 border-t border-white/[0.08]" />
}

export function ContextMenuLabel({ children }: { children: ReactNode }) {
  return (
    <div className="px-3 pb-0.5 pt-1 text-[9px] uppercase tracking-wide text-neutral-500">
      {children}
    </div>
  )
}
