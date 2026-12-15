import { create } from 'zustand'
import {
  MAX_CLIP_QC_REGENS,
  type ClipQcEvent,
  type ClipQcPreferences,
  type ClipQcResult,
  type ClipQcStatus
} from '@shared/domain/clip-qc'
import { ipc } from '../../lib/ipc'
import { toast } from '../../ui/kit'
import { useProjectStore } from '../project/projectStore'
import { useStoryboardStore } from './storyboardStore'
import { useCoverageStore } from './coverageStore'

export const EMPTY_CLIP_QC_RESULTS: ClipQcResult[] = []
export const EMPTY_CLIP_QC_EVENTS: Record<string, ClipQcEvent> = {}

/** A retry changes take/revision IDs, but remains the same target's lineage. */
export function clipQcLineageKey(row: Pick<ClipQcResult, 'lineageId' | 'targetKind'>): string {
  return JSON.stringify([row.lineageId, row.targetKind])
}

export function latestClipQcResults(results: readonly ClipQcResult[]): ClipQcResult[] {
  const latest = new Map<string, ClipQcResult>()
  for (const row of results) {
    const key = clipQcLineageKey(row)
    const prior = latest.get(key)
    if (
      !prior ||
      row.attempt > prior.attempt ||
      (row.attempt === prior.attempt && row.updatedAt > prior.updatedAt)
    )
      latest.set(key, row)
  }
  return latest.size ? [...latest.values()] : EMPTY_CLIP_QC_RESULTS
}

// Memoize by the authoritative array identity, including populated selectors.
// Filtering directly inside a Zustand 5 selector creates an unstable snapshot.
const indexes = new WeakMap<readonly ClipQcResult[], Map<string, ClipQcResult[]>>()
function selectRows(
  results: readonly ClipQcResult[],
  field: 'clipSlotId' | 'takeId' | 'storyboardClipId' | 'setupId',
  id: string | null | undefined
): ClipQcResult[] {
  if (!id) return EMPTY_CLIP_QC_RESULTS
  let index = indexes.get(results)
  if (!index) {
    index = new Map()
    for (const row of latestClipQcResults(results)) {
      for (const field of ['clipSlotId', 'takeId', 'storyboardClipId', 'setupId'] as const) {
        if (!row[field]) continue
        const key = `${field}:${row[field]}`
        const group = index.get(key) ?? []
        group.push(row)
        index.set(key, group)
      }
    }
    indexes.set(results, index)
  }
  return index.get(`${field}:${id}`) ?? EMPTY_CLIP_QC_RESULTS
}
export const clipQcForSlot = (results: readonly ClipQcResult[], id: string | null | undefined) =>
  selectRows(results, 'clipSlotId', id)
export const clipQcForTake = (results: readonly ClipQcResult[], id: string | null | undefined) =>
  selectRows(results, 'takeId', id)
export const clipQcForStoryboardClip = (
  results: readonly ClipQcResult[],
  id: string | null | undefined
) => selectRows(results, 'storyboardClipId', id)

export const clipQcForSetup = (results: readonly ClipQcResult[], id: string | null | undefined) =>
  selectRows(results, 'setupId', id)

export function isClipQcAttention(status: ClipQcStatus): boolean {
  return ['failed', 'exhausted', 'regen-blocked', 'judge-error', 'needs-approval'].includes(status)
}

/** Shared presentation for take chips, board badges and terminal notices. */
export function clipQcPresentation(
  row: ClipQcResult,
  event?: ClipQcEvent,
  preferences?: ClipQcPreferences
) {
  const currentEvent = event?.attempt === row.attempt ? event : undefined
  const judgement =
    currentEvent?.judgement?.id === row.judgementId ? currentEvent.judgement : undefined
  const maxAttempts =
    currentEvent?.maxAttempts ??
    1 + Math.min(preferences?.maxRegens ?? MAX_CLIP_QC_REGENS, MAX_CLIP_QC_REGENS)
  const labels: Record<ClipQcStatus, string> = {
    judging: 'QC…',
    regenerating: `QC ${row.attempt + 1}/${maxAttempts}`,
    passed: judgement?.score != null ? `QC ${judgement.score}` : 'QC ✓',
    failed: 'QC failed',
    exhausted: 'QC exhausted',
    'regen-blocked': 'QC blocked',
    'judge-error': 'QC error',
    'needs-approval': 'review'
  }
  const tone =
    row.status === 'passed'
      ? 'text-emerald-400'
      : row.status === 'regenerating' || row.status === 'needs-approval'
        ? 'text-amber-400'
        : isClipQcAttention(row.status)
          ? 'text-red-400'
          : 'text-neutral-300'
  const detail =
    [judgement?.critique ?? row.critique, ...(judgement?.issues ?? [])]
      .filter(Boolean)
      .join('\n') || row.errorMessage
  return {
    label: labels[row.status],
    title: `${currentEvent?.rewritten ? 'Prompt rewritten — ' : ''}${detail || row.status}`,
    tone,
    pulse: row.status === 'judging',
    spinning: row.status === 'regenerating'
  }
}

interface ClipQcState {
  projectId: string | null
  resultsByProject: Record<string, ClipQcResult[]>
  prefsByProject: Record<string, ClipQcPreferences>
  eventsByProject: Record<string, Record<string, ClipQcEvent>>
  error: string | null
  init: (projectId: string) => void
  fetchResults: () => Promise<void>
  fetchPreferences: () => Promise<void>
  setPreferences: (preferences: Partial<ClipQcPreferences>) => Promise<void>
  subscribe: () => () => void
}

