/**
 * Open-campaign store. Every action goes through IPC and replaces `state`
 * with the CampaignState main returns; main is the only source of truth.
 *
 * Selectors reading this store must be stable: select primitives or the
 * stored references themselves, and wrap any derived object/array in
 * `useShallow` or `useMemo` (derived values in selectors loop forever).
 */
/** An image the user attaches to a chat message (screenshot, capture of a tile…). */
export interface ChatImage {
  name: string
  mime: 'image/png' | 'image/jpeg' | 'image/webp'
  bytes: Uint8Array<ArrayBuffer>
  /** Object URL for the local preview chip. */
  previewUrl: string
  /** 'app' = automatic render of what the user is looking at. */
  source?: 'user' | 'app'
}

import { create } from 'zustand'
import type { CampaignBrief, CampaignStage, ConceptEditPatch } from '@shared/campaign/domain'
import type { CompositionOpInput } from '@shared/campaign/ops'
import type { DesignOpInput } from '@shared/campaign/design-ops'
import type { AssignableAssetRole, CampaignState } from '@shared/ipc/schema/campaign'
import { ipc } from '../../lib/ipc'
import { errorText, reportFailure } from './lib/errors'
import { STAGES } from './lib/stages'

export type SelectMode = 'replace' | 'toggle' | 'range'

export interface BuildRequest {
  presetIds: string[]
  custom: Array<{
    platform: string
    placement: string
    kind: 'static' | 'video'
    width: number
    height: number
  }>
  versions: string[]
}

interface CampaignStore {
  projectId: string | null
  state: CampaignState | null
  loading: boolean
  /** Deliverable ids establishing chat scope. */
  selection: string[]
  /** Tile the inspector shows (last clicked). */
  focusedId: string | null
  activeStage: CampaignStage
  /** Sizes ticked in the placement picker but not saved to the brief yet (null = follow the brief). */
  pickedPresetIds: string[] | null
  setPickedPresetIds: (ids: string[] | null) => void
  /** Local in-flight action label (spinner text), distinct from `state.busy`. */
  busy: string | null
  sending: boolean
  error: string | null
  lastRequest: string | null

  open: (projectId: string) => Promise<void>
  close: () => void
  refresh: () => Promise<void>
  setActiveStage: (stage: CampaignStage) => void
  select: (id: string, mode?: SelectMode, orderedIds?: readonly string[]) => void
  setSelection: (ids: string[]) => void
  clearSelection: () => void
  focus: (id: string | null) => void

  sendMessage: (text: string, selectionOverride?: string[], attachments?: ChatImage[]) => Promise<boolean>
  updateBrief: (brief: CampaignBrief) => Promise<boolean>
  proposeConcepts: (count?: number) => Promise<boolean>
  selectConcept: (conceptId: string) => Promise<boolean>
  editConcept: (conceptId: string, patch: ConceptEditPatch) => Promise<boolean>
  produceMasters: (conceptId: string, again?: boolean) => Promise<boolean>
  approve: (
    subject: 'concept' | 'master-still' | 'master-motion' | 'deliverable',
    subjectId: string,
    revision: number
  ) => Promise<boolean>
  buildDeliverables: (request: BuildRequest) => Promise<boolean>
  refreshStale: (deliverableIds: string[]) => Promise<boolean>
  applyEdit: (
    deliverableIds: string[],
    request: string,
    ops: CompositionOpInput[]
  ) => Promise<boolean>
  /**
   * WYSIWYG editor commit on one design document. Resolves to the change-set
   * id (for the editor's own undo stack) or null when it failed (toasted).
   * No global busy label: editor commits are frequent and fast.
   */
  applyDesignOps: (
    documentId: string,
    expectedRevision: number,
    request: string,
    ops: DesignOpInput[]
  ) => Promise<string | null>
  undo: (changeSetId?: string) => Promise<boolean>
  importAssets: (
    role:
      | 'logo'
      | 'product'
      | 'background'
      | 'footage'
      | 'character'
      | 'ornament'
      | 'audio'
      | 'reference'
      | 'font'
      | 'guide'
      | 'brief',
    scope: 'brand' | 'product' | 'campaign'
  ) => Promise<boolean>
  importPaths: (paths?: string[]) => Promise<boolean>
  removeAssets: (items: Array<{ kind: 'asset' | 'source'; id: string }>) => Promise<boolean>
  setAssetRole: (assetId: string, role: AssignableAssetRole) => Promise<boolean>
  cancelJob: (jobId: string) => Promise<boolean>
  retryJob: (jobId: string) => Promise<boolean>
}

// Ordering guard: a response only lands if no newer request has landed first.
let requestSeq = 0
let appliedSeq = 0
let unsubscribe: (() => void) | null = null
let refetchTimer: ReturnType<typeof setTimeout> | null = null
const REFETCH_DEBOUNCE_MS = 150

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

