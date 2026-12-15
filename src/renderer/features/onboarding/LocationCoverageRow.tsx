import { useState } from 'react'
import { clsx } from 'clsx'
import { AlertTriangle, Check, Loader2, Plus, RotateCcw, Sparkles } from 'lucide-react'
import type { OnboardingProposal } from '@shared/domain/onboarding'
import { thumbUrl } from '../../lib/mediaUrl'
import { JudgeChip } from './AttemptFilmstrip'
import { defaultAttemptIndex, pendingCoverageLabels } from './proposalMath'
import { useOnboardingStore } from './onboardingStore'

// Derived coverage views for an approved (frozen) location master. Every view
// generates WITH the frozen master as its reference and runs the judged
// auto-retry loop: judge-pass auto-approves (score shown), all-attempts-failed
// lands loud ("needs your eye") with the best attempt promoted. Coverage never
// blocks the stage — only masters do.

export function LocationCoverageRow({
  projectId,
  proposal
}: {
  projectId: string
  proposal: OnboardingProposal
}) {
  const coverageBusy = useOnboardingStore((s) => s.coverageBusy)
  const addCoverage = useOnboardingStore((s) => s.addCoverage)
  const generateCoverage = useOnboardingStore((s) => s.generateCoverage)
  const acceptCoverage = useOnboardingStore((s) => s.acceptCoverage)

  const pending = pendingCoverageLabels(proposal)
  const [picked, setPicked] = useState<string[]>(pending)
  const [customLabel, setCustomLabel] = useState('')

  const togglePicked = (label: string) =>
    setPicked((prev) => (prev.includes(label) ? prev.filter((l) => l !== label) : [...prev, label]))

  const createViews = async () => {
    const labels = [...picked, ...(customLabel.trim() ? [customLabel.trim()] : [])]
    if (labels.length === 0) return
    const ok = await addCoverage(proposal.key, labels)
    if (ok) {
      setPicked([])
      setCustomLabel('')
    }
  }

  return (
    <div className="border-t border-white/[0.06] pt-2.5">
      <p className="mb-1.5 font-meta text-[10px] uppercase tracking-wide text-neutral-500">
        Coverage — derived from the approved master
      </p>

      {
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          {pending.map((label) => (
            <button
              key={label}
              type="button"
              onClick={() => togglePicked(label)}
              aria-pressed={picked.includes(label)}
              className={clsx(
                'rounded-full border px-2 py-0.5 text-[11px] transition-colors',
                picked.includes(label)
                  ? 'border-accent/50 bg-accent/[0.1] text-neutral-100'
                  : 'border-white/[0.1] text-neutral-500 hover:text-neutral-300'
              )}
            >
              {label}
            </button>
          ))}
          <input
            value={customLabel}
            onChange={(e) => setCustomLabel(e.target.value)}
            placeholder="custom view…"
            aria-label="Custom coverage view label"
            className="w-24 rounded-full border border-white/[0.08] bg-transparent px-2 py-0.5 text-[11px] text-neutral-300 placeholder:text-neutral-600 focus:border-accent/50 focus:outline-none"
          />
          <button
            type="button"
            onClick={() => void createViews()}
            disabled={picked.length === 0 && customLabel.trim().length === 0}
            className="flex items-center gap-1 rounded-full border border-white/[0.12] px-2 py-0.5 text-[11px] text-neutral-300 transition-colors hover:bg-white/[0.06] disabled:opacity-40"
          >
            <Plus size={10} aria-hidden /> Create views
          </button>
        </div>
      }

      {proposal.coverageViews.length > 0 && (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-2">
          {proposal.coverageViews.map((view) => {
            const busy =
              coverageBusy.includes(`${proposal.key}:${view.label}`) ||
              view.imageStatus === 'queued' ||
              view.imageStatus === 'generating'
            const attempt =
              view.attempts.find((item) => item.revisionId === view.selectedRevisionId) ??
              view.attempts[defaultAttemptIndex(view.attempts)] ??
              null
            const needsEye = view.imageStatus === 'ready'
            const failed = view.imageStatus === 'failed'
            return (
              <div
                key={view.label}
                className="overflow-hidden rounded-md border border-white/[0.06] bg-black/25"
              >
                <div className="relative flex aspect-video items-center justify-center bg-black/40">
                  {attempt?.revisionId ? (
                    <img
                      src={thumbUrl(projectId, attempt.revisionId)}
                      alt={`${proposal.name} — ${view.label}`}
                      className="h-full w-full object-cover"
                      loading="lazy"
                    />
                  ) : busy ? null : (
                    <span className="text-[10px] text-neutral-600">no image</span>
                  )}
                  {busy && (
                    <span className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/55 text-neutral-300">
                      <Loader2 size={14} className="animate-spin text-accent/80" aria-hidden />
                      <span className="font-meta text-[9px]">
                        round {Math.max(1, view.attempts.length)} · generate + judge
                      </span>
                    </span>
                  )}
                  {!busy && view.imageStatus === 'approved' && (
                    <span
                      className="absolute right-1 top-1 rounded bg-black/70 p-0.5 text-emerald-400"
                      title="Judge-approved"
                    >
                      <Check size={10} aria-hidden />
                    </span>
                  )}
                  {!busy && attempt && (
                    <JudgeChip score={attempt.judgementScore} className="absolute left-1 top-1" />
                  )}
                </div>
                <div className="flex items-center gap-1 px-1.5 py-1">
                  <p
                    className="min-w-0 flex-1 truncate text-[10px] text-neutral-400"
                    title={view.label}
                  >
                    {view.label}
                  </p>
                  {needsEye && !busy && (
                    <>
                      <span
                        className="flex items-center gap-0.5 font-meta text-[9px] text-amber-400"
                        title="The judge never passed an attempt — the best one is in place. Your eye decides: keep it, or retry."
                      >
                        <AlertTriangle size={9} aria-hidden /> needs your eye
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          void acceptCoverage(
                            proposal.key,
                            view.label,
                            attempt?.revisionId ?? undefined
                          )
                        }
                        title="Your eye overrides the judge — accept the image in place"
                        className="flex items-center gap-0.5 rounded border border-emerald-500/40 px-1.5 py-0.5 text-[10px] text-emerald-400 transition-colors hover:bg-emerald-500/10"
                      >
                        <Check size={9} aria-hidden /> Accept as-is
                      </button>
                    </>
                  )}
                  {failed && !busy && (
                    <span className="font-meta text-[9px] text-red-400">failed</span>
                  )}
                  {!busy && view.imageStatus === 'none' && (
                    <button
                      type="button"
                      onClick={() => void generateCoverage(proposal.key, view.label)}
                      className="flex items-center gap-0.5 rounded border border-accent/40 px-1.5 py-0.5 text-[10px] text-accent transition-colors hover:bg-accent/10"
                    >
                      <Sparkles size={9} aria-hidden /> Generate
                    </button>
                  )}
                  {!busy && (needsEye || failed || view.imageStatus === 'approved') && (
                    <button
                      type="button"
                      onClick={() => void generateCoverage(proposal.key, view.label)}
                      aria-label={`Retry ${view.label}`}
                      title="Run another judged round"
                      className="rounded border border-white/[0.08] p-0.5 text-neutral-500 transition-colors hover:bg-white/[0.06] hover:text-neutral-300"
                    >
                      <RotateCcw size={10} aria-hidden />
                    </button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
