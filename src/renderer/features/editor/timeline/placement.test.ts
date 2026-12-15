import { describe, expect, it } from 'vitest'
import { doc, video, audio } from '@shared/editor/test-fixtures'
import { canPlaceTimeSpansOnTrack, resolveTrackPlacement } from './placement'

/**
 * Re-fixtured port of OpenCut-classic's placement resolve tests (MIT, pinned
 * cf5e79e9) onto our flat track model: no main track, no adjustedStartTime,
 * no aboveSource strategy. Default fixture track order:
 * [track-v1 video, track-a1 audio, track-v2 video, track-a2 audio].
 */

const spanAt = (start: number, duration = 2) => ({ start, duration })

describe('canPlaceTimeSpansOnTrack', () => {
  it('accepts empty tracks and rejects any overlapping span (batch semantics)', () => {
    const document = doc({ clips: [video({ id: 'v', timelineStart: 4, sourceOut: 4 })] })
    expect(
      canPlaceTimeSpansOnTrack({ document, trackId: 'track-v2', timeSpans: [spanAt(0)] })
    ).toBe(true)
    expect(
      canPlaceTimeSpansOnTrack({ document, trackId: 'track-v1', timeSpans: [spanAt(0)] })
    ).toBe(true)
    // Batch: one clean span + one overlapping span → whole batch rejected.
    expect(
      canPlaceTimeSpansOnTrack({
        document,
        trackId: 'track-v1',
        timeSpans: [spanAt(0), spanAt(5)]
      })
    ).toBe(false)
  })

  it('excludeClipId lets a dragged clip drop back over itself', () => {
    const document = doc({ clips: [video({ id: 'v', timelineStart: 0, sourceOut: 4 })] })
    expect(
      canPlaceTimeSpansOnTrack({ document, trackId: 'track-v1', timeSpans: [spanAt(1)] })
    ).toBe(false)
    expect(
      canPlaceTimeSpansOnTrack({
        document,
        trackId: 'track-v1',
        timeSpans: [{ ...spanAt(1), excludeClipId: 'v' }]
      })
    ).toBe(true)
  })

  it('touching edges do not overlap', () => {
    const document = doc({ clips: [video({ id: 'v', timelineStart: 0, sourceOut: 4 })] })
    expect(
      canPlaceTimeSpansOnTrack({ document, trackId: 'track-v1', timeSpans: [spanAt(4)] })
    ).toBe(true)
  })
})

