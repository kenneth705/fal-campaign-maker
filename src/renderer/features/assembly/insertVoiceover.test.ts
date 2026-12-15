import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createEmptyDocument,
  parseEditorDocument,
  serializeEditorDocument,
  type AudioClip,
  type EditorDocument
} from '@shared/editor/document'

const ipc = vi.hoisted(() => ({
  listEditorDocuments: vi.fn(),
  getEditorDocumentById: vi.fn(),
  getStoryboard: vi.fn(),
  saveEditorDocumentById: vi.fn()
}))

vi.mock('../../lib/ipc', () => ({ ipc }))
import { documentCoordinator } from '../editor/store/documentCoordinator'
afterEach(async () => {
  await documentCoordinator.forget({ projectId: PROJECT_ID, documentId: FILM_DOCUMENT_ID }, true)
})

import { insertVoiceoverIntoEditor, listNarrationPlacements } from './insertVoiceover'

const PROJECT_ID = '00000000-0000-4000-8000-000000000001'
const FILM_DOCUMENT_ID = '00000000-0000-4000-8000-000000000011'
const ACT_ONE = '00000000-0000-4000-8000-000000000020'
const ACT_TWO = '00000000-0000-4000-8000-000000000021'
const REVISION_ID = '00000000-0000-4000-8000-000000000030'
const VO_TRACK_ID = 'track-vo'
const NOW = '2026-08-24T12:00:00.000Z'

/** A document with two acts on the Film timeline and a shared, unmanaged VO track. */
function filmDocument(
  voClips: Array<{ start: number; duration: number; voKey?: string | null }>
): EditorDocument {
  const document = createEmptyDocument(PROJECT_ID)
  document.timeline.tracks = [
    ...document.timeline.tracks,
    {
      id: VO_TRACK_ID,
      type: 'audio',
      name: 'VO',
      muted: false,
      locked: false,
      assemblyManaged: false
    }
  ]
  document.timeline.markers = [
    { id: 'marker-act-1', kind: 'act', refId: ACT_ONE, name: 'Act I', time: 0 },
    { id: 'marker-act-2', kind: 'act', refId: ACT_TWO, name: 'Act II', time: 60 }
  ]
  document.timeline.clips = voClips.map((spec, index) => {
    const clip: AudioClip = {
      id: `vo-${index}`,
      trackId: VO_TRACK_ID,
      timelineStart: spec.start,
      linkId: null,
      slotId: null,
      kind: 'audio',
      source: { revisionId: REVISION_ID },
      sourceIn: 0,
      sourceOut: spec.duration,
      speed: 1,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
      muted: false,
      segmentId: null,
      voKey: spec.voKey ?? null
    }
    return clip
  })
  return document
}

function savedDocument(): EditorDocument {
  const body = ipc.saveEditorDocumentById.mock.calls[0]?.[0]?.body as string
  return parseEditorDocument(body)
}

function place(actId: string, durationSeconds: number) {
  return insertVoiceoverIntoEditor({
    projectId: PROJECT_ID,
    actId,
    revisionId: REVISION_ID,
    durationSeconds,
    label: 'Act — voiceover'
  })
}

function placeKeyed(actId: string, durationSeconds: number, voKey: string) {
  return insertVoiceoverIntoEditor({
    projectId: PROJECT_ID,
    actId,
    revisionId: REVISION_ID,
    durationSeconds,
    label: 'Act — voiceover',
    voKey
  })
}

beforeEach(() => {
  for (const mock of Object.values(ipc)) mock.mockReset()
  ipc.listEditorDocuments.mockResolvedValue({
    documents: [
      {
        id: FILM_DOCUMENT_ID,
        name: 'Film',
        scopeType: 'film',
        scopeId: null,
        revision: 1,
        createdAt: NOW,
        updatedAt: NOW
      }
    ]
  })
  ipc.saveEditorDocumentById.mockResolvedValue({ revision: 2 })
})

