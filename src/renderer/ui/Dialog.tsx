import { useEffect, useRef, useState } from 'react'
import { clsx } from 'clsx'
import { Button, Dialog as KitDialog, scrimMouseDown, useOverlay } from './kit'

// Legacy dialog surface, kept API- and pixel-identical for its ~20 call sites
// while delegating to the kit — which is what gives every one of them a focus
// trap and the same Escape behavior. New code should use the kit directly.

interface PromptDialogProps {
  title: string
  label: string
  initialValue?: string
  confirmLabel: string
  onConfirm: (value: string) => void
  onCancel: () => void
}

export function PromptDialog({
  title,
  label,
  initialValue = '',
  confirmLabel,
  onConfirm,
  onCancel
}: PromptDialogProps) {
  const [value, setValue] = useState(initialValue)
  const inputRef = useRef<HTMLInputElement>(null)

  // Runs after the kit dialog's trap has focused the first control, so the
  // input still wins (child effects fire before the parent's).
  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  const submit = () => {
    const trimmed = value.trim()
    if (trimmed) onConfirm(trimmed)
  }

  return (
    <KitDialog title={title} onClose={onCancel} size="sm" titleClassName="mb-3">
      <form
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <input
          ref={inputRef}
          type="text"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          aria-label={label}
          placeholder={label}
          className="hairline mb-4 w-full rounded-md bg-white/[0.06] px-3 py-2 text-sm placeholder:text-neutral-600"
        />
        <div className="flex justify-end gap-2">
          <DialogButton onClick={onCancel}>Cancel</DialogButton>
          <DialogButton primary disabled={!value.trim()} type="submit">
            {confirmLabel}
          </DialogButton>
        </div>
      </form>
    </KitDialog>
  )
}

interface ConfirmDialogProps {
  title: string
  body: React.ReactNode
  confirmLabel: string
  /** The dismiss action's label — override when "Cancel" would be ambiguous
   *  (e.g. the dismissal itself is a meaningful choice). */
  cancelLabel?: string
  danger?: boolean
  onConfirm: () => void
  onCancel: () => void
}

export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  cancelLabel = 'Cancel',
  danger = false,
  onConfirm,
  onCancel
}: ConfirmDialogProps) {
  return (
    <KitDialog title={title} onClose={onCancel} size="sm" titleClassName="mb-2">
      <div className="mb-4 text-sm text-neutral-400">{body}</div>
      <div className="flex justify-end gap-2">
        <DialogButton onClick={onCancel}>{cancelLabel}</DialogButton>
        <DialogButton primary danger={danger} onClick={onConfirm}>
          {confirmLabel}
        </DialogButton>
      </div>
    </KitDialog>
  )
}

/**
 * Bare scrim for call sites that render their own panel. Same focus trap and
 * Escape stack as the kit Dialog; the panel markup stays the caller's.
 */
export function ModalScrim({
  children,
  onDismiss
}: {
  children: React.ReactNode
  onDismiss: () => void
}) {
  const panelRef = useOverlay({ onDismiss })

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
      onMouseDown={(e) => scrimMouseDown(e, true, onDismiss)}
    >
      <div ref={panelRef} role="dialog" aria-modal="true" tabIndex={-1} className="contents">
        {children}
      </div>
    </div>
  )
}

/** @deprecated Use `Button` from `ui/kit` — this maps onto it 1:1. */
export function DialogButton({
  children,
  primary = false,
  danger = false,
  disabled = false,
  type = 'button',
  onClick
}: {
  children: React.ReactNode
  primary?: boolean
  danger?: boolean
  disabled?: boolean
  type?: 'button' | 'submit'
  onClick?: () => void
}) {
  // The legacy look is not the kit's — "primary" here is a raised glass panel,
  // not the accent fill — so the preset classes are switched off (variant/size
  // null) and these are kept verbatim: the 20 call sites must not shift.
  const legacy = danger
    ? 'bg-red-500/80 text-white hover:bg-red-500'
    : primary
      ? 'glass-panel-raised hover:bg-white/[0.08]'
      : 'text-neutral-400 hover:bg-white/[0.06] hover:text-white'
  return (
    <Button
      type={type}
      disabled={disabled}
      onClick={onClick}
      variant={null}
      size={null}
      className={clsx('px-4 py-2 text-sm', legacy)}
    >
      {children}
    </Button>
  )
}
