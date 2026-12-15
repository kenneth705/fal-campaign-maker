import { describe, expect, it } from 'vitest'
import { findAudibleSegmentSibling } from './query'
import { audio, doc, video } from './test-fixtures'
import type { EditorDocument } from './document'

/** Regression pin for the reported redub bug: after a redub, the muted
 *  original on Dialogue looked live (no muted UI existed anywhere) while the
 *  audible take sat on the Redub track — volume drags on the original changed
 *  nothing the user could hear. The panel now discovers the audible
 *  same-segment take via this helper. */

const SEG = 'seg-1'

function redubbedDoc(overrides?: {
  siblingMuted?: boolean
  siblingTrackMuted?: boolean
  siblingStart?: number
}): EditorDocument {
  const base = doc({
    clips: [
      audio({
        id: 'original',
        trackId: 'track-a1',
        timelineStart: 44.5,
        sourceIn: 10,
        sourceOut: 12,
        muted: true,
        segmentId: SEG
      }),
      audio({
        id: 'redub',
        trackId: 'track-a2',
        timelineStart: overrides?.siblingStart ?? 44.5,
        sourceIn: 0,
        sourceOut: 2,
        muted: overrides?.siblingMuted ?? false,
        segmentId: SEG
      })
    ]
  })
  if (overrides?.siblingTrackMuted) {
    base.timeline.tracks = base.timeline.tracks.map((track) =>
      track.id === 'track-a2' ? { ...track, muted: true } : track
    )
  }
  return base
}

describe('findAudibleSegmentSibling', () => {
  it('finds the unmuted same-segment take on another track', () => {
    const document = redubbedDoc()
    const original = document.timeline.clips[0]!
    const found = findAudibleSegmentSibling(document, original)
    expect(found?.clip.id).toBe('redub')
    expect(found?.track.id).toBe('track-a2')
  })

  it('ignores muted siblings', () => {
    const document = redubbedDoc({ siblingMuted: true })
    expect(findAudibleSegmentSibling(document, document.timeline.clips[0]!)).toBeNull()
  })

  it('ignores siblings on muted tracks', () => {
    const document = redubbedDoc({ siblingTrackMuted: true })
    expect(findAudibleSegmentSibling(document, document.timeline.clips[0]!)).toBeNull()
  })

  it('requires time overlap — a re-cut stray elsewhere on the timeline does not match', () => {
    const document = redubbedDoc({ siblingStart: 90 })
    expect(findAudibleSegmentSibling(document, document.timeline.clips[0]!)).toBeNull()
  })

  it('ignores clips of a different segment and non-audio clips', () => {
    const document = doc({
      clips: [
        audio({ id: 'original', trackId: 'track-a1', muted: true, segmentId: SEG }),
        audio({ id: 'other-seg', trackId: 'track-a2', segmentId: 'seg-2' }),
        video({ id: 'vid', trackId: 'track-v2' })
      ]
    })
    expect(findAudibleSegmentSibling(document, document.timeline.clips[0]!)).toBeNull()
    expect(findAudibleSegmentSibling(document, document.timeline.clips[2]!)).toBeNull()
  })

  it('returns null for segmentless audio (in-memory docs may omit segmentId — read ?? null)', () => {
    const document = doc({
      clips: [
        audio({ id: 'a', trackId: 'track-a1', muted: true, segmentId: null }),
        audio({ id: 'b', trackId: 'track-a2', segmentId: null })
      ]
    })
    expect(findAudibleSegmentSibling(document, document.timeline.clips[0]!)).toBeNull()
  })

  it('treats a truly OMITTED segmentId as null (v2 optional-in-memory discipline)', () => {
    const document = doc({
      clips: [
        audio({ id: 'a', trackId: 'track-a1', muted: true }),
        audio({ id: 'b', trackId: 'track-a2' })
      ]
    })
    for (const clip of document.timeline.clips) {
      delete (clip as { segmentId?: string | null }).segmentId
    }
    expect(findAudibleSegmentSibling(document, document.timeline.clips[0]!)).toBeNull()
  })

  it('skips a muted candidate and still finds a later unmuted one', () => {
    const document = doc({
      clips: [
        audio({ id: 'original', trackId: 'track-a1', muted: true, segmentId: SEG }),
        audio({ id: 'muted-copy', trackId: 'track-a2', sourceOut: 2, muted: true, segmentId: SEG }),
        audio({
          id: 'live-take',
          trackId: 'track-a2',
          timelineStart: 2.5,
          sourceOut: 2.5,
          muted: false,
          segmentId: SEG
        })
      ]
    })
    // Both siblings overlap the original [0,5); only the unmuted one qualifies.
    const found = findAudibleSegmentSibling(document, document.timeline.clips[0]!)
    expect(found?.clip.id).toBe('live-take')
  })
})
