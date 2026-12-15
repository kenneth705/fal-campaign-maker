import { create } from 'zustand'
import type {
  CharacterSheetResult,
  SheetStylePreset,
  SheetType
} from '@shared/domain/character-sheet'
import type {
  FilmBible,
  OnboardingCommand,
  ProposalKind,
  OnboardingSession,
  OnboardingStage,
  VoiceProfileHint
} from '@shared/domain/onboarding'
import { IpcError } from '@shared/ipc/envelope'
import { invalidateProjectData } from '../../data/resources'
import { ipc } from '../../lib/ipc'
import { getProjectPref, removeProjectPref, setProjectPref } from '../../lib/prefs'

// Session state for the guided onboarding. Mirrors storyboardStore's
// refetch-on-mutate discipline: every mutation returns a fresh session from
// main (the session is small), and onboardingEvent triggers a refetch. The
// only optimistic write is the user's chat bubble while a turn is in flight —
// main persists the user message BEFORE the LLM call, so a failed turn
// re-syncs to a transcript that still contains it.
//
// Renderer-only affordances (persisted as project prefs, not session state):
//  - dismissed: the user bailed from the intake before a session existed;
//  - editedBibleKeys: bible fields the user hand-edited (the "yours" marker);
//  - skippedStages: stages skipped via the rail (main only stores the current
//    stage, so "skipped" vs "done" is a renderer distinction).

interface OnboardingStoreState {
  projectId: string | null
  session: OnboardingSession | null
  /** getOnboarding resolved at least once for this project. */
  loaded: boolean
  /** The user dismissed the intake (no session) — show the classic Write screen. */
  dismissed: boolean
  /** A chat turn is in flight (synchronous invoke). */
  turnBusy: boolean
  /** finishOnboardingInterview (bible extraction) is in flight. */
  finishBusy: boolean
  /** applyOnboardingFilmBible is in flight. */
  applyBusy: boolean
  startBusy: boolean
  error: string | null
  editedBibleKeys: string[]
  skippedStages: OnboardingStage[]
  autoCharacterSheet: boolean
  setAutoCharacterSheet: (enabled: boolean) => void

  load: (projectId: string) => Promise<void>
  /** Subscribe to onboardingEvent fan-out; returns unsubscribe. */
  subscribe: () => () => void
  refresh: () => Promise<void>
  start: (input: { story: string; modelId?: string }) => Promise<void>
  sendMessage: (text: string) => Promise<void>
  finishInterview: () => Promise<void>
  /** Resolves 'ok' | 'conflict' (existing style, not overwritten) | 'error'. */
  applyBible: (overwriteStyle: boolean) => Promise<'ok' | 'conflict' | 'error'>
  command: (command: OnboardingCommand) => Promise<boolean>
  updateBible: (patch: Partial<Omit<FilmBible, 'videoFamilyId' | 'imageFamilyId'>>) => Promise<void>
  markBibleEdited: (key: string) => void
  advanceStage: (to: OnboardingStage) => Promise<void>
  skipStage: (stage: OnboardingStage, to: OnboardingStage) => Promise<void>
  /** Archive the active session (bail to the classic Write screen). */
  bail: () => Promise<void>
  /** Dismiss the intake before any session exists. */
  dismissIntake: () => void
  /** Bring the intake back after a dismissal. */
  undismissIntake: () => void
  /** Reactivate the archived session with its transcript, bible and approvals intact. */
  resume: () => Promise<void>
  clearError: () => void
  clear: () => void

