import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StoreApi } from 'zustand'
import { audio, doc, PROJECT_ID, REVISION_A, video } from '@shared/editor/test-fixtures'
import type { AudioClip, EditorDocument } from '@shared/editor/document'
import type { EditorStoreState } from '../store/types'

const ipc = vi.hoisted(() => ({
  getAudioDisassembly: vi.fn(),
  markAudioDisassemblyPlaced: vi.fn(),
  listAudioDisassemblies: vi.fn(),
  startAudioDisassembly: vi.fn()
}))

vi.mock('../../../lib/ipc', () => ({ ipc }))

import { placeDisassembly, placeFinishedDisassembly } from './insertDisassembly'

const DOCUMENT_ID = '55555555-5555-4555-8555-555555555555'
const DISASSEMBLY_ID = '66666666-6666-4666-8666-666666666666'
const DIALOGUE_REVISION = '77777777-7777-4777-8777-777777777777'
const MUSIC_REVISION = '88888888-8888-4888-8888-888888888888'
const SFX_REVISION = '99999999-9999-4999-8999-999999999999'
const DIALOGUE_REVISION_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const MUSIC_REVISION_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SFX_REVISION_2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function makeStore(
  initialDoc: EditorDocument,
  flush: (state: EditorStoreState) => void | Promise<void> = (state) => {
    state.save.dirty = false
    state.save.conflict = false
  }
): StoreApi<EditorStoreState> {
  const state: EditorStoreState = {
    documentId: DOCUMENT_ID,
    doc: initialDoc,
    history: { past: [], future: [] },
    gestureBase: null,
    transactionBusy: false,
    adoptPersisted: vi.fn(),
    recordSemantic: vi.fn(),
    save: {
      revision: 1,
      dirty: false,
      saving: false,
      conflict: false,
      error: null
    },
    session: {
      selection: new Set<string>(),
      tool: 'select',
      currentTime: 0,
      isPlaying: false,
      zoom: { pxPerSecond: 100, scrollLeft: 0 },
      snapEnabled: true,
      inPoint: null,
      outPoint: null,
      trimDialogClipId: null,
      selectedGap: null
    },
    mediaIndex: new Map(
      [
        DIALOGUE_REVISION,
        MUSIC_REVISION,
        SFX_REVISION,
        DIALOGUE_REVISION_2,
        MUSIC_REVISION_2,
        SFX_REVISION_2
      ].map((revisionId) => [
        revisionId,
        {
          revisionId,
          assetId: `asset-${revisionId}`,
          assetName: revisionId,
          kind: 'audio' as const,
          durationSeconds: 8
        }
      ])
    ),
    bindings: new Map(),
    commit: vi.fn(),
    transient: vi.fn(),
    transientMany: vi.fn(),
    endGesture: vi.fn(),
    applyExternal: (mutate: (current: EditorDocument) => EditorDocument) => {
      state.doc = mutate(state.doc)
      state.save.dirty = true
    },
    undo: vi.fn(),
    redo: vi.fn(),
    setSession: vi.fn(),
    select: vi.fn(),
    refreshMediaIndex: vi.fn(async () => undefined),
    refreshBindings: vi.fn(async () => undefined),
    flushSave: vi.fn(async (): Promise<void> => {
      await flush(state)
    }),
    resolveConflict: vi.fn(async () => undefined),
    destroy: vi.fn()
  }

  return { getState: () => state } as unknown as StoreApi<EditorStoreState>
}

function finishedDisassembly() {
  return {
    disassembly: {
      id: DISASSEMBLY_ID,
      sourceRevisionId: REVISION_A,
      state: 'succeeded',
      placedAt: null
    },
    segments: [{ id: 'segment', startSeconds: 1, endSeconds: 3 }],
    stemRevisionIds: {
      dialogue: DIALOGUE_REVISION,
      music: MUSIC_REVISION,
      sfx: SFX_REVISION
    }
  }
}

describe('finished disassembly save discipline', () => {
  beforeEach(() => {
    for (const mock of Object.values(ipc)) mock.mockReset()
    ipc.getAudioDisassembly.mockResolvedValue(finishedDisassembly())
  })

  it('flushes the timeline before stamping placed_at', async () => {
    const calls: string[] = []
    const store = makeStore(doc({ clips: [video({ id: 'video' })] }), (state) => {
      calls.push('flush')
      state.save.dirty = false
    })
    const applyExternal = store.getState().applyExternal
    store.getState().applyExternal = (mutate) => {
      calls.push('apply')
      applyExternal(mutate)
    }
    ipc.markAudioDisassemblyPlaced.mockImplementation(async () => {
      calls.push('stamp')
    })

    await expect(placeFinishedDisassembly(store, PROJECT_ID, REVISION_A)).resolves.toBe('placed')

    expect(calls).toEqual(['apply', 'flush', 'stamp'])
    expect(ipc.markAudioDisassemblyPlaced).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      disassemblyId: DISASSEMBLY_ID
    })
  })

  it.each([
    { dirty: true, conflict: false },
    { dirty: true, conflict: true }
  ])(
    'does not stamp when the flushed save remains $dirty/$conflict',
    async ({ dirty, conflict }) => {
      const store = makeStore(doc({ clips: [video({ id: 'video' })] }), (state) => {
        state.save.dirty = dirty
        state.save.conflict = conflict
      })

      await expect(placeFinishedDisassembly(store, PROJECT_ID, REVISION_A)).rejects.toThrow(
        'The disassembled audio was not marked placed because the timeline is not saved'
      )
      expect(store.getState().flushSave).toHaveBeenCalledOnce()
      expect(ipc.markAudioDisassemblyPlaced).not.toHaveBeenCalled()
    }
  )
})

