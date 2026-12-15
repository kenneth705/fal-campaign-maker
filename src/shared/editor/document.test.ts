import { describe, expect, it } from 'vitest'
import {
  createEmptyDocument,
  editorDocumentSchema,
  imageClipSchema,
  maskSchema,
  parseEditorDocument,
  serializeEditorDocument,
  textClipSchema
} from './document'
import { validateDocument } from './query'
import { PROJECT_ID, REVISION_A, SLOT_ID, audio, doc, image, placeholder, textClip, video } from './test-fixtures'

describe('editor document schema', () => {
  it('creates a valid empty document', () => {
    const document = createEmptyDocument(PROJECT_ID)
    expect(document.projectId).toBe(PROJECT_ID)
    expect(document.timeline.tracks).toHaveLength(2)
    expect(document.timeline.tracks[0]?.assemblyManaged).toBe(true)
    expect(validateDocument(document)).toEqual([])
  })

  it('round-trips through serialize/parse', () => {
    const original = doc({
      clips: [video({ id: 'v1' }), audio({ id: 'a1' })],
      markers: [{ id: 'm1', kind: 'act', refId: 'act-1', name: 'Act 1', time: 0 }]
    })
    const parsed = parseEditorDocument(serializeEditorDocument(original))
    expect(parsed).toEqual(original)
  })

  it('rejects invalid JSON and unknown keys loudly', () => {
    expect(() => parseEditorDocument('not json')).toThrow(/not valid JSON/)
    const withUnknown = { ...createEmptyDocument(PROJECT_ID), rogue: true }
    expect(() => editorDocumentSchema.parse(withUnknown)).toThrow()
  })

  it('rejects a non-uuid projectId and wrong schemaVersion', () => {
    expect(() =>
      editorDocumentSchema.parse({ ...createEmptyDocument(PROJECT_ID), projectId: 'editor-123' })
    ).toThrow()
    // The v2 migration moved the future-version boundary to schemaVersion 3.
    expect(() =>
      parseEditorDocument(JSON.stringify({ ...createEmptyDocument(PROJECT_ID), schemaVersion: 3 }))
    ).toThrow('Editor document schemaVersion 3 was created by a newer version of fal Movie Maker')
  })

  it('rejects volume outside 0..1 — there is no percent scale', () => {
    expect(() =>
      editorDocumentSchema.parse(doc({ clips: [audio({ id: 'a1', volume: 50 as never })] }))
    ).toThrow()
  })
})

describe('validateDocument', () => {
  it('flags overlapping clips on one track', () => {
    const document = doc({
      clips: [video({ id: 'v1' }), video({ id: 'v2', timelineStart: 3 })]
    })
    expect(validateDocument(document).join()).toMatch(/overlap/)
  })

  it('flags clips on the wrong track type', () => {
    const document = doc({ clips: [audio({ id: 'a1', trackId: 'track-v1' })] })
    expect(validateDocument(document).join()).toMatch(/audio.*video track/)
  })

  it('flags empty source ranges', () => {
    const document = doc({ clips: [video({ id: 'v1', sourceIn: 5, sourceOut: 5 })] })
    expect(validateDocument(document).join()).toMatch(/empty source range/)
  })

  it('flags broken link groups', () => {
    const singleton = doc({ clips: [video({ id: 'v1', linkId: 'link-1' })] })
    expect(validateDocument(singleton).join()).toMatch(/fewer than two members/)

    const twoVideos = doc({
      clips: [
        video({ id: 'v1', linkId: 'link-1' }),
        video({ id: 'v2', trackId: 'track-v2', linkId: 'link-1' })
      ]
    })
    expect(validateDocument(twoVideos).join()).toMatch(/more than one video/)

    const withPlaceholder = doc({
      clips: [placeholder({ id: 'p1', linkId: 'link-1' }), audio({ id: 'a1', linkId: 'link-1' })]
    })
    expect(validateDocument(withPlaceholder).join()).toMatch(/placeholder/)
  })

  it('flags transitions whose cut is gone or too long', () => {
    const document = doc({
      clips: [video({ id: 'v1' }), video({ id: 'v2', timelineStart: 8 })],
      transitions: [
        {
          id: 't1',
          trackId: 'track-v1',
          leftClipId: 'v1',
          rightClipId: 'v2',
          type: 'dissolve',
          duration: 0.5
        }
      ]
    })
    expect(validateDocument(document).join()).toMatch(/not adjacent/)

    const adjacent = doc({
      clips: [video({ id: 'v1' }), video({ id: 'v2', timelineStart: 5 })],
      transitions: [
        {
          id: 't1',
          trackId: 'track-v1',
          leftClipId: 'v1',
          rightClipId: 'v2',
          type: 'wipe-left',
          duration: 9
        }
      ]
    })
    expect(validateDocument(adjacent).join()).toMatch(/longer than its shorter clip/)
  })

  it('flags assembly markers without refId and duplicate managed tracks', () => {
    const marker = doc({ markers: [{ id: 'm1', kind: 'scene', name: 'S', time: 0 }] })
    expect(validateDocument(marker).join()).toMatch(/missing its refId/)

    const base = createEmptyDocument(PROJECT_ID)
    const managed = doc({
      tracks: [
        ...base.timeline.tracks,
        {
          id: 'track-v2',
          type: 'video',
          name: 'V2',
          muted: false,
          locked: false,
          assemblyManaged: true
        }
      ]
    })
    expect(validateDocument(managed).join()).toMatch(/More than one assembly-managed video/)
  })
})

