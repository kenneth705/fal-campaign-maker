import { clsx } from 'clsx'
import type { LabelTone, StatusLabel } from '../lib/status-labels'

const TONE: Record<LabelTone, string> = {
  ok: 'border-white/20 bg-white/10 text-white',
  neutral: 'border-white/[0.08] bg-white/[0.04] text-neutral-300',
  warn: 'border-amber-400/40 bg-amber-400/10 text-amber-200',
  error: 'border-red-400/40 bg-red-500/10 text-red-300'
}

export function StatusPill({ status, className }: { status: StatusLabel; className?: string }) {
  return (
    <span
      className={clsx(
        'inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[10px]',
        TONE[status.tone],
        className
      )}
      title={status.detail}
    >
      {status.text}
    </span>
  )
}
