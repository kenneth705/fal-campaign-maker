import { create } from 'zustand'
import type { PlanningSession, StoryboardCommand, StoryboardDraft } from '@shared/domain/storyboard'
import type { MentionDocument } from '@shared/domain/mention-document'
import { ipc } from '../../lib/ipc'
import { flushPendingEdits } from '../../lib/pendingEdits'
import { getProjectPref, removeProjectPref, setProjectPref } from '../../lib/prefs'
import { useProjectStore } from '../project/projectStore'

// Draft state for the Storyboard tab. Mirrors projectStore's refetch-on-mutate
// pattern: every mutation returns (or is followed by) a fresh draft tree from
// main — the tree is small, so no optimistic reconciliation. Job progress for
// storyboard images rides the existing queueStore; this store only refetches
// when main says a clip row changed (storyboardEvent).

interface StoryboardState {
  projectId: string | null
  draft: StoryboardDraft | null
  loading: boolean
  /** True while a breakdown runs (from draft.status or live events). */
  breakdownRunning: boolean
  breakdownMessage: string | null
  selectedClipId: string | null
  error: string | null
  load: (projectId: string) => Promise<void>
  refresh: () => Promise<void>
  /** Subscribe to storyboardEvent fan-out; returns unsubscribe. */
  subscribe: () => () => void
  /** Image family for storyboard image generation; null = project default. */
  imageFamilyId: string | null
  setImageFamily: (familyId: string | null) => void
  /** Video family the storyboard targets (planning confirms it, prompts are
   *  authored for it, apply writes it as act defaults); null = project default. */
  videoFamilyId: string | null
  setVideoFamily: (familyId: string | null) => void
  /** Active pre-breakdown planning conversation, if any. */
  planning: PlanningSession | null
  /** True while a planning LLM turn is in flight (sync invoke). */
  planningBusy: boolean
  startPlanning: (input: { story: string; modelId: string }) => Promise<void>
  sendPlanningMessage: (message: string) => Promise<void>
  discardPlanning: () => Promise<void>
  /** Consume the planning session and start the breakdown from it. */
  breakdownFromPlanning: () => Promise<void>
  runBreakdown: (input: {
    story: string
    modelId: string
    targetFilmDurationSeconds?: number
  }) => Promise<void>
  revise: (feedback: string, actId?: string) => Promise<void>
  /** Auto-revise toward the draft's film length target (main computes the
   *  per-act numbers; refuses without a target or when within ±10%). */
  expandTowardTarget: (targetFilmDurationSeconds?: number, actId?: string) => Promise<void>
  /** Resolves true when the command was applied; false leaves `error` set. */
  command: (command: StoryboardCommand) => Promise<boolean>
  /**
   * Per-clip one-step undo for Enhance. Lives here, not in the clip panel: the
   * panel is keyed on clip id, so a local value is wiped by clicking another
   * clip and coming back. Renderer-only, gone on project switch or restart.
   */
  enhanceUndo: Record<string, { before: MentionDocument; after: MentionDocument }>
  setEnhanceUndo: (
    clipId: string,
    pair: { before: MentionDocument; after: MentionDocument }
  ) => void
  clearEnhanceUndo: (clipId: string) => void
  generateImages: (clipIds: string[]) => Promise<void>
  /** Accept the ready draft: materialize into the project now. `videoFamilyId`
   *  is the Review sheet's explicit pick (null = project default). */
  apply: (videoFamilyId: string | null) => Promise<void>
  /** Decline/archive the draft. For a revision, main restores the board it
   *  revised in the same transaction — refetch shows it. */
  discard: () => Promise<void>
  select: (clipId: string | null) => void
  clearError: () => void
  clear: () => void
}

