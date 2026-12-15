import { forwardRef } from 'react'
import type { ReactNode, SelectHTMLAttributes } from 'react'
import { clsx } from 'clsx'

export interface FieldProps {
  label: string
  hint?: string
  /** Replaces the hint line when set. */
  error?: string
  className?: string
  children: ReactNode
}

/**
 * Label + control + one message line. The label wraps the control, so the
 * association holds without threading an id through every call site.
 */
export function Field({ label, hint, error, className, children }: FieldProps) {
  return (
    <div className={clsx('flex flex-col gap-1.5', className)}>
      <label className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-neutral-400">{label}</span>
        {children}
      </label>
      {error ? (
        <p className="text-xs text-red-400" role="alert">
          {error}
        </p>
      ) : hint ? (
        <p className="text-xs text-neutral-500">{hint}</p>
      ) : null}
    </div>
  )
}

export type SelectProps = SelectHTMLAttributes<HTMLSelectElement>

export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { className, children, ...rest },
  ref
) {
  return (
    <select
      ref={ref}
      {...rest}
      className={clsx(
        // [&>option] keeps the native popup readable on the dark surface
        'hairline w-full rounded-md bg-white/[0.06] px-2 py-1.5 text-sm text-neutral-200',
        'transition-colors focus:border-accent/60 focus:outline-none',
        'disabled:cursor-not-allowed disabled:opacity-50 [&>option]:bg-neutral-900',
        className
      )}
    >
      {children}
    </select>
  )
})
