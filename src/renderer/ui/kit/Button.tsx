import { forwardRef } from 'react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { clsx } from 'clsx'
import { Loader2 } from 'lucide-react'

export type ButtonVariant = 'primary' | 'outline' | 'ghost' | 'danger'
export type ButtonSize = 'sm' | 'md'

// font-weight lives in SIZE, not BASE, so `size={null}` really does emit no look
const BASE =
  'inline-flex select-none items-center justify-center gap-1.5 rounded-md transition-colors disabled:cursor-not-allowed disabled:opacity-50'

const VARIANT: Record<ButtonVariant, string> = {
  // primary is the accent action — at most one per surface
  primary: 'bg-accent text-white hover:bg-accent/85',
  outline: 'hairline bg-white/[0.04] text-neutral-200 hover:bg-white/[0.08]',
  ghost: 'text-neutral-400 hover:bg-white/[0.06] hover:text-white',
  danger: 'bg-red-500/80 text-white hover:bg-red-500'
}

const SIZE: Record<ButtonSize, string> = {
  sm: 'px-2.5 py-1.5 text-xs font-medium',
  md: 'px-3.5 py-2 text-sm font-medium'
}

const SPINNER_SIZE: Record<ButtonSize, number> = { sm: 12, md: 14 }

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** null = emit no preset look; the caller's className is the whole style.
   *  Only for legacy surfaces being kept pixel-identical during migration. */
  variant?: ButtonVariant | null
  size?: ButtonSize | null
  /** Swaps the icon slot for a spinner and disables the button. */
  busy?: boolean
  icon?: ReactNode
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'outline', size = 'md', busy = false, icon, className, children, disabled, ...rest },
  ref
) {
  return (
    <button
      ref={ref}
      type="button"
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      {...rest}
      className={clsx(BASE, variant && VARIANT[variant], size && SIZE[size], className)}
    >
      {busy ? <Loader2 size={SPINNER_SIZE[size ?? 'md']} className="animate-spin" aria-hidden /> : icon}
      {children}
    </button>
  )
})

const ICON_SIZE: Record<ButtonSize, string> = {
  sm: 'h-7 w-7',
  md: 'h-9 w-9'
}

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  /** Required: becomes both aria-label and title. An unlabeled icon is unusable. */
  label: string
  icon: ReactNode
  variant?: ButtonVariant
  size?: ButtonSize
  busy?: boolean
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, icon, variant = 'ghost', size = 'md', busy = false, className, disabled, ...rest },
  ref
) {
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      {...rest}
      className={clsx(BASE, VARIANT[variant], ICON_SIZE[size], 'shrink-0 p-0', className)}
    >
      {busy ? <Loader2 size={SPINNER_SIZE[size]} className="animate-spin" aria-hidden /> : icon}
    </button>
  )
})
