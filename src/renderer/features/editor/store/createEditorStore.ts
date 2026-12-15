import { applyOp, type TimelineOp } from '@shared/editor/ops'
import { validateDocument } from '@shared/editor/query'
import type { EditorDocument } from '@shared/editor/document'
import { createStore, type StoreApi } from 'zustand/vanilla'
import { ipc } from '../../../lib/ipc'
import { createAutosaveController, type AutosaveController } from './autosave'
import type { EditorHistoryEntry, EditorSessionState, EditorStoreState, MediaInfo } from './types'

const MAX_HISTORY = 100

export interface CreateEditorStoreDeps {
  projectId: string
  documentId: string
  initialDoc: EditorDocument
  initialRevision: number | null
}

function appendPast(
  past: EditorHistoryEntry[],
  document: EditorHistoryEntry
): EditorHistoryEntry[] {
  return [...past.slice(-(MAX_HISTORY - 1)), document]
}

function validateInDev(document: EditorDocument): void {
  if (!(import.meta as ImportMeta & { env: { DEV: boolean } }).env.DEV) return
  for (const issue of validateDocument(document)) console.error(issue)
}

function initialSession(): EditorSessionState {
  return {
    selection: new Set(),
    tool: 'select',
    currentTime: 0,
    isPlaying: false,
    zoom: { pxPerSecond: 100, scrollLeft: 0 },
    snapEnabled: true,
    inPoint: null,
    outPoint: null,
    trimDialogClipId: null,
    selectedGap: null
  }
}

