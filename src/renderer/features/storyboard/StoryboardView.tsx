import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight, Clapperboard, Loader2 } from 'lucide-react'
import { useProjectStore } from '../project/projectStore'
import { useQueueStore } from '../generation/queueStore'
import { ConfirmDialog } from '../../ui/Dialog'
import { ipc } from '../../lib/ipc'
import { Popover, toast } from '../../ui/kit'
import { useProjectUndoKeys } from '../../lib/useProjectUndoKeys'
import { OnboardingView, OnboardingWriteNotice } from '../onboarding/OnboardingView'
import { useOnboardingStore } from '../onboarding/onboardingStore'
import { plannedRuntime, type StoryboardDraft } from '@shared/domain/storyboard'
import { useStoryboardStore } from './storyboardStore'
import { formatRuntime, runtimeTone } from './runtimeDisplay'
import { BreakdownPanel } from './BreakdownPanel'
import { PlanningPanel } from './PlanningPanel'
import { BoardView, ReviseDialog } from './BoardView'
import { ClipEditorPanel } from './ClipEditorPanel'
import { ReviewSheet } from './ReviewSheet'
import { SetupChecklist } from './SetupChecklist'

// The Storyboard tab — three legible states, one board:
//   Write  (no draft / failed): story box + planning chat.
//   Review (a ready proposal):  the Review sheet — Accept materializes NOW,
//                               Decline archives (and restores a revised board).
//   Board  (applied):           the permanent home — live clips, generation, sync.

