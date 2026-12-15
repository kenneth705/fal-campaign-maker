import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  audio,
  doc,
  PROJECT_ID,
  REVISION_A,
  REVISION_B,
  SLOT_ID,
  image,
  textClip,
  video
} from '@shared/editor/test-fixtures'

const ipc = vi.hoisted(() => ({
  saveEditorDocumentById: vi.fn(),
  getEditorDocumentById: vi.fn(),
  getProjectSnapshot: vi.fn(),
  listAssets: vi.fn(),
  projectCommand: vi.fn()
}))
const toast = vi.hoisted(() => vi.fn())

vi.mock('../../../lib/ipc', () => ({ ipc }))
vi.mock('../../../ui/kit', () => ({ toast }))

import { createEditorStore } from '../store/createEditorStore'
import { handleLanding, useTakeLanding } from './useTakeLanding'

const DOCUMENT_ID = '55555555-5555-4555-8555-555555555555'
const FOREIGN_DOCUMENT_ID = '66666666-6666-4666-8666-666666666666'
const CLIP_ID = 'clip-current'

describe('take landing document isolation', () => {
  beforeEach(() => {
    for (const mock of Object.values(ipc)) mock.mockReset()
    toast.mockReset()
    ipc.saveEditorDocumentById.mockResolvedValue({ revision: 2 })
    ipc.getProjectSnapshot.mockResolvedValue({
      snapshot: {
        clipSlots: [{ id: SLOT_ID, activeAssetRevisionId: REVISION_B }],
        assemblyBindings: [
          {
            editorDocumentId: FOREIGN_DOCUMENT_ID,
            clipSlotId: SLOT_ID,
            timelineItemIds: ['foreign-clip'],
            pinned: true
          },
          {
            editorDocumentId: DOCUMENT_ID,
            clipSlotId: SLOT_ID,
            timelineItemIds: [CLIP_ID],
            pinned: false
          }
        ]
      }
    })
    ipc.listAssets.mockResolvedValue({
      assets: [
        {
          asset: { id: 'asset', displayName: 'New take', kind: 'video' },
          revisions: [{ id: REVISION_B, durationSeconds: 7, hasAudio: false }]
        }
      ]
    })
    ipc.projectCommand.mockResolvedValue({})
  })

  it('ignores a same-slot binding in another document and rebinds the mounted document', async () => {
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: doc({
        clips: [video({ id: CLIP_ID, slotId: SLOT_ID, source: { revisionId: REVISION_A } })]
      }),
      initialRevision: 1
    })
    await store.getState().refreshBindings()

    await handleLanding(store, PROJECT_ID, DOCUMENT_ID, SLOT_ID, () => false, async () => 'update' as const)

    expect(store.getState().doc.timeline.clips[0]).toMatchObject({
      source: { revisionId: REVISION_B }
    })
    expect(ipc.projectCommand).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      command: expect.objectContaining({
        type: 'assembly.bind',
        editorDocumentId: DOCUMENT_ID,
        clipSlotId: SLOT_ID,
        pinned: false
      })
    })
    store.getState().destroy()
  })

  it('flushes the swapped document before rebinding its post-swap members', async () => {
    const calls: string[] = []
    ipc.saveEditorDocumentById.mockImplementation(async () => {
      calls.push('save')
      return { revision: 2 }
    })
    ipc.projectCommand.mockImplementation(async () => {
      calls.push('bind')
      return {}
    })
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: doc({
        clips: [video({ id: CLIP_ID, slotId: SLOT_ID, source: { revisionId: REVISION_A } })]
      }),
      initialRevision: 1
    })
    await store.getState().refreshBindings()

    await handleLanding(store, PROJECT_ID, DOCUMENT_ID, SLOT_ID, () => false, async () => 'update')

    expect(calls).toEqual(['save', 'bind'])
    expect(store.getState().save).toMatchObject({ dirty: false, conflict: false })
    store.getState().destroy()
  })

  it.each([
    { dirty: true, conflict: false },
    { dirty: false, conflict: true }
  ])('does not bind when the flushed save remains $dirty/$conflict', async ({ dirty, conflict }) => {
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: doc({
        clips: [video({ id: CLIP_ID, slotId: SLOT_ID, source: { revisionId: REVISION_A } })]
      }),
      initialRevision: 1
    })
    await store.getState().refreshBindings()
    const flushSave = vi.fn(async () => {
      store.setState((state) => ({ save: { ...state.save, dirty, conflict } }))
    })
    store.setState({ flushSave })

    await expect(
      handleLanding(store, PROJECT_ID, DOCUMENT_ID, SLOT_ID, () => false, async () => 'update')
    ).rejects.toThrow('The take was not rebound because the timeline is not saved')

    expect(flushSave).toHaveBeenCalledOnce()
    expect(ipc.projectCommand).not.toHaveBeenCalled()
    store.getState().destroy()
  })

  it('leaves linked-but-unbound stems out of the take swap and the rebind', async () => {
    const STEM_REVISION = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const PARTNER_ID = 'clip-partner'
    const STEM_ID = 'stem-dialogue'
    const LINK_ID = 'link-group-1'
    ipc.listAssets.mockResolvedValue({
      assets: [
        {
          asset: { id: 'asset', displayName: 'New take', kind: 'video' },
          revisions: [{ id: REVISION_B, durationSeconds: 7, hasAudio: true }]
        }
      ]
    })
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: doc({
        clips: [
          video({
            id: CLIP_ID,
            slotId: SLOT_ID,
            linkId: LINK_ID,
            source: { revisionId: REVISION_A }
          }),
          // Mixed-audio partner: shares the take's revision, so it swaps.
          audio({ id: PARTNER_ID, linkId: LINK_ID, source: { revisionId: REVISION_A } }),
          // Disassembled stem: shares the linkId but not the revision — untouched.
          audio({
            id: STEM_ID,
            linkId: LINK_ID,
            timelineStart: 10,
            source: { revisionId: STEM_REVISION }
          })
        ]
      }),
      initialRevision: 1
    })
    await store.getState().refreshBindings()

    await handleLanding(store, PROJECT_ID, DOCUMENT_ID, SLOT_ID, () => false, async () => 'update' as const)

    const clips = store.getState().doc.timeline.clips
    const byId = (id: string) => clips.find((clip) => clip.id === id)
    expect(byId(CLIP_ID)).toMatchObject({ source: { revisionId: REVISION_B } })
    expect(byId(PARTNER_ID)).toMatchObject({ source: { revisionId: REVISION_B } })
    expect(byId(STEM_ID)).toMatchObject({ source: { revisionId: STEM_REVISION } })
    const bindCall = ipc.projectCommand.mock.calls.find(
      ([input]) => input.command?.type === 'assembly.bind'
    )
    expect(bindCall).toBeDefined()
    const boundIds = bindCall?.[0].command.timelineItemIds as string[]
    expect(boundIds).toContain(CLIP_ID)
    expect(boundIds).toContain(PARTNER_ID)
    expect(boundIds).not.toContain(STEM_ID)
    store.getState().destroy()
  })

  it('asks before placing a LONGER take and leaves the doc untouched on "manual"', async () => {
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: doc({
        clips: [video({ id: CLIP_ID, slotId: SLOT_ID, source: { revisionId: REVISION_A } })]
      }),
      initialRevision: 1
    })
    await store.getState().refreshBindings()
    const asked: number[] = []

    await handleLanding(store, PROJECT_ID, DOCUMENT_ID, SLOT_ID, () => false, async (input) => {
      asked.push(input.deltaSeconds)
      return 'manual'
    })

    // Fixture clip is 5s, landing take is 7s → the gate fired with the delta…
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeCloseTo(2)
    // …and "manual" left the timeline and binding untouched.
    expect(store.getState().doc.timeline.clips[0]).toMatchObject({
      source: { revisionId: REVISION_A }
    })
    expect(
      ipc.projectCommand.mock.calls.filter(([input]) => input.command?.type === 'assembly.bind')
    ).toHaveLength(0)
    store.getState().destroy()
  })

  it('does not ask for a same-or-shorter take', async () => {
    ipc.listAssets.mockResolvedValue({
      assets: [
        {
          asset: { id: 'asset', displayName: 'New take', kind: 'video' },
          revisions: [{ id: REVISION_B, durationSeconds: 4, hasAudio: false }]
        }
      ]
    })
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: doc({
        clips: [video({ id: CLIP_ID, slotId: SLOT_ID, source: { revisionId: REVISION_A } })]
      }),
      initialRevision: 1
    })
    await store.getState().refreshBindings()
    let asked = 0

    await handleLanding(store, PROJECT_ID, DOCUMENT_ID, SLOT_ID, () => false, async () => {
      asked += 1
      return 'manual'
    })

    expect(asked).toBe(0)
    expect(store.getState().doc.timeline.clips[0]).toMatchObject({
      source: { revisionId: REVISION_B }
    })
    store.getState().destroy()
  })

  it('leaves text and image clips untouched during a take swap', async () => {
    const inert = [
      textClip({ id: 'text-inert', timelineStart: 12 }),
      image({ id: 'image-inert', trackId: 'track-v2', timelineStart: 20 })
    ]
    const base = doc()
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: doc({
        tracks: [
          ...base.timeline.tracks,
          { id: 'track-t1', type: 'text', name: 'Text', muted: false, locked: false, assemblyManaged: false }
        ],
        clips: [video({ id: CLIP_ID, slotId: SLOT_ID, source: { revisionId: REVISION_A } }), ...inert]
      }),
      initialRevision: 1
    })
    await store.getState().refreshBindings()
    await handleLanding(store, PROJECT_ID, DOCUMENT_ID, SLOT_ID, () => false, async () => 'update' as const)
    for (const original of inert) {
      expect(store.getState().doc.timeline.clips.find((clip) => clip.id === original.id)).toEqual(original)
    }
    store.getState().destroy()
  })
})

