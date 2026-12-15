import { useId } from 'react'
import type { ReactNode } from 'react'
import { clsx } from 'clsx'
import { X } from 'lucide-react'
import { IconButton } from './Button'
import { scrimMouseDown, useOverlay } from './overlay'

export type SheetWidth = 'md' | 'lg'

const WIDTH: Record<SheetWidth, string> = {
  md: 'w-[26rem]',
  lg: 'w-[38rem]'
}

export interface SheetProps {
  title: string
  onClose: () => void
  width?: SheetWidth
  dismissable?: boolean
  showClose?: boolean
  /** Pinned to the bottom of the sheet, below the scrolling body. */
  footer?: ReactNode
  className?: string
  children: ReactNode
}

/** Right-side panel on the same scrim / focus-trap / Escape machinery as Dialog. */
export function Sheet({
  title,
  onClose,
  width = 'md',
  dismissable = true,
  showClose = true,
  footer,
  className,
  children
}: SheetProps) {
  const titleId = useId()
  const panelRef = useOverlay({ onDismiss: onClose, dismissable })

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/60"
      onMouseDown={(e) => scrimMouseDown(e, dismissable, onClose)}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={clsx(
          'glass-panel-raised flex h-full max-w-full flex-col rounded-none border-y-0 border-r-0',
          'focus:outline-none',
          WIDTH[width],
          className
        )}
      >
        <div className="flex shrink-0 items-center gap-3 border-b border-white/[0.06] px-5 py-3.5">
          <h3 id={titleId} className="flex-1 text-sm font-medium">
            {title}
          </h3>
          {showClose && (
            <IconButton
              label="Close"
              size="sm"
              icon={<X size={14} aria-hidden />}
              onClick={onClose}
            />
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-5">{children}</div>
        {footer && (
          <div className="flex shrink-0 justify-end gap-2 border-t border-white/[0.06] px-5 py-3">
            {footer}
          </div>
        )}
      </div>
    </div>
  )
}