export function StoryboardView() {
  const projectId = useProjectStore((s) => s.projectId)
  const undo = useProjectStore((s) => s.undo)
  const redo = useProjectStore((s) => s.redo)
  const draft = useStoryboardStore((s) => s.draft)
  const loading = useStoryboardStore((s) => s.loading)
  const error = useStoryboardStore((s) => s.error)
  const clearError = useStoryboardStore((s) => s.clearError)
  const selectedClipId = useStoryboardStore((s) => s.selectedClipId)
  const load = useStoryboardStore((s) => s.load)
  const subscribe = useStoryboardStore((s) => s.subscribe)
  const runBreakdown = useStoryboardStore((s) => s.runBreakdown)
  const startPlanning = useStoryboardStore((s) => s.startPlanning)
  const planning = useStoryboardStore((s) => s.planning)
  const select = useStoryboardStore((s) => s.select)
  const apply = useStoryboardStore((s) => s.apply)
  const discard = useStoryboardStore((s) => s.discard)
  const revise = useStoryboardStore((s) => s.revise)
  const expandTowardTarget = useStoryboardStore((s) => s.expandTowardTarget)
  const loadJobs = useQueueStore((s) => s.loadForProject)
  const subscribeJobs = useQueueStore((s) => s.subscribe)
  const snapshot = useProjectStore((s) => s.snapshot)
  const onboardingSession = useOnboardingStore((s) => s.session)
  const onboardingLoaded = useOnboardingStore((s) => s.loaded)
  const onboardingDismissed = useOnboardingStore((s) => s.dismissed)
  const loadOnboarding = useOnboardingStore((s) => s.load)
  const subscribeOnboarding = useOnboardingStore((s) => s.subscribe)

  const [storyOpen, setStoryOpen] = useState(false)
  const [confirmRerun, setConfirmRerun] = useState<{
    story: string
    modelId: string
    targetFilmDurationSeconds?: number
  } | null>(null)
  const [reviewBusy, setReviewBusy] = useState(false)
  const [reviseFromReview, setReviseFromReview] = useState(false)

  useEffect(() => {
    if (!projectId) return
    void load(projectId)
    void loadJobs(projectId)
    void loadOnboarding(projectId)
    const offBoard = subscribe()
    const offJobs = subscribeJobs()
    const offOnboarding = subscribeOnboarding()
    return () => {
      offBoard()
      offJobs()
      offOnboarding()
    }
  }, [projectId, load, loadJobs, loadOnboarding, subscribe, subscribeJobs, subscribeOnboarding])

  // Same ⌘Z/⇧⌘Z wiring as ProjectView — undoing an apply must work from here.
  useProjectUndoKeys(undo, redo)

  const selectedClip = useMemo(() => {
    if (!draft || !selectedClipId) return null
    return (
      draft.acts
        .flatMap((a) => a.scenes)
        .flatMap((s) => s.clips)
        .find((c) => c.id === selectedClipId) ?? null
    )
  }, [draft, selectedClipId])

  if (!projectId) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-neutral-500">
        Open a project first.
      </div>
    )
  }

  if ((loading && !draft) || (!draft && !onboardingLoaded)) {
    return <div className="flex h-full items-center justify-center text-sm text-neutral-500" />
  }

  // The guided onboarding is the default door for a fresh project: no draft,
  // no board, and either an active session or a pristine project that hasn't
  // dismissed the intake. Planning and drafts (even failed ones) win — they
  // mean the user is already on the classic path.
  const showOnboarding =
    !draft &&
    !planning &&
    (onboardingSession?.status === 'active' ||
      (onboardingSession === null && !onboardingDismissed && (snapshot?.acts.length ?? 0) === 0))

  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-h-0 flex-1 flex-col">
        {error && (
          <button
            type="button"
            onClick={clearError}
            title="Dismiss"
            className="shrink-0 border-b border-red-900/40 bg-red-950/40 px-6 py-2 text-left text-xs text-red-300"
            role="alert"
          >
            {error}
          </button>
        )}

        {draft?.status === 'generating' ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
            <Loader2 size={22} className="animate-spin text-accent" aria-hidden />
            <p className="text-sm text-neutral-300">
              {draft.revisionFeedback ? 'Revising your breakdown…' : 'Breaking down your story…'}
            </p>
            <p className="max-w-md truncate font-meta text-[10px] text-neutral-600">
              {draft.modelId} · {draft.sourceStory.slice(0, 100)}…
            </p>
          </div>
        ) : planning ? (
          <PlanningPanel />
        ) : showOnboarding ? (
          <OnboardingView projectId={projectId} />
        ) : !draft || draft.status === 'failed' ? (
          <div className="mx-auto w-full max-w-3xl p-6 pt-16">
            <div className="mb-6 flex items-center gap-2.5">
              <Clapperboard size={20} className="text-accent" aria-hidden />
              <div>
                <h1 className="text-lg font-medium text-neutral-100">Storyboard</h1>
                <p className="text-xs text-neutral-500">
                  Paste a story, plan the breakdown together, and get acts, scenes, and clips —
                  prepped for generation.
                </p>
              </div>
            </div>
            {!draft && <OnboardingWriteNotice />}
            {!draft && <ArchivedBoardsNotice projectId={projectId} />}
            {(!draft || draft.status === 'failed') && <SetupChecklist projectId={projectId} />}
            {draft?.status === 'failed' && draft.error && (
              <p className="mb-4 flex items-start gap-2 rounded-md bg-red-950/50 px-3 py-2 text-xs leading-snug text-red-300">
                <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden />
                Breakdown failed: {draft.error}
                {draft.revisionFeedback?.startsWith('Expand this breakdown') && (
                  <button
                    type="button"
                    onClick={() => void expandTowardTarget()}
                    className="ml-2 shrink-0 text-red-200 underline underline-offset-2 hover:text-white"
                  >
                    Resume expansion
                  </button>
                )}
                {draft.revisedFromDraftId && (
                  <button
                    type="button"
                    onClick={() => void discard()}
                    className="ml-2 shrink-0 text-red-200 underline underline-offset-2 hover:text-white"
                  >
                    Restore the board
                  </button>
                )}
              </p>
            )}
            <BreakdownPanel
              projectId={projectId}
              breakdownLabel={draft?.status === 'failed' ? 'Try again' : 'Break down now'}
              onPlan={(input) => void startPlanning(input)}
              onBreakdown={(input) => void runBreakdown(input)}
            />
          </div>
        ) : draft.status === 'ready' ? (
          <>
            <div className="flex flex-1 items-center justify-center p-6">
              <p className="max-w-md text-center text-sm text-neutral-600">
                Reviewing the {draft.revisedFromDraftId ? 'revision' : 'breakdown'} — accept it to
                {draft.revisedFromDraftId ? ' update' : ' build'} the board.
              </p>
            </div>
            {!reviseFromReview && (
              <ReviewSheet
                projectId={projectId}
                draft={draft}
                busy={reviewBusy}
                onAccept={(videoFamilyId) => {
                  setReviewBusy(true)
                  void (async () => {
                    await apply(videoFamilyId)
                    setReviewBusy(false)
                    const state = useStoryboardStore.getState()
                    if (!state.error && state.draft?.status === 'applied') {
                      toast({
                        title: draft.revisedFromDraftId
                          ? 'Board updated from the revision'
                          : 'Board built from the breakdown',
                        tone: 'success'
                      })
                    }
                  })()
                }}
                onDecline={() => {
                  setReviewBusy(true)
                  void discard().finally(() => setReviewBusy(false))
                }}
                onRevise={() => setReviseFromReview(true)}
              />
            )}
            {reviseFromReview && (
              <ReviseDialog
                onSubmit={(feedback) => {
                  setReviseFromReview(false)
                  void revise(feedback)
                }}
                onCancel={() => setReviseFromReview(false)}
              />
            )}
          </>
        ) : (
          <>
            <div className="shrink-0 border-b border-white/[0.06] px-6 py-2">
              <div className="flex w-full items-center gap-2">
                <button
                  type="button"
                  onClick={() => setStoryOpen((o) => !o)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs text-neutral-500 transition-colors hover:text-neutral-300"
                >
                  {storyOpen ? (
                    <ChevronDown size={13} aria-hidden />
                  ) : (
                    <ChevronRight size={13} aria-hidden />
                  )}
                  <span className="truncate">
                    {storyOpen ? 'Story' : `Story: ${draft.sourceStory.slice(0, 120)}…`}
                  </span>
                </button>
                <BoardRuntimeSummary draft={draft} />
                <span className="shrink-0 font-meta text-[10px] text-neutral-600">
                  {draft.modelId}
                </span>
              </div>
              {storyOpen && (
                <div className="pb-2 pt-3">
                  <BreakdownPanel
                    projectId={projectId}
                    compact
                    breakdownLabel="Re-run breakdown"
                    onPlan={(input) => void startPlanning(input)}
                    onBreakdown={(input) => setConfirmRerun(input)}
                  />
                </div>
              )}
            </div>
            <BoardView projectId={projectId} draft={draft} />
          </>
        )}
      </div>

      {selectedClip && draft && (
        <ClipEditorPanel
          key={selectedClip.id}
          projectId={projectId}
          clip={selectedClip}
          applied={draft.status === 'applied'}
          onClose={() => select(null)}
        />
      )}

      {confirmRerun && (
        <ConfirmDialog
          title="Re-run the breakdown?"
          body="This replaces the current draft board with a fresh breakdown. Generated images stay in your Media library."
          confirmLabel="Re-run"
          onConfirm={() => {
            const input = confirmRerun
            setConfirmRerun(null)
            setStoryOpen(false)
            void runBreakdown(input)
          }}
          onCancel={() => setConfirmRerun(null)}
        />
      )}
    </div>
  )
}