  // ---- Cast / Locations stages ----
  /** proposeOnboardingEntities in flight for this kind (long LLM call). */
  proposeBusy: ProposalKind | null
  /** Proposal keys with a sheet invoke (approve/generate/review) in flight. */
  sheetBusy: string[]
  /** `${key}:${viewLabel}` entries with a judged coverage run in flight (minutes). */
  coverageBusy: string[]
  propose: (kind: ProposalKind) => Promise<boolean>
  addProposal: (kind: ProposalKind, name: string, description: string) => Promise<boolean>
  updateProposal: (
    kind: ProposalKind,
    key: string,
    patch: {
      name?: string
      description?: string
      speaks?: boolean
      voiceProfile?: VoiceProfileHint | null
      coverageLabels?: string[]
    }
  ) => Promise<boolean>
  discardProposal: (kind: ProposalKind, key: string) => Promise<boolean>
  /** Approve (creates the entity), optionally stamp a character color, then
   *  queue the sheet image — the "Looks right → Generate" gesture. */
  approveProposal: (kind: ProposalKind, key: string, color?: string | null) => Promise<boolean>
  generateSheet: (
    kind: ProposalKind,
    key: string,
    opts?: { critique?: string; mode?: 'regenerate' | 'edit'; sourceRevisionId?: string }
  ) => Promise<boolean>
  reviewSheet: (
    kind: ProposalKind,
    key: string,
    verdict: 'approve' | 'retry',
    critique?: string,
    mode?: 'regenerate' | 'edit',
    revisionId?: string
  ) => Promise<boolean>
  addCoverage: (key: string, labels: string[]) => Promise<boolean>
  /** Judged auto-retry run — synchronous invoke that can take minutes. */
  generateCoverage: (key: string, viewLabel: string) => Promise<boolean>
  /** The human override: accept a landed coverage view as-is. */
  acceptCoverage: (key: string, viewLabel: string, revisionId?: string) => Promise<boolean>
  setAnchor: (revisionId: string | null) => Promise<boolean>

  // ---- Character sheets (turnaround built from the approved portrait) ----
  /** Entity ids with a buildCharacterSheet invoke in flight (long call, ~1-2 min). */
  sheetBuildBusy: string[]
  /** Last build result per entity — judge score + SFace identity numbers survive card remounts for the session. */
  sheetResults: Record<string, CharacterSheetResult>
  buildCharacterSheet: (
    entityId: string,
    opts?: {
      sheetType?: SheetType
      stylePreset?: SheetStylePreset
      mode?: 'portrait' | 'description'
    }
  ) => Promise<boolean>

  // ---- Script stage ----
  updateStory: (story: string) => Promise<boolean>
  /** completeOnboarding (handoff → breakdown) in flight. */
  completeBusy: boolean
  /** Resolves true on success; failure keeps the session active (backend compensates). */
  complete: (videoFamilyId: string | null) => Promise<boolean>
}

