import type { ReactNode } from 'react'
import { clsx } from 'clsx'
import { Check, Minus } from 'lucide-react'
import type { OnboardingStage } from '@shared/domain/onboarding'

// The onboarding progress rail: Interview → Cast → Voices → Locations → Props → Script.
// Feature-local by design (one consumer); promote to the kit only if a second
// wizard ever appears. "Skipped" is a renderer distinction — main stores only
// the current stage — so it arrives as a prop from the store's pref-backed list.

export const STAGE_ORDER: OnboardingStage[] = [
  'interview',
  'characters',
  'voices',
  'locations',
  'props',
  'breakdown'
]

export const STAGE_LABELS: Record<OnboardingStage, string> = {
  interview: 'Interview',
  characters: 'Cast',
  voices: 'Voices',
  locations: 'Locations',
  props: 'Props',
  breakdown: 'Script'
}

export type StageRailState = 'done' | 'current' | 'upcoming' | 'skipped'

/** Pure rail math, exported for tests: what each stage looks like given the
 *  current stage and the skipped set. Skipped wins over done for stages behind
 *  the cursor; anything at or past the cursor is current/upcoming. */
export function railState(
  stage: OnboardingStage,
  current: OnboardingStage,
  skipped: readonly OnboardingStage[]
): StageRailState {
  const index = STAGE_ORDER.indexOf(stage)
  const currentIndex = STAGE_ORDER.indexOf(current)
  if (index === currentIndex) return 'current'
  if (index > currentIndex) return 'upcoming'
  return skipped.includes(stage) ? 'skipped' : 'done'
}

export function StageRail({
  current,
  skipped,
  onSelect,
  trailing,
  counts,
  reachable
}: {
  current: OnboardingStage
  skipped: readonly OnboardingStage[]
  /** Jump back to a done/skipped stage (upcoming stages are not clickable). */
  onSelect: (stage: OnboardingStage) => void
  /** Right-edge slot — hosts the quick-path link. */
  trailing?: ReactNode
  /** Optional per-stage progress suffix, e.g. characters: "2/4". */
  counts?: Partial<Record<OnboardingStage, string | null>>
  /** Upcoming stages that may be jumped to directly (e.g. Script once the
   *  bible exists) — everything else forward stays unclickable. */
  reachable?: readonly OnboardingStage[]
}) {
  return (
    <div className="flex shrink-0 items-center gap-1 border-b border-white/[0.06] px-6 py-3">
      <ol className="flex items-center gap-1" aria-label="Production setup stages">
        {STAGE_ORDER.map((stage, i) => {
          const state = railState(stage, current, skipped)
          const clickable =
            state === 'done' ||
            state === 'skipped' ||
            (state === 'upcoming' && (reachable?.includes(stage) ?? false))
          return (
            <li key={stage} className="flex items-center gap-1">
              {i > 0 && <span className="mx-1 h-px w-5 bg-white/[0.1]" aria-hidden />}
              <button
                type="button"
                disabled={!clickable}
                onClick={() => clickable && onSelect(stage)}
                aria-current={state === 'current' ? 'step' : undefined}
                className={clsx(
                  'flex items-center gap-1.5 rounded-md px-2 py-1 text-xs transition-colors',
                  state === 'current' && 'bg-accent/15 font-medium text-accent',
                  state === 'done' && 'text-neutral-300 hover:bg-white/[0.06]',
                  state === 'skipped' && 'text-neutral-500 hover:bg-white/[0.06]',
                  state === 'upcoming' &&
                    (clickable
                      ? 'text-neutral-400 hover:bg-white/[0.06]'
                      : 'cursor-default text-neutral-600')
                )}
              >
                {state === 'done' ? (
                  <Check size={12} className="text-emerald-400" aria-hidden />
                ) : state === 'skipped' ? (
                  <Minus size={12} className="text-neutral-600" aria-hidden />
                ) : (
                  <span
                    className={clsx(
                      'inline-block h-2 w-2 rounded-full',
                      state === 'current' ? 'bg-accent' : 'border border-neutral-600'
                    )}
                    aria-hidden
                  />
                )}
                {STAGE_LABELS[stage]}
                {counts?.[stage] && (
                  <span className="font-meta text-[9px] text-neutral-500">{counts[stage]}</span>
                )}
                {state === 'skipped' && (
                  <span className="font-meta text-[9px] uppercase text-neutral-600">skipped</span>
                )}
              </button>
            </li>
          )
        })}
      </ol>
      {trailing && <div className="ml-auto">{trailing}</div>}
    </div>
  )
}