/**
 * Archived boards on the Write screen — the visible undo for "Start new
 * storyboard" (which archives, never deletes). Born from a field incident
 * (2026-08-26): an applied board was archived by accident and there was no
 * road back in the UI.
 */
function ArchivedBoardsNotice({ projectId }: { projectId: string }) {
  const refresh = useStoryboardStore((s) => s.refresh)
  const [archived, setArchived] = useState<
    | {
        id: string
        sourceStoryExcerpt: string
        appliedAt: string | null
        updatedAt: string
        actCount: number
        clipCount: number
      }[]
    | null
  >(null)
  const [restoring, setRestoring] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void ipc
      .listArchivedStoryboardDrafts({ projectId })
      .then(({ drafts }) => {
        if (!cancelled) setArchived(drafts)
      })
      .catch(() => {
        if (!cancelled) setArchived([])
      })
    return () => {
      cancelled = true
    }
  }, [projectId])

  if (!archived || archived.length === 0) return null

  const restore = async (draftId: string) => {
    if (restoring) return
    setRestoring(draftId)
    try {
      await ipc.restoreStoryboardDraft({ projectId, draftId })
      await refresh()
      toast({ title: 'Storyboard restored' })
    } catch (err) {
      toast({ title: 'Restore failed', detail: (err as Error).message, tone: 'error' })
      setRestoring(null)
    }
  }

  return (
    <div className="mb-5 rounded-lg border border-accent/25 bg-accent/[0.06] p-3.5">
      <p className="mb-2 flex items-center gap-1.5 text-sm text-neutral-200">
        <Clapperboard size={14} className="text-accent" aria-hidden />
        {archived.length === 1
          ? 'This project has an archived storyboard — nothing was deleted.'
          : `This project has ${archived.length} archived storyboards — nothing was deleted.`}
      </p>
      <ul className="flex flex-col gap-1.5">
        {archived.map((entry) => (
          <li
            key={entry.id}
            className="flex items-center gap-3 rounded-md bg-black/20 px-2.5 py-1.5"
          >
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs text-neutral-300">
                {entry.sourceStoryExcerpt || 'Untitled story'}
              </p>
              <p className="font-meta text-[10px] text-neutral-500">
                {entry.actCount} act{entry.actCount === 1 ? '' : 's'} · {entry.clipCount} clip
                {entry.clipCount === 1 ? '' : 's'}
                {entry.appliedAt ? ' · was live' : ''} · archived{' '}
                {new Date(entry.updatedAt).toLocaleString()}
              </p>
            </div>
            <button
              type="button"
              disabled={Boolean(restoring)}
              onClick={() => void restore(entry.id)}
              className="shrink-0 rounded-md border border-accent/40 px-2.5 py-1 text-xs text-accent transition-colors hover:bg-accent/10 disabled:opacity-50"
            >
              {restoring === entry.id ? 'Restoring…' : 'Restore'}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** Compact runtime summary on the board's story strip: planned sum vs the
 *  draft's film target (amber when off-budget by more than ±10%). */
function BoardRuntimeSummary({ draft }: { draft: StoryboardDraft }) {
  const runtime = useMemo(() => plannedRuntime(draft), [draft])
  const expandTowardTarget = useStoryboardStore((s) => s.expandTowardTarget)
  const breakdownRunning = useStoryboardStore((s) => s.breakdownRunning)
  const [targetOpen, setTargetOpen] = useState(false)
  const [targetMinutes, setTargetMinutes] = useState('')
  const targetAnchor = useRef<HTMLButtonElement | null>(null)
  const target = draft.targetFilmDurationSeconds
  const tone = runtimeTone(runtime.totalSeconds, target)
  const parsedMinutes = Number.parseInt(targetMinutes, 10)
  const minutesValid = Number.isFinite(parsedMinutes) && parsedMinutes > 0 && parsedMinutes <= 240
  return (
    <span className="ml-auto flex shrink-0 items-center gap-2">
      <span
        className={
          'font-meta text-[10px] ' + (tone === 'ok' ? 'text-neutral-600' : 'text-amber-300/90')
        }
        title={
          runtime.missingDurations > 0
            ? `${runtime.missingDurations} clip(s) have no duration yet and count as 0`
            : 'Sum of the board clips’ planned durations'
        }
      >
        ≈{formatRuntime(runtime.totalSeconds)}
        {target != null && ` / ${formatRuntime(target)} target`}
      </span>
      {target == null && (
        <button
          ref={targetAnchor}
          type="button"
          className="font-meta text-[10px] text-neutral-500 underline decoration-dotted underline-offset-2 hover:text-neutral-300"
          title="This board has no runtime target — set one and expand the breakdown toward it"
          onClick={(e) => {
            e.stopPropagation()
            setTargetOpen(true)
          }}
        >
          Set target…
        </button>
      )}
      {targetOpen && (
        <Popover anchorEl={targetAnchor.current} onClose={() => setTargetOpen(false)} role="dialog">
          <div className="w-64 space-y-2 p-3" onClick={(e) => e.stopPropagation()}>
            <p className="text-xs text-neutral-400">
              Expand this breakdown toward a film runtime. The plan is revised to land within ±10%
              of the target — new scenes and beats are added, existing clips stay as they are.
            </p>
            <label className="flex items-center gap-2 text-xs text-neutral-300">
              Target
              <input
                type="number"
                min={1}
                max={240}
                value={targetMinutes}
                onChange={(e) => setTargetMinutes(e.target.value)}
                className="w-16 rounded border border-neutral-700 bg-neutral-900 px-1.5 py-0.5 text-xs text-neutral-200"
                autoFocus
              />
              minutes
            </label>
            <button
              type="button"
              disabled={!minutesValid || breakdownRunning}
              className="w-full rounded bg-neutral-200 px-2 py-1 text-xs font-medium text-neutral-900 hover:bg-white disabled:cursor-not-allowed disabled:opacity-40"
              onClick={() => {
                setTargetOpen(false)
                void expandTowardTarget(parsedMinutes * 60)
              }}
            >
              Expand to target
            </button>
          </div>
        </Popover>
      )}
    </span>
  )
}