export const useCampaignStore = create<CampaignStore>((set, get) => {
  /** Apply a fresh CampaignState, keeping selection/stage coherent with it. */
  const apply = (projectId: string, seq: number, next: CampaignState): void => {
    if (get().projectId !== projectId || seq < appliedSeq) return
    appliedSeq = seq
    const prev = get().state
    const ids = new Set(next.deliverables.map((d) => d.id))
    const selection = get().selection.filter((id) => ids.has(id))
    const focusedId = get().focusedId
    const patch: Partial<CampaignStore> = { state: next, error: null, loading: false }
    if (!sameIds(selection, get().selection)) patch.selection = selection
    if (focusedId && !ids.has(focusedId)) patch.focusedId = null
    // Follow the campaign when main advances its stage; otherwise keep the tab the user chose.
    if (!prev || prev.campaign.stage !== next.campaign.stage)
      patch.activeStage = next.campaign.stage
    set(patch)
  }

  /** Run one IPC action that returns CampaignState. Failures toast and return false. */
  const act = async (
    label: string,
    failTitle: string,
    call: (projectId: string) => Promise<CampaignState>
  ): Promise<boolean> => {
    const projectId = get().projectId
    if (!projectId) return false
    const seq = ++requestSeq
    set({ busy: label })
    try {
      apply(projectId, seq, await call(projectId))
      return true
    } catch (error) {
      if (get().projectId === projectId) reportFailure(failTitle, error)
      return false
    } finally {
      if (get().projectId === projectId && get().busy === label) set({ busy: null })
    }
  }

  const scheduleRefetch = (): void => {
    if (refetchTimer) clearTimeout(refetchTimer)
    refetchTimer = setTimeout(() => {
      refetchTimer = null
      void get().refresh()
    }, REFETCH_DEBOUNCE_MS)
  }

  return {
    projectId: null,
    state: null,
    loading: false,
    selection: [],
    focusedId: null,
    activeStage: 'brief',
    pickedPresetIds: null,
    busy: null,
    sending: false,
    error: null,
    lastRequest: null,

    open: async (projectId) => {
      if (get().projectId === projectId && get().state) return
      get().close()
      set({ projectId, loading: true, error: null })
      if (typeof window !== 'undefined' && typeof window.falmm?.onCampaignChanged === 'function') {
        unsubscribe = window.falmm.onCampaignChanged((event) => {
          if (event.projectId === get().projectId) scheduleRefetch()
        })
      }
      const seq = ++requestSeq
      try {
        apply(projectId, seq, await ipc.campaignOpen({ projectId }))
      } catch (error) {
        if (get().projectId === projectId) set({ loading: false, error: errorText(error) })
      }
    },

    close: () => {
      unsubscribe?.()
      unsubscribe = null
      if (refetchTimer) clearTimeout(refetchTimer)
      refetchTimer = null
      set({
        projectId: null,
        state: null,
        loading: false,
        selection: [],
        focusedId: null,
        activeStage: 'brief',
    pickedPresetIds: null,
        busy: null,
        sending: false,
        error: null,
        lastRequest: null
      })
    },

    refresh: async () => {
      const projectId = get().projectId
      if (!projectId) return
      const seq = ++requestSeq
      try {
        apply(projectId, seq, await ipc.campaignState({ projectId }))
      } catch (error) {
        // Background refresh: keep the last good state; surface only if we have none.
        if (get().projectId === projectId && !get().state)
          set({ error: errorText(error), loading: false })
      }
    },

    setPickedPresetIds: (ids) => set({ pickedPresetIds: ids }),

    setActiveStage: (stage) => {
      if (STAGES.includes(stage)) set({ activeStage: stage })
    },

    select: (id, mode = 'replace', orderedIds) => {
      const current = get().selection
      if (mode === 'toggle') {
        const next = current.includes(id) ? current.filter((x) => x !== id) : [...current, id]
        set({ selection: next, focusedId: id })
        return
      }
      if (mode === 'range' && orderedIds && current.length > 0) {
        const anchor = current[current.length - 1]!
        const a = orderedIds.indexOf(anchor)
        const b = orderedIds.indexOf(id)
        if (a >= 0 && b >= 0) {
          const [lo, hi] = a < b ? [a, b] : [b, a]
          const range = orderedIds.slice(lo, hi + 1)
          const merged = [...current.filter((x) => !range.includes(x)), ...range]
          set({ selection: merged, focusedId: id })
          return
        }
      }
      if (current.length === 1 && current[0] === id) {
        set({ focusedId: id })
        return
      }
      set({ selection: [id], focusedId: id })
    },

    setSelection: (ids) => set({ selection: [...new Set(ids)] }),
    clearSelection: () => {
      if (get().selection.length) set({ selection: [] })
    },
    focus: (id) => set({ focusedId: id }),

    sendMessage: async (text, selectionOverride, attachments = []) => {
      const projectId = get().projectId
      const trimmed = text.trim()
      if (!projectId || !trimmed) return false
      const selection = selectionOverride ?? get().selection
      const seq = ++requestSeq
      set({ sending: true, lastRequest: trimmed })
      try {
        apply(
          projectId,
          seq,
          await ipc.campaignSendMessage({
            projectId,
            text: trimmed,
            selection,
            attachments: attachments.map(({ name, mime, bytes, source }) => ({ name, mime, bytes, source: source ?? 'user' }))
          })
        )
        return true
      } catch (error) {
        if (get().projectId === projectId) reportFailure('Your message could not be sent', error)
        return false
      } finally {
        if (get().projectId === projectId) set({ sending: false })
      }
    },

    updateBrief: (brief) =>
      act('Saving the brief…', 'The brief was not saved', (projectId) => {
        const expectedRevision = get().state?.campaign.briefRevision ?? 0
        return ipc.campaignUpdateBrief({ projectId, brief, expectedRevision })
      }),
    proposeConcepts: (count = 3) =>
      act('Proposing concepts…', 'Concepts could not be proposed', (projectId) =>
        ipc.campaignProposeConcepts({ projectId, count })
      ),
    editConcept: (conceptId, patch) =>
      act('Saving your edit…', 'Your edit was not saved', (projectId) =>
        ipc.campaignEditConcept({ projectId, conceptId, patch })
      ),
    selectConcept: (conceptId) =>
      act('Selecting concept…', 'That concept could not be selected', (projectId) =>
        ipc.campaignSelectConcept({ projectId, conceptId })
      ),
    produceMasters: (conceptId, again = false) =>
      act(again ? 'Remaking the masters…' : 'Starting the master…', 'The master could not be started', (projectId) =>
        ipc.campaignProduceMasters({ projectId, conceptId, again })
      ),
    approve: (subject, subjectId, revision) =>
      act(`Approving r${revision}…`, 'The approval was not recorded', (projectId) =>
        ipc.campaignApprove({ projectId, subject, subjectId, revision, note: '' })
      ),
    buildDeliverables: (request) =>
      act('Building deliverables…', 'Deliverables could not be built', (projectId) =>
        ipc.campaignBuildDeliverables({ projectId, ...request })
      ),
    refreshStale: (deliverableIds) =>
      act(
        'Refreshing out-of-date items…',
        'Out-of-date items could not be refreshed',
        (projectId) => ipc.campaignRefreshStale({ projectId, deliverableIds })
      ),
    applyEdit: (deliverableIds, request, ops) =>
      act('Applying your change…', 'The change was not applied', (projectId) =>
        ipc.campaignApplyEdit({
          projectId,
          changeSetId: crypto.randomUUID(),
          request,
          scope: { kind: 'selection', deliverableIds },
          ops
        })
      ),
    applyDesignOps: async (documentId, expectedRevision, request, ops) => {
      const projectId = get().projectId
      if (!projectId) return null
      const changeSetId = crypto.randomUUID()
      const seq = ++requestSeq
      try {
        apply(
          projectId,
          seq,
          await ipc.campaignApplyDesignOps({ projectId, changeSetId, documentId, expectedRevision, request, ops })
        )
        return changeSetId
      } catch (error) {
        if (get().projectId === projectId) reportFailure('That edit was not saved', error)
        return null
      }
    },
    undo: (changeSetId) =>
      act('Undoing…', 'Undo did not work', (projectId) =>
        ipc.campaignUndo(changeSetId ? { projectId, changeSetId } : { projectId })
      ),
    importAssets: (role, scope) =>
      act('Importing…', 'Import did not finish', (projectId) =>
        ipc.campaignImportAssets({ projectId, role, scope })
      ),
    importPaths: (paths) =>
      act('Importing…', 'Import did not finish', (projectId) =>
        ipc.campaignImportPaths({ projectId, paths })
      ),
    removeAssets: (items) =>
      act('Removing assets…', 'Assets could not be removed', (projectId) =>
        ipc.campaignRemoveAssets({ projectId, items })
      ),
    setAssetRole: (assetId, role) =>
      act('Updating asset…', 'The asset role could not be changed', (projectId) =>
        ipc.campaignSetAssetRole({ projectId, assetId, role })
      ),
    cancelJob: (jobId) =>
      act('Stopping…', 'That job could not be stopped', (projectId) =>
        ipc.campaignCancelJob({ projectId, jobId })
      ),
    retryJob: (jobId) =>
      act('Retrying…', 'That job could not be retried', (projectId) =>
        ipc.campaignRetryJob({ projectId, jobId })
      )
  }
})