export const useClipQcStore = create<ClipQcState>((set, get) => {
  let epoch = 0
  let resultsRequest = 0
  let prefsRequest = 0
  let listeners = 0
  let unsubscribe: (() => void) | undefined
  const notified = new Set<string>()
  const pendingNotices = new Map<string, ClipQcEvent>()
  const current = (projectId: string, started: number) =>
    get().projectId === projectId && epoch === started

  const notifyFailure = (event: ClipQcEvent) => {
    if (!['exhausted', 'regen-blocked', 'judge-error', 'needs-approval'].includes(event.phase))
      return
    const row = latestClipQcResults(
      get().resultsByProject[event.projectId] ?? EMPTY_CLIP_QC_RESULTS
    ).find((row) => clipQcLineageKey(row) === clipQcLineageKey(event))
    if (!row || row.attempt !== event.attempt || row.status !== event.phase) return
    const key = JSON.stringify([
      event.projectId,
      clipQcLineageKey(event),
      event.attempt,
      event.phase
    ])
    if (notified.has(key)) return
    notified.add(key)
    const board = useStoryboardStore.getState()
    const clips =
      board.projectId === event.projectId
        ? board.draft?.acts.flatMap((act) => act.scenes.flatMap((scene) => scene.clips))
        : undefined
    const coverage = useCoverageStore.getState()
    const card =
      coverage.projectId === event.projectId
        ? Object.values(coverage.cards).find((card) =>
            card?.setups.some((setup) => setup.id === event.setupId)
          )
        : undefined
    const coveredClipId = card?.ledger.find((row) => row.setupId === event.setupId)?.clipId
    const clip = clips?.find(
      (clip) =>
        clip.id === event.storyboardClipId ||
        (event.clipSlotId && clip.appliedSlotId === event.clipSlotId) ||
        clip.id === coveredClipId
    )
    const snapshot = useProjectStore.getState().snapshot
    const slot =
      snapshot?.project.id === event.projectId
        ? snapshot.clipSlots.find((slot) => slot.id === event.clipSlotId)
        : undefined
    const name =
      clip?.title ||
      slot?.name ||
      (event.setupId
        ? `Setup ${event.setupId}`
        : `Clip ${event.storyboardClipId ?? event.clipSlotId ?? event.takeId ?? event.lineageId}`)
    toast({
      title: `${name}: ${event.phase === 'needs-approval' ? 'QC needs review' : `QC ${event.phase.replaceAll('-', ' ')}`}`,
      detail: clipQcPresentation(row, event).title,
      tone: event.phase === 'needs-approval' ? 'warning' : 'error'
    })
  }

  return {
    projectId: null,
    resultsByProject: {},
    prefsByProject: {},
    eventsByProject: {},
    error: null,
    init: (projectId) => {
      if (get().projectId === projectId) return
      epoch++
      notified.clear()
      pendingNotices.clear()
      set({ projectId, error: null })
    },
    fetchResults: async () => {
      const { projectId } = get()
      if (!projectId) return
      const started = epoch
      const request = ++resultsRequest
      try {
        const { results } = await ipc.listClipQcResults({ projectId })
        if (!current(projectId, started) || request !== resultsRequest) return
        set((state) => ({
          resultsByProject: { ...state.resultsByProject, [projectId]: results },
          error: null
        }))
        // A newer concurrent read may supersede the read for a different event.
        // Reconcile all pending terminal events against this accepted snapshot.
        for (const event of pendingNotices.values()) notifyFailure(event)
        pendingNotices.clear()
      } catch (error) {
        if (current(projectId, started) && request === resultsRequest)
          set({ error: (error as Error).message })
      }
    },
    fetchPreferences: async () => {
      const { projectId } = get()
      if (!projectId) return
      const started = epoch
      const request = ++prefsRequest
      const { preferences } = await ipc.getClipQcPreferences({ projectId })
      if (!current(projectId, started) || request !== prefsRequest) return
      set((state) => ({ prefsByProject: { ...state.prefsByProject, [projectId]: preferences } }))
    },
    setPreferences: async (patch) => {
      const { projectId } = get()
      if (!projectId) return
      const started = epoch
      const request = ++prefsRequest
      const { preferences } = await ipc.setClipQcPreferences({ projectId, preferences: patch })
      if (!current(projectId, started) || request !== prefsRequest) return
      set((state) => ({ prefsByProject: { ...state.prefsByProject, [projectId]: preferences } }))
    },
    subscribe: () => {
      listeners++
      if (!unsubscribe)
        unsubscribe = window.falmm.onClipQcEvent((event) => {
          if (event.projectId !== get().projectId) return
          pendingNotices.set(clipQcLineageKey(event), event)
          set((state) => {
            const events = state.eventsByProject[event.projectId] ?? EMPTY_CLIP_QC_EVENTS
            const key = clipQcLineageKey(event)
            const previous = events[key]
            if (previous && previous.attempt > event.attempt) return state
            // The service's final event may omit the judgement emitted just before it.
            const judgement =
              event.judgement ??
              (previous?.attempt === event.attempt ? previous.judgement : undefined)
            return {
              eventsByProject: {
                ...state.eventsByProject,
                [event.projectId]: { ...events, [key]: { ...event, judgement } }
              }
            }
          })
          void get().fetchResults()
        })
      let active = true
      return () => {
        if (!active) return
        active = false
        if (--listeners === 0) {
          unsubscribe?.()
          unsubscribe = undefined
          epoch++
          set({ projectId: null })
        }
      }
    }
  }
})
