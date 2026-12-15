import { describe, expect, it } from 'vitest'
import { editorDocumentSchema, type AudioClip, type EditorDocument } from './document'
import { REDUB_TRACK_NAME, buildRedubPlacement, type RedubPlacementInput } from './redubPlacement'

const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const SEGMENT_A = '22222222-2222-4222-8222-222222222222'
const SEGMENT_B = '33333333-3333-4333-8333-333333333333'
const RESULT_A = '44444444-4444-4444-8444-444444444444'
const LINK = '55555555-5555-4555-8555-555555555555'

function mintIds(): () => string {
  let n = 0
  return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`
}

function makeDoc(clips: unknown[], extraTracks: unknown[] = []): EditorDocument {
  return editorDocumentSchema.parse({
    schemaVersion: 2,
    projectId: PROJECT_ID,
    settings: { width: 1920, height: 1080, fps: 30 },
    timeline: {
      id: 'timeline-1',
      tracks: [
        { id: 'track-v1', type: 'video', name: 'V1', assemblyManaged: true },
        { id: 'track-dlg', type: 'audio', name: 'Dialogue', assemblyManaged: false },
        ...extraTracks
      ],
      clips,
      transitions: [],
      markers: []
    }
  })
}

/** A dialogue stem clip cut per segment, the disassembly placement shape. */
function dialogueClip(input: {
  id: string
  segmentId: string
  timelineStart: number
  sourceIn: number
  sourceOut: number
  speed?: number
  muted?: boolean
  trackId?: string
}): Record<string, unknown> {
  return {
    kind: 'audio',
    id: input.id,
    trackId: input.trackId ?? 'track-dlg',
    timelineStart: input.timelineStart,
    linkId: LINK,
    slotId: null,
    source: { revisionId: '66666666-6666-4666-8666-666666666666' },
    sourceIn: input.sourceIn,
    sourceOut: input.sourceOut,
    speed: input.speed ?? 1,
    volume: 0.8,
    fadeIn: 0.1,
    fadeOut: 0.2,
    muted: input.muted ?? false,
    segmentId: input.segmentId
  }
}

const inputA = (overrides: Partial<RedubPlacementInput> = {}): RedubPlacementInput => ({
  redubId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  segmentId: SEGMENT_A,
  segmentStartSeconds: 2,
  segmentEndSeconds: 5,
  resultRevisionId: RESULT_A,
  outputDurationSeconds: 3,
  ...overrides
})

describe('buildRedubPlacement', () => {
  it('mints one Redub track, mirrors the dialogue clip into redub source space, mutes the original', () => {
    const doc = makeDoc([
      dialogueClip({ id: 'clip-1', segmentId: SEGMENT_A, timelineStart: 10, sourceIn: 2, sourceOut: 5 })
    ])
    const result = buildRedubPlacement(doc, [inputA()], new Set<string>(), mintIds())
    expect(result.placedRedubIds).toEqual(['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'])
    expect(result.segmentsWithoutClips).toEqual([])

    const track = result.doc.timeline.tracks.find((t) => t.name === REDUB_TRACK_NAME)
    expect(track).toBeTruthy()
    expect(track!.assemblyManaged).toBe(false)

    const redub = result.doc.timeline.clips.find(
      (c): c is AudioClip => c.kind === 'audio' && c.trackId === track!.id
    )!
    // Segment starts at stem 2s → redub file starts at 0.
    expect(redub.sourceIn).toBe(0)
    expect(redub.sourceOut).toBe(3)
    expect(redub.timelineStart).toBe(10)
    expect(redub.linkId).toBe(LINK)
    expect(redub.segmentId).toBe(SEGMENT_A)
    expect(redub.volume).toBe(0.8)
    expect(redub.fadeIn).toBe(0.1)
    expect(redub.muted).toBe(false)

    const original = result.doc.timeline.clips.find((c) => c.id === 'clip-1')!
    expect(original.kind === 'audio' && original.muted).toBe(true)
  })

  it('honors a trimmed original: window translates and timelineStart shifts by the trim', () => {
    // User trimmed the front: clip now starts 1s into the segment.
    const doc = makeDoc([
      dialogueClip({ id: 'clip-1', segmentId: SEGMENT_A, timelineStart: 11, sourceIn: 3, sourceOut: 4.5 })
    ])
    const result = buildRedubPlacement(doc, [inputA()], new Set<string>(), mintIds())
    const track = result.doc.timeline.tracks.find((t) => t.name === REDUB_TRACK_NAME)!
    const redub = result.doc.timeline.clips.find(
      (c): c is AudioClip => c.kind === 'audio' && c.trackId === track.id
    )!
    expect(redub.sourceIn).toBe(1)
    expect(redub.sourceOut).toBe(2.5)
    expect(redub.timelineStart).toBe(11)
  })

  it('places any take the conversion drift tolerance accepted (EL worst case)', () => {
    // ElevenLabs tolerance is 0.35s — a take 0.3s SHORT of its 3s segment
    // passed the duration check, so placement's coverage slack must accept it
    // too (with the fixed 0.2s epsilon this row sat succeeded-but-unplaceable).
    const doc = makeDoc([
      dialogueClip({ id: 'clip-1', segmentId: SEGMENT_A, timelineStart: 10, sourceIn: 2, sourceOut: 5 })
    ])
    const result = buildRedubPlacement(
      doc,
      [inputA({ outputDurationSeconds: 2.7 })],
      new Set<string>(),
      mintIds()
    )
    expect(result.partiallyCovered).toEqual([])
    expect(result.placedRedubIds).toEqual(['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'])
    const track = result.doc.timeline.tracks.find((t) => t.name === REDUB_TRACK_NAME)!
    const redub = result.doc.timeline.clips.find(
      (c): c is AudioClip => c.kind === 'audio' && c.trackId === track.id
    )!
    // The clip clamps to the shorter take; the original still mutes.
    expect(redub.sourceOut).toBeCloseTo(2.7, 5)
    const original = result.doc.timeline.clips.find((c) => c.id === 'clip-1')!
    expect(original.kind === 'audio' && original.muted).toBe(true)
  })

  it('clamps to the redub output duration and skips sub-minimum slivers', () => {
    // Output came back marginally shorter than the segment window.
    const doc = makeDoc([
      dialogueClip({ id: 'clip-1', segmentId: SEGMENT_A, timelineStart: 0, sourceIn: 2, sourceOut: 5 })
    ])
    const result = buildRedubPlacement(
      doc,
      [inputA({ outputDurationSeconds: 2.9 })],
      new Set<string>(),
      mintIds()
    )
    const track = result.doc.timeline.tracks.find((t) => t.name === REDUB_TRACK_NAME)!
    const redub = result.doc.timeline.clips.find(
      (c): c is AudioClip => c.kind === 'audio' && c.trackId === track.id
    )!
    expect(redub.sourceOut).toBeCloseTo(2.9, 9)

    // A clip entirely past the output duration produces nothing.
    const sliverDoc = makeDoc([
      dialogueClip({ id: 'clip-1', segmentId: SEGMENT_A, timelineStart: 0, sourceIn: 4.96, sourceOut: 5 })
    ])
    const sliver = buildRedubPlacement(
      sliverDoc,
      [inputA({ outputDurationSeconds: 2.9 })],
      new Set<string>(),
      mintIds()
    )
    expect(sliver.placedRedubIds).toEqual([])
    expect(sliver.segmentsWithoutClips).toEqual([SEGMENT_A])
  })

  it('re-run replaces previous redub clips for the segment only, and reuses the track', () => {
    const doc = makeDoc([
      dialogueClip({ id: 'clip-1', segmentId: SEGMENT_A, timelineStart: 10, sourceIn: 2, sourceOut: 5, muted: true })
    ])
    const first = buildRedubPlacement(doc, [inputA()], new Set<string>(), mintIds())
    const track = first.doc.timeline.tracks.find((t) => t.name === REDUB_TRACK_NAME)!
    const firstRedub = first.doc.timeline.clips.find(
      (c) => c.kind === 'audio' && c.trackId === track.id
    )!

    const second = buildRedubPlacement(
      first.doc,
      [inputA({ resultRevisionId: '77777777-7777-4777-8777-777777777777' })],
      new Set([RESULT_A]),
      mintIds()
    )
    const tracks = second.doc.timeline.tracks.filter((t) => t.name === REDUB_TRACK_NAME)
    expect(tracks).toHaveLength(1)
    const redubs = second.doc.timeline.clips.filter(
      (c): c is AudioClip => c.kind === 'audio' && c.trackId === track.id
    )
    expect(redubs).toHaveLength(1)
    expect(redubs[0]!.id).not.toBe(firstRedub.id)
    expect(redubs[0]!.source.revisionId).toBe('77777777-7777-4777-8777-777777777777')
  })

  it('reports segments with no clip on the timeline and leaves other clips alone', () => {
    const doc = makeDoc([
      dialogueClip({ id: 'clip-1', segmentId: SEGMENT_A, timelineStart: 10, sourceIn: 2, sourceOut: 5 })
    ])
    const result = buildRedubPlacement(
      doc,
      [
        inputA(),
        inputA({
          redubId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          segmentId: SEGMENT_B,
          segmentStartSeconds: 8,
          segmentEndSeconds: 9
        })
      ],
      new Set<string>(),
      mintIds()
    )
    expect(result.placedRedubIds).toEqual(['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'])
    expect(result.segmentsWithoutClips).toEqual([SEGMENT_B])
  })

  it('SKIPS an original extending beyond the redub span instead of muting it', () => {
    // Clip covers stem [1,5] but the segment is [2,5]: muting would silence
    // the real audio in [1,2]. The clip must be left untouched and reported.
    const doc = makeDoc([
      dialogueClip({ id: 'clip-1', segmentId: SEGMENT_A, timelineStart: 9, sourceIn: 1, sourceOut: 5 })
    ])
    const result = buildRedubPlacement(doc, [inputA()], new Set<string>(), mintIds())
    expect(result.placedRedubIds).toEqual([])
    expect(result.partiallyCovered).toEqual([SEGMENT_A])
    expect(result.segmentsWithoutClips).toEqual([])
    const original = result.doc.timeline.clips.find((c) => c.id === 'clip-1')!
    expect(original.kind === 'audio' && original.muted).toBe(false)
    expect(
      result.doc.timeline.clips.filter(
        (c) => c.kind === 'audio' && c.trackId !== 'track-dlg'
      )
    ).toHaveLength(0)
  })

  it('never removes a user clip that merely carries the segmentId on the Redub track', () => {
    const doc = makeDoc([
      dialogueClip({ id: 'clip-1', segmentId: SEGMENT_A, timelineStart: 10, sourceIn: 2, sourceOut: 5 })
    ])
    const first = buildRedubPlacement(doc, [inputA()], new Set<string>(), mintIds())
    const track = first.doc.timeline.tracks.find((t) => t.name === REDUB_TRACK_NAME)!
    // The user copies a STEM clip onto the Redub track at a free spot: same
    // segmentId, but its source is the stem revision — not a redub asset.
    const withUserClip: EditorDocument = {
      ...first.doc,
      timeline: {
        ...first.doc.timeline,
        clips: [
          ...first.doc.timeline.clips,
          {
            kind: 'audio',
            id: 'user-copy',
            trackId: track.id,
            timelineStart: 100,
            linkId: null,
            slotId: null,
            source: { revisionId: '66666666-6666-4666-8666-666666666666' },
            sourceIn: 2,
            sourceOut: 5,
            speed: 1,
            volume: 1,
            fadeIn: 0,
            fadeOut: 0,
            muted: false,
            segmentId: SEGMENT_A
          }
        ]
      }
    }
    const second = buildRedubPlacement(
      withUserClip,
      [inputA({ resultRevisionId: '77777777-7777-4777-8777-777777777777' })],
      new Set([RESULT_A]),
      mintIds()
    )
    expect(second.doc.timeline.clips.some((c) => c.id === 'user-copy')).toBe(true)
    // The genuine old redub clip (playing RESULT_A) is gone.
    expect(
      second.doc.timeline.clips.some(
        (c) => c.kind === 'audio' && c.source.revisionId === RESULT_A
      )
    ).toBe(false)
  })

  it('mirrors speed-adjusted clips: timeline shift divides by speed', () => {
    const doc = makeDoc([
      dialogueClip({
        id: 'clip-1',
        segmentId: SEGMENT_A,
        timelineStart: 20,
        sourceIn: 1.9,
        sourceOut: 5,
        speed: 2
      })
    ])
    const result = buildRedubPlacement(doc, [inputA()], new Set<string>(), mintIds())
    const track = result.doc.timeline.tracks.find((t) => t.name === REDUB_TRACK_NAME)!
    const redub = result.doc.timeline.clips.find(
      (c): c is AudioClip => c.kind === 'audio' && c.trackId === track.id
    )!
    // Clip covers stem [1.9,5] (within the coverage slack), segment [2,5] →
    // clamp to stem 2 = +0.1s of source, at speed 2 that is +0.05 timeline s.
    expect(redub.timelineStart).toBeCloseTo(20.05, 9)
    expect(redub.sourceIn).toBe(0)
    expect(redub.sourceOut).toBe(3)
    expect(redub.speed).toBe(2)
  })
})