function readJsonPref<T>(
  name: 'onboardingBibleEdits' | 'onboardingSkippedStages',
  projectId: string
): T[] {
  try {
    const raw = getProjectPref(name, projectId)
    const parsed = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

export const useOnboardingStore = create<OnboardingStoreState>((set, get) => {
  const fetchSession = async (projectId: string) => {
    const { session } = await ipc.getOnboarding({ projectId })
    if (get().projectId !== projectId) return
    set({ session, loaded: true, editedBibleKeys: session?.state.editedBibleKeys ?? [] })
  }

  return {
    projectId: null,
    session: null,
    loaded: false,
    dismissed: false,
    turnBusy: false,
    finishBusy: false,
    applyBusy: false,
    startBusy: false,
    error: null,
    editedBibleKeys: [],
    skippedStages: [],
    autoCharacterSheet: true,

    setAutoCharacterSheet: (enabled) => {
      const { projectId } = get()
      set({ autoCharacterSheet: enabled })
      if (projectId) setProjectPref('onboardingAutoCharacterSheet', projectId, enabled ? '1' : '0')
    },

    load: async (projectId) => {
      set({
        projectId,
        session: get().projectId === projectId ? get().session : null,
        loaded: false,
        error: null,
        dismissed: getProjectPref('onboardingDismissed', projectId) === '1',
        editedBibleKeys: readJsonPref<string>('onboardingBibleEdits', projectId),
        skippedStages: readJsonPref<OnboardingStage>('onboardingSkippedStages', projectId),
        autoCharacterSheet: getProjectPref('onboardingAutoCharacterSheet', projectId) !== '0'
      })
      try {
        await fetchSession(projectId)
      } catch (err) {
        if (get().projectId !== projectId) return
        set({ error: (err as Error).message, loaded: true })
      }
    },

    subscribe: () => {
      const offOnboarding = window.falmm.onOnboardingEvent((event) => {
        const { projectId } = get()
        if (!projectId || event.projectId !== projectId) return
        void get().refresh()
      })
      // A finished sheet build lands on the entity's 'Character sheet' view —
      // no queue job is involved, so this event is the only refresh signal.
      const offSheet = window.falmm.onCharacterSheetEvent((event) => {
        const { projectId } = get()
        if (!projectId || event.projectId !== projectId) return
        invalidateProjectData(projectId)
      })
      return () => {
        offOnboarding()
        offSheet()
      }
    },

    refresh: async () => {
      const { projectId } = get()
      if (!projectId) return
      try {
        await fetchSession(projectId)
      } catch (err) {
        if (get().projectId !== projectId) return
        set({ error: (err as Error).message })
      }
    },

    start: async ({ story, modelId }) => {
      const { projectId } = get()
      if (!projectId) return
      set({ startBusy: true, error: null })
      try {
        const { session } = await ipc.startOnboarding({
          projectId,
          story,
          ...(modelId ? { modelId } : {})
        })
        set({ session, loaded: true, dismissed: false })
        removeProjectPref('onboardingDismissed', projectId)
      } catch (err) {
        set({ error: (err as Error).message })
      } finally {
        set({ startBusy: false })
      }
    },

    sendMessage: async (text) => {
      const { projectId, session } = get()
      if (!projectId || !session) return
      // Optimistic bubble while the model thinks; main persists it first.
      set({
        turnBusy: true,
        error: null,
        session: {
          ...session,
          transcript: [
            ...session.transcript,
            { role: 'user', text, at: new Date().toISOString(), stage: session.stage }
          ]
        }
      })
      try {
        const { session: next } = await ipc.sendOnboardingMessage({
          projectId,
          sessionId: session.id,
          message: text
        })
        set({ session: next })
      } catch (err) {
        set({ error: (err as Error).message })
        // Re-sync: the user message persisted server-side even if the turn failed.
        await get().refresh()
      } finally {
        set({ turnBusy: false })
      }
    },

    finishInterview: async () => {
      const { projectId, session } = get()
      if (!projectId || !session) return
      set({ finishBusy: true, error: null })
      try {
        const { session: next } = await ipc.finishOnboardingInterview({
          projectId,
          sessionId: session.id
        })
        set({ session: next })
      } catch (err) {
        set({ error: (err as Error).message })
      } finally {
        set({ finishBusy: false })
      }
    },

    applyBible: async (overwriteStyle) => {
      const { projectId, session } = get()
      if (!projectId || !session) return 'error'
      set({ applyBusy: true, error: null })
      try {
        const { session: next } = await ipc.applyOnboardingFilmBible({
          projectId,
          sessionId: session.id,
          overwriteStyle
        })
        set({ session: next })
        return 'ok'
      } catch (err) {
        if (err instanceof IpcError && err.code === 'CONFLICT') return 'conflict'
        set({ error: (err as Error).message })
        return 'error'
      } finally {
        set({ applyBusy: false })
      }
    },

    command: async (command) => {
      const { projectId, session } = get()
      if (!projectId || !session) return false
      set({ error: null })
      try {
        const { session: next } = await ipc.onboardingCommand({
          projectId,
          sessionId: session.id,
          command
        })
        set({ session: next })
        return true
      } catch (err) {
        set({ error: (err as Error).message })
        return false
      }
    },

    updateBible: async (patch) => {
      await get().command({ type: 'bible.update', patch })
    },

    markBibleEdited: (key) => {
      const { projectId, editedBibleKeys } = get()
      if (!projectId || editedBibleKeys.includes(key)) return
      const next = [...editedBibleKeys, key]
      set({ editedBibleKeys: next })
      setProjectPref('onboardingBibleEdits', projectId, JSON.stringify(next))
    },

    advanceStage: async (to) => {
      await get().command({ type: 'stage.advance', to })
    },

    skipStage: async (stage, to) => {
      const { projectId, skippedStages } = get()
      const ok = await get().command({ type: 'stage.skip', stage: to })
      if (!ok || !projectId) return
      if (!skippedStages.includes(stage)) {
        const next = [...skippedStages, stage]
        set({ skippedStages: next })
        setProjectPref('onboardingSkippedStages', projectId, JSON.stringify(next))
      }
    },

    bail: async () => {
      const { projectId, session } = get()
      if (!projectId || !session) return
      try {
        await ipc.discardOnboarding({ projectId, sessionId: session.id })
        await get().refresh()
      } catch (err) {
        set({ error: (err as Error).message })
      }
    },

    dismissIntake: () => {
      const { projectId } = get()
      if (!projectId) return
      setProjectPref('onboardingDismissed', projectId, '1')
      set({ dismissed: true })
    },

    undismissIntake: () => {
      const { projectId } = get()
      if (!projectId) return
      removeProjectPref('onboardingDismissed', projectId)
      set({ dismissed: false })
    },

    resume: async () => {
      const { session } = get()
      if (!session || session.status !== 'archived') return
      await get().command({ type: 'session.resume' })
    },

    clearError: () => set({ error: null }),
    clear: () =>
      set({
        projectId: null,
        session: null,
        loaded: false,
        dismissed: false,
        turnBusy: false,
        finishBusy: false,
        applyBusy: false,
        startBusy: false,
        error: null,
        editedBibleKeys: [],
        skippedStages: [],
        proposeBusy: null,
        sheetBusy: [],
        coverageBusy: [],
        sheetBuildBusy: [],
        sheetResults: {},
        completeBusy: false
      }),

    // ---- Cast / Locations stages ----
    proposeBusy: null,
    sheetBusy: [],
    coverageBusy: [],

    propose: async (kind) => {
      const { projectId, session } = get()
      if (!projectId || !session) return false
      set({ proposeBusy: kind, error: null })
      try {
        const { session: next } = await ipc.proposeOnboardingEntities({
          projectId,
          sessionId: session.id,
          kind
        })
        set({ session: next })
        return true
      } catch (err) {
        set({ error: (err as Error).message })
        return false
      } finally {
        set({ proposeBusy: null })
      }
    },

    addProposal: async (kind, name, description) =>
      get().command({ type: 'proposal.add', kind, name, description }),

    updateProposal: async (kind, key, patch) =>
      get().command({ type: 'proposal.update', kind, key, patch }),

    discardProposal: async (kind, key) => get().command({ type: 'proposal.discard', kind, key }),

    approveProposal: async (kind, key, color) => {
      const { projectId, session } = get()
      if (!projectId || !session) return false
      set((s) => ({ sheetBusy: [...s.sheetBusy, key], error: null }))
      try {
        const { session: approved } = await ipc.approveOnboardingProposal({
          projectId,
          sessionId: session.id,
          kind,
          key
        })
        set({ session: approved })
        if (kind === 'characters' && color) {
          const entityId = approved.state.characters.find((p) => p.key === key)?.entityId
          if (entityId) {
            await ipc.setEntityColor({ projectId, entityId, color }).catch(() => {
              // Color is decoration — never fail the approve over it.
            })
          }
        }
        const { session: queued } = await ipc.generateOnboardingSheet({
          projectId,
          sessionId: session.id,
          kind,
          key
        })
        set({ session: queued })
        return true
      } catch (err) {
        set({ error: (err as Error).message })
        await get().refresh()
        return false
      } finally {
        set((s) => ({ sheetBusy: s.sheetBusy.filter((k) => k !== key) }))
      }
    },

    generateSheet: async (kind, key, opts) => {
      const { projectId, session } = get()
      if (!projectId || !session) return false
      set((s) => ({ sheetBusy: [...s.sheetBusy, key], error: null }))
      try {
        const { session: next } = await ipc.generateOnboardingSheet({
          projectId,
          sessionId: session.id,
          kind,
          key,
          ...(opts?.critique ? { critique: opts.critique } : {}),
          ...(opts?.mode ? { mode: opts.mode } : {}),
          ...(opts?.sourceRevisionId ? { sourceRevisionId: opts.sourceRevisionId } : {})
        })
        set({ session: next })
        return true
      } catch (err) {
        set({ error: (err as Error).message })
        return false
      } finally {
        set((s) => ({ sheetBusy: s.sheetBusy.filter((k) => k !== key) }))
      }
    },

    reviewSheet: async (kind, key, verdict, critique, mode, revisionId) => {
      const { projectId, session } = get()
      if (!projectId || !session) return false
      set((s) => ({ sheetBusy: [...s.sheetBusy, key], error: null }))
      try {
        const { session: next } = await ipc.reviewOnboardingSheet({
          projectId,
          sessionId: session.id,
          kind,
          key,
          verdict,
          autoBuildSheet: kind === 'characters' ? get().autoCharacterSheet : false,
          ...(critique ? { critique } : {}),
          ...(mode ? { mode } : {}),
          ...(revisionId
            ? verdict === 'approve'
              ? { revisionId }
              : { sourceRevisionId: revisionId }
            : {})
        })
        set({ session: next })
        return true
      } catch (err) {
        set({ error: (err as Error).message })
        return false
      } finally {
        set((s) => ({ sheetBusy: s.sheetBusy.filter((k) => k !== key) }))
      }
    },

    addCoverage: async (key, labels) => {
      const { projectId, session } = get()
      if (!projectId || !session) return false
      set({ error: null })
      try {
        const { session: next } = await ipc.addOnboardingLocationCoverage({
          projectId,
          sessionId: session.id,
          key,
          labels
        })
        set({ session: next })
        return true
      } catch (err) {
        set({ error: (err as Error).message })
        return false
      }
    },

    generateCoverage: async (key, viewLabel) => {
      const { projectId, session } = get()
      if (!projectId || !session) return false
      const busyKey = `${key}:${viewLabel}`
      set((s) => ({ coverageBusy: [...s.coverageBusy, busyKey], error: null }))
      try {
        // Up to three generate+judge rounds — progress lands via onboardingEvent
        // refetches while this invoke is still in flight.
        const { session: next } = await ipc.generateOnboardingCoverage({
          projectId,
          sessionId: session.id,
          key,
          viewLabel
        })
        set({ session: next })
        return true
      } catch (err) {
        set({ error: (err as Error).message })
        await get().refresh()
        return false
      } finally {
        set((s) => ({ coverageBusy: s.coverageBusy.filter((k) => k !== busyKey) }))
      }
    },

    acceptCoverage: async (key, viewLabel, revisionId) => {
      const { projectId, session } = get()
      if (!projectId || !session) return false
      set({ error: null })
      try {
        const { session: next } = await ipc.reviewOnboardingCoverage({
          projectId,
          sessionId: session.id,
          key,
          viewLabel,
          verdict: 'approve',
          ...(revisionId ? { revisionId } : {})
        })
        set({ session: next })
        return true
      } catch (err) {
        set({ error: (err as Error).message })
        return false
      }
    },

    setAnchor: async (revisionId) => get().command({ type: 'anchor.set', revisionId }),

    // ---- Character sheets ----
    sheetBuildBusy: [],
    sheetResults: {},

    buildCharacterSheet: async (entityId, opts) => {
      const { projectId } = get()
      if (!projectId || get().sheetBuildBusy.includes(entityId)) return false
      set((s) => ({ sheetBuildBusy: [...s.sheetBuildBusy, entityId], error: null }))
      try {
        const proposal = get().session?.state.characters.find((item) => item.entityId === entityId)
        if (opts?.mode !== 'description' && proposal && !proposal.sheet.approvedRevisionId)
          throw new Error('Approve this character’s portrait before building a sheet')
        // Synchronous long call (~1-2 min): render, ingest, judge, identity-check.
        const result = await ipc.buildCharacterSheet({
          projectId,
          entityId,
          ...(opts?.mode !== 'description' && proposal?.sheet.approvedRevisionId
            ? { portraitRevisionId: proposal.sheet.approvedRevisionId }
            : {}),
          ...(opts?.mode ? { mode: opts.mode } : {}),
          ...(opts?.sheetType ? { sheetType: opts.sheetType } : {}),
          ...(opts?.stylePreset ? { stylePreset: opts.stylePreset } : {})
        })
        set((s) => ({ sheetResults: { ...s.sheetResults, [entityId]: result } }))
        invalidateProjectData(projectId)
        return true
      } catch (err) {
        set({ error: (err as Error).message })
        return false
      } finally {
        set((s) => ({ sheetBuildBusy: s.sheetBuildBusy.filter((id) => id !== entityId) }))
      }
    },

    // ---- Script stage ----
    updateStory: async (story) => get().command({ type: 'story.update', story }),

    completeBusy: false,

    complete: async (videoFamilyId) => {
      const { projectId, session } = get()
      if (!projectId || !session) return false
      set({ completeBusy: true, error: null })
      try {
        await ipc.completeOnboarding({
          projectId,
          sessionId: session.id,
          ...(videoFamilyId ? { videoFamilyId } : {})
        })
        // The session is now completed and a draft exists — StoryboardView's
        // routing flips to the generating → ReviewSheet flow on refetch.
        await get().refresh()
        return true
      } catch (err) {
        set({ error: (err as Error).message })
        await get().refresh()
        return false
      } finally {
        set({ completeBusy: false })
      }
    }
  }
})
