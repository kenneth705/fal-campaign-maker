import { useEffect, useMemo } from 'react'
import { Clapperboard, Loader2, TriangleAlert } from 'lucide-react'
import { clsx } from 'clsx'
import type { StoryboardScene } from '@shared/domain/storyboard'
import { coverageChipState } from './coverageMath'
import { useCoverageStore } from './coverageStore'

// Scene-header chip: the one entry point into coverage. No card → "Plan
// coverage" action; otherwise a status chip that opens the SceneCardSheet.
// Coverage is strictly per-scene OPT-IN — this is an offer, never a prompt.

const BASE_CLS =
  'flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors disabled:opacity-50'
const NEUTRAL_CLS =
  'border-white/[0.08] text-neutral-400 hover:bg-white/[0.06] hover:text-neutral-200'

export function CoverageChip({ scene }: { scene: StoryboardScene }) {
  const card = useCoverageStore((s) => s.cards[scene.id])
  const busy = useCoverageStore((s) => s.busy[scene.id] ?? false)
  const ensureCard = useCoverageStore((s) => s.ensureCard)
  const plan = useCoverageStore((s) => s.plan)
  const openSheet = useCoverageStore((s) => s.openSheet)

  useEffect(() => {
    void ensureCard(scene.id)
  }, [scene.id, ensureCard])

  const clipsById = useMemo(
    () => new Map(scene.clips.map((c) => [c.id, c])),
    [scene.clips]
  )
  const state = coverageChipState(
    card,
    clipsById,
    scene.clips.map((c) => c.id)
  )

  if (state.kind === 'none') {
    return (
      <button
        type="button"
        disabled={busy}
        title="Plan this scene like film coverage: a scene card with named camera setups and a clip-by-clip blocking ledger, then one approved still per setup that every clip starts from"
        onClick={() => void plan(scene.id)}
        className={clsx(BASE_CLS, NEUTRAL_CLS)}
      >
        {busy ? (
          <Loader2 size={11} className="animate-spin" aria-hidden />
        ) : (
          <Clapperboard size={11} aria-hidden />
        )}
        Plan coverage
      </button>
    )
  }

  if (state.kind === 'planning') {
    return (
      <span
        className={clsx(BASE_CLS, 'border-white/[0.08] text-neutral-400')}
        title="The model is drawing up the scene card"
      >
        <Loader2 size={11} className="animate-spin" aria-hidden /> Planning coverage…
      </span>
    )
  }

  const { label, cls, title } = chipCopy(state)
  return (
    <button
      type="button"
      onClick={() => openSheet(scene.id)}
      title={title}
      className={clsx(BASE_CLS, cls)}
    >
      {state.kind === 'off-setup' || state.kind === 'failed' ? (
        <TriangleAlert size={11} aria-hidden />
      ) : (
        <Clapperboard size={11} aria-hidden />
      )}
      {label}
    </button>
  )
}

function chipCopy(
  state: Exclude<
    ReturnType<typeof coverageChipState>,
    { kind: 'none' } | { kind: 'planning' }
  >
): { label: string; cls: string; title: string } {
  switch (state.kind) {
    case 'failed':
      return {
        label: 'Coverage failed',
        cls: 'border-red-400/40 bg-red-400/10 text-red-300 hover:bg-red-400/20',
        title: 'The scene-card plan failed — open to see the error and re-plan'
      }
    case 'draft':
      return {
        label: 'Card draft',
        cls: NEUTRAL_CLS,
        title: 'A scene card is drafted — review and approve it to unlock setup stills'
      }
    case 'off-setup':
      return {
        label: `${state.count} off-setup`,
        cls: 'border-amber-400/40 bg-amber-400/10 text-amber-200 hover:bg-amber-400/20',
        title:
          'Clips whose image no longer matches their setup still — open to re-stamp'
      }
    case 'unassigned':
      return {
        label: `${state.count} unassigned`,
        cls: NEUTRAL_CLS,
        title: 'Clips without a setup in the blocking ledger'
      }
    case 'setups':
      return {
        label: `Setups ${state.approved}/${state.total}`,
        cls: NEUTRAL_CLS,
        title: 'Approved setup stills out of the setups the ledger uses'
      }
    case 'covered':
      return {
        label: 'Covered',
        cls: 'border-emerald-400/40 bg-emerald-400/10 text-emerald-200 hover:bg-emerald-400/20',
        title: 'Every ledgered clip starts from an approved setup still'
      }
  }
}
