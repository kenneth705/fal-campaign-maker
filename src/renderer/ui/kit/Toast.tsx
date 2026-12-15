import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { create } from 'zustand'
import { clsx } from 'clsx'
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react'
import { IconButton } from './Button'

export type ToastTone = 'info' | 'success' | 'warning' | 'error'

export interface ToastAction {
  label: string
  run: () => void
}

export interface ToastInput {
  title: string
  detail?: string
  tone?: ToastTone
  action?: ToastAction
  /** Stays until dismissed. Errors are sticky unless explicitly set false. */
  sticky?: boolean
}

export interface ToastItem {
  id: string
  title: string
  detail?: string
  tone: ToastTone
  action?: ToastAction
  sticky: boolean
}

export const TOAST_DURATION_MS = 6000
export const MAX_VISIBLE_TOASTS = 4

interface ToastState {
  toasts: ToastItem[]
  push: (input: ToastInput) => string
  dismiss: (id: string) => void
  clear: () => void
}

let nextId = 0

export const useToastStore = create<ToastState>((set) => ({
  toasts: [],

  push: (input) => {
    const tone = input.tone ?? 'info'
    const item: ToastItem = {
      id: `toast-${++nextId}`,
      title: input.title,
      detail: input.detail,
      tone,
      action: input.action,
      sticky: input.sticky ?? tone === 'error'
    }
    set((s) => ({ toasts: [...s.toasts, item].slice(-MAX_VISIBLE_TOASTS) }))
    return item.id
  },

  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  clear: () => set({ toasts: [] })
}))

/** Callable from anywhere, React or not. Returns the toast id. */
export function toast(input: ToastInput): string {
  return useToastStore.getState().push(input)
}

export function dismissToast(id: string): void {
  useToastStore.getState().dismiss(id)
}

const TONE_ACCENT: Record<ToastTone, string> = {
  info: 'text-neutral-400',
  success: 'text-emerald-400',
  warning: 'text-amber-400',
  error: 'text-red-400'
}

const TONE_ICON: Record<ToastTone, typeof Info> = {
  info: Info,
  success: CheckCircle2,
  warning: AlertTriangle,
  error: XCircle
}

export function Toaster() {
  const toasts = useToastStore((s) => s.toasts)
  if (typeof document === 'undefined') return null

  return createPortal(
    <div
      className="pointer-events-none fixed bottom-4 right-4 z-[100] flex w-80 flex-col gap-2"
      aria-live="polite"
    >
      {toasts.map((t) => (
        <ToastRow key={t.id} toast={t} />
      ))}
    </div>,
    document.body
  )
}

function ToastRow({ toast: item }: { toast: ToastItem }) {
  const dismiss = useToastStore((s) => s.dismiss)
  const [paused, setPaused] = useState(false)
  const Icon = TONE_ICON[item.tone]

  useEffect(() => {
    if (item.sticky || paused) return
    const timer = window.setTimeout(() => dismiss(item.id), TOAST_DURATION_MS)
    return () => window.clearTimeout(timer)
  }, [item.id, item.sticky, paused, dismiss])

  return (
    <div
      role={item.tone === 'error' ? 'alert' : 'status'}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      className="glass-panel-raised pointer-events-auto flex gap-2.5 p-3 shadow-xl"
    >
      <Icon size={15} className={clsx('mt-0.5 shrink-0', TONE_ACCENT[item.tone])} aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium leading-snug">{item.title}</p>
        {item.detail && (
          <p className="mt-0.5 break-words text-xs leading-snug text-neutral-400">{item.detail}</p>
        )}
        {item.action && (
          <button
            type="button"
            onClick={() => {
              item.action?.run()
              dismiss(item.id)
            }}
            className="mt-1.5 text-xs font-medium text-accent hover:underline"
          >
            {item.action.label}
          </button>
        )}
      </div>
      <IconButton
        label="Dismiss"
        size="sm"
        icon={<X size={13} aria-hidden />}
        onClick={() => dismiss(item.id)}
        className="-mr-1 -mt-1"
      />
    </div>
  )
}
