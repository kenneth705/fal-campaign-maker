import { describe, expect, it } from 'vitest'
import type { AudioDialogueSegment } from '../domain/audio-disassembly'
import { type EditorDocument, type TextClip } from './document'
import { applyOp } from './ops'
import { buildCaptionSeedOps } from './seedCaptions'
import { audio, doc, textClip } from './test-fixtures'

const SEGMENT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SEGMENT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CHARACTER_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const DISASSEMBLY_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

function segment(partial: Partial<AudioDialogueSegment> & { id: string }): AudioDialogueSegment {
  return {
    disassemblyId: DISASSEMBLY_ID,
    idx: 0,
    startSeconds: 0,
    endSeconds: 1,
    speakerKey: 'speaker_0',
    text: 'Hello',
    characterId: CHARACTER_A,
    ...partial
  }
}

function uuidMint(): () => string {
  let counter = 0
  return () => {
    counter += 1
    return `00000000-0000-4000-8000-${counter.toString().padStart(12, '0')}`
  }
}

function applyOps(document: EditorDocument, ops: ReturnType<typeof buildCaptionSeedOps>['ops']) {
  return ops.reduce((current, op) => applyOp(current, op), document)
}

describe('buildCaptionSeedOps', () => {
  it('creates a caption track and fresh captions in op order', () => {
    const document = doc({
      clips: [
        audio({
          id: 'a1',
          segmentId: SEGMENT_A,
          timelineStart: 2,
          sourceIn: 1,
          sourceOut: 5,
          speed: 2
        }),
        audio({ id: 'a2', trackId: 'track-a2', segmentId: SEGMENT_B, timelineStart: 5 })
      ]
    })
    const result = buildCaptionSeedOps({
      document,
      segments: [segment({ id: SEGMENT_A }), segment({ id: SEGMENT_B, text: 'World' })],
      mintId: uuidMint()
    })

    expect(result.ops.map((op) => op.type)).toEqual(['addTrack', 'insertClips'])
    expect(result.created).toBe(2)
    const addTrack = result.ops[0]
    expect(addTrack).toMatchObject({
      type: 'addTrack',
      index: 0,
      track: { type: 'text', name: 'Captions', assemblyManaged: false }
    })
    const inserted = result.ops[1]
    expect(inserted).toMatchObject({ type: 'insertClips', overwrite: false })
    if (inserted?.type !== 'insertClips') throw new Error('Expected insertClips')
    expect(inserted.clips[0]).toMatchObject({
      kind: 'text',
      timelineStart: 2,
      duration: 2,
      role: 'caption',
      content: 'Hello',
      position: { x: 0.5, y: 0.9 },
      segmentId: SEGMENT_A,
      characterId: CHARACTER_A,
      style: { fontFamily: 'Inter', fontSize: 48, fontWeight: 'bold' }
    })
  })

  it('reuses the first text track and spans split clips by their union', () => {
    const base = doc()
    const textTrack = {
      id: 'track-text',
      type: 'text' as const,
      name: 'Titles',
      muted: false,
      locked: false,
      assemblyManaged: false
    }
    const document = doc({
      tracks: [...base.timeline.tracks, textTrack],
      clips: [
        audio({ id: 'a1', segmentId: SEGMENT_A, timelineStart: 4, sourceIn: 0, sourceOut: 1 }),
        audio({ id: 'a2', segmentId: SEGMENT_A, timelineStart: 1, sourceIn: 2, sourceOut: 4 })
      ]
    })
    const result = buildCaptionSeedOps({
      document,
      segments: [segment({ id: SEGMENT_A })],
      mintId: uuidMint()
    })

    expect(result.ops.map((op) => op.type)).toEqual(['insertClips'])
    const inserted = result.ops[0]
    if (inserted?.type !== 'insertClips') throw new Error('Expected insertClips')
    expect(inserted.clips[0]).toMatchObject({
      trackId: 'track-text',
      timelineStart: 1,
      duration: 4
    })
  })

  it('reaches a fixed point after applying its ops', () => {
    const document = doc({ clips: [audio({ id: 'a1', segmentId: SEGMENT_A })] })
    const segments = [segment({ id: SEGMENT_A })]
    const seeded = buildCaptionSeedOps({ document, segments, mintId: uuidMint() })
    const applied = applyOps(document, seeded.ops)
    const rerun = buildCaptionSeedOps({ document: applied, segments, mintId: uuidMint() })

    expect(rerun).toMatchObject({ ops: [], created: 0, updated: 0, removedStale: 0 })
  })

  it('retimes and retexts while preserving caption identity and presentation', () => {
    const style = { ...textClip({ id: 'shape' }).style, color: '#abcdef', fontSize: 72 }
    const caption = textClip({
      id: 'caption-1',
      trackId: 'track-text',
      role: 'caption',
      segmentId: SEGMENT_A,
      characterId: null,
      style,
      position: { x: 0.25, y: 0.75 }
    })
    const document = withTextTrack([
      audio({ id: 'a1', segmentId: SEGMENT_A, timelineStart: 7, sourceOut: 3 }),
      caption
    ])
    const result = buildCaptionSeedOps({
      document,
      segments: [segment({ id: SEGMENT_A, text: 'Changed' })],
      mintId: uuidMint()
    })

    expect(result.ops.map((op) => op.type)).toEqual(['removeClips', 'insertClips'])
    expect(result.updated).toBe(1)
    const applied = applyOps(document, result.ops)
    const rebuilt = applied.timeline.clips.find((clip) => clip.id === caption.id) as TextClip
    expect(rebuilt).toMatchObject({
      id: 'caption-1',
      timelineStart: 7,
      duration: 3,
      content: 'Changed',
      characterId: CHARACTER_A,
      style,
      position: { x: 0.25, y: 0.75 }
    })
  })

  it('removes stale captions but leaves hand-made captions untouched', () => {
    const stale = textClip({ id: 'stale', role: 'caption', segmentId: SEGMENT_A })
    const handmade = textClip({ id: 'handmade', role: 'caption', segmentId: null })
    const result = buildCaptionSeedOps({
      document: withTextTrack([stale, handmade]),
      segments: [segment({ id: SEGMENT_A })],
      mintId: uuidMint()
    })

    expect(result.removedStale).toBe(1)
    expect(result.ops).toEqual([{ type: 'removeClips', clipIds: ['stale'], ripple: false }])
  })

  it('reports audio clips whose segment is missing and seeds nothing for them', () => {
    const document = doc({ clips: [audio({ id: 'a1', segmentId: SEGMENT_A })] })
    const result = buildCaptionSeedOps({ document, segments: [], mintId: uuidMint() })

    expect(result).toEqual({
      ops: [],
      created: 0,
      updated: 0,
      removedStale: 0,
      missingSegmentIds: [SEGMENT_A]
    })
  })

  it('orders add, remove, and insert as one compact batch', () => {
    const stale = textClip({ id: 'stale', role: 'caption', segmentId: SEGMENT_B })
    const document = doc({
      clips: [audio({ id: 'a1', segmentId: SEGMENT_A }), stale]
    })
    const result = buildCaptionSeedOps({
      document,
      segments: [segment({ id: SEGMENT_A })],
      mintId: uuidMint()
    })

    expect(result.ops.map((op) => op.type)).toEqual(['addTrack', 'removeClips', 'insertClips'])
  })

  it('stacks overlapping cues onto extra caption lanes instead of throwing', () => {
    // Diarization crosstalk / stacked videos: two segments overlapping in
    // timeline time must not collide into INSERT_OVERLAP on one text track.
    const document = doc({
      clips: [
        audio({ id: 'a1', segmentId: SEGMENT_A, timelineStart: 0, sourceOut: 4 }),
        audio({ id: 'a2', trackId: 'track-a2', segmentId: SEGMENT_B, timelineStart: 2, sourceOut: 4 })
      ]
    })
    const result = buildCaptionSeedOps({
      document,
      segments: [segment({ id: SEGMENT_A }), segment({ id: SEGMENT_B, text: 'Crosstalk' })],
      mintId: uuidMint()
    })

    const trackOps = result.ops.filter((op) => op.type === 'addTrack')
    expect(trackOps.map((op) => op.type === 'addTrack' && op.track.name)).toEqual([
      'Captions',
      'Captions 2'
    ])
    expect(trackOps.map((op) => op.type === 'addTrack' && op.index)).toEqual([0, 1])
    // The whole batch must APPLY cleanly — that is the point of the lanes.
    const applied = applyOps(document, result.ops)
    const captions = applied.timeline.clips.filter(
      (clip): clip is TextClip => clip.kind === 'text'
    )
    expect(new Set(captions.map((clip) => clip.trackId)).size).toBe(2)
    // Fixed point holds across lanes too.
    expect(
      buildCaptionSeedOps({
        document: applied,
        segments: [segment({ id: SEGMENT_A }), segment({ id: SEGMENT_B, text: 'Crosstalk' })],
        mintId: uuidMint()
      }).ops
    ).toEqual([])
  })

  it('routes a seeded caption around a hand-made caption occupying its span', () => {
    const handMade = textClip({
      id: 'hand',
      trackId: 'track-text',
      role: 'caption',
      timelineStart: 0,
      duration: 10
    })
    const document = withTextTrack([
      audio({ id: 'a1', segmentId: SEGMENT_A, timelineStart: 2, sourceOut: 2 }),
      handMade
    ])
    const result = buildCaptionSeedOps({
      document,
      segments: [segment({ id: SEGMENT_A })],
      mintId: uuidMint()
    })

    // Hand-made caption untouched; the seeded one gets a fresh lane.
    expect(result.ops.map((op) => op.type)).toEqual(['addTrack', 'insertClips'])
    const applied = applyOps(document, result.ops)
    expect(applied.timeline.clips.find((clip) => clip.id === 'hand')).toMatchObject({
      trackId: 'track-text',
      timelineStart: 0
    })
    const seeded = applied.timeline.clips.find(
      (clip): clip is TextClip => clip.kind === 'text' && clip.segmentId === SEGMENT_A
    )
    expect(seeded).toBeDefined()
    expect(seeded!.trackId).not.toBe('track-text')
  })
})

function withTextTrack(clips: EditorDocument['timeline']['clips']): EditorDocument {
  const base = doc()
  return doc({
    tracks: [
      ...base.timeline.tracks,
      {
        id: 'track-text',
        type: 'text',
        name: 'Captions',
        muted: false,
        locked: false,
        assemblyManaged: false
      }
    ],
    clips
  })
}
