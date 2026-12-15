import {
  parseEditorDocument,
  serializeEditorDocument,
  type EditorDocument
} from '@shared/editor/document'
import { IpcError } from '@shared/ipc/envelope'
import { ipc } from '../../../lib/ipc'
import type { EditorStoreState } from './types'

const AUTOSAVE_DELAY_MS = 800
const RETRY_DELAY_MS = 5_000

interface AutosaveHost {
  projectId: string
  documentId: string
  getState: () => EditorStoreState
  updateSave: (mutate: (save: EditorStoreState['save']) => EditorStoreState['save']) => void
  replaceFromReload: (doc: EditorDocument, revision: number | null) => void
}

export interface AutosaveController {
  arm: () => void
  flushSave: () => Promise<void>
  resolveConflict: (choice: 'reload' | 'keepMine') => Promise<void>
  destroy: () => void
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isConflict(error: unknown): boolean {
  return error instanceof IpcError && error.code === 'CONFLICT'
}

export function createAutosaveController(host: AutosaveHost): AutosaveController {
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let inFlight: Promise<void> | null = null
  let destroyed = false

  const cancelDebounce = (): void => {
    if (debounceTimer !== null) clearTimeout(debounceTimer)
    debounceTimer = null
  }

  const cancelRetry = (): void => {
    if (retryTimer !== null) clearTimeout(retryTimer)
    retryTimer = null
  }

  const updateSave = (
    patch:
      | Partial<EditorStoreState['save']>
      | ((save: EditorStoreState['save']) => EditorStoreState['save'])
  ): void => {
    if (destroyed) return
    host.updateSave((save) => (typeof patch === 'function' ? patch(save) : { ...save, ...patch }))
  }

  const arm = (): void => {
    if (destroyed || host.getState().save.conflict) return
    cancelDebounce()
    cancelRetry()
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      // The active save will re-arm from its completion point if the document changed.
      if (inFlight) return
      void saveNow(true)
    }, AUTOSAVE_DELAY_MS)
  }

  const performSave = async (allowRetry: boolean): Promise<void> => {
    const before = host.getState()
    if (!before.save.dirty || before.save.conflict || destroyed) return

    const savedDoc = before.doc
    if (before.save.revision === null) {
      throw new Error('Cannot save an editor timeline without a persisted revision')
    }
    updateSave({ saving: true, error: null })
    try {
      const result = await ipc.saveEditorDocumentById({
        projectId: host.projectId,
        documentId: host.documentId,
        body: serializeEditorDocument(savedDoc),
        expectedRevision: before.save.revision
      })
      const unchanged = host.getState().doc === savedDoc
      updateSave((save) => ({
        ...save,
        revision: result.revision,
        dirty: unchanged ? false : save.dirty,
        saving: false,
        conflict: false,
        error: null
      }))
      if (!unchanged) arm()
    } catch (error) {
      if (isConflict(error)) {
        cancelDebounce()
        cancelRetry()
        updateSave({ conflict: true, saving: false, error: null })
        return
      }

      updateSave({ saving: false, error: errorMessage(error) })
      if (allowRetry && !destroyed) {
        cancelRetry()
        retryTimer = setTimeout(() => {
          retryTimer = null
          void saveNow(false)
        }, RETRY_DELAY_MS)
      }
    }
  }

  async function saveNow(allowRetry: boolean): Promise<void> {
    if (inFlight) {
      await inFlight
      if (!destroyed && host.getState().save.dirty && !host.getState().save.conflict) {
        await saveNow(allowRetry)
      }
      return
    }

    const task = performSave(allowRetry)
    inFlight = task
    try {
      await task
    } finally {
      if (inFlight === task) inFlight = null
    }
  }

  const flushSave = async (): Promise<void> => {
    cancelDebounce()
    cancelRetry()
    if (host.getState().save.dirty && !host.getState().save.conflict) await saveNow(true)
    const { save } = host.getState()
    if (save.conflict)
      throw new Error(
        'Resolve the timeline save conflict before continuing. Your edits are still open.'
      )
    if (save.dirty)
      throw new Error(save.error ?? 'The timeline could not be saved. Your edits are still open.')
  }

  const reload = async (): Promise<void> => {
    cancelDebounce()
    cancelRetry()
    updateSave({ saving: true, error: null })
    try {
      const result = await ipc.getEditorDocumentById({
        projectId: host.projectId,
        documentId: host.documentId
      })
      const document = parseEditorDocument(result.body)
      if (!destroyed) host.replaceFromReload(document, result.revision)
    } catch (error) {
      updateSave({ saving: false, error: errorMessage(error) })
      throw error
    }
  }

  const keepMine = async (): Promise<void> => {
    cancelDebounce()
    cancelRetry()
    updateSave({ saving: true, error: null })
    try {
      const current = await ipc.getEditorDocumentById({
        projectId: host.projectId,
        documentId: host.documentId
      })
      const mine = host.getState().doc
      const result = await ipc.saveEditorDocumentById({
        projectId: host.projectId,
        documentId: host.documentId,
        body: serializeEditorDocument(mine),
        expectedRevision: current.revision
      })
      const unchanged = host.getState().doc === mine
      updateSave((save) => ({
        ...save,
        revision: result.revision,
        dirty: unchanged ? false : save.dirty,
        saving: false,
        conflict: false,
        error: null
      }))
      if (!unchanged) arm()
    } catch (error) {
      updateSave({
        saving: false,
        conflict: true,
        error: isConflict(error) ? null : errorMessage(error)
      })
      throw error
    }
  }

  return {
    arm,
    flushSave,
    resolveConflict: (choice) => (choice === 'reload' ? reload() : keepMine()),
    destroy: () => {
      destroyed = true
      cancelDebounce()
      cancelRetry()
    }
  }
}
