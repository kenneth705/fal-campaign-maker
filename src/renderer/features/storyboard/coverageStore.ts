import { create } from 'zustand'
import type { CropRect, SceneCard, SceneCardCommand } from '@shared/domain/scene-card'
import type { ImageJudgement } from '@shared/domain/image-judgement'
import { ipc } from '../../lib/ipc'
import { toast } from '../../ui/kit'
import { useProjectStore } from '../project/projectStore'
import { useStoryboardStore } from './storyboardStore'

// Scene-card coverage state. Same refetch-on-event discipline as the rest of
// the board: every mutation refetches the affected card from main, and the
// coverage phases on storyboardEvent (coverage-started/-ready/-failed,
// setup-still-updated) trigger the same refetch — card state always derives
// from fetched data, never from component state.

interface CoverageState {
  projectId: string | null
  /** Cards by DRAFT scene id. undefined = never fetched; null = no card. */
  cards: Record<string, SceneCard | null>
  /** Per-scene mutation-in-flight flag (plan/replan/stamp/remove). */
  busy: Record<string, boolean>
  /** Judge results by candidate revision id — provenance chips, never gates. */
  judgements: Record<string, ImageJudgement>
  /** Scene whose SceneCardSheet is open (board renders ONE sheet). */
  openSceneId: string | null
  error: string | null

  init: (projectId: string) => void
  ensureCard: (sceneId: string) => Promise<void>
  fetchCard: (sceneId: string) => Promise<void>
  /** storyboardEvent coverage phases + imageJudgementEvent; returns unsubscribe. */
  subscribe: () => () => void
  plan: (sceneId: string, modelId?: string) => Promise<void>
  replan: (sceneId: string, feedback?: string) => Promise<void>
  command: (sceneId: string, command: SceneCardCommand) => Promise<boolean>
  generateStill: (sceneId: string, setupId: string, feedback?: string) => Promise<void>
  crop: (sceneId: string, setupId: string, rect: CropRect) => Promise<void>
  approveStill: (sceneId: string, setupId: string, revisionId: string) => Promise<void>
  stamp: (sceneId: string, setupId?: string) => Promise<number | null>
  removeCoverage: (sceneId: string, restorePrompts: boolean) => Promise<void>
  fetchJudgements: (revisionIds: string[]) => Promise<void>
  openSheet: (sceneId: string) => void
  closeSheet: () => void
  clearError: () => void
}

