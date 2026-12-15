import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { clsx } from 'clsx'
import { useOverlay } from './overlay'

const VIEWPORT_MARGIN = 8
const ANCHOR_GAP = 6

export type PopoverSide = 'bottom' | 'top'
export type PopoverAlign = 'start' | 'end'

export interface PopoverProps {
  anchorEl: HTMLElement | null
  onClose: () => void
  side?: PopoverSide
  align?: PopoverAlign
  /** Menus want role="menu"; plain floating panels want nothing. */
  role?: 'menu' | 'listbox' | 'dialog'
  /** Move focus into the panel on open (menus). Off by default: focus stays on the anchor. */
  autoFocus?: boolean
  matchAnchorWidth?: boolean
  className?: string
  children: ReactNode
}

/**
 * Anchored floating panel, portalled to body and positioned with fixed
 * coordinates measured from the anchor rect (no positioning library). Closes on
 * outside mousedown and Escape.
 */
export function Popover({
  anchorEl,
  onClose,
  side = 'bottom',
  align = 'start',
  role,
  autoFocus = false,
  matchAnchorWidth = false,
  className,
  children
}: PopoverProps) {
  // anchorEl === null means CLOSED: no overlay-stack entry (hasOpenOverlay()
  // silences all editor shortcuts) and nothing rendered — a caller that stays
  // mounted with a null anchor must be inert.
  const panelRef = useOverlay({
    onDismiss: onClose,
    trapFocus: autoFocus,
    lockScroll: false,
    enabled: anchorEl !== null
  })
  const [style, setStyle] = useState<CSSProperties>({ position: 'fixed', top: 0, left: -9999 })
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useLayoutEffect(() => {
    const panel = panelRef.current
    if (!anchorEl || !panel) return

    const place = () => {
      const anchor = anchorEl.getBoundingClientRect()
      const rect = panel.getBoundingClientRect()
      const maxLeft = window.innerWidth - rect.width - VIEWPORT_MARGIN
      const maxTop = window.innerHeight - rect.height - VIEWPORT_MARGIN

      let left = align === 'end' ? anchor.right - rect.width : anchor.left
      left = Math.max(VIEWPORT_MARGIN, Math.min(left, Math.max(VIEWPORT_MARGIN, maxLeft)))

      let top = side === 'top' ? anchor.top - rect.height - ANCHOR_GAP : anchor.bottom + ANCHOR_GAP
      // Flip to the other side when the preferred one overflows
      if (side === 'bottom' && top > maxTop && anchor.top - rect.height - ANCHOR_GAP > VIEWPORT_MARGIN) {
        top = anchor.top - rect.height - ANCHOR_GAP
      } else if (side === 'top' && top < VIEWPORT_MARGIN && anchor.bottom + rect.height < maxTop) {
        top = anchor.bottom + ANCHOR_GAP
      }
      top = Math.max(VIEWPORT_MARGIN, Math.min(top, Math.max(VIEWPORT_MARGIN, maxTop)))

      setStyle({
        position: 'fixed',
        top,
        left,
        ...(matchAnchorWidth ? { width: anchor.width } : null)
      })
    }

    place()
    window.addEventListener('resize', place)
    // capture: catches scrolling in any ancestor container, not just the window
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [anchorEl, align, side, matchAnchorWidth, panelRef])

  useEffect(() => {
    if (!anchorEl) return
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (panelRef.current?.contains(target)) return
      if (anchorEl.contains(target)) return
      onCloseRef.current()
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [anchorEl, panelRef])

  if (!anchorEl) return null

  return createPortal(
    <div
      ref={panelRef}
      role={role}
      tabIndex={-1}
      style={style}
      className={clsx('glass-panel-raised z-50 p-1 shadow-xl focus:outline-none', className)}
    >
      {children}
    </div>,
    document.body
  )
}
