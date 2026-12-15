import type { ReactNode } from 'react'
import { clsx } from 'clsx'
import { Button } from './Button'

export interface EmptyStateProps {
  icon?: ReactNode
  title: string
  description?: string
  action?: { label: string; onClick: () => void; busy?: boolean }
  className?: string
  children?: ReactNode
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
  children
}: EmptyStateProps) {
  return (
    <div
      className={clsx(
        'flex flex-col items-center justify-center gap-2 px-6 py-12 text-center',
        className
      )}
    >
      {icon && <div className="mb-1 text-neutral-600">{icon}</div>}
      <p className="text-sm font-medium text-neutral-300">{title}</p>
      {description && <p className="max-w-sm text-xs text-neutral-500">{description}</p>}
      {action && (
        <Button size="sm" className="mt-2" busy={action.busy} onClick={action.onClick}>
          {action.label}
        </Button>
      )}
      {children}
    </div>
  )
}
