import { beforeEach, describe, expect, it, vi } from 'vitest'
import { doc, PROJECT_ID } from '@shared/editor/test-fixtures'
import {
  parseEditorDocument,
  serializeEditorDocument,
  type EditorDocument
} from '@shared/editor/document'
import { IpcError } from '@shared/ipc/envelope'

const ipc = vi.hoisted(() => ({
  getEditorDocumentById: vi.fn(),
  saveEditorDocumentById: vi.fn(),
  saveEditorDocumentWithProjectCommandBatch: vi.fn(),
  listAssets: vi.fn(),
  getProjectSnapshot: vi.fn()
}))
vi.mock('../../../lib/ipc', () => ({ ipc }))
import { DocumentCoordinator } from './documentCoordinator'

const key = { projectId: PROJECT_ID, documentId: '00000000-0000-4000-8000-000000000099' }
const marker = (name: string) => ({
  type: 'addMarker' as const,
  marker: { id: name, name, kind: 'user' as const, time: 1 }
})
const addMarker = (document: EditorDocument, name: string): EditorDocument => ({
  ...document,
  timeline: { ...document.timeline, markers: [...document.timeline.markers, marker(name).marker] }
})
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('document coordinator', () => {
  let coordinator: DocumentCoordinator
  beforeEach(() => {
    vi.clearAllMocks()
    coordinator = new DocumentCoordinator()
    ipc.getEditorDocumentById.mockResolvedValue({
      body: serializeEditorDocument(doc()),
      revision: 1
    })
    let revision = 1
    ipc.saveEditorDocumentById.mockImplementation(async () => ({ revision: ++revision }))
    ipc.saveEditorDocumentWithProjectCommandBatch.mockImplementation(async () => ({
      revision: ++revision
    }))
  })

  it('flushes an active gesture, adopts background work into the same store, and saves the next edit at the new revision', async () => {
    const store = await coordinator.open(key)
    store.getState().transient(marker('local drag'))
    await coordinator.mutate(key, (document) => ({
      document: addMarker(document, 'voiceover'),
      result: null
    }))
    expect(await coordinator.open(key)).toBe(store)
    expect(ipc.getEditorDocumentById).toHaveBeenCalledOnce()
    expect(store.getState().gestureBase).toBeNull()
    expect(store.getState().doc.timeline.markers.map((m) => m.name)).toEqual([
      'local drag',
      'voiceover'
    ])
    expect(ipc.saveEditorDocumentById.mock.calls.map(([input]) => input.expectedRevision)).toEqual([
      1, 2
    ])
    expect(store.getState().history).toEqual({ past: [], future: [] })
    store.getState().commit(marker('next edit'))
    await coordinator.flushAll()
    expect(ipc.saveEditorDocumentById).toHaveBeenLastCalledWith(
      expect.objectContaining({ expectedRevision: 3 })
    )
    await coordinator.forget(key)
  })

  it('serializes two concurrent landings and blocks user edits during the transaction', async () => {
    const store = await coordinator.open(key)
    const started = deferred<void>()
    const release = deferred<void>()
    const first = coordinator.mutate(key, async (document) => {
      started.resolve()
      await release.promise
      return { document: addMarker(document, 'first'), result: 1 }
    })
    await started.promise
    store.getState().commit(marker('blocked'))
    store.getState().transient(marker('blocked drag'))
    expect(store.getState().transactionBusy).toBe(true)
    const second = coordinator.mutate(key, (document) => ({
      document: addMarker(document, 'second'),
      result: 2
    }))
    release.resolve()
    expect(await Promise.all([first, second])).toEqual([1, 2])
    expect(store.getState().doc.timeline.markers.map((m) => m.name)).toEqual(['first', 'second'])
    expect(store.getState().transactionBusy).toBe(false)
    await coordinator.forget(key)
  })

  it('retains dirty edits after a failed exit and prevents background writes until they save', async () => {
    const store = await coordinator.open(key)
    store.getState().commit(marker('keep me'))
    ipc.saveEditorDocumentById.mockRejectedValue(new Error('disk full'))
    await expect(coordinator.flushAll()).rejects.toThrow('disk full')
    const background = vi.fn((document: EditorDocument) => ({ document, result: null }))
    await expect(coordinator.mutate(key, background)).rejects.toThrow('disk full')
    expect(background).not.toHaveBeenCalled()
    expect(await coordinator.open(key)).toBe(store)
    expect(store.getState().save.dirty).toBe(true)
    expect(store.getState().transactionBusy).toBe(false)
    ipc.saveEditorDocumentById.mockResolvedValue({ revision: 2 })
    await coordinator.flushAll()
    expect(
      parseEditorDocument(ipc.saveEditorDocumentById.mock.lastCall![0].body).timeline.markers[0]
        ?.name
    ).toBe('keep me')
    await coordinator.forget(key)
  })

  it('refuses exit on conflict and retains the local document for resolution', async () => {
    const store = await coordinator.open(key)
    store.getState().commit(marker('local'))
    ipc.saveEditorDocumentById.mockRejectedValueOnce(
      new IpcError({ code: 'CONFLICT', message: 'stale revision' })
    )
    await expect(coordinator.flushAll()).rejects.toThrow('conflict')
    expect(store.getState().save.conflict).toBe(true)
    expect(store.getState().doc.timeline.markers[0]?.name).toBe('local')
    await coordinator.forget(key, true)
  })

  it('uses the atomic document-and-binding API and adopts its membership', async () => {
    const store = await coordinator.open(key)
    const commands = [
      {
        type: 'assembly.bind' as const,
        editorDocumentId: key.documentId,
        clipSlotId: 'slot',
        timelineItemIds: ['clip'],
        pinned: false
      }
    ]
    await coordinator.mutate(key, (document) => ({
      document: addMarker(document, 'synced'),
      commands,
      result: null
    }))
    expect(ipc.saveEditorDocumentById).not.toHaveBeenCalled()
    expect(ipc.saveEditorDocumentWithProjectCommandBatch).toHaveBeenCalledWith(
      expect.objectContaining({ commands, expectedRevision: 1 })
    )
    expect(store.getState().bindings.get('clip')).toEqual({ slotId: 'slot', pinned: false })
    expect(store.getState().save.revision).toBe(2)
    await coordinator.forget(key)
  })

  it('does not adopt a failed background write or poison the next transaction', async () => {
    const store = await coordinator.open(key)
    ipc.saveEditorDocumentById.mockRejectedValueOnce(new Error('write failed'))
    await expect(
      coordinator.mutate(key, (document) => ({
        document: addMarker(document, 'failed'),
        result: null
      }))
    ).rejects.toThrow('write failed')
    expect(store.getState().doc.timeline.markers).toEqual([])
    await coordinator.mutate(key, (document) => ({
      document: addMarker(document, 'retry'),
      result: null
    }))
    expect(store.getState().doc.timeline.markers[0]?.name).toBe('retry')
    await coordinator.forget(key)
  })

  it('flush waits for an existing mutation and a later mutation waits for that flush', async () => {
    const store = await coordinator.open(key)
    const started = deferred<void>()
    const release = deferred<void>()
    const first = coordinator.mutate(key, async (document) => {
      started.resolve()
      await release.promise
      return { document: addMarker(document, 'first'), result: null }
    })
    await started.promise
    let flushed = false
    const flush = coordinator.flushAll().then(() => {
      flushed = true
    })
    const second = coordinator.mutate(key, (document) => {
      expect(flushed).toBe(true)
      return { document: addMarker(document, 'second'), result: null }
    })
    release.resolve()
    await Promise.all([first, flush, second])
    expect(store.getState().doc.timeline.markers).toHaveLength(2)
    await coordinator.forget(key)
  })

  it('undoes project retags in chronological order between ordinary timeline edits', async () => {
    const store = await coordinator.open(key)
    const changes: string[] = []
    store.getState().commit(marker('before tag'))
    await coordinator.semantic(key, {
      redo: async () => {
        changes.push('tag')
      },
      undo: async () => {
        changes.push('untag')
      }
    })
    store.getState().commit(marker('after tag'))
    await store.getState().undo()
    expect(changes).toEqual(['tag'])
    expect(store.getState().doc.timeline.markers.map((m) => m.name)).toEqual(['before tag'])
    await store.getState().undo()
    expect(changes).toEqual(['tag', 'untag'])
    expect(store.getState().doc.timeline.markers).toHaveLength(1)
    await store.getState().undo()
    expect(store.getState().doc.timeline.markers).toHaveLength(0)
    await store.getState().redo()
    await store.getState().redo()
    await store.getState().redo()
    expect(changes).toEqual(['tag', 'untag', 'tag'])
    expect(store.getState().doc.timeline.markers).toHaveLength(2)
    await coordinator.forget(key)
  })

  it('does not record a failed retag or discard its entry when undo fails', async () => {
    const store = await coordinator.open(key)
    await expect(
      coordinator.semantic(key, {
        redo: async () => {
          throw new Error('tag failed')
        },
        undo: async () => {}
      })
    ).rejects.toThrow('tag failed')
    expect(store.getState().history.past).toHaveLength(0)
    await coordinator.semantic(key, {
      redo: async () => {},
      undo: async () => {
        throw new Error('undo failed')
      }
    })
    await expect(store.getState().undo()).rejects.toThrow('undo failed')
    expect(store.getState().history.past).toHaveLength(1)
    expect(store.getState().history.future).toHaveLength(0)
    await coordinator.forget(key)
  })

  it('holds edits and rejects new background landings throughout native close or project open', async () => {
    const store = await coordinator.open(key)
    store.getState().commit(marker('saved before exit'))
    const lease = await coordinator.beginExit()
    expect(store.getState().transactionBusy).toBe(true)
    store.getState().commit(marker('blocked during IPC'))
    await expect(
      coordinator.mutate(key, (document) => ({
        document: addMarker(document, 'late voice'),
        result: null
      }))
    ).rejects.toThrow('Place pending')
    expect(store.getState().doc.timeline.markers).toHaveLength(1)
    // A failed native transition releases the same live session, including history.
    lease.release()
    await Promise.resolve()
    expect(await coordinator.open(key)).toBe(store)
    store.getState().commit(marker('edit after failed open'))
    expect(store.getState().doc.timeline.markers).toHaveLength(2)
    await coordinator.forget(key)
  })

  it('forgets a previously saved project after main closes its database without another write', async () => {
    const store = await coordinator.open(key)
    store.getState().commit(marker('saved'))
    const lease = await coordinator.beginExit()
    const saves = ipc.saveEditorDocumentById.mock.calls.length
    ipc.saveEditorDocumentById.mockRejectedValue(new Error('old project is closed'))
    await coordinator.forgetProject(key.projectId, true)
    expect(ipc.saveEditorDocumentById).toHaveBeenCalledTimes(saves)
    lease.release()
  })
})
