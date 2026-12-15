import { clsx } from 'clsx'
import { AlertTriangle } from 'lucide-react'

export function FontWarning({ families, className }: { families: string[]; className?: string }) {
  if (families.length === 0) return null
  const text = `Font substitute: ${families.join(', ')} missing`
  return (
    <span
      className={clsx(
        'inline-flex max-w-[95%] items-center gap-1 rounded-full border border-amber-400/40 bg-black/70 px-2 py-0.5 text-[10px] text-amber-200',
        className
      )}
      title={`${text}. The preview uses a stand-in typeface; import the brand font to fix it.`}
    >
      <AlertTriangle size={10} aria-hidden />
      <span className="truncate">{text}</span>
    </span>
  )
}