export function createEditorStore(deps: CreateEditorStoreDeps): StoreApi<EditorStoreState> {
  const autosaveRef: { current: AutosaveController | null } = { current: null }
  const getAutosave = (): AutosaveController => {
    if (!autosaveRef.current) throw new Error('Editor autosave is not initialized')
    return autosaveRef.current
  }

  const store = createStore<EditorStoreState>()((set, get) => {
    const applyDocumentChange = (
      document: EditorDocument,
      patch: Partial<Pick<EditorStoreState, 'history' | 'gestureBase'>> = {}
    ): void => {
      set((state) => ({
        ...patch,
        doc: document,
        save: { ...state.save, dirty: true }
      }))
      validateInDev(document)
      if (!get().save.conflict) getAutosave().arm()
    }

    const sourceDurations = (): Map<string, number> => {
      const durations = new Map<string, number>()
      for (const media of get().mediaIndex.values()) {
        if (media.durationSeconds !== undefined) {
          durations.set(media.revisionId, media.durationSeconds)
        }
      }
      return durations
    }

    const applyTimelineOp = (document: EditorDocument, op: TimelineOp): EditorDocument =>
      applyOp(document, op, { sourceDurations: sourceDurations() })

    return {
      documentId: deps.documentId,
      doc: deps.initialDoc,
      history: { past: [], future: [] },
      gestureBase: null,
      transactionBusy: false,
      save: {
        revision: deps.initialRevision,
        dirty: false,
        saving: false,
        conflict: false,
        error: null
      },
      session: initialSession(),
      mediaIndex: new Map(),
      bindings: new Map(),

      commit: (op) => {
        if (get().transactionBusy) return
        const state = get()
        const document = applyTimelineOp(state.doc, op)
        applyDocumentChange(document, {
          history: { past: appendPast(state.history.past, state.doc), future: [] }
        })
      },

      transient: (op) => {
        if (get().transactionBusy) return
        // Each transient op describes the WHOLE gesture relative to the gesture
        // base — not a delta on the current doc. This is what makes drag
        // gestures safe: overwrite carving from an intermediate drag position
        // is discarded the moment the next pointermove re-derives from base.
        const state = get()
        const base = state.gestureBase ?? state.doc
        const document = applyTimelineOp(base, op)
        set({ gestureBase: base })
        if (document !== state.doc) applyDocumentChange(document)
      },

      transientMany: (ops) => {
        if (get().transactionBusy) return
        // Same base-derivation contract as transient, generalized: the batch
        // describes the WHOLE gesture and applies sequentially so ordered
        // pairs (roll's shrink-then-extend trims) never see a stale neighbor.
        const state = get()
        const base = state.gestureBase ?? state.doc
        let document = base
        for (const op of ops) document = applyTimelineOp(document, op)
        set({ gestureBase: base })
        if (document !== state.doc) applyDocumentChange(document)
      },

      endGesture: () => {
        if (get().transactionBusy) return
        const state = get()
        if (state.gestureBase === null) return
        if (state.doc === state.gestureBase) {
          set({ gestureBase: null })
          return
        }
        set({
          history: {
            past: appendPast(state.history.past, state.gestureBase),
            future: []
          },
          gestureBase: null
        })
      },

      applyExternal: (mutate) => {
        if (get().transactionBusy)
          throw new Error('The timeline is being updated — try again shortly.')
        const state = get()
        const document = mutate(state.doc)
        applyDocumentChange(document, {
          history: { past: appendPast(state.history.past, state.doc), future: [] }
        })
      },

      undo: () => {
        if (get().transactionBusy) return
        const state = get()
        const document = state.history.past.at(-1)
        if (!document) return
        if (document.historyAction)
          return document.historyAction.undo().then(() => {
            set({
              history: {
                past: state.history.past.slice(0, -1),
                future: [...state.history.future, document]
              }
            })
          })
        applyDocumentChange(document, {
          history: {
            past: state.history.past.slice(0, -1),
            future: [...state.history.future, state.doc]
          },
          gestureBase: null
        })
      },

      redo: () => {
        if (get().transactionBusy) return
        const state = get()
        const document = state.history.future.at(-1)
        if (!document) return
        if (document.historyAction)
          return document.historyAction.redo().then(() => {
            set({
              history: {
                past: appendPast(state.history.past, document),
                future: state.history.future.slice(0, -1)
              }
            })
          })
        applyDocumentChange(document, {
          history: {
            past: appendPast(state.history.past, state.doc),
            future: state.history.future.slice(0, -1)
          },
          gestureBase: null
        })
      },

      setSession: (patch) => set((state) => ({ session: { ...state.session, ...patch } })),

      select: (clipIds, mode = 'replace') => {
        const selected = new Set(get().session.selection)
        if (mode === 'replace') selected.clear()
        for (const clipId of clipIds) {
          if (mode === 'toggle' && selected.has(clipId)) selected.delete(clipId)
          else selected.add(clipId)
        }
        set((state) => ({ session: { ...state.session, selection: selected } }))
      },

      refreshMediaIndex: async () => {
        const { assets } = await ipc.listAssets({ projectId: deps.projectId })
        const mediaIndex = new Map<string, MediaInfo>()
        for (const { asset, revisions } of assets) {
          for (const revision of revisions) {
            mediaIndex.set(revision.id, {
              revisionId: revision.id,
              assetId: asset.id,
              assetName: asset.displayName,
              kind: asset.kind,
              durationSeconds: revision.durationSeconds,
              fps: revision.fps,
              hasAudio: revision.hasAudio,
              width: revision.width,
              height: revision.height
            })
          }
        }
        set({ mediaIndex })
      },

      refreshBindings: async () => {
        const { snapshot } = await ipc.getProjectSnapshot({ projectId: deps.projectId })
        const bindings = new Map<string, { slotId: string; pinned: boolean }>()
        for (const binding of snapshot.assemblyBindings) {
          if (binding.editorDocumentId !== deps.documentId) continue
          for (const timelineItemId of binding.timelineItemIds) {
            bindings.set(timelineItemId, {
              slotId: binding.clipSlotId,
              pinned: binding.pinned
            })
          }
        }
        set({ bindings })
      },

      adoptPersisted: (document, revision) => {
        // Snapshot history predating an external landing would undo that landing
        // along with a user's edit. External writes are explicit history boundaries.
        set((state) => ({
          doc: document,
          history: { past: [], future: [] },
          gestureBase: null,
          save: {
            ...state.save,
            revision,
            dirty: false,
            saving: false,
            conflict: false,
            error: null
          }
        }))
        validateInDev(document)
      },
      recordSemantic: (action) =>
        set((state) => ({
          history: {
            past: appendPast(state.history.past, { ...state.doc, historyAction: action }),
            future: []
          }
        })),
      flushSave: () => {
        get().endGesture()
        return getAutosave().flushSave()
      },
      resolveConflict: (choice) => {
        if (get().transactionBusy)
          return Promise.reject(new Error('The timeline is being updated.'))
        return getAutosave().resolveConflict(choice)
      },
      destroy: () => getAutosave().destroy()
    }
  })

  autosaveRef.current = createAutosaveController({
    projectId: deps.projectId,
    documentId: deps.documentId,
    getState: store.getState,
    updateSave: (mutate) => {
      store.setState((state) => ({ save: mutate(state.save) }))
    },
    replaceFromReload: (document, revision) => {
      store.setState((state) => ({
        doc: document,
        history: { past: [], future: [] },
        gestureBase: null,
        save: {
          ...state.save,
          revision,
          dirty: false,
          saving: false,
          conflict: false,
          error: null
        }
      }))
      validateInDev(document)
    }
  })

  return store
}