export const useCoverageStore = create<CoverageState>((set, get) => {
  const withBusy = async (sceneId: string, run: () => Promise<void>) => {
    set((s) => ({ busy: { ...s.busy, [sceneId]: true }, error: null }))
    try {
      await run()
    } catch (err) {
      set({ error: (err as Error).message })
    } finally {
      set((s) => ({ busy: { ...s.busy, [sceneId]: false } }))
    }
  }

  return {
    projectId: null,
    cards: {},
    busy: {},
    judgements: {},
    openSceneId: null,
    error: null,

    init: (projectId) => {
      if (get().projectId === projectId) return
      set({ projectId, cards: {}, busy: {}, judgements: {}, openSceneId: null, error: null })
    },

    ensureCard: async (sceneId) => {
      if (sceneId in get().cards) return
      await get().fetchCard(sceneId)
    },

    fetchCard: async (sceneId) => {
      const { projectId } = get()
      if (!projectId) return
      try {
        const { card } = await ipc.getSceneCard({ projectId, sceneId })
        if (get().projectId !== projectId) return
        set((s) => ({ cards: { ...s.cards, [sceneId]: card } }))
      } catch (err) {
        if (get().projectId !== projectId) return
        set({ error: (err as Error).message })
      }
    },

    subscribe: () => {
      const offStoryboard = window.falmm.onStoryboardEvent((event) => {
        const { projectId } = get()
        if (!projectId || event.projectId !== projectId || !event.sceneId) return
        if (
          event.phase === 'coverage-started' ||
          event.phase === 'coverage-ready' ||
          event.phase === 'coverage-failed' ||
          event.phase === 'setup-still-updated'
        ) {
          void get().fetchCard(event.sceneId)
        }
      })
      const offJudge = window.falmm.onImageJudgementEvent((event) => {
        const { projectId } = get()
        if (!projectId || event.projectId !== projectId) return
        if (event.judgement) {
          const judgement = event.judgement
          set((s) => ({
            judgements: { ...s.judgements, [judgement.candidateRevisionId]: judgement }
          }))
        } else if (event.phase === 'judged') {
          void get().fetchJudgements([event.revisionId])
        }
      })
      return () => {
        offStoryboard()
        offJudge()
      }
    },

    plan: (sceneId, modelId) =>
      withBusy(sceneId, async () => {
        const { projectId } = get()
        if (!projectId) return
        await ipc.planSceneCoverage({ projectId, sceneId, ...(modelId ? { modelId } : {}) })
        await get().fetchCard(sceneId) // shows status 'generating' immediately
      }),

    replan: (sceneId, feedback) =>
      withBusy(sceneId, async () => {
        const { projectId } = get()
        if (!projectId) return
        await ipc.refreshSceneCoverage({
          projectId,
          sceneId,
          ...(feedback?.trim() ? { feedback: feedback.trim() } : {})
        })
        await get().fetchCard(sceneId)
      }),

    command: async (sceneId, command) => {
      const { projectId } = get()
      if (!projectId) return false
      set({ error: null })
      try {
        const { card } = await ipc.sceneCardCommand({ projectId, command })
        set((s) => ({ cards: { ...s.cards, [sceneId]: card } }))
        return true
      } catch (err) {
        set({ error: (err as Error).message })
        // The edit may have half-landed server-side truth — refetch it.
        await get().fetchCard(sceneId)
        return false
      }
    },

    generateStill: async (sceneId, setupId, feedback) => {
      const { projectId } = get()
      if (!projectId) return
      set({ error: null })
      try {
        await ipc.generateSetupStill({
          projectId,
          setupId,
          ...(feedback?.trim() ? { feedback: feedback.trim() } : {})
        })
        await get().fetchCard(sceneId) // stillStatus flips to queued
      } catch (err) {
        set({ error: (err as Error).message })
      }
    },

    crop: async (sceneId, setupId, rect) => {
      const { projectId } = get()
      if (!projectId) return
      set({ error: null })
      try {
        await ipc.cropSetupStill({ projectId, setupId, rect })
        await get().fetchCard(sceneId)
      } catch (err) {
        set({ error: (err as Error).message })
      }
    },

    approveStill: async (sceneId, setupId, revisionId) => {
      const { projectId } = get()
      if (!projectId) return
      set({ error: null })
      try {
        await ipc.approveSetupStill({ projectId, setupId, revisionId })
        // Master approval cascades `stale` onto siblings — refetch, don't patch.
        await get().fetchCard(sceneId)
      } catch (err) {
        set({ error: (err as Error).message })
      }
    },

    stamp: async (sceneId, setupId) => {
      const { projectId } = get()
      if (!projectId) return null
      let stampedCount: number | null = null
      await withBusy(sceneId, async () => {
        const { stamped } = await ipc.stampSceneCoverage({
          projectId,
          sceneId,
          ...(setupId ? { setupId } : {})
        })
        stampedCount = stamped
        await get().fetchCard(sceneId)
        // Stamping rewrites draft clip rows and (on an applied board) mirrors
        // onto the live slots — both stores must refetch to match.
        await useStoryboardStore.getState().refresh()
        const { snapshot } = await ipc.getProjectSnapshot({ projectId })
        useProjectStore.getState().adoptBoundary(snapshot)
      })
      return stampedCount
    },

    removeCoverage: async (sceneId, restorePrompts) => {
      const { projectId } = get()
      if (!projectId) return
      await withBusy(sceneId, async () => {
        const { warnings } = await ipc.removeSceneCoverage({ projectId, sceneId, restorePrompts })
        for (const warning of warnings ?? [])
          toast({ title: 'Coverage removed', detail: warning, tone: 'warning' })
        set((s) => ({
          cards: { ...s.cards, [sceneId]: null },
          openSceneId: s.openSceneId === sceneId ? null : s.openSceneId
        }))
        if (restorePrompts) {
          await useStoryboardStore.getState().refresh()
          const { snapshot } = await ipc.getProjectSnapshot({ projectId })
          useProjectStore.getState().adoptBoundary(snapshot)
        }
      })
    },

    fetchJudgements: async (revisionIds) => {
      const { projectId } = get()
      if (!projectId || revisionIds.length === 0) return
      try {
        const { judgements } = await ipc.listImageJudgements({ projectId, revisionIds })
        set((s) => {
          const next = { ...s.judgements }
          for (const j of judgements) next[j.candidateRevisionId] = j
          return { judgements: next }
        })
      } catch {
        // Judge provenance is decoration — a failed lookup must never surface
        // as a coverage error.
      }
    },

    openSheet: (sceneId) => set({ openSceneId: sceneId }),
    closeSheet: () => set({ openSceneId: null }),
    clearError: () => set({ error: null })
  }
})

/** The ledger row (and its card/scene) covering a clip, if any card is loaded. */
export function coverageRowForClip(
  cards: Record<string, SceneCard | null>,
  clipId: string
): { sceneId: string; card: SceneCard; rowId: string } | null {
  for (const [sceneId, card] of Object.entries(cards)) {
    if (!card) continue
    const row = card.ledger.find((r) => r.clipId === clipId)
    if (row) return { sceneId, card, rowId: row.id }
  }
  return null
}
