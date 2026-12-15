import { beforeEach, describe, expect, it, vi } from 'vitest'
import { audio, doc, video, PROJECT_ID } from '@shared/editor/test-fixtures'
import { validateDocument } from '@shared/editor/query'

const ipc = vi.hoisted(() => ({
  saveEditorDocumentById: vi.fn(),
  getEditorDocumentById: vi.fn(),
  listAssets: vi.fn(),
  getProjectSnapshot: vi.fn()
}))
vi.mock('../../../lib/ipc', () => ({ ipc }))

import { createEditorStore } from '../store/createEditorStore'
import { __clearClipboard, copySelection, duplicateSelection, pasteAt } from './clipboard'

const DOCUMENT_ID = '00000000-0000-4000-8000-000000000077'
const SEGMENT_ID = '99999999-9999-4999-8999-999999999999'
const SLOT = '88888888-8888-4888-8888-888888888888'

function makeStore() {
  return createEditorStore({
    projectId: PROJECT_ID,
    documentId: DOCUMENT_ID,
    initialDoc: doc({
      clips: [
        video({ id: 'v1', trackId: 'track-v1', timelineStart: 0, sourceOut: 4, linkId: 'link-1', slotId: SLOT }),
        audio({ id: 'a1', trackId: 'track-a1', timelineStart: 0, sourceOut: 4, linkId: 'link-1', segmentId: SEGMENT_ID }),
        video({ id: 'v2', trackId: 'track-v1', timelineStart: 4, sourceOut: 4 })
      ],
      transitions: [
        {
          id: 'tr-1',
          trackId: 'track-v1',
          leftClipId: 'v1',
          rightClipId: 'v2',
          type: 'dissolve',
          duration: 0.5
        }
      ]
    }),
    initialRevision: 1
  })
}

describe('editor clipboard (RF-EDIT W7)', () => {
  beforeEach(() => {
    for (const mock of Object.values(ipc)) mock.mockReset()
    __clearClipboard()
  })

  it('copy expands link partners; paste re-mints ids/links, nulls slotId, keeps segmentId', () => {
    const store = makeStore()
    store.getState().select(['v1'], 'replace')
    expect(copySelection(store)).toBe(2) // v1 + linked a1

    expect(pasteAt(store, 20, { insert: false })).toBe(true)
    const clips = store.getState().doc.timeline.clips
    expect(clips).toHaveLength(5)
    const pastedVideo = clips.find((c) => c.kind === 'video' && c.timelineStart === 20)!
    const pastedAudio = clips.find((c) => c.kind === 'audio' && c.timelineStart === 20)!
    expect(pastedVideo.id).not.toBe('v1')
    expect(pastedVideo.slotId).toBeNull()
    expect(pastedVideo.linkId).not.toBe('link-1')
    expect(pastedVideo.linkId).toBe(pastedAudio.linkId) // ONE fresh linkId per group
    expect(pastedAudio.kind === 'audio' && pastedAudio.segmentId).toBe(SEGMENT_ID)
    expect(validateDocument(store.getState().doc)).toEqual([])
    // Pasted block is the new selection.
    expect(store.getState().session.selection).toEqual(new Set([pastedVideo.id, pastedAudio.id]))
  })

  it('carries transitions whose both sides were copied and re-targets them', () => {
    const store = makeStore()
    store.getState().select(['v1', 'v2'], 'replace')
    copySelection(store)
    pasteAt(store, 20, { insert: false })
    const state = store.getState()
    expect(state.doc.timeline.transitions).toHaveLength(2)
    const pasted = state.doc.timeline.transitions.find((t) => t.id !== 'tr-1')!
    expect(pasted.leftClipId).not.toBe('v1')
    expect(pasted.type).toBe('dissolve')
    expect(validateDocument(state.doc)).toEqual([])
  })

  it('plain paste overwrites; paste-insert opens a gap and shifts downstream', () => {
    const store = makeStore()
    store.getState().select(['v2'], 'replace')
    copySelection(store)

    // Overwrite paste at t=1 carves v1 (0..4).
    pasteAt(store, 1, { insert: false })
    const afterOverwrite = store.getState().doc.timeline.clips
    const v1 = afterOverwrite.find((c) => c.id === 'v1')!
    expect(v1.kind === 'video' && v1.sourceOut).toBe(1) // head kept, trimmed at 1
    store.getState().undo()

    // Paste-insert at t=1: straddlers split at 1 first, then everything at/
    // after 1 shifts right by the block (4s).
    pasteAt(store, 1, { insert: true })
    const state = store.getState()
    const clips = state.doc.timeline.clips
    expect(clips).toHaveLength(6) // v1 halves ×2, a1 halves ×2 → +2, pasted +1
    const v2 = clips.find((c) => c.id === 'v2')!
    expect(v2.timelineStart).toBe(8) // was 4, shifted by 4
    const v1Left = clips.find((c) => c.id === 'v1')!
    expect(v1Left.timelineStart).toBe(0)
    expect(v1Left.kind === 'video' && v1Left.sourceOut).toBe(1) // left half of the razor
    const pastedClip = clips.find(
      (c) => c.kind === 'video' && c.timelineStart === 1 && c.id !== 'v1'
    )
    expect(pastedClip).toBeDefined()
    // v1's right half rode the gap: starts where the pasted block ends.
    const rightHalf = clips.find(
      (c) => c.kind === 'video' && c.timelineStart === 5 && c.trackId === 'track-v1'
    )
    expect(rightHalf).toBeDefined()
    expect(validateDocument(state.doc)).toEqual([])

    // The whole paste-insert is ONE undo entry.
    store.getState().undo()
    expect(store.getState().doc.timeline.clips.map((c) => c.id).sort()).toEqual(['a1', 'v1', 'v2'])
  })

  it('refuses to paste when a source track is gone or locked', () => {
    const store = makeStore()
    store.getState().select(['v1'], 'replace')
    copySelection(store)
    store.getState().commit({ type: 'setTrackProps', trackId: 'track-a1', locked: true })
    expect(pasteAt(store, 20, { insert: false })).toBe(false)
    expect(store.getState().doc.timeline.clips).toHaveLength(3)
  })

  it('duplicate lands right after the selection block and selects the copies', () => {
    const store = makeStore()
    store.getState().select(['v1'], 'replace')
    expect(duplicateSelection(store)).toBe(true)
    const clips = store.getState().doc.timeline.clips
    // v1+a1 block [0,4) duplicated at 4: the video copy carves v2 entirely away
    // on track-v1 (overwrite), audio copy lands on empty track-a1 space.
    const copies = clips.filter((c) => c.timelineStart === 4 && c.id !== 'v2')
    expect(copies).toHaveLength(2)
    expect(validateDocument(store.getState().doc)).toEqual([])
    expect(store.getState().session.selection.size).toBe(2)
  })

  it('paste with an empty clipboard is a no-op', () => {
    const store = makeStore()
    expect(pasteAt(store, 5, { insert: false })).toBe(false)
  })
})
