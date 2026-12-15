/**
 * Advisory machine-QC indicators. The overlay dims a render until its exact
 * revision has been checked; the badge reports the verdict. Both say
 * "advisory": QC never approves anything — the human approves.
 */
import { clsx } from 'clsx'
import { AlertTriangle, Check, Loader2, Wrench } from 'lucide-react'
import type { QcSummary } from '@shared/campaign/domain'

function issueList(qc: QcSummary): string {
  return qc.issues.map((i) => `• ${i.layer ? `${i.layer}: ` : ''}${i.detail || i.problem}`).join('\n')
}

/** Dims/blurs the preview while its head revision awaits the legibility check. */
export function QcOverlay({ qc, notRun = false }: { qc: QcSummary | null; notRun?: boolean }) {
  if (notRun || !qc?.pending) return null
  return (
    <div
      className="pointer-events-none absolute inset-0 flex items-center justify-center rounded bg-black/45 backdrop-blur-[2px]"
      role="status"
      aria-live="polite"
    >
      <span className="flex items-center gap-1.5 rounded-full bg-black/60 px-2.5 py-1 text-[11px] text-neutral-200">
        <Loader2 size={11} className="animate-spin" aria-hidden />
        Checking legibility…
      </span>
    </div>
  )
}

/**
 * `notRun`: the document type is not machine-checked yet (HyperFrames design
 * masters) — always "QC not run", never a pass, whatever a stale record says.
 */
export function QcBadge({ qc, className, notRun = false }: { qc: QcSummary | null; className?: string; notRun?: boolean }) {
  const base = 'inline-flex max-w-full items-center gap-1 truncate rounded-full px-1.5 py-0.5 text-[10px]'
  const note = 'Advisory machine check (vision model) — not an approval.'
  if (notRun) {
    return (
      <span className={clsx(base, 'bg-white/5 text-neutral-400', className)} title={`${note}\nNot run: legibility checks for HyperFrames masters are not available yet.`}>
        QC not run
      </span>
    )
  }
  if (!qc || qc.pending) return null
  if (qc.verdict === 'pass') {
    const fixed = qc.fixedCount > 0
    return (
      <span
        className={clsx(base, 'bg-emerald-400/10 text-emerald-300/90', className)}
        title={`${note}${qc.score !== null ? `\nScore ${qc.score}/10` : ''}${qc.issues.length ? `\nNotes:\n${issueList(qc)}` : ''}`}
      >
        {fixed ? <Wrench size={10} aria-hidden /> : <Check size={10} aria-hidden />}
        {fixed ? `QC fixed ${qc.fixedCount} issue${qc.fixedCount === 1 ? '' : 's'}` : 'QC ✓ legible'}
      </span>
    )
  }
  if (qc.verdict === 'error') {
    return (
      <span className={clsx(base, 'bg-white/5 text-neutral-400', className)} title={`${note}\nThe check could not run: ${qc.issues[0]?.detail ?? 'unknown error'}`}>
        QC unavailable
      </span>
    )
  }
  const first = qc.issues.find((i) => i.severity !== 'minor') ?? qc.issues[0]
  return (
    <span
      className={clsx(base, 'bg-amber-400/10 text-amber-300/90', className)}
      title={`${note}${qc.score !== null ? `\nScore ${qc.score}/10` : ''}\n${issueList(qc)}`}
    >
      <AlertTriangle size={10} aria-hidden />
      QC: needs attention{first ? ` — ${first.detail || first.problem}` : ''}
    </span>
  )
}
