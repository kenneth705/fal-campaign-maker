import { useState } from 'react'
import { Check, Loader2, Sparkles } from 'lucide-react'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import { ipc } from '../../lib/ipc'
import { isJobActive, useQueueStore } from '../generation/queueStore'

// The auto-cast plan, rendered the same on the onboarding Voices stage and the
// Voices tab. The service's plan is READ-ONLY — nothing here applies without a
// click, and every apply goes through the ordinary audited channels
// (assignVoiceCharacter / createVoice / prepareVoiceDesignJob).

export interface VoiceCastingPlanEntry {
  characterId: string
  characterName: string
  choice: 'existing' | 'design'
  voiceId?: string
  voiceName?: string
  designPrompt?: string
  rationale: string
}

export interface VoiceCastingSkipped {
  characterName: string
  reason: string
}

type CardStatus =
  | { state: 'pending' }
  | { state: 'applying' }
  | { state: 'applied'; voiceId: string; designJobId?: string }
  | { state: 'failed'; message: string }

export function VoiceCastingPlanCards({
  projectId,
  plan,
  skipped,
  designFamilies,
  hiddenIds,
  onApplied
}: {
  projectId: string
  plan: VoiceCastingPlanEntry[]
  skipped: VoiceCastingSkipped[]
  /** Families with an active voice-design endpoint — required for 'design' rows. */
  designFamilies: FamilyWithEndpoints[]
  /** Cards dismissed by a manual pick elsewhere (the override path). */
  hiddenIds?: ReadonlySet<string>
  onApplied: (entry: VoiceCastingPlanEntry, voiceId: string) => void
}) {
  const [status, setStatus] = useState<Record<string, CardStatus>>({})
  const [familyId, setFamilyId] = useState(designFamilies[0]?.id ?? '')
  const jobs = useQueueStore((s) => s.jobs)

  const visible = plan.filter((e) => !hiddenIds?.has(e.characterId))
  if (visible.length === 0 && skipped.length === 0) {
    return (
      <p className="py-6 text-center text-sm text-neutral-500">
        Everyone who speaks already has a voice.
      </p>
    )
  }

  const statusFor = (id: string): CardStatus => status[id] ?? { state: 'pending' }
  const needsDesign = visible.some(
    (e) => e.choice === 'design' && statusFor(e.characterId).state === 'pending'
  )

  const apply = async (entry: VoiceCastingPlanEntry) => {
    setStatus((s) => ({ ...s, [entry.characterId]: { state: 'applying' } }))
    try {
      const { voiceId, jobId } = await ipc.applyVoiceCasting({
        projectId,
        characterId: entry.characterId,
        choice: entry.choice,
        ...(entry.voiceId ? { voiceId: entry.voiceId } : {}),
        ...(entry.designPrompt ? { designPrompt: entry.designPrompt } : {}),
        ...(entry.choice === 'design' ? { familyId } : {}),
        rationale: entry.rationale
      })
      const designJobId = jobId ?? undefined
      setStatus((s) => ({
        ...s,
        [entry.characterId]: { state: 'applied', voiceId, ...(designJobId ? { designJobId } : {}) }
      }))
      onApplied(entry, voiceId)
    } catch (err) {
      setStatus((s) => ({
        ...s,
        [entry.characterId]: { state: 'failed', message: (err as Error).message }
      }))
    }
  }

  const pendingEntries = visible.filter((e) => {
    const st = statusFor(e.characterId).state
    return st === 'pending' || st === 'failed'
  })

  const acceptAll = async () => {
    // Sequential on purpose: design creates voices + submits jobs, and parallel
    // applies would interleave their error states illegibly.
    for (const entry of pendingEntries) await apply(entry)
  }

  return (
    <div className="flex flex-col gap-2">
      {(needsDesign || pendingEntries.length > 1) && (
        <div className="flex items-center gap-2">
          {needsDesign &&
            (designFamilies.length === 0 ? (
              <p className="text-xs text-amber-400/90">
                Designing new voices needs a voice-design model — enable one in Settings, or accept
                only the existing-voice picks.
              </p>
            ) : designFamilies.length > 1 ? (
              <label className="flex items-center gap-1.5 text-[11px] text-neutral-500">
                Design with
                <select
                  value={familyId}
                  onChange={(e) => setFamilyId(e.target.value)}
                  className="rounded border border-white/[0.08] bg-transparent px-1.5 py-0.5 text-[11px] text-neutral-300"
                >
                  {designFamilies.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.displayName}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <p className="font-meta text-[11px] text-neutral-500">
                New voices design on {designFamilies[0]!.displayName}
              </p>
            ))}
          {pendingEntries.length > 1 && (
            <button
              type="button"
              onClick={() => void acceptAll()}
              className="ml-auto rounded-md border border-accent/50 px-2.5 py-1 text-xs text-accent transition-colors hover:bg-accent/10"
            >
              Accept all ({pendingEntries.length})
            </button>
          )}
        </div>
      )}

      {visible.map((entry) => {
        const st = statusFor(entry.characterId)
        const designJob =
          st.state === 'applied' && st.designJobId ? jobs[st.designJobId] : undefined
        return (
          <div key={entry.characterId} className="glass-panel px-3.5 py-2.5">
            <div className="flex items-center gap-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-neutral-100">
                  {entry.characterName}
                  <span className="ml-2 font-meta text-[11px] font-normal text-neutral-400">
                    {entry.choice === 'existing' ? (
                      <>→ {entry.voiceName ?? 'existing voice'}</>
                    ) : (
                      <>
                        <Sparkles size={10} className="mr-0.5 inline" aria-hidden /> design new
                        voice
                      </>
                    )}
                  </span>
                </p>
                <p className="mt-0.5 text-xs leading-relaxed text-neutral-500">{entry.rationale}</p>
                {entry.choice === 'design' && entry.designPrompt && (
                  <p className="mt-0.5 truncate font-meta text-[11px] text-neutral-600">
                    “{entry.designPrompt}”
                  </p>
                )}
              </div>
              {st.state === 'applying' ? (
                <Loader2 size={14} className="shrink-0 animate-spin text-neutral-500" aria-hidden />
              ) : st.state === 'applied' ? (
                <span className="flex shrink-0 items-center gap-1 text-xs text-emerald-400">
                  <Check size={12} aria-hidden />
                  {designJob && isJobActive(designJob)
                    ? 'designing…'
                    : designJob?.state === 'failed'
                      ? 'assigned — design failed'
                      : 'assigned'}
                </span>
              ) : (
                <button
                  type="button"
                  disabled={entry.choice === 'design' && !familyId}
                  onClick={() => void apply(entry)}
                  className="shrink-0 rounded-md border border-white/[0.08] px-2.5 py-1 text-xs text-neutral-300 transition-colors hover:bg-white/[0.06] disabled:opacity-50"
                >
                  Accept
                </button>
              )}
            </div>
            {st.state === 'failed' && (
              <p className="mt-1.5 text-xs text-red-400" role="alert">
                {st.message}
              </p>
            )}
          </div>
        )
      })}

      {skipped.length > 0 && (
        <ul className="mt-1 space-y-0.5">
          {skipped.map((row) => (
            <li key={row.characterName} className="font-meta text-[11px] text-neutral-600">
              {row.characterName} — {row.reason}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