describe('take landing failure reporting', () => {
  type GenerationHandler = Parameters<typeof window.falmm.onGenerationEvent>[0]
  let generationHandler: GenerationHandler | null

  beforeEach(() => {
    for (const mock of Object.values(ipc)) mock.mockReset()
    toast.mockReset()
    generationHandler = null
    Object.defineProperty(window, 'falmm', {
      configurable: true,
      value: {
        onGenerationEvent: vi.fn((handler: GenerationHandler) => {
          generationHandler = handler
          return vi.fn()
        })
      }
    })
  })

  it('logs and toasts a live landing failure', async () => {
    const snapshot = {
      clipSlots: [{ id: SLOT_ID, activeAssetRevisionId: REVISION_A }],
      assemblyBindings: [
        {
          editorDocumentId: DOCUMENT_ID,
          clipSlotId: SLOT_ID,
          timelineItemIds: [CLIP_ID],
          pinned: false
        }
      ]
    }
    ipc.getProjectSnapshot.mockResolvedValue({ snapshot })
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: doc({
        clips: [video({ id: CLIP_ID, slotId: SLOT_ID, source: { revisionId: REVISION_A } })]
      }),
      initialRevision: 1
    })
    const error = new Error('snapshot unavailable')
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const rendered = renderHook(() => useTakeLanding(store))
    await waitFor(() => expect(ipc.getProjectSnapshot).toHaveBeenCalledTimes(2))
    ipc.getProjectSnapshot.mockRejectedValueOnce(error)

    generationHandler?.({
      projectId: PROJECT_ID,
      job: {
        state: 'succeeded',
        mediaKind: 'video',
        ownerType: 'clip',
        ownerId: SLOT_ID
      }
    } as Parameters<GenerationHandler>[0])

    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        title: "New take landed but couldn't be placed on the timeline",
        detail: 'Reopen the editor or sync to retry.',
        tone: 'error',
        sticky: true
      })
    )
    expect(consoleError).toHaveBeenCalledWith(
      'Failed to land generated take on the timeline',
      error
    )
    rendered.unmount()
    consoleError.mockRestore()
    store.getState().destroy()
  })

  it('warns but stays non-fatal when the mount sweep fails', async () => {
    const error = new Error('snapshot unavailable')
    ipc.getProjectSnapshot.mockRejectedValue(error)
    const store = createEditorStore({
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      initialDoc: doc(),
      initialRevision: 1
    })
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const rendered = renderHook(() => useTakeLanding(store))

    await waitFor(() =>
      expect(consoleWarn).toHaveBeenCalledWith('Failed to sweep landed takes on editor mount', error)
    )
    expect(toast).not.toHaveBeenCalled()
    rendered.unmount()
    consoleWarn.mockRestore()
    store.getState().destroy()
  })
})
