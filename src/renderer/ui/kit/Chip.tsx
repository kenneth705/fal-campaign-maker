import type { ReactNode } from 'react'
import { clsx } from 'clsx'
import { X } from 'lucide-react'

export type Tone = 'neutral' | 'accent' | 'warning'

const CHIP_TONE: Record<Tone, string> = {
  neutral: 'hairline bg-white/[0.04] text-neutral-300',
  accent: 'border border-accent/40 bg-accent/15 text-purple-200',
  warning: 'border border-amber-400/40 bg-amber-400/10 text-amber-200'
}

export interface ChipProps {
  tone?: Tone
  icon?: ReactNode
  /** Renders a labelled remove button on the trailing edge. */
  onRemove?: () => void
  removeLabel?: string
  onClick?: () => void
  title?: string
  className?: string
  children: ReactNode
}

export function Chip({
  tone = 'neutral',
  icon,
  onRemove,
  removeLabel,
  onClick,
  title,
  className,
  children
}: ChipProps) {
  const content = (
    <>
      {icon}
      <span className="truncate">{children}</span>
    </>
  )
  const shape = clsx(
    'inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-[11px]',
    CHIP_TONE[tone],
    className
  )

  if (onRemove) {
    return (
      <span className={shape} title={title}>
        {content}
        <button
          type="button"
          onClick={onRemove}
          aria-label={removeLabel ?? `Remove ${typeof children === 'string' ? children : 'item'}`}
          className="-mr-0.5 rounded-full p-0.5 text-neutral-400 transition-colors hover:text-white"
        >
          <X size={10} aria-hidden />
        </button>
      </span>
    )
  }

  if (onClick) {
    return (
      <button type="button" onClick={onClick} title={title} className={shape}>
        {content}
      </button>
    )
  }

  return (
    <span className={shape} title={title}>
      {content}
    </span>
  )
}

const BADGE_TONE: Record<Tone, string> = {
  neutral: 'bg-white/10 text-neutral-300',
  accent: 'bg-accent text-white',
  warning: 'bg-amber-400/90 text-black'
}

const DOT_TONE: Record<Tone, string> = {
  neutral: 'bg-neutral-500',
  accent: 'bg-accent',
  warning: 'bg-amber-400'
}

export interface BadgeProps {
  tone?: Tone
  /** Status dot instead of a count pill; children become its label. */
  dot?: boolean
  className?: string
  children?: ReactNode
}

export function Badge({ tone = 'neutral', dot = false, className, children }: BadgeProps) {
  if (dot) {
    return (
      <span className={clsx('inline-flex items-center gap-1.5 text-[11px]', className)}>
        <span className={clsx('h-1.5 w-1.5 shrink-0 rounded-full', DOT_TONE[tone])} aria-hidden />
        {children}
      </span>
    )
  }
  return (
    <span
      className={clsx(
        'inline-flex min-w-[1.25rem] items-center justify-center rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none',
        BADGE_TONE[tone],
        className
      )}
    >
      {children}
    </span>
  )
}