describe('editor document schema v2', () => {
  it('upgrades a v1 body and injects all new defaults', () => {
    const v1 = {
      schemaVersion: 1,
      projectId: PROJECT_ID,
      timeline: {
        id: 'timeline-1',
        tracks: [
          { id: 'track-v1', type: 'video', name: 'V1', assemblyManaged: true },
          { id: 'track-a1', type: 'audio', name: 'A1', assemblyManaged: true }
        ],
        clips: [{
          kind: 'video', id: 'v1', trackId: 'track-v1', timelineStart: 0,
          source: { revisionId: REVISION_A }, sourceIn: 0, sourceOut: 5
        }],
        transitions: [],
        markers: []
      },
      settings: {}
    }
    const parsed = parseEditorDocument(JSON.stringify(v1))
    expect(parsed.schemaVersion).toBe(2)
    expect(parsed.timeline.clips[0]).toMatchObject({
      opacity: 1, flipH: false, flipV: false, colorCorrection: null, masks: []
    })
  })

  it('round-trips v2 byte-stably and rejects future versions and unknown keys', () => {
    const once = parseEditorDocument(serializeEditorDocument(doc({ clips: [video({ id: 'v1' })] })))
    expect(serializeEditorDocument(once)).toBe(
      serializeEditorDocument(parseEditorDocument(serializeEditorDocument(once)))
    )
    expect(() => parseEditorDocument(JSON.stringify({ ...once, schemaVersion: 3 }))).toThrow(
      'Editor document schemaVersion 3 was created by a newer version of fal Movie Maker'
    )
    expect(() => parseEditorDocument(JSON.stringify({ ...once, rogue: true }))).toThrow()
  })

  it('parses an older audio clip without voKey and defaults it to null', () => {
    const body = JSON.parse(serializeEditorDocument(doc({ clips: [audio({ id: 'a1' })] })))
    delete body.timeline.clips[0].voKey

    const parsed = parseEditorDocument(JSON.stringify(body))

    expect(parsed.timeline.clips[0]).toMatchObject({ kind: 'audio', voKey: null })
  })

  it('enforces new field bounds while accepting empty text content', () => {
    expect(() => imageClipSchema.parse({ ...image({ id: 'i1' }), opacity: 1.01 })).toThrow()
    expect(() => maskSchema.parse({
      type: 'rectangle', id: 'm1', centerX: -0.01, centerY: 0.5, width: 1, height: 1
    })).toThrow()
    expect(textClipSchema.parse({ ...textClip({ id: 't1' }), content: '' }).content).toBe('')
    expect(() => textClipSchema.parse({ ...textClip({ id: 't1' }), position: { x: 1.1, y: 0.5 } })).toThrow()
  })

  it('validates text/image placement, provenance, links, managed tracks, and masks', () => {
    const baseTracks = doc().timeline.tracks
    const textTrack = {
      id: 'track-t1', type: 'text' as const, name: 'Text', muted: false, locked: false, assemblyManaged: false
    }
    expect(validateDocument(doc({ clips: [textClip({ id: 't1', trackId: 'track-v1' })] })).join()).toMatch(/text.*video track/)
    expect(validateDocument(doc({ tracks: [...baseTracks, textTrack], clips: [image({ id: 'i1', trackId: 'track-t1' })] })).join()).toMatch(/image.*text track/)
    expect(validateDocument(doc({ tracks: [...baseTracks, textTrack], clips: [textClip({ id: 't1', slotId: SLOT_ID })] })).join()).toMatch(/slotId/)
    expect(validateDocument(doc({
      tracks: [...baseTracks, textTrack],
      clips: [textClip({ id: 't1', linkId: 'link-1' }), audio({ id: 'a1', linkId: 'link-1' })]
    })).join()).toMatch(/non-media/)
    expect(validateDocument(doc({ tracks: [...baseTracks, { ...textTrack, assemblyManaged: true }] })).join()).toMatch(/must be video or audio/)
    const duplicateMasks = image({ id: 'i1', masks: [
      { type: 'rectangle', id: 'm1', centerX: 0.5, centerY: 0.5, width: 1, height: 1, feather: 0, inverted: false, rotation: 0 },
      { type: 'ellipse', id: 'm1', centerX: 0.5, centerY: 0.5, width: 1, height: 1, feather: 0, inverted: false, rotation: 0 }
    ] })
    expect(validateDocument(doc({ clips: [duplicateMasks] })).join()).toMatch(/duplicate mask/)
    const shortPath = image({ id: 'i2', masks: [{
      type: 'freeform', id: 'path', feather: 0, inverted: false, points: [], closed: true,
      centerX: 0.5, centerY: 0.5, rotation: 0, scale: 1
    }] })
    expect(validateDocument(doc({ clips: [shortPath] })).join()).toMatch(/fewer than three/)
  })
})
