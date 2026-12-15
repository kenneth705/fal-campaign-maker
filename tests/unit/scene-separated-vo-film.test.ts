import { describe, expect, it } from 'vitest'
import {
  createEmptyDocument,
  type AudioClip,
  type VideoClip
} from '../../src/shared/editor/document'
import {
  buildSeparatedSceneDocument,
  type SceneSwap
} from '../../tools/production/scene-separated-vo-film'
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
function fixture() {
  const doc = createEmptyDocument(uuid(1))
  const videoTrack = doc.timeline.tracks.find((t) => t.type === 'video')!.id,
    audioTrack = doc.timeline.tracks.find((t) => t.type === 'audio')!.id
  doc.timeline.tracks.push({
    id: 'inner',
    type: 'audio',
    name: 'Monologue',
    assemblyManaged: false,
    muted: false,
    locked: false
  })
  const lengths = [12.041667, 9.416667, 11.541667, 10.125, 9.416667]
  let cursor = 0
  const swaps: SceneSwap[] = lengths.map((duration, i) => {
    const slotId = uuid(10 + i),
      priorRevisionId = uuid(20 + i),
      revisionId = uuid(30 + i),
      start = cursor
    cursor += duration
    const video: VideoClip = {
      id: uuid(100 + i),
      kind: 'video',
      trackId: videoTrack,
      slotId,
      linkId: uuid(200 + i),
      timelineStart: start,
      source: { revisionId: priorRevisionId },
      sourceIn: 0,
      sourceOut: duration,
      speed: 1,
      videoFadeIn: 0,
      videoFadeOut: 0,
      opacity: 1,
      flipH: false,
      flipV: false,
      colorCorrection: null,
      masks: []
    }
    const audio: AudioClip = {
      id: uuid(300 + i),
      kind: 'audio',
      trackId: audioTrack,
      slotId,
      linkId: video.linkId,
      timelineStart: start,
      source: { revisionId: priorRevisionId },
      sourceIn: 0,
      sourceOut: duration,
      speed: 1,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
      muted: false,
      segmentId: null
    }
    doc.timeline.clips.push(video, audio)
    if (i === 2 || i === 4)
      doc.timeline.clips.push({
        ...audio,
        id: uuid(400 + i),
        trackId: 'inner',
        linkId: null,
        source: { revisionId: uuid(50 + i) },
        sourceOut: i === 2 ? 5.42 : 5.7
      })
    return {
      slotId,
      priorRevisionId,
      revisionId,
      durationSeconds: duration + (i === 0 ? 0.2 : 0),
      muteEmbedded: i === 2 || i === 4,
      ...([0, 2, 4].includes(i)
        ? {
            inner: {
              revisionId: uuid(60 + i),
              durationSeconds: i === 0 ? 5.250563 : i === 2 ? 6.34775 : 6.530563,
              startOffset: i === 0 ? 5.683 : 0
            }
          }
        : {})
    }
  })
  doc.timeline.clips.push({
    ...(doc.timeline.clips.find((c) => c.kind === 'audio')! as AudioClip),
    id: uuid(999),
    trackId: 'inner',
    slotId: uuid(998),
    timelineStart: 100,
    sourceOut: 6
  })
  doc.timeline.markers.push({
    id: 'later',
    kind: 'scene',
    refId: uuid(700),
    name: 'Next scene',
    time: 52.541668
  })
  return { doc, swaps }
}
describe('scoped separated inner-voice scene edit', () => {
  it('preserves all cuts, linked IDs, tracks, markers and every outside clip', () => {
    const { doc, swaps } = fixture(),
      before = structuredClone(doc),
      after = buildSeparatedSceneDocument(doc, swaps)
    expect(doc).toEqual(before)
    expect(after.timeline.tracks).toEqual(before.timeline.tracks)
    expect(after.timeline.markers).toEqual(before.timeline.markers)
    expect(after.settings).toEqual(before.settings)
    expect(after.timeline.clips.find((c) => c.id === uuid(999))).toEqual(
      before.timeline.clips.find((c) => c.id === uuid(999))
    )
    for (const old of before.timeline.clips.filter((c) => c.trackId !== 'inner')) {
      const fresh = after.timeline.clips.find((c) => c.id === old.id)!
      expect({
        ...fresh,
        source: old.kind === 'placeholder' ? undefined : old.source,
        ...(old.kind === 'audio' ? { muted: old.muted } : {})
      }).toEqual(old)
    }
  })
  it('replaces existing03/05 IDs without stacking, preserves full INNER and adds01after spoken', () => {
    const { doc, swaps } = fixture(),
      after = buildSeparatedSceneDocument(doc, swaps)
    for (const index of [2, 4]) {
      const old = doc.timeline.clips.find((c) => c.id === uuid(400 + index))!,
        fresh = after.timeline.clips.find((c) => c.id === old.id)!
      expect(fresh.timelineStart).toBe(old.timelineStart)
      expect(fresh.kind === 'audio' && fresh.sourceOut).toBe(swaps[index]!.inner!.durationSeconds)
      expect(
        after.timeline.clips.filter(
          (c) => c.trackId === 'inner' && c.slotId === swaps[index]!.slotId
        )
      ).toHaveLength(1)
    }
    const one = after.timeline.clips.find(
      (c) => c.trackId === 'inner' && c.slotId === swaps[0]!.slotId
    )!
    expect(one.timelineStart).toBe(5.683)
    expect(one.kind === 'audio' && one.sourceOut).toBe(5.250563)
    expect(after.timeline.clips.filter((c) => c.trackId === 'inner')).toHaveLength(4)
  })
  it('mutes only embedded03/05 audio', () => {
    const { doc, swaps } = fixture(),
      after = buildSeparatedSceneDocument(doc, swaps)
    expect(
      after.timeline.clips.filter((c) => c.kind === 'audio' && c.muted).map((c) => c.slotId)
    ).toEqual([swaps[2]!.slotId, swaps[4]!.slotId])
  })
  it('refuses short video, INNER overflow and changed linked source', () => {
    for (const mode of ['short', 'overflow', 'changed']) {
      const { doc, swaps } = fixture()
      if (mode === 'short') swaps[0]!.durationSeconds = 12
      if (mode === 'overflow') swaps[0]!.inner!.durationSeconds = 20
      if (mode === 'changed') swaps[1]!.priorRevisionId = uuid(999)
      expect(() => buildSeparatedSceneDocument(doc, swaps)).toThrow()
    }
  })
  it('refuses manually repositioned prior INNER and cross-clip monologue overlap', () => {
    const { doc, swaps } = fixture()
    doc.timeline.clips.find((c) => c.id === uuid(402))!.timelineStart += 1
    expect(() => buildSeparatedSceneDocument(doc, swaps)).toThrow('manual')
    const second = fixture()
    second.doc.timeline.clips.find((c) => c.id === uuid(999))!.timelineStart = 7
    expect(() => buildSeparatedSceneDocument(second.doc, second.swaps)).toThrow('invalid')
  })
})