export const useStoryboardStore = create<StoryboardState>((set, get) => {
  const fetchDraft = async (projectId: string) => {
    const { draft } = await ipc.getStoryboard({ projectId })
    set({
      draft,
      breakdownRunning: draft?.status === 'generating',
      // Prune a selection that no longer exists (clip removed, new draft).
      selectedClipId: draft?.acts
        .flatMap((a) => a.scenes)
        .flatMap((s) => s.clips)
        .some((c) => c.id === get().selectedClipId)
        ? get().selectedClipId
        : null
    })
  }

  return {
    projectId: null,
    draft: null,
    loading: false,
    breakdownRunning: false,
    breakdownMessage: null,
    selectedClipId: null,
    error: null,

    imageFamilyId: null,
    setImageFamily: (familyId) => {
      const { projectId } = get()
      if (projectId) {
        if (familyId) setProjectPref('storyboardImageFamily', projectId, familyId)
        else removeProjectPref('storyboardImageFamily', projectId)
      }
      set({ imageFamilyId: familyId })
    },

    videoFamilyId: null,
    setVideoFamily: (familyId) => {
      const { projectId } = get()
      if (projectId) {
        if (familyId) setProjectPref('storyboardVideoFamily', projectId, familyId)
        else removeProjectPref('storyboardVideoFamily', projectId)
      }
      set({ videoFamilyId: familyId })
    },

    load: async (projectId) => {
      set({
        projectId,
        loading: true,
        error: null,
        imageFamilyId: getProjectPref('storyboardImageFamily', projectId),
        videoFamilyId: getProjectPref('storyboardVideoFamily', projectId)
      })
      try {
        await fetchDraft(projectId)
        const { session } = await ipc.getStoryboardPlanning({ projectId })
        set({ planning: session })
      } catch (err) {
        set({ error: (err as Error).message })
      } finally {
        set({ loading: false })
      }
    },

    refresh: async () => {
      const { projectId } = get()
      if (!projectId) return
      try {
        await fetchDraft(projectId)
      } catch (err) {
        set({ error: (err as Error).message })
      }
    },

    subscribe: () =>
      window.falmm.onStoryboardEvent((event) => {
        const { projectId } = get()
        if (!projectId || event.projectId !== projectId) return
        if (event.phase === 'breakdown-started') {
          set({ breakdownRunning: true, breakdownMessage: event.message ?? null })
        }
        if (event.phase === 'breakdown-failed') {
          set({
            breakdownRunning: false,
            breakdownMessage: null,
            ...(event.message ? { error: `Breakdown failed: ${event.message}` } : {})
          })
          // A failed first breakdown reactivates its planning session in main
          // — reload it so the user lands back in the conversation.
          void ipc
            .getStoryboardPlanning({ projectId })
            .then(({ session }) => set({ planning: session }))
            .catch(() => undefined)
        }
        if (event.phase === 'breakdown-ready') {
          set({ breakdownRunning: false, breakdownMessage: null })
        }
        // Image regeneration on an applied draft re-points the slot's binding
        // in main — keep the project snapshot (bindings) in step too.
        if (event.phase === 'clip-image-updated' && get().draft?.status === 'applied') {
          void useProjectStore.getState().refresh()
        }
        void get().refresh()
      }),

    planning: null,
    planningBusy: false,

    startPlanning: async ({ story, modelId }) => {
      const { projectId, videoFamilyId, imageFamilyId } = get()
      if (!projectId) return
      set({ planningBusy: true, error: null })
      try {
        const { session } = await ipc.startStoryboardPlanning({
          projectId,
          story,
          modelId,
          ...(videoFamilyId ? { videoFamilyId } : {}),
          ...(imageFamilyId ? { imageFamilyId } : {})
        })
        set({ planning: session })
      } catch (err) {
        set({ error: (err as Error).message })
      } finally {
        set({ planningBusy: false })
      }
    },

    sendPlanningMessage: async (message) => {
      const { projectId, planning } = get()
      if (!projectId || !planning) return
      // Optimistic append so the user's message shows while the model thinks.
      set({
        planningBusy: true,
        error: null,
        planning: {
          ...planning,
          transcript: [
            ...planning.transcript,
            { role: 'user', text: message, at: new Date().toISOString() }
          ]
        }
      })
      try {
        const { session } = await ipc.sendStoryboardPlanningMessage({
          projectId,
          sessionId: planning.id,
          message
        })
        set({ planning: session })
      } catch (err) {
        set({ error: (err as Error).message })
        // Re-sync: the user message persisted server-side even if the turn failed.
        const { session } = await ipc.getStoryboardPlanning({ projectId })
        set({ planning: session })
      } finally {
        set({ planningBusy: false })
      }
    },

    discardPlanning: async () => {
      const { projectId, planning } = get()
      if (!projectId || !planning) return
      try {
        await ipc.discardStoryboardPlanning({ projectId, sessionId: planning.id })
        set({ planning: null })
      } catch (err) {
        set({ error: (err as Error).message })
      }
    },

    breakdownFromPlanning: async () => {
      const { projectId, planning } = get()
      if (!projectId || !planning) return
      // Planning sessions don't carry a runtime target; the Write panel's
      // per-project pref still applies when the plan becomes a breakdown.
      const targetMin = Number(getProjectPref('storyboardTargetRuntimeMin', projectId))
      set({
        breakdownRunning: true,
        breakdownMessage: 'Breaking down from your plan…',
        error: null
      })
      try {
        await ipc.startStoryboardBreakdown({
          projectId,
          story: planning.story,
          modelId: planning.modelId,
          planningSessionId: planning.id,
          // The families the planning conversation was grounded in carry into
          // the breakdown (and any later revise) so prompts stay written for
          // the models that will render them.
          ...(planning.imageFamilyId ? { imageFamilyId: planning.imageFamilyId } : {}),
          ...(planning.videoFamilyId ? { videoFamilyId: planning.videoFamilyId } : {}),
          ...(Number.isFinite(targetMin) && targetMin > 0
            ? { targetFilmDurationSeconds: Math.round(targetMin * 60) }
            : {})
        })
        set({ planning: null })
        await get().refresh()
      } catch (err) {
        set({ breakdownRunning: false, breakdownMessage: null, error: (err as Error).message })
      }
    },

    revise: async (feedback, actId) => {
      // Revise re-serializes the CURRENT tree into the prompt, so an uncommitted
      // clip edit would be revised away.
      await flushPendingEdits()
      const { projectId, draft } = get()
      if (!projectId || !draft) return
      set({ breakdownRunning: true, breakdownMessage: 'Revising the breakdown…', error: null })
      try {
        await ipc.reviseStoryboard({
          projectId,
          draftId: draft.id,
          feedback,
          ...(actId ? { actId } : {})
        })
        await get().refresh()
      } catch (err) {
        set({ breakdownRunning: false, breakdownMessage: null, error: (err as Error).message })
      }
    },

    runBreakdown: async ({ story, modelId, targetFilmDurationSeconds }) => {
      const { projectId, imageFamilyId, videoFamilyId } = get()
      if (!projectId) return
      set({ breakdownRunning: true, breakdownMessage: 'Sending story to the model…', error: null })
      try {
        await ipc.startStoryboardBreakdown({
          projectId,
          story,
          modelId,
          ...(imageFamilyId ? { imageFamilyId } : {}),
          ...(videoFamilyId ? { videoFamilyId } : {}),
          ...(targetFilmDurationSeconds ? { targetFilmDurationSeconds } : {})
        })
        await get().refresh()
      } catch (err) {
        set({ breakdownRunning: false, breakdownMessage: null, error: (err as Error).message })
      }
    },

    expandTowardTarget: async (targetFilmDurationSeconds, actId) => {
      // Like revise: main re-serializes the CURRENT tree, so flush edits first.
      await flushPendingEdits()
      const { projectId, draft } = get()
      if (!projectId || !draft) return
      set({
        breakdownRunning: true,
        breakdownMessage: 'Expanding toward the target runtime…',
        error: null
      })
      try {
        await ipc.expandStoryboardTowardTarget({
          projectId,
          ...(actId ? { actId } : {}),
          ...(targetFilmDurationSeconds != null ? { targetFilmDurationSeconds } : {})
        })
        await get().refresh()
      } catch (err) {
        set({ breakdownRunning: false, breakdownMessage: null, error: (err as Error).message })
      }
    },

    command: async (command) => {
      const { projectId } = get()
      if (!projectId) return false
      set({ error: null })
      try {
        const { draft } = await ipc.storyboardCommand({ projectId, command })
        set({ draft })
        // Post-apply clip edits are mirrored onto the project in main — field
        // edits onto the slot (prompt document, name, duration, image binding),
        // and add/move onto the slot order — so refetch the snapshot to match.
        // AWAITED: generation and assembly read slots from this snapshot, so
        // returning before the refetch lets a caller who awaited this command
        // queue the pre-edit prompt, or render a new card before its slot exists.
        if (
          draft?.status === 'applied' &&
          (command.type === 'clip.update' ||
            command.type === 'clip.add' ||
            command.type === 'clip.move')
        ) {
          await useProjectStore.getState().refresh()
        }
        return true
      } catch (err) {
        set({ error: (err as Error).message })
        return false
      }
    },

    enhanceUndo: {},

    setEnhanceUndo: (clipId, pair) =>
      set((s) => ({ enhanceUndo: { ...s.enhanceUndo, [clipId]: pair } })),

    clearEnhanceUndo: (clipId) =>
      set((s) => {
        const next = { ...s.enhanceUndo }
        delete next[clipId]
        return { enhanceUndo: next }
      }),

    generateImages: async (clipIds) => {
      // Main reads the image prompt from the draft row, so it has to be written.
      await flushPendingEdits()
      const { projectId, imageFamilyId } = get()
      if (!projectId || clipIds.length === 0) return
      set({ error: null })
      try {
        await ipc.generateStoryboardImages({
          projectId,
          clipIds,
          ...(imageFamilyId ? { familyId: imageFamilyId } : {})
        })
        await get().refresh()
      } catch (err) {
        set({ error: (err as Error).message })
      }
    },

    apply: async (videoFamilyId) => {
      // Apply materializes slots straight from the draft ROWS in SQLite, so an
      // uncommitted prompt is materialized as the old one — and the late commit
      // then quietly fixes the DB, leaving a slot that never ran what it shows.
      await flushPendingEdits()
      const { projectId, draft } = get()
      if (!projectId || !draft) return
      set({ error: null })
      try {
        // The Review sheet's pick is the UI truth at accept time: a uuid
        // overrides the draft's stored family, null means "project default".
        const { snapshot, forward, inverse } = await ipc.applyStoryboard({
          projectId,
          draftId: draft.id,
          videoFamilyId
        })
        // A fresh accept is ONE undo entry. A reconciling accept (revision onto
        // a live board) returns empty command lists — it is not ⌘Z-undoable
        // (Decline before accepting is the way back), so record nothing.
        if (forward.length || inverse.length) {
          useProjectStore.getState().record({ forward, inverse }, snapshot)
        } else {
          useProjectStore.getState().adoptBoundary(snapshot)
        }
        await get().refresh()
      } catch (err) {
        set({ error: (err as Error).message })
      }
    },

    discard: async () => {
      const { projectId, draft } = get()
      if (!projectId || !draft) return
      try {
        await ipc.discardStoryboard({ projectId, draftId: draft.id })
        set({ selectedClipId: null })
        // A declined revision restores its predecessor in main — refetch shows
        // it (or null after discarding a fresh draft).
        await get().refresh()
        await useProjectStore.getState().refresh()
      } catch (err) {
        set({ error: (err as Error).message })
      }
    },

    select: (clipId) => set({ selectedClipId: clipId }),
    clearError: () => set({ error: null }),
    clear: () =>
      set({
        projectId: null,
        draft: null,
        breakdownRunning: false,
        breakdownMessage: null,
        selectedClipId: null,
        error: null,
        planning: null,
        planningBusy: false,
        enhanceUndo: {}
      })
  }
})