describe('resolveTrackPlacement', () => {
  it('explicit returns the requested compatible track', () => {
    const document = doc()
    expect(
      resolveTrackPlacement({
        document,
        clipKind: 'video',
        timeSpans: [spanAt(0)],
        strategy: { type: 'explicit', trackId: 'track-v2' }
      })
    ).toEqual({ kind: 'existingTrack', trackId: 'track-v2', trackIndex: 2, trackType: 'video' })
  })

  it('explicit rejects missing, incompatible, and locked tracks', () => {
    const document = doc()
    const locked = doc({
      tracks: document.timeline.tracks.map((track) =>
        track.id === 'track-v1' ? { ...track, locked: true } : track
      )
    })
    expect(
      resolveTrackPlacement({
        document,
        clipKind: 'video',
        timeSpans: [spanAt(0)],
        strategy: { type: 'explicit', trackId: 'missing' }
      })
    ).toBeNull()
    expect(
      resolveTrackPlacement({
        document,
        clipKind: 'audio',
        timeSpans: [spanAt(0)],
        strategy: { type: 'explicit', trackId: 'track-v1' }
      })
    ).toBeNull()
    expect(
      resolveTrackPlacement({
        document: locked,
        clipKind: 'video',
        timeSpans: [spanAt(0)],
        strategy: { type: 'explicit', trackId: 'track-v1' }
      })
    ).toBeNull()
  })

  it('firstAvailable picks the first compatible track without overlap', () => {
    const document = doc({ clips: [video({ id: 'v', timelineStart: 0, sourceOut: 4 })] })
    expect(
      resolveTrackPlacement({
        document,
        clipKind: 'video',
        timeSpans: [spanAt(1)],
        strategy: { type: 'firstAvailable' }
      })
    ).toEqual({ kind: 'existingTrack', trackId: 'track-v2', trackIndex: 2, trackType: 'video' })
  })

  it('firstAvailable skips locked tracks', () => {
    const base = doc()
    const document = doc({
      tracks: base.timeline.tracks.map((track) =>
        track.id === 'track-v1' ? { ...track, locked: true } : track
      )
    })
    expect(
      resolveTrackPlacement({
        document,
        clipKind: 'video',
        timeSpans: [spanAt(0)],
        strategy: { type: 'firstAvailable' }
      })
    ).toEqual({ kind: 'existingTrack', trackId: 'track-v2', trackIndex: 2, trackType: 'video' })
  })

  it('skips assembly-managed tracks and falls back to a new unmanaged-track plan', () => {
    const base = doc()
    const withNormalVideo = doc({
      tracks: base.timeline.tracks.map((track) =>
        track.id === 'track-v1' ? { ...track, assemblyManaged: true } : track
      )
    })
    expect(
      resolveTrackPlacement({
        document: withNormalVideo,
        clipKind: 'video',
        timeSpans: [spanAt(0)],
        strategy: { type: 'firstAvailable' }
      })
    ).toEqual({ kind: 'existingTrack', trackId: 'track-v2', trackIndex: 2, trackType: 'video' })

    const onlyManagedVideo = doc({
      tracks: base.timeline.tracks.filter((track) => track.id === 'track-v1')
    })
    const placement = resolveTrackPlacement({
      document: onlyManagedVideo,
      clipKind: 'video',
      timeSpans: [spanAt(0)],
      strategy: { type: 'firstAvailable' }
    })
    expect(placement).toEqual({
      kind: 'newTrack',
      trackType: 'video',
      insertIndex: 0,
      insertPosition: null
    })
    expect(placement).not.toHaveProperty('assemblyManaged', true)
  })

  it('firstAvailable creates a new track at the top of the type zone when all are full', () => {
    const document = doc({
      clips: [
        video({ id: 'v1', trackId: 'track-v1', timelineStart: 0, sourceOut: 4 }),
        video({ id: 'v2', trackId: 'track-v2', timelineStart: 0, sourceOut: 4 })
      ]
    })
    expect(
      resolveTrackPlacement({
        document,
        clipKind: 'video',
        timeSpans: [spanAt(1)],
        strategy: { type: 'firstAvailable' }
      })
    ).toEqual({ kind: 'newTrack', trackType: 'video', insertIndex: 0, insertPosition: null })
  })

  it('preferIndex uses the preferred track when it fits', () => {
    const document = doc()
    expect(
      resolveTrackPlacement({
        document,
        clipKind: 'audio',
        timeSpans: [spanAt(0)],
        strategy: { type: 'preferIndex', trackIndex: 3, hoverDirection: 'above' }
      })
    ).toEqual({ kind: 'existingTrack', trackId: 'track-a2', trackIndex: 3, trackType: 'audio' })
  })

  it('preferIndex creates a new track at the hover edge when the row is full', () => {
    const document = doc({
      clips: [video({ id: 'v', trackId: 'track-v2', timelineStart: 0, sourceOut: 4 })]
    })
    expect(
      resolveTrackPlacement({
        document,
        clipKind: 'video',
        timeSpans: [spanAt(1)],
        strategy: { type: 'preferIndex', trackIndex: 2, hoverDirection: 'above' }
      })
    ).toEqual({ kind: 'newTrack', trackType: 'video', insertIndex: 2, insertPosition: 'above' })
    expect(
      resolveTrackPlacement({
        document,
        clipKind: 'video',
        timeSpans: [spanAt(1)],
        strategy: { type: 'preferIndex', trackIndex: 2, hoverDirection: 'below' }
      })
    ).toEqual({ kind: 'newTrack', trackType: 'video', insertIndex: 3, insertPosition: 'below' })
  })

  it('preferIndex honors createNewTrackOnly even when the row would fit', () => {
    const document = doc()
    expect(
      resolveTrackPlacement({
        document,
        clipKind: 'video',
        timeSpans: [spanAt(0)],
        strategy: {
          type: 'preferIndex',
          trackIndex: 0,
          hoverDirection: 'above',
          createNewTrackOnly: true
        }
      })
    ).toEqual({ kind: 'newTrack', trackType: 'video', insertIndex: 0, insertPosition: 'above' })
  })

  it('preferIndex uses vertical drag direction when the hovered track is incompatible', () => {
    const document = doc()
    // Hovering the audio row (index 1) with a video clip, dragging up.
    expect(
      resolveTrackPlacement({
        document,
        clipKind: 'video',
        timeSpans: [spanAt(0)],
        strategy: {
          type: 'preferIndex',
          trackIndex: 1,
          hoverDirection: 'below',
          verticalDragDirection: 'up'
        }
      })
    ).toEqual({ kind: 'newTrack', trackType: 'video', insertIndex: 1, insertPosition: 'above' })
  })

  it('preferIndex clamps out-of-range indexes', () => {
    const document = doc()
    expect(
      resolveTrackPlacement({
        document,
        clipKind: 'audio',
        timeSpans: [spanAt(0)],
        strategy: {
          type: 'preferIndex',
          trackIndex: 99,
          hoverDirection: 'below',
          createNewTrackOnly: true
        }
      })
    ).toEqual({ kind: 'newTrack', trackType: 'audio', insertIndex: 4, insertPosition: 'below' })
  })

  it('alwaysNew honors highest and default insertion rules per type', () => {
    const document = doc()
    expect(
      resolveTrackPlacement({
        document,
        clipKind: 'video',
        timeSpans: [],
        strategy: { type: 'alwaysNew', position: 'highest' }
      })
    ).toEqual({ kind: 'newTrack', trackType: 'video', insertIndex: 0, insertPosition: null })
    // Default video = after the last video (addTrack parity).
    expect(
      resolveTrackPlacement({
        document,
        clipKind: 'video',
        timeSpans: [],
        strategy: { type: 'alwaysNew', position: 'default' }
      })
    ).toEqual({ kind: 'newTrack', trackType: 'video', insertIndex: 3, insertPosition: null })
    // Default audio = end of the track list (addTrack parity).
    expect(
      resolveTrackPlacement({
        document,
        clipKind: 'audio',
        timeSpans: [],
        strategy: { type: 'alwaysNew', position: 'default' }
      })
    ).toEqual({ kind: 'newTrack', trackType: 'audio', insertIndex: 4, insertPosition: null })
    // Text is always topmost (addTrack parity).
    expect(
      resolveTrackPlacement({
        document,
        trackType: 'text',
        timeSpans: [],
        strategy: { type: 'alwaysNew', position: 'default' }
      })
    ).toEqual({ kind: 'newTrack', trackType: 'text', insertIndex: 0, insertPosition: null })
  })

  it('derives track type from the clip kind (image → video lane, audio stems → audio)', () => {
    const document = doc({ clips: [audio({ id: 'a', timelineStart: 0 })] })
    expect(
      resolveTrackPlacement({
        document,
        clipKind: 'image',
        timeSpans: [spanAt(0)],
        strategy: { type: 'firstAvailable' }
      })
    ).toMatchObject({ kind: 'existingTrack', trackType: 'video' })
    expect(
      resolveTrackPlacement({
        document,
        clipKind: 'audio',
        timeSpans: [spanAt(1)],
        strategy: { type: 'firstAvailable' }
      })
    ).toMatchObject({ kind: 'existingTrack', trackId: 'track-a2' })
  })
})
