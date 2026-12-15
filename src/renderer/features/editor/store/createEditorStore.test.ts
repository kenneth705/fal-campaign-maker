import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { doc, PROJECT_ID } from '@shared/editor/test-fixtures'

const ipc = vi.hoisted(() => ({
  saveEditorDocumentById: vi.fn(),
  getEditorDocumentById: vi.fn(),
  listAssets: vi.fn(),
  getProjectSnapshot: vi.fn()
}))

vi.mock('../../../lib/ipc', () => ({ ipc }))

import { createEditorStore } from './createEditorStore'

const DOCUMENT_ID = '00000000-0000-4000-8000-000000000099'

function markerOp(index: number) {
  return {
    type: 'addMarker' as const,
    marker: { id: `marker-${index}`, kind: 'user' as const, name: `Marker ${index}`, time: index }
  }
}

describe('createEditorStore', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    for (const mock of Object.values(ipc)) mock.mockReset()
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('commits, undoes, redoes, and caps history at 100 entries', () => {
    const initial = doc()
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: initial,
      initialRevision: 1
    })

    store.getState().commit(markerOp(0))
    const committed = store.getState().doc
    expect(committed.timeline.markers).toHaveLength(1)
    expect(store.getState().history.past).toEqual([initial])

    store.getState().undo()
    expect(store.getState().doc).toBe(initial)
    expect(store.getState().history.future).toEqual([committed])

    store.getState().redo()
    expect(store.getState().doc).toBe(committed)
    expect(store.getState().history.future).toEqual([])

    for (let index = 1; index <= 105; index += 1) store.getState().commit(markerOp(index))
    expect(store.getState().history.past).toHaveLength(100)
    expect(store.getState().history.past[0]?.timeline.markers).toHaveLength(6)
    expect(store.getState().history.past[0]?.timeline.markers.at(-1)?.id).toBe('marker-5')
    store.getState().destroy()
  })

  it('coalesces a transient run into exactly one history entry', () => {
    const initial = doc()
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: initial,
      initialRevision: 1
    })

    store.getState().transient({ type: 'setTrackProps', trackId: 'track-v1', name: 'First' })
    store.getState().transient({ type: 'setTrackProps', trackId: 'track-v1', name: 'Final' })
    expect(store.getState().history.past).toHaveLength(0)

    store.getState().endGesture()
    expect(store.getState().history.past).toEqual([initial])
    expect(store.getState().doc.timeline.tracks[0]?.name).toBe('Final')
    expect(store.getState().gestureBase).toBeNull()
    store.getState().destroy()
  })

  it('applies a transientMany batch sequentially and coalesces into one undo entry', () => {
    const initial = doc()
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: initial,
      initialRevision: 1
    })

    store.getState().transientMany([markerOp(1), markerOp(2)])
    expect(store.getState().doc.timeline.markers).toHaveLength(2)
    expect(store.getState().history.past).toHaveLength(0)

    // Each batch re-derives the WHOLE gesture from the base — the second
    // batch replaces the first, it does not stack on it.
    store.getState().transientMany([markerOp(3)])
    expect(store.getState().doc.timeline.markers.map((marker) => marker.id)).toEqual(['marker-3'])

    store.getState().endGesture()
    expect(store.getState().history.past).toEqual([initial])

    store.getState().undo()
    expect(store.getState().doc).toBe(initial)
    store.getState().destroy()
  })

  it('does not add history when a transient run leaves the document unchanged', () => {
    const initial = doc()
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: initial,
      initialRevision: 1
    })

    store.getState().transient({ type: 'moveClips', moves: [], overwrite: false })
    store.getState().endGesture()

    expect(store.getState().doc).toBe(initial)
    expect(store.getState().history.past).toEqual([])
    expect(store.getState().save.dirty).toBe(false)
    store.getState().destroy()
  })

  it('leaves the document and history untouched when an operation fails', () => {
    const initial = doc()
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: initial,
      initialRevision: 1
    })

    expect(() =>
      store.getState().commit({ type: 'removeClips', clipIds: ['missing'], ripple: false })
    ).toThrow('Clip not found: missing')
    expect(store.getState().doc).toBe(initial)
    expect(store.getState().history).toEqual({ past: [], future: [] })
    expect(store.getState().save.dirty).toBe(false)
    store.getState().destroy()
  })

  it('maps every assembly timeline item to its binding', async () => {
    ipc.getProjectSnapshot.mockResolvedValue({
      snapshot: {
        assemblyBindings: [
          {
            editorDocumentId: DOCUMENT_ID,
            clipSlotId: 'slot-a',
            timelineItemIds: ['video-a', 'audio-a'],
            pinned: true
          },
          {
            editorDocumentId: '00000000-0000-4000-8000-000000000098',
            clipSlotId: 'slot-a',
            timelineItemIds: ['foreign-video'],
            pinned: false
          },
          {
            editorDocumentId: DOCUMENT_ID,
            clipSlotId: 'slot-b',
            timelineItemIds: ['video-b'],
            pinned: false
          }
        ]
      }
    })
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: doc(),
      initialRevision: 1
    })

    await store.getState().refreshBindings()

    expect(ipc.getProjectSnapshot).toHaveBeenCalledWith({ projectId: PROJECT_ID })
    expect([...store.getState().bindings.entries()]).toEqual([
      ['video-a', { slotId: 'slot-a', pinned: true }],
      ['audio-a', { slotId: 'slot-a', pinned: true }],
      ['video-b', { slotId: 'slot-b', pinned: false }]
    ])
    store.getState().destroy()
  })

  it('flattens all asset revisions into the media index', async () => {
    ipc.listAssets.mockResolvedValue({
      assets: [
        {
          asset: { id: 'asset-a', displayName: 'Camera A', kind: 'video' },
          revisions: [
            { id: 'revision-a1', durationSeconds: 3, fps: 24, width: 1920, height: 1080 },
            { id: 'revision-a2', durationSeconds: 4, fps: 30, hasAudio: true }
          ]
        },
        {
          asset: { id: 'asset-b', displayName: 'Score', kind: 'audio' },
          revisions: [{ id: 'revision-b1', durationSeconds: 60, hasAudio: true }]
        }
      ]
    })
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: doc(),
      initialRevision: 1
    })

    await store.getState().refreshMediaIndex()

    expect(ipc.listAssets).toHaveBeenCalledWith({ projectId: PROJECT_ID })
    expect(store.getState().mediaIndex).toHaveProperty('size', 3)
    expect(store.getState().mediaIndex.get('revision-a1')).toMatchObject({
      assetId: 'asset-a',
      assetName: 'Camera A',
      kind: 'video',
      durationSeconds: 3,
      fps: 24
    })
    expect(store.getState().mediaIndex.get('revision-b1')).toMatchObject({
      assetName: 'Score',
      kind: 'audio',
      durationSeconds: 60
    })
    store.getState().destroy()
  })
})
