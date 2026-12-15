import { useId } from 'react'
import type { ReactNode } from 'react'
import { clsx } from 'clsx'
import { X } from 'lucide-react'
import { IconButton } from './Button'
import { scrimMouseDown, useOverlay } from './overlay'

export type DialogSize = 'sm' | 'md' | 'lg' | 'xl'

const SIZE: Record<DialogSize, string> = {
  sm: 'w-96',
  md: 'w-[32rem]',
  lg: 'w-[44rem]',
  xl: 'w-[60rem]'
}

export interface DialogProps {
  title: string
  onClose: () => void
  size?: DialogSize
  /** false while an operation is in flight: Escape and scrim clicks do nothing. */
  dismissable?: boolean
  showClose?: boolean
  /** Rendered under the body, right-aligned — the button row slot. */
  footer?: ReactNode
  className?: string
  /** Spacing override for the title; legacy wrappers need their exact margins. */
  titleClassName?: string
  children: ReactNode
}

/**
 * The app's one modal. Focus is trapped and restored, Escape closes the topmost
 * dialog only, a press that starts on the scrim dismisses, body scroll is
 * locked. Mounted means open — render it conditionally.
 */
export function Dialog({
  title,
  onClose,
  size = 'md',
  dismissable = true,
  showClose = false,
  footer,
  className,
  titleClassName,
  children
}: DialogProps) {
  const titleId = useId()
  const panelRef = useOverlay({ onDismiss: onClose, dismissable })

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6"
      onMouseDown={(e) => scrimMouseDown(e, dismissable, onClose)}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={clsx(
          'glass-panel-raised max-h-full overflow-y-auto p-5 focus:outline-none',
          SIZE[size],
          className
        )}
      >
        <div className="flex items-start gap-3">
          <h3 id={titleId} className={clsx('flex-1 text-base font-medium', titleClassName)}>
            {title}
          </h3>
          {showClose && (
            <IconButton
              label="Close"
              size="sm"
              icon={<X size={14} aria-hidden />}
              onClick={onClose}
              className="-mr-1 -mt-1"
            />
          )}
        </div>
        {children}
        {footer && <div className="mt-4 flex justify-end gap-2">{footer}</div>}
      </div>
    </div>
  )
}
