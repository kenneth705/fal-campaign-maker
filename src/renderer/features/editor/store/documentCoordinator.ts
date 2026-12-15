import type { StoreApi } from 'zustand/vanilla'
import type { ProjectCommand } from '@shared/domain/hierarchy'
import {
  parseEditorDocument,
  serializeEditorDocument,
  type EditorDocument
} from '@shared/editor/document'
import { validateDocument } from '@shared/editor/query'
import { ipc } from '../../../lib/ipc'
import { createEditorStore } from './createEditorStore'
import type { EditorStoreState, SemanticHistoryAction } from './types'

export interface DocumentKey {
  projectId: string
  documentId: string
}
export interface DocumentMutation<T> {
  document: EditorDocument
  commands?: ProjectCommand[]
  result: T
}

interface Entry {
  store: Promise<StoreApi<EditorStoreState>>
  tail: Promise<unknown>
}

/** One renderer owner per persisted document, including while its tab is closed.
 * Every background mutation derives from the same live document as the editor.
 * Failed saves retain that owner, its edits, and the conflict/error state.
 */
export class DocumentCoordinator {
  private readonly entries = new Map<string, Entry>()
  private barrier: Promise<void> = Promise.resolve()
  private exitActive = false

  private key(key: DocumentKey): string {
    return `${key.projectId}:${key.documentId}`
  }

  private entry(key: DocumentKey): Entry {
    const id = this.key(key)
    const existing = this.entries.get(id)
    if (existing) return existing
    const store = ipc.getEditorDocumentById(key).then((stored) => {
      const opened = createEditorStore({
        ...key,
        initialDoc: parseEditorDocument(stored.body),
        initialRevision: stored.revision
      })
      if (this.exitActive) opened.setState({ transactionBusy: true })
      return opened
    })
    const entry: Entry = { store, tail: Promise.resolve() }
    this.entries.set(id, entry)
    void store.catch(() => {
      if (this.entries.get(id) === entry) this.entries.delete(id)
    })
    return entry
  }

  open(key: DocumentKey): Promise<StoreApi<EditorStoreState>> {
    return this.entry(key).store
  }

  /** A project-side edit made in the Editor shares its chronological undo stack. */
  async semantic(key: DocumentKey, action: SemanticHistoryAction): Promise<void> {
    const store = await this.open(key)
    const run = (operation: () => Promise<void>): Promise<void> =>
      this.mutate(key, async (document) => {
        await operation()
        return { document, result: undefined }
      })
    await this.mutate(key, async (document) => {
      await action.redo()
      store
        .getState()
        .recordSemantic({ undo: () => run(action.undo), redo: () => run(action.redo) })
      return { document, result: undefined }
    })
  }

  private enqueue<T>(
    key: DocumentKey,
    work: (store: StoreApi<EditorStoreState>) => Promise<T>
  ): Promise<T> {
    const entry = this.entry(key)
    const barrier = this.barrier
    const task = Promise.all([entry.tail, barrier]).then(async () => work(await entry.store))
    entry.tail = task.catch(() => undefined)
    return task
  }

