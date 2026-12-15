import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { serializeEditorDocument } from '@shared/editor/document'
import { doc, PROJECT_ID } from '@shared/editor/test-fixtures'
import { IpcError } from '@shared/ipc/envelope'

const ipc = vi.hoisted(() => ({
  saveEditorDocumentById: vi.fn(),
  getEditorDocumentById: vi.fn(),
  listAssets: vi.fn(),
  getProjectSnapshot: vi.fn()
}))

vi.mock('../../../lib/ipc', () => ({ ipc }))

import { createEditorStore } from './createEditorStore'

const DOCUMENT_ID = '00000000-0000-4000-8000-000000000099'

function edit(store: ReturnType<typeof createEditorStore>, index = 1): void {
  store.getState().commit({
    type: 'addMarker',
    marker: { id: `marker-${index}`, kind: 'user', name: `Marker ${index}`, time: index }
  })
}

async function settlePromises(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('editor autosave', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    for (const mock of Object.values(ipc)) mock.mockReset()
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('debounces changes, saves the right payload once, and clears dirty on success', async () => {
    ipc.saveEditorDocumentById.mockResolvedValue({ revision: 2 })
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: doc(),
      initialRevision: 1
    })
    edit(store)

    expect(store.getState().save.dirty).toBe(true)
    await vi.advanceTimersByTimeAsync(799)
    expect(ipc.saveEditorDocumentById).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)

    expect(ipc.saveEditorDocumentById).toHaveBeenCalledTimes(1)
    expect(ipc.saveEditorDocumentById).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      body: serializeEditorDocument(store.getState().doc),
      expectedRevision: 1
    })
    expect(store.getState().save).toMatchObject({ revision: 2, dirty: false, saving: false })
    store.getState().destroy()
  })

  it('keeps a document edited during save dirty and re-arms autosave', async () => {
    let finishFirst: ((value: { revision: number }) => void) | undefined
    ipc.saveEditorDocumentById
      .mockImplementationOnce(
        () =>
          new Promise<{ revision: number }>((resolve) => {
            finishFirst = resolve
          })
      )
      .mockResolvedValueOnce({ revision: 3 })
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: doc(),
      initialRevision: 1
    })
    edit(store, 1)
    await vi.advanceTimersByTimeAsync(800)

    edit(store, 2)
    finishFirst?.({ revision: 2 })
    await settlePromises()

    expect(store.getState().save).toMatchObject({ revision: 2, dirty: true, saving: false })
    await vi.advanceTimersByTimeAsync(800)
    expect(ipc.saveEditorDocumentById).toHaveBeenCalledTimes(2)
    expect(store.getState().save).toMatchObject({ revision: 3, dirty: false })
    store.getState().destroy()
  })

  it('freezes autosave after conflict until reload resolves it', async () => {
    const remote = doc({ markers: [{ id: 'remote', kind: 'user', name: 'Remote', time: 2 }] })
    ipc.saveEditorDocumentById.mockRejectedValueOnce(
      new IpcError({ code: 'CONFLICT', message: 'stale revision' })
    )
    ipc.getEditorDocumentById.mockResolvedValue({
      body: serializeEditorDocument(remote),
      revision: 8
    })
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: doc(),
      initialRevision: 1
    })
    edit(store, 1)
    await vi.advanceTimersByTimeAsync(800)

    expect(store.getState().save.conflict).toBe(true)
    edit(store, 2)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(ipc.saveEditorDocumentById).toHaveBeenCalledTimes(1)

    await store.getState().resolveConflict('reload')
    expect(store.getState().doc).toEqual(remote)
    expect(store.getState().history).toEqual({ past: [], future: [] })
    expect(store.getState().gestureBase).toBeNull()
    expect(store.getState().save).toMatchObject({
      revision: 8,
      conflict: false,
      dirty: false,
      saving: false
    })
    store.getState().destroy()
  })

  it('keeps mine by loading the fresh revision and saving the local document against it', async () => {
    ipc.saveEditorDocumentById
      .mockRejectedValueOnce(new IpcError({ code: 'CONFLICT', message: 'stale revision' }))
      .mockResolvedValueOnce({ revision: 10 })
    ipc.getEditorDocumentById.mockResolvedValue({
      body: serializeEditorDocument(doc()),
      revision: 9
    })
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: doc(),
      initialRevision: 1
    })
    edit(store)
    await vi.advanceTimersByTimeAsync(800)
    const mine = store.getState().doc

    await store.getState().resolveConflict('keepMine')

    expect(ipc.getEditorDocumentById).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID
    })
    expect(ipc.saveEditorDocumentById).toHaveBeenLastCalledWith({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      body: serializeEditorDocument(mine),
      expectedRevision: 9
    })
    expect(store.getState().save).toMatchObject({ revision: 10, conflict: false, dirty: false })
    store.getState().destroy()
  })

  it('flushes a pending save immediately', async () => {
    ipc.saveEditorDocumentById.mockResolvedValue({ revision: 2 })
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: doc(),
      initialRevision: 1
    })
    edit(store)

    await store.getState().flushSave()

    expect(ipc.saveEditorDocumentById).toHaveBeenCalledTimes(1)
    expect(store.getState().save.dirty).toBe(false)
    await vi.advanceTimersByTimeAsync(800)
    expect(ipc.saveEditorDocumentById).toHaveBeenCalledTimes(1)
    store.getState().destroy()
  })

  it('retries a non-conflict failure once after five seconds', async () => {
    ipc.saveEditorDocumentById.mockRejectedValue(new Error('disk full'))
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: doc(),
      initialRevision: 1
    })
    edit(store)
    await vi.advanceTimersByTimeAsync(800)

    expect(store.getState().save.error).toBe('disk full')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(ipc.saveEditorDocumentById).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(ipc.saveEditorDocumentById).toHaveBeenCalledTimes(2)
    expect(store.getState().save.dirty).toBe(true)
    store.getState().destroy()
  })
})
