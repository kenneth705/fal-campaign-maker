import { clsx } from 'clsx'
import { Loader2 } from 'lucide-react'
import type { SheetAttempt } from '@shared/domain/onboarding'
import { thumbUrl } from '../../lib/mediaUrl'
import { judgeLabel, judgeTone, type JudgeTone } from './proposalMath'

// Every attempt stays visible — rejects included. The filmstrip IS the audit
// trail (doctrine §0.4): thumbs, the retry note that produced each attempt,
// and the judge's advisory score as provenance, never as a gate.

const TONE_CLASSES: Record<JudgeTone, string> = {
  pass: 'bg-emerald-500/15 text-emerald-400',
  fail: 'bg-amber-500/15 text-amber-400',
  unjudged: 'bg-white/[0.06] text-neutral-500'
}

export function JudgeChip({ score, className }: { score: number | null; className?: string }) {
  return (
    <span
      className={clsx(
        'rounded px-1 py-px font-meta text-[9px] leading-tight',
        TONE_CLASSES[judgeTone(score)],
        className
      )}
      title={
        score === null
          ? 'Not judged by the VLM art director'
          : `VLM art-direction score ${score}/10 — advisory, your eye decides`
      }
    >
      {judgeLabel(score)}
    </span>
  )
}

export function AttemptFilmstrip({
  projectId,
  attempts,
  selected,
  onSelect
}: {
  projectId: string
  attempts: readonly SheetAttempt[]
  selected: number
  onSelect: (index: number) => void
}) {
  if (attempts.length === 0) return null
  return (
    <ol className="flex gap-2 overflow-x-auto pb-1" aria-label="Generation attempts">
      {attempts.map((attempt, i) => (
        <li key={attempt.jobId} className="w-20 shrink-0">
          <button
            type="button"
            onClick={() => onSelect(i)}
            disabled={!attempt.revisionId}
            aria-label={`Attempt ${i + 1}`}
            aria-current={i === selected ? 'true' : undefined}
            className={clsx(
              'block aspect-square w-full overflow-hidden rounded-md border transition-colors',
              i === selected
                ? 'border-accent/70'
                : 'border-white/[0.08] hover:border-white/25 disabled:cursor-default'
            )}
          >
            {attempt.revisionId ? (
              <img
                src={thumbUrl(projectId, attempt.revisionId)}
                alt=""
                className="h-full w-full object-cover"
                loading="lazy"
              />
            ) : (
              <span className="flex h-full items-center justify-center bg-black/40">
                <Loader2 size={13} className="animate-spin text-neutral-600" aria-hidden />
              </span>
            )}
          </button>
          <div className="mt-1 flex items-start justify-between gap-1">
            <JudgeChip score={attempt.judgementScore} />
            <span className="font-meta text-[9px] text-neutral-600">#{i + 1}</span>
          </div>
          {attempt.critique && (
            <p
              className="mt-0.5 line-clamp-2 text-[10px] leading-tight text-neutral-500"
              title={attempt.critique}
            >
              {attempt.critique}
            </p>
          )}
        </li>
      ))}
    </ol>
  )
}