  async mutate<T>(
    key: DocumentKey,
    mutate: (document: EditorDocument) => DocumentMutation<T> | Promise<DocumentMutation<T>>
  ): Promise<T> {
    if (this.exitActive)
      throw new Error(
        'The project is closing or switching. Generated media is retained; use Place pending after reopening.'
      )
    return this.enqueue(key, async (store) => {
      store.getState().endGesture()
      store.setState({ transactionBusy: true })
      store.getState().setSession({ isPlaying: false })
      try {
        await store.getState().flushSave()
        const before = store.getState()
        const change = await mutate(before.doc)
        if (change.document === before.doc && !change.commands?.length) return change.result
        const issues = validateDocument(change.document)
        if (issues.length)
          throw new Error(
            `The timeline update is invalid: ${issues.slice(0, 3).join('; ')}. Nothing was changed.`
          )
        if (before.save.revision === null)
          throw new Error('The timeline has no persisted revision.')
        const input = {
          ...key,
          body: serializeEditorDocument(change.document),
          expectedRevision: before.save.revision
        }
        const saved = change.commands?.length
          ? await ipc.saveEditorDocumentWithProjectCommandBatch({
              ...input,
              commands: change.commands
            })
          : await ipc.saveEditorDocumentById(input)
        store.getState().adoptPersisted(change.document, saved.revision)
        // Keep binding ownership in step with the atomic write without a second
        // project read that could fail after a successful save.
        if (change.commands?.length) {
          const bindings = new Map(store.getState().bindings)
          for (const command of change.commands) {
            if (command.type !== 'assembly.bind' && command.type !== 'assembly.unbind') continue
            for (const [itemId, binding] of bindings) {
              if (binding.slotId === command.clipSlotId) bindings.delete(itemId)
            }
            if (command.type === 'assembly.bind') {
              for (const itemId of command.timelineItemIds)
                bindings.set(itemId, { slotId: command.clipSlotId, pinned: command.pinned })
            }
          }
          store.setState({ bindings })
        }
        return change.result
      } finally {
        if (!this.exitActive) store.setState({ transactionBusy: false })
      }
    })
  }

  async flushAll(): Promise<void> {
    // Wait for in-flight background mutations as well as autosave, and keep
    // edits locked until every document has finished flushing.
    const entries = [...this.entries.values()]
    const pending = entries.map((entry) => entry.tail)
    const priorBarrier = this.barrier
    let release!: () => void
    this.barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    const stores: StoreApi<EditorStoreState>[] = []
    try {
      await priorBarrier
      await Promise.all(pending)
      stores.push(...(await Promise.all(entries.map((entry) => entry.store))))
      for (const store of stores) {
        store.getState().endGesture()
        store.setState({ transactionBusy: true })
      }
      const saves = await Promise.allSettled(stores.map((store) => store.getState().flushSave()))
      const failure = saves.find((saved) => saved.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
    } finally {
      if (!this.exitActive) for (const store of stores) store.setState({ transactionBusy: false })
      release()
    }
  }

  /** Hold admission and UI mutations across the actual native close/open IPC,
   * not just its initial flush. New landings fail recoverably instead of waiting
   * on a window that may disappear; already admitted work drains before return.
   */
  async beginExit(): Promise<{ release: () => void }> {
    if (this.exitActive) throw new Error('Another project transition is already in progress.')
    this.exitActive = true
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      this.exitActive = false
      for (const entry of this.entries.values())
        void entry.store
          .then((store) => {
            if (!this.exitActive) store.setState({ transactionBusy: false })
          })
          .catch(() => undefined)
    }
    try {
      await this.flushAll()
      return { release }
    } catch (error) {
      release()
      throw error
    }
  }

  /** A successful explicit delete may forget even dirty state; normal exits may not. */
  async forget(key: DocumentKey, deleted = false): Promise<void> {
    const entry = this.entries.get(this.key(key))
    if (!entry) return
    await entry.tail
    const store = await entry.store
    if (!deleted) await store.getState().flushSave()
    store.getState().destroy()
    this.entries.delete(this.key(key))
  }

  async forgetProject(projectId: string, alreadySaved = false): Promise<void> {
    if (!alreadySaved) await this.flushAll()
    const keys = [...this.entries.keys()].filter((key) => key.startsWith(`${projectId}:`))
    for (const key of keys) {
      const entry = this.entries.get(key)!
      await entry.tail
      const store = await entry.store
      if (
        store.getState().save.dirty ||
        store.getState().save.conflict ||
        store.getState().save.saving
      )
        throw new Error('Unsaved edits cannot be forgotten during a project switch.')
      await this.forget({ projectId, documentId: key.slice(projectId.length + 1) }, true)
    }
  }
}

export const documentCoordinator = new DocumentCoordinator()
export const flushAllDocuments = (): Promise<void> => documentCoordinator.flushAll()