describe('insertVoiceoverIntoEditor', () => {
  it.each(['inner voice', 'dialogue'])(
    'leaves automatic narration pending over %s without changing Film',
    async (mode) => {
      const existing = filmDocument([])
      existing.timeline.tracks.push({
        id: 'inner',
        type: 'audio',
        name: 'Monologue',
        assemblyManaged: false,
        muted: false,
        locked: false
      })
      existing.timeline.clips = [
        { ...filmDocument([{ start: 0, duration: 4 }]).timeline.clips[0]!, trackId: 'inner' }
      ]
      if (mode === 'dialogue') {
        existing.timeline.clips = [
          {
            id: 'dialogue-shot',
            kind: 'placeholder',
            slotId: REVISION_ID,
            trackId: existing.timeline.tracks.find(
              (track) => track.type === 'video' && track.assemblyManaged
            )!.id,
            timelineStart: 0,
            duration: 10,
            label: 'Dialogue',
            linkId: null
          }
        ]
      }
      ipc.getEditorDocumentById.mockResolvedValue({
        body: serializeEditorDocument(existing),
        revision: 1
      })
      ipc.getStoryboard.mockResolvedValue({
        draft:
          mode === 'dialogue'
            ? {
                acts: [
                  { scenes: [{ clips: [{ appliedSlotId: REVISION_ID, dialogue: 'Mara: Wait.' }] }] }
                ]
              }
            : null
      })
      const result = await insertVoiceoverIntoEditor({
        projectId: PROJECT_ID,
        actId: ACT_ONE,
        revisionId: REVISION_ID,
        durationSeconds: 8,
        label: 'Automatic narration',
        voKey: ACT_ONE,
        preserveExisting: true,
        avoidSpeechOverlap: true
      })
      expect(result.placed).toBe(false)
      expect(result.preserved).not.toBe(true)
      expect(result.reason).toContain('Narration left pending')
      const store = await documentCoordinator.open({
        projectId: PROJECT_ID,
        documentId: FILM_DOCUMENT_ID
      })
      expect(store.getState().doc).toEqual(parseEditorDocument(serializeEditorDocument(existing)))
      expect(ipc.saveEditorDocumentById).not.toHaveBeenCalled()
    }
  )
  it('recognizes manual VO for pending/automatic recovery and preserves it inside the placement write', async () => {
    const existing = filmDocument([{ start: 5, duration: 10 }])
    ipc.getEditorDocumentById.mockResolvedValue({
      body: serializeEditorDocument(existing),
      revision: 1
    })
    expect(await listNarrationPlacements(PROJECT_ID)).toEqual(new Set([ACT_ONE]))
    const result = await insertVoiceoverIntoEditor({
      projectId: PROJECT_ID,
      actId: ACT_ONE,
      revisionId: REVISION_ID,
      durationSeconds: 8,
      label: 'Recovered narration',
      voKey: ACT_ONE,
      preserveExisting: true
    })
    expect(result).toMatchObject({ timelineStart: 5, durationSeconds: 10, replaced: false })
    const store = await documentCoordinator.open({
      projectId: PROJECT_ID,
      documentId: FILM_DOCUMENT_ID
    })
    expect(store.getState().doc).toEqual(parseEditorDocument(serializeEditorDocument(existing)))
  })

  it("ignores a later act's narration and lands at this act's marker", async () => {
    // Act II already has narration at 60–70s; Act I's marker is still free.
    ipc.getEditorDocumentById.mockResolvedValue({
      body: serializeEditorDocument(filmDocument([{ start: 60, duration: 10 }])),
      revision: 1
    })

    const result = await place(ACT_ONE, 5)

    expect(result).toMatchObject({ trackName: 'VO', timelineStart: 0, durationSeconds: 5 })
    const placed = savedDocument().timeline.clips.find((c) => c.id !== 'vo-0')
    expect(placed?.timelineStart).toBe(0)
  })

  it("stacks after narration already inside the act's own span", async () => {
    ipc.getEditorDocumentById.mockResolvedValue({
      body: serializeEditorDocument(
        filmDocument([
          { start: 0, duration: 8 },
          { start: 60, duration: 10 }
        ])
      ),
      revision: 1
    })

    await expect(place(ACT_ONE, 5)).resolves.toMatchObject({ timelineStart: 8, replaced: false })
    expect(savedDocument().timeline.clips.at(-1)).toMatchObject({ voKey: null })
  })

  it('replaces an existing keyed narration without rippling the track', async () => {
    ipc.getEditorDocumentById.mockResolvedValue({
      body: serializeEditorDocument(
        filmDocument([
          { start: 0, duration: 8, voKey: ACT_ONE },
          { start: 60, duration: 10, voKey: ACT_TWO }
        ])
      ),
      revision: 1
    })

    await expect(placeKeyed(ACT_ONE, 5, ACT_ONE)).resolves.toMatchObject({
      timelineStart: 0,
      replaced: true
    })
    const clips = savedDocument().timeline.clips
    expect(clips.filter((clip) => clip.kind === 'audio' && clip.voKey === ACT_ONE)).toHaveLength(1)
    expect(clips.find((clip) => clip.id === 'vo-1')?.timelineStart).toBe(60)
  })

  it('rechecks recovery against the live document and preserves an edited keyed take', async () => {
    ipc.getEditorDocumentById.mockResolvedValue({
      body: serializeEditorDocument(filmDocument([{ start: 12, duration: 4, voKey: ACT_ONE }])),
      revision: 1
    })
    const result = await insertVoiceoverIntoEditor({
      projectId: PROJECT_ID,
      actId: ACT_ONE,
      revisionId: REVISION_ID,
      durationSeconds: 9,
      label: 'Recovered narration',
      voKey: ACT_ONE,
      preserveExisting: true
    })
    expect(result).toMatchObject({ timelineStart: 12, durationSeconds: 4, replaced: false })
    expect(ipc.saveEditorDocumentById).not.toHaveBeenCalled()
  })

  it('still clears a later act’s clip when the narration is long enough to reach it', async () => {
    ipc.getEditorDocumentById.mockResolvedValue({
      body: serializeEditorDocument(filmDocument([{ start: 60, duration: 10 }])),
      revision: 1
    })

    // 70s of narration from 0 would run straight through the 60–70s clip.
    await expect(place(ACT_ONE, 70)).resolves.toMatchObject({ timelineStart: 70 })
  })

  it('lands the last act at its own marker, past everything before it', async () => {
    ipc.getEditorDocumentById.mockResolvedValue({
      body: serializeEditorDocument(filmDocument([{ start: 0, duration: 8 }])),
      revision: 1
    })

    await expect(place(ACT_TWO, 5)).resolves.toMatchObject({ timelineStart: 60 })
  })

  it('creates the unmanaged VO track when the timeline has none', async () => {
    const document = filmDocument([])
    document.timeline.tracks = document.timeline.tracks.filter((t) => t.id !== VO_TRACK_ID)
    ipc.getEditorDocumentById.mockResolvedValue({
      body: serializeEditorDocument(document),
      revision: 1
    })

    await expect(place(ACT_TWO, 5)).resolves.toMatchObject({ timelineStart: 60 })
    const track = savedDocument().timeline.tracks.find((t) => t.name === 'VO')
    expect(track).toMatchObject({ type: 'audio', assemblyManaged: false })
  })

  it('refuses an act that is not on the Film timeline', async () => {
    ipc.getEditorDocumentById.mockResolvedValue({
      body: serializeEditorDocument(filmDocument([])),
      revision: 1
    })

    await expect(place('00000000-0000-4000-8000-0000000000ff', 5)).rejects.toThrow(
      /not on the Film timeline yet/
    )
    expect(ipc.saveEditorDocumentById).not.toHaveBeenCalled()
  })
})