describe('multi-instance disassembly placement', () => {
  beforeEach(() => {
    for (const mock of Object.values(ipc)) mock.mockReset()
  })

  it('places per-clip trim windows and replaces both stem families on re-run', async () => {
    const store = makeStore(
      doc({
        clips: [
          video({
            id: 'video-left',
            timelineStart: 10,
            linkId: 'link-left',
            sourceIn: 0,
            sourceOut: 4
          }),
          audio({
            id: 'mixed-left',
            timelineStart: 10,
            linkId: 'link-left',
            source: { revisionId: REVISION_A },
            sourceIn: 0,
            sourceOut: 4
          }),
          video({
            id: 'video-right',
            timelineStart: 14,
            linkId: 'link-right',
            sourceIn: 4,
            sourceOut: 8
          }),
          audio({
            id: 'mixed-right',
            timelineStart: 14,
            linkId: 'link-right',
            source: { revisionId: REVISION_A },
            sourceIn: 4,
            sourceOut: 8
          })
        ]
      })
    )
    const segments = [
      { id: 'line-left', startSeconds: 1, endSeconds: 3 },
      { id: 'line-right', startSeconds: 5, endSeconds: 7 }
    ]

    await expect(
      placeDisassembly(store, {
        sourceRevisionId: REVISION_A,
        segments,
        stemRevisionIds: {
          dialogue: DIALOGUE_REVISION,
          music: MUSIC_REVISION,
          sfx: SFX_REVISION
        }
      })
    ).resolves.toBe('placed')

    const firstStems = store
      .getState()
      .doc.timeline.clips.filter(
        (clip): clip is AudioClip => clip.kind === 'audio' && clip.source.revisionId !== REVISION_A
      )
    expect(firstStems).toHaveLength(6)
    expect(
      firstStems
        .filter((clip) => clip.source.revisionId === DIALOGUE_REVISION)
        .map(({ timelineStart, sourceIn, sourceOut, linkId, segmentId }) => ({
          timelineStart,
          sourceIn,
          sourceOut,
          linkId,
          segmentId
        }))
    ).toEqual([
      { timelineStart: 11, sourceIn: 1, sourceOut: 3, linkId: 'link-left', segmentId: 'line-left' },
      {
        timelineStart: 15,
        sourceIn: 5,
        sourceOut: 7,
        linkId: 'link-right',
        segmentId: 'line-right'
      }
    ])
    for (const revisionId of [MUSIC_REVISION, SFX_REVISION]) {
      expect(
        firstStems
          .filter((clip) => clip.source.revisionId === revisionId)
          .map(({ timelineStart, sourceIn, sourceOut, linkId }) => ({
            timelineStart,
            sourceIn,
            sourceOut,
            linkId
          }))
      ).toEqual([
        { timelineStart: 10, sourceIn: 0, sourceOut: 4, linkId: 'link-left' },
        { timelineStart: 14, sourceIn: 4, sourceOut: 8, linkId: 'link-right' }
      ])
    }
    expect(
      store
        .getState()
        .doc.timeline.clips.filter((clip) => clip.id === 'mixed-left' || clip.id === 'mixed-right')
        .map((clip) => clip.kind === 'audio' && clip.muted)
    ).toEqual([true, true])

    await expect(
      placeDisassembly(store, {
        sourceRevisionId: REVISION_A,
        segments,
        stemRevisionIds: {
          dialogue: DIALOGUE_REVISION_2,
          music: MUSIC_REVISION_2,
          sfx: SFX_REVISION_2
        }
      })
    ).resolves.toBe('placed')

    const rerunStems = store
      .getState()
      .doc.timeline.clips.filter(
        (clip): clip is AudioClip => clip.kind === 'audio' && clip.source.revisionId !== REVISION_A
      )
    expect(rerunStems).toHaveLength(6)
    expect(
      rerunStems.some((clip) =>
        [DIALOGUE_REVISION, MUSIC_REVISION, SFX_REVISION].includes(clip.source.revisionId)
      )
    ).toBe(false)
    for (const linkId of ['link-left', 'link-right']) {
      expect(rerunStems.filter((clip) => clip.linkId === linkId)).toHaveLength(3)
    }
  })
})
