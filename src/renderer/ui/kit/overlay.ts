import { useEffect, useRef } from 'react'
import type { MouseEvent as ReactMouseEvent, RefObject } from 'react'

// Shared machinery behind Dialog / Sheet / Popover. Three things that every
// hand-rolled modal in this app got slightly differently:
//
//  - Escape: ONE window listener serves a stack, so only the topmost layer
//    reacts and nesting needs no special-casing. Bubble phase (not capture) so
//    a field that stops propagation — MentionEditor, the prompt editors — keeps
//    owning its own Escape, which is the behavior the app already relies on.
//  - Focus: trapped inside the panel and restored to the opener on unmount.
//  - Body scroll: locked while any scroll-locking layer is open (ref-counted).

type EscapeHandler = () => void

const escapeStack: EscapeHandler[] = []

function onWindowKeyDown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return
  const top = escapeStack[escapeStack.length - 1]
  if (top) top()
}

function pushEscapeHandler(handler: EscapeHandler): () => void {
  if (escapeStack.length === 0) window.addEventListener('keydown', onWindowKeyDown)
  escapeStack.push(handler)
  return () => {
    const at = escapeStack.lastIndexOf(handler)
    if (at >= 0) escapeStack.splice(at, 1)
    if (escapeStack.length === 0) window.removeEventListener('keydown', onWindowKeyDown)
  }
}

/**
 * How many overlay layers (Dialog / Sheet / Popover / ContextMenu) are open.
 * Read-only view of the escape stack — global keyboard layers (the editor's
 * action shortcuts) use it to stand down while a modal owns the keyboard.
 */
export function overlayCount(): number {
  return escapeStack.length
}

/** True while any kit overlay layer is open. */
export function hasOpenOverlay(): boolean {
  return escapeStack.length > 0
}

let scrollLocks = 0
let restoreOverflow = ''

function lockBodyScroll(): () => void {
  if (scrollLocks === 0) {
    restoreOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
  }
  scrollLocks += 1
  return () => {
    scrollLocks -= 1
    if (scrollLocks === 0) document.body.style.overflow = restoreOverflow
  }
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])'
].join(',')

function focusableWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.getAttribute('aria-hidden') !== 'true' && !el.hasAttribute('hidden')
  )
}

export interface OverlayOptions {
  onDismiss: () => void
  /** false = Escape and scrim clicks are swallowed (busy states). */
  dismissable?: boolean
  trapFocus?: boolean
  lockScroll?: boolean
  /** false = this layer is CLOSED: it occupies no stack entry, locks nothing,
   *  traps nothing. Lets an anchored layer (Popover) stay mounted while closed
   *  — a mounted-but-closed layer on the stack silences every editor shortcut
   *  via hasOpenOverlay() (the 2026-08-26 dead-keyboard field bug). */
  enabled?: boolean
}

/**
 * Wires Escape / focus trap / scroll lock for one overlay layer. Returns the
 * ref to put on the panel element (the focus trap's boundary).
 */
export function useOverlay({
  onDismiss,
  dismissable = true,
  trapFocus = true,
  lockScroll = true,
  enabled = true
}: OverlayOptions): RefObject<HTMLDivElement> {
  const panelRef = useRef<HTMLDivElement>(null)
  const dismissRef = useRef(onDismiss)
  dismissRef.current = onDismiss

  useEffect(() => {
    if (!enabled) return
    // A non-dismissable layer still occupies the stack so Escape does not fall
    // through to whatever opened it.
    return pushEscapeHandler(() => {
      if (dismissable) dismissRef.current()
    })
  }, [dismissable, enabled])

  useEffect(() => {
    if (!enabled || !lockScroll) return
    return lockBodyScroll()
  }, [lockScroll, enabled])

  useEffect(() => {
    if (!enabled || !trapFocus) return
    const panel = panelRef.current
    if (!panel) return
    const opener = document.activeElement as HTMLElement | null

    const first = focusableWithin(panel)[0]
    if (first) first.focus()
    else panel.focus()

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return
      const items = focusableWithin(panel)
      const firstItem = items[0]
      const lastItem = items[items.length - 1]
      if (!firstItem || !lastItem) {
        e.preventDefault()
        panel.focus()
        return
      }
      const active = document.activeElement
      if (e.shiftKey && (active === firstItem || active === panel)) {
        e.preventDefault()
        lastItem.focus()
      } else if (!e.shiftKey && active === lastItem) {
        e.preventDefault()
        firstItem.focus()
      }
    }

    panel.addEventListener('keydown', onKeyDown)
    return () => {
      panel.removeEventListener('keydown', onKeyDown)
      opener?.focus?.()
    }
  }, [trapFocus, enabled])

  return panelRef
}

/** Dismiss only when the press started on the scrim itself, never on the panel. */
export function scrimMouseDown(
  e: ReactMouseEvent<HTMLElement>,
  dismissable: boolean,
  onDismiss: () => void
): void {
  if (dismissable && e.target === e.currentTarget) onDismiss()
}
