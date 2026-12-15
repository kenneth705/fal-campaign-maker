import { describe, expect, it } from 'vitest'
import type { AudioClip, TextClip, VideoClip } from './document'
import { EditorOpError, applyOp, type OpContext } from './ops'
import { clipDuration, clipEnd, findClip, requireClip, validateDocument } from './query'
import { REVISION_B, SLOT_ID, audio, doc, idCounter, image, placeholder, textClip, video } from './test-fixtures'

function ctx(overrides?: Partial<OpContext>): OpContext {
  return { newId: idCounter(), ...overrides }
}

function expectValid(document: ReturnType<typeof doc>): void {
  expect(validateDocument(document)).toEqual([])
}

describe('insertClips', () => {
  it('inserts a linked A/V pair', () => {
    const result = applyOp(
      doc(),
      {
        type: 'insertClips',
        clips: [video({ id: 'v1', linkId: 'link-1' }), audio({ id: 'a1', linkId: 'link-1' })],
        overwrite: false
      },
      ctx()
    )
    expect(result.timeline.clips).toHaveLength(2)
    expectValid(result)
  })

  it('rejects duplicate ids, wrong track types, and locked tracks', () => {
    const base = doc({ clips: [video({ id: 'v1' })] })
    expect(() =>
      applyOp(base, { type: 'insertClips', clips: [video({ id: 'v1', timelineStart: 10 })], overwrite: false }, ctx())
    ).toThrow(EditorOpError)
    expect(() =>
      applyOp(base, { type: 'insertClips', clips: [audio({ id: 'a1', trackId: 'track-v1' })], overwrite: false }, ctx())
    ).toThrow(/audio clip cannot be placed/)
    const locked = doc({
      tracks: doc().timeline.tracks.map((track) =>
        track.id === 'track-v1' ? { ...track, locked: true } : track
      )
    })
    expect(() =>
      applyOp(locked, { type: 'insertClips', clips: [video({ id: 'v2' })], overwrite: false }, ctx())
    ).toThrow(/locked/)
  })

  it('throws on overlap without overwrite', () => {
    const base = doc({ clips: [video({ id: 'v1' })] })
    expect(() =>
      applyOp(base, { type: 'insertClips', clips: [video({ id: 'v2', timelineStart: 3 })], overwrite: false }, ctx())
    ).toThrow(/overlap/)
  })

  it('overwrite carves: removes covered, trims partials, splits spanning clips', () => {
    const base = doc({
      clips: [
        video({ id: 'covered', timelineStart: 10, sourceOut: 2 }), // [10,12) fully inside
        video({ id: 'left', timelineStart: 6, sourceOut: 5 }), // [6,11) → trim end to 9
        video({ id: 'right', timelineStart: 13, sourceOut: 5 }) // [13,18) → trim start to 14
      ]
    })
    const result = applyOp(
      base,
      {
        type: 'insertClips',
        clips: [video({ id: 'new', timelineStart: 9, sourceOut: 5 })], // [9,14)
        overwrite: true
      },
      ctx()
    )
    expect(findClip(result, 'covered')).toBeNull()
    const left = requireClip(result, 'left') as VideoClip
    expect(clipEnd(left)).toBeCloseTo(9)
    expect(left.sourceOut).toBeCloseTo(3)
    const right = requireClip(result, 'right') as VideoClip
    expect(right.timelineStart).toBeCloseTo(14)
    expect(right.sourceIn).toBeCloseTo(1)
    expectValid(result)

    // Spanning clip splits into two fragments; the right one is a fresh, unlinked clip.
    const spanBase = doc({
      clips: [
        video({ id: 'span', timelineStart: 0, sourceOut: 20, linkId: 'link-1' }),
        audio({ id: 'span-audio', timelineStart: 0, sourceOut: 20, linkId: 'link-1' })
      ]
    })
    const carved = applyOp(
      spanBase,
      { type: 'insertClips', clips: [video({ id: 'mid', timelineStart: 8, sourceOut: 4 })], overwrite: true },
      ctx()
    )
    const fragments = carved.timeline.clips.filter(
      (clip) => clip.trackId === 'track-v1' && clip.id !== 'mid'
    )
    expect(fragments).toHaveLength(2)
    const rightFragment = fragments.find((clip) => clip.timelineStart === 12)
    expect(rightFragment).toBeDefined()
    expect(rightFragment?.id).toMatch(/^gen-/)
    expect(rightFragment?.linkId).toBeNull()
    expectValid(carved)
  })

  it('retargets an end transition through repeated overwrite fragments', () => {
    const base = doc({
      clips: [
        video({ id: 'a', sourceOut: 10 }),
        video({ id: 'b', timelineStart: 10, sourceOut: 4 })
      ],
      transitions: [
        {
          id: 'dissolve',
          trackId: 'track-v1',
          leftClipId: 'a',
          rightClipId: 'b',
          type: 'dissolve',
          duration: 0.5
        }
      ]
    })
    const result = applyOp(
      base,
      {
        type: 'insertClips',
        clips: [
          video({ id: 'placed-1', timelineStart: 2, sourceOut: 2 }),
          video({ id: 'placed-2', timelineStart: 6, sourceOut: 2 })
        ],
        overwrite: true
      },
      ctx()
    )

    expect(result.timeline.transitions).toEqual([
      expect.objectContaining({ id: 'dissolve', leftClipId: 'gen-2', rightClipId: 'b' })
    ])
    expect(clipEnd(requireClip(result, 'gen-2'))).toBe(10)
    expectValid(result)
  })
})

describe('removeClips', () => {
  it('removes and, with ripple, closes the gap across unlocked tracks', () => {
    const base = doc({
      clips: [
        video({ id: 'v1' }),
        video({ id: 'v2', timelineStart: 5 }),
        video({ id: 'v3', timelineStart: 10 }),
        audio({ id: 'a1', timelineStart: 10 })
      ]
    })
    const plain = applyOp(base, { type: 'removeClips', clipIds: ['v2'], ripple: false }, ctx())
    expect(requireClip(plain, 'v3').timelineStart).toBe(10)

    const rippled = applyOp(base, { type: 'removeClips', clipIds: ['v2'], ripple: true }, ctx())
    expect(requireClip(rippled, 'v3').timelineStart).toBe(5)
    expect(requireClip(rippled, 'a1').timelineStart).toBe(5)
    expectValid(rippled)
  })

  it('ripple skips locked tracks and throws when a spanning clip blocks the shift', () => {
    const lockedTracks = doc().timeline.tracks.map((track) =>
      track.id === 'track-a1' ? { ...track, locked: true } : track
    )
    const base = doc({
      tracks: lockedTracks,
      clips: [
        video({ id: 'v1' }),
        video({ id: 'v2', timelineStart: 5 }),
        audio({ id: 'a1', timelineStart: 5 })
      ]
    })
    const rippled = applyOp(base, { type: 'removeClips', clipIds: ['v1'], ripple: true }, ctx())
    expect(requireClip(rippled, 'v2').timelineStart).toBe(0)
    expect(requireClip(rippled, 'a1').timelineStart).toBe(5)

    const blocked = doc({
      clips: [
        video({ id: 'v1' }),
        video({ id: 'v2', timelineStart: 5 }),
        audio({ id: 'music', timelineStart: 0, sourceOut: 8 }),
        audio({ id: 'late', timelineStart: 8 })
      ]
    })
    expect(() => applyOp(blocked, { type: 'removeClips', clipIds: ['v1'], ripple: true }, ctx())).toThrow(
      /overlap/
    )
  })

  it('merges overlapping removed intervals before shifting', () => {
    const base = doc({
      clips: [
        video({ id: 'v1', timelineStart: 0, linkId: 'link-1' }),
        audio({ id: 'a1', timelineStart: 0, linkId: 'link-1' }),
        video({ id: 'v2', timelineStart: 5 })
      ]
    })
    const result = applyOp(base, { type: 'removeClips', clipIds: ['v1', 'a1'], ripple: true }, ctx())
    expect(requireClip(result, 'v2').timelineStart).toBe(0)
  })
})

describe('moveClips', () => {
  it('moves a linked pair together and preserves the link', () => {
    const base = doc({
      clips: [video({ id: 'v1', linkId: 'link-1' }), audio({ id: 'a1', linkId: 'link-1' })]
    })
    const result = applyOp(
      base,
      {
        type: 'moveClips',
        moves: [
          { clipId: 'v1', trackId: 'track-v1', timelineStart: 10 },
          { clipId: 'a1', trackId: 'track-a1', timelineStart: 10 }
        ],
        overwrite: false
      },
      ctx()
    )
    expect(requireClip(result, 'v1').timelineStart).toBe(10)
    expect(requireClip(result, 'a1').linkId).toBe('link-1')
    expectValid(result)
  })

  it('moves across tracks, carving on overwrite and throwing without it', () => {
    const base = doc({
      clips: [video({ id: 'v1' }), video({ id: 'v2', trackId: 'track-v2', timelineStart: 2 })]
    })
    expect(() =>
      applyOp(
        base,
        { type: 'moveClips', moves: [{ clipId: 'v1', trackId: 'track-v2', timelineStart: 0 }], overwrite: false },
        ctx()
      )
    ).toThrow(/overlap/)
    const carved = applyOp(
      base,
      { type: 'moveClips', moves: [{ clipId: 'v1', trackId: 'track-v2', timelineStart: 0 }], overwrite: true },
      ctx()
    )
    const v2 = requireClip(carved, 'v2')
    expect(v2.timelineStart).toBeCloseTo(5)
    expectValid(carved)
  })
})

describe('trimClip', () => {
  it('overwrite start trim moves the edge and the source in-point', () => {
    const base = doc({ clips: [video({ id: 'v1', sourceIn: 1, timelineStart: 4, sourceOut: 6 })] })
    const result = applyOp(base, { type: 'trimClip', clipId: 'v1', edge: 'start', delta: 2, ripple: false }, ctx())
    const clip = requireClip(result, 'v1') as VideoClip
    expect(clip.timelineStart).toBe(6)
    expect(clip.sourceIn).toBe(3)
    expect(clipDuration(clip)).toBeCloseTo(3)
  })

  it('start trim extension is clamped by available source material and the previous clip', () => {
    const base = doc({
      clips: [
        video({ id: 'prev', timelineStart: 0, sourceOut: 4 }), // ends at 4
        video({ id: 'v1', timelineStart: 5, sourceIn: 3, sourceOut: 8 })
      ]
    })
    // Wants -10; source allows -3; previous clip allows -1 → applied -1.
    const result = applyOp(base, { type: 'trimClip', clipId: 'v1', edge: 'start', delta: -10, ripple: false }, ctx())
    const clip = requireClip(result, 'v1') as VideoClip
    expect(clip.timelineStart).toBe(4)
    expect(clip.sourceIn).toBe(2)
    expectValid(result)
  })

  it('ripple trims keep the cut glued and shift downstream', () => {
    const base = doc({
      clips: [video({ id: 'v1', sourceOut: 5 }), video({ id: 'v2', timelineStart: 5 }), audio({ id: 'a1', timelineStart: 5 })]
    })
    const shrunk = applyOp(base, { type: 'trimClip', clipId: 'v1', edge: 'end', delta: -2, ripple: true }, ctx())
    expect(requireClip(shrunk, 'v2').timelineStart).toBe(3)
    expect(requireClip(shrunk, 'a1').timelineStart).toBe(3)
    expectValid(shrunk)

    const sourceDurations = new Map([[requireClip(base, 'v1').kind === 'video' ? (requireClip(base, 'v1') as VideoClip).source.revisionId : '', 12]])
    const grown = applyOp(
      base,
      { type: 'trimClip', clipId: 'v1', edge: 'end', delta: 3, ripple: true },
      ctx({ sourceDurations })
    )
    expect(requireClip(grown, 'v2').timelineStart).toBe(8)
    expectValid(grown)
  })

  it('end trim extension clamps to the probed source duration and the next clip', () => {
    const revisionId = (video({ id: 'x' }).source as { revisionId: string }).revisionId
    const base = doc({
      clips: [video({ id: 'v1', sourceOut: 5 }), video({ id: 'v2', timelineStart: 9 })]
    })
    const result = applyOp(
      base,
      { type: 'trimClip', clipId: 'v1', edge: 'end', delta: 10, ripple: false },
      ctx({ sourceDurations: new Map([[revisionId, 7]]) })
    )
    // Source allows +2, next clip allows +4 → +2 wins.
    expect((requireClip(result, 'v1') as VideoClip).sourceOut).toBe(7)
  })

  it('never trims below the minimum duration and trims placeholders by duration', () => {
    const base = doc({ clips: [placeholder({ id: 'p1', duration: 5 })] })
    const result = applyOp(base, { type: 'trimClip', clipId: 'p1', edge: 'end', delta: -20, ripple: false }, ctx())
    expect(clipDuration(requireClip(result, 'p1'))).toBeGreaterThan(0)
    const startTrim = applyOp(base, { type: 'trimClip', clipId: 'p1', edge: 'start', delta: 2, ripple: false }, ctx())
    const clip = requireClip(startTrim, 'p1')
    expect(clip.timelineStart).toBe(2)
    expect(clipDuration(clip)).toBe(3)
  })
})

describe('splitClips', () => {
  it('splits a linked pair; right halves share one fresh linkId and fades stay on outer edges', () => {
    const base = doc({
      clips: [
        video({ id: 'v1', linkId: 'link-1', videoFadeIn: 0.5, videoFadeOut: 0.5 }),
        audio({ id: 'a1', linkId: 'link-1', fadeIn: 0.3, fadeOut: 0.3 })
      ]
    })
    const result = applyOp(base, { type: 'splitClips', time: 2, clipIds: ['v1', 'a1'] }, ctx())
    expect(result.timeline.clips).toHaveLength(4)
    const leftVideo = requireClip(result, 'v1') as VideoClip
    expect(leftVideo.sourceOut).toBe(2)
    expect(leftVideo.videoFadeIn).toBe(0.5)
    expect(leftVideo.videoFadeOut).toBe(0)
    expect(leftVideo.linkId).toBe('link-1')

    const rightHalves = result.timeline.clips.filter((clip) => clip.id.startsWith('gen-'))
    expect(rightHalves).toHaveLength(2)
    const rightA = rightHalves[0]
    const rightB = rightHalves[1]
    expect(rightA?.linkId).not.toBeNull()
    expect(rightA?.linkId).toBe(rightB?.linkId)
    expect(rightA?.linkId).not.toBe('link-1')
    const rightVideo = rightHalves.find((clip) => clip.kind === 'video') as VideoClip
    expect(rightVideo.timelineStart).toBe(2)
    expect(rightVideo.sourceIn).toBe(2)
    expect(rightVideo.videoFadeIn).toBe(0)
    expect(rightVideo.videoFadeOut).toBe(0.5)
    const rightAudio = rightHalves.find((clip) => clip.kind === 'audio') as AudioClip
    expect(rightAudio.fadeIn).toBe(0)
    expect(rightAudio.fadeOut).toBe(0.3)
    expectValid(result)
  })

  it('re-targets a transition hanging on the split clip end to the right half', () => {
    const base = doc({
      clips: [video({ id: 'v1', sourceOut: 5 }), video({ id: 'v2', timelineStart: 5 })],
      transitions: [
        { id: 't1', trackId: 'track-v1', leftClipId: 'v1', rightClipId: 'v2', type: 'dissolve', duration: 0.5 }
      ]
    })
    const result = applyOp(base, { type: 'splitClips', time: 2, clipIds: ['v1'] }, ctx())
    expect(result.timeline.transitions).toHaveLength(1)
    expect(result.timeline.transitions[0]?.leftClipId).toMatch(/^gen-/)
    expectValid(result)
  })

  it('is a no-op when the time misses the clip', () => {
    const base = doc({ clips: [video({ id: 'v1' })] })
    expect(applyOp(base, { type: 'splitClips', time: 20, clipIds: ['v1'] }, ctx())).toBe(base)
  })
})

describe('detach + link normalization', () => {
  it('detach nulls the whole group', () => {
    const base = doc({
      clips: [video({ id: 'v1', linkId: 'link-1' }), audio({ id: 'a1', linkId: 'link-1' })]
    })
    const result = applyOp(base, { type: 'detachClips', clipIds: ['v1'] }, ctx())
    expect(requireClip(result, 'v1').linkId).toBeNull()
    expect(requireClip(result, 'a1').linkId).toBeNull()
  })

  it('deleting one partner dissolves the link on the survivor', () => {
    const base = doc({
      clips: [video({ id: 'v1', linkId: 'link-1' }), audio({ id: 'a1', linkId: 'link-1' })]
    })
    const result = applyOp(base, { type: 'removeClips', clipIds: ['a1'], ripple: false }, ctx())
    expect(requireClip(result, 'v1').linkId).toBeNull()
    expectValid(result)
  })
})

describe('clip props and source', () => {
  it('sets audio volume/fades on audio clips only, in unit scale', () => {
    const base = doc({ clips: [video({ id: 'v1' }), audio({ id: 'a1' })] })
    const result = applyOp(base, { type: 'setClipProps', clipId: 'a1', volume: 0.35, fadeIn: 0.2 }, ctx())
    const clip = requireClip(result, 'a1') as AudioClip
    expect(clip.volume).toBe(0.35)
    expect(clip.fadeIn).toBe(0.2)
    expect(() => applyOp(base, { type: 'setClipProps', clipId: 'v1', volume: 0.5 }, ctx())).toThrow(/audio clips/)
    expect(() => applyOp(base, { type: 'setClipProps', clipId: 'a1', volume: 50 }, ctx())).toThrow(/unit scale/)
  })

  it('speed changes the derived duration and refuses to overlap the next clip', () => {
    const base = doc({ clips: [video({ id: 'v1', sourceOut: 5 }), video({ id: 'v2', timelineStart: 5 })] })
    const faster = applyOp(base, { type: 'setClipProps', clipId: 'v1', speed: 2 }, ctx())
    expect(clipDuration(requireClip(faster, 'v1'))).toBeCloseTo(2.5)
    expect(() => applyOp(base, { type: 'setClipProps', clipId: 'v1', speed: 0.5 }, ctx())).toThrow(/overlap/)
  })

  it('swaps a clip source (the take-swap primitive)', () => {
    const base = doc({ clips: [video({ id: 'v1' })] })
    const result = applyOp(
      base,
      { type: 'setClipSource', clipId: 'v1', revisionId: REVISION_B, sourceIn: 0, sourceOut: 4 },
      ctx()
    )
    const clip = requireClip(result, 'v1') as VideoClip
    expect(clip.source.revisionId).toBe(REVISION_B)
    expect(clip.sourceOut).toBe(4)
    expect(() =>
      applyOp(base, { type: 'setClipSource', clipId: 'v1', revisionId: REVISION_B, sourceIn: 4, sourceOut: 4 }, ctx())
    ).toThrow(/sourceIn/)
  })
})

describe('transitions', () => {
  const adjacent = () =>
    doc({ clips: [video({ id: 'v1', sourceOut: 5 }), video({ id: 'v2', timelineStart: 5 })] })

  it('upserts a per-cut transition and clamps its duration to the shorter clip', () => {
    const result = applyOp(
      adjacent(),
      {
        type: 'setTransition',
        trackId: 'track-v1',
        leftClipId: 'v1',
        rightClipId: 'v2',
        transition: { type: 'wipe-left', duration: 30 }
      },
      ctx()
    )
    expect(result.timeline.transitions).toHaveLength(1)
    expect(result.timeline.transitions[0]?.duration).toBeCloseTo(5)
    const removed = applyOp(
      result,
      { type: 'setTransition', trackId: 'track-v1', leftClipId: 'v1', rightClipId: 'v2', transition: null },
      ctx()
    )
    expect(removed.timeline.transitions).toHaveLength(0)
  })

  it('rejects non-adjacent cuts and audio clips', () => {
    const gapped = doc({ clips: [video({ id: 'v1' }), video({ id: 'v2', timelineStart: 9 })] })
    expect(() =>
      applyOp(
        gapped,
        { type: 'setTransition', trackId: 'track-v1', leftClipId: 'v1', rightClipId: 'v2', transition: { type: 'dissolve', duration: 0.5 } },
        ctx()
      )
    ).toThrow(/adjacent/)
    const withAudio = doc({ clips: [audio({ id: 'a1', sourceOut: 5 }), audio({ id: 'a2', timelineStart: 5 })] })
    expect(() =>
      applyOp(
        withAudio,
        { type: 'setTransition', trackId: 'track-a1', leftClipId: 'a1', rightClipId: 'a2', transition: { type: 'dissolve', duration: 0.5 } },
        ctx()
      )
    ).toThrow(/audio/)
  })

  it('normalize drops a transition when its cut is pulled apart', () => {
    const base = applyOp(
      adjacent(),
      {
        type: 'setTransition',
        trackId: 'track-v1',
        leftClipId: 'v1',
        rightClipId: 'v2',
        transition: { type: 'dissolve', duration: 0.5 }
      },
      ctx()
    )
    const moved = applyOp(
      base,
      { type: 'moveClips', moves: [{ clipId: 'v2', trackId: 'track-v1', timelineStart: 12 }], overwrite: false },
      ctx()
    )
    expect(moved.timeline.transitions).toHaveLength(0)
  })
})

describe('tracks', () => {
  it('adds video tracks after the last video track and audio at the end', () => {
    const base = doc()
    const withVideo = applyOp(
      base,
      { type: 'addTrack', track: { id: 'track-v3', type: 'video', name: 'V3', muted: false, locked: false, assemblyManaged: false } },
      ctx()
    )
    const ids = withVideo.timeline.tracks.map((track) => track.id)
    expect(ids.indexOf('track-v3')).toBe(ids.indexOf('track-v2') + 1)
    expect(() =>
      applyOp(base, { type: 'addTrack', track: { id: 'track-vm', type: 'video', name: 'VM', muted: false, locked: false, assemblyManaged: true } }, ctx())
    ).toThrow(/assembly/i)
  })

  it('guards track removal (non-empty, managed, last of type)', () => {
    const base = doc({ clips: [video({ id: 'v1', trackId: 'track-v2' })] })
    expect(() => applyOp(base, { type: 'removeTrack', trackId: 'track-v2' }, ctx())).toThrow(/still has clips/)
    expect(() => applyOp(doc(), { type: 'removeTrack', trackId: 'track-v1' }, ctx())).toThrow(/assembly/i)
    const removed = applyOp(doc(), { type: 'removeTrack', trackId: 'track-v2' }, ctx())
    expect(removed.timeline.tracks.some((track) => track.id === 'track-v2')).toBe(false)
  })
})

describe('markers', () => {
  it('setAssemblyMarkers replaces act/scene markers and preserves user markers', () => {
    const base = doc({
      markers: [
        { id: 'old-act', kind: 'act', refId: 'act-0', name: 'Old', time: 0 },
        { id: 'u1', kind: 'user', name: 'Note', time: 3 }
      ]
    })
    const result = applyOp(
      base,
      {
        type: 'setAssemblyMarkers',
        markers: [
          { id: 'act-1', kind: 'act', refId: 'act-1', name: 'Act 1', time: 0 },
          { id: 'scene-1', kind: 'scene', refId: 'scene-1', name: 'Scene 1', time: 0 }
        ]
      },
      ctx()
    )
    const kinds = result.timeline.markers.map((marker) => `${marker.kind}:${marker.id}`)
    expect(kinds).toEqual(['act:act-1', 'scene:scene-1', 'user:u1'])
    expect(() =>
      applyOp(base, { type: 'setAssemblyMarkers', markers: [{ id: 'x', kind: 'user', name: 'X', time: 0 }] }, ctx())
    ).toThrow(/act\/scene/)
  })

  it('user markers can be added, moved, and removed; assembly markers cannot', () => {
    const base = doc({ markers: [{ id: 'act-1', kind: 'act', refId: 'act-1', name: 'Act', time: 0 }] })
    const added = applyOp(base, { type: 'addMarker', marker: { id: 'u1', kind: 'user', name: 'M', time: 2 } }, ctx())
    const moved = applyOp(added, { type: 'updateMarker', markerId: 'u1', time: 4 }, ctx())
    expect(moved.timeline.markers.find((marker) => marker.id === 'u1')?.time).toBe(4)
    const removed = applyOp(moved, { type: 'removeMarker', markerId: 'u1' }, ctx())
    expect(removed.timeline.markers.some((marker) => marker.id === 'u1')).toBe(false)
    expect(() => applyOp(base, { type: 'updateMarker', markerId: 'act-1', time: 9 }, ctx())).toThrow(/assembly-owned/)
    expect(() => applyOp(base, { type: 'removeMarker', markerId: 'act-1' }, ctx())).toThrow(/assembly-owned/)
  })
})

describe('immutability + structural sharing', () => {
  it('never mutates the input document and reuses untouched clips', () => {
    const base = doc({ clips: [video({ id: 'v1' }), video({ id: 'v2', timelineStart: 10 })] })
    const snapshot = JSON.parse(JSON.stringify(base))
    const result = applyOp(base, { type: 'trimClip', clipId: 'v1', edge: 'end', delta: -1, ripple: false }, ctx())
    expect(base).toEqual(snapshot)
    expect(requireClip(result, 'v2')).toBe(requireClip(base, 'v2'))
  })
})

describe('trimClips (group trim)', () => {
  it('recovers all source head on the first clip during a ripple start trim', () => {
    const base = doc({
      clips: [
        video({ id: 'v1', sourceIn: 3, sourceOut: 5 }),
        video({ id: 'v2', timelineStart: 2 })
      ]
    })
    const result = applyOp(
      base,
      { type: 'trimClips', clipIds: ['v1'], edge: 'start', delta: -3, ripple: true },
      ctx()
    )
    const v1 = requireClip(result, 'v1') as VideoClip
    expect(v1.timelineStart).toBe(0)
    expect(v1.sourceIn).toBe(0)
    expect(clipDuration(v1)).toBe(5)
    expect(requireClip(result, 'v2').timelineStart).toBe(5)
    expectValid(result)
  })

  it('does not cap ripple source-head recovery at the fixed timeline start', () => {
    const base = doc({
      clips: [
        video({ id: 'v1', timelineStart: 2, sourceIn: 5, sourceOut: 8 }),
        video({ id: 'v2', timelineStart: 5 })
      ]
    })
    const result = applyOp(
      base,
      { type: 'trimClips', clipIds: ['v1'], edge: 'start', delta: -5, ripple: true },
      ctx()
    )
    const v1 = requireClip(result, 'v1') as VideoClip
    expect(v1.timelineStart).toBe(2)
    expect(v1.sourceIn).toBe(0)
    expect(clipDuration(v1)).toBe(8)
    expect(requireClip(result, 'v2').timelineStart).toBe(10)
    expectValid(result)
  })

  it('keeps the timeline-zero bound for ripple start trims without source head', () => {
    const base = doc({
      clips: [
        image({ id: 'image', timelineStart: 2, duration: 3 }),
        video({ id: 'after', timelineStart: 5 })
      ]
    })
    const result = applyOp(
      base,
      { type: 'trimClips', clipIds: ['image'], edge: 'start', delta: -10, ripple: true },
      ctx()
    )
    expect(requireClip(result, 'image')).toMatchObject({ timelineStart: 2, duration: 5 })
    expect(requireClip(result, 'after').timelineStart).toBe(7)
    expectValid(result)
  })

  it('clamps the shared delta to the most restrictive member', () => {
    const base = doc({
      clips: [
        video({ id: 'v1', timelineStart: 5, sourceIn: 2, sourceOut: 7, linkId: 'link-1' }),
        audio({ id: 'a1', timelineStart: 5, sourceIn: 0.5, sourceOut: 5.5, linkId: 'link-1' })
      ]
    })
    // Video allows extending left by 2s, audio only by 0.5s → group gets 0.5s.
    const result = applyOp(
      base,
      { type: 'trimClips', clipIds: ['v1', 'a1'], edge: 'start', delta: -3, ripple: false },
      ctx()
    )
    const v1 = requireClip(result, 'v1')
    const a1 = requireClip(result, 'a1')
    expect(v1.timelineStart).toBeCloseTo(4.5) // moved left by 0.5
    expect(v1.timelineStart).toBe(a1.timelineStart)
    expect((v1 as VideoClip).sourceIn).toBeCloseTo(1.5)
    expect((a1 as AudioClip).sourceIn).toBeCloseTo(0)
  })
})

describe('closeGap', () => {
  it('ripple-closes an empty gap across unlocked tracks', () => {
    const base = doc({
      clips: [
        video({ id: 'v1', sourceOut: 3 }), // [0,3)
        video({ id: 'v2', timelineStart: 5 }), // gap [3,5)
        audio({ id: 'a1', timelineStart: 5 })
      ]
    })
    const result = applyOp(
      base,
      { type: 'closeGap', trackId: 'track-v1', start: 3, end: 5 },
      ctx()
    )
    expect(requireClip(result, 'v2').timelineStart).toBe(3)
    expect(requireClip(result, 'a1').timelineStart).toBe(3)
    expectValid(result)
  })

  it('refuses when the gap is no longer empty or the shift is blocked', () => {
    const occupied = doc({
      clips: [video({ id: 'v1', sourceOut: 3 }), video({ id: 'v2', timelineStart: 4 })]
    })
    expect(() =>
      applyOp(occupied, { type: 'closeGap', trackId: 'track-v1', start: 3, end: 5 }, ctx())
    ).toThrow(/contains clip/)

    const blocked = doc({
      clips: [
        video({ id: 'v1', sourceOut: 3 }),
        video({ id: 'v2', timelineStart: 5 }),
        audio({ id: 'music', timelineStart: 0, sourceOut: 8 }),
        audio({ id: 'late', timelineStart: 8 })
      ]
    })
    expect(() =>
      applyOp(blocked, { type: 'closeGap', trackId: 'track-v1', start: 3, end: 5 }, ctx())
    ).toThrow(/overlap/)
  })
})

describe('schema v2 clip operations', () => {
  const textTrack = {
    id: 'track-t1', type: 'text' as const, name: 'Text', muted: false, locked: false, assemblyManaged: false
  }
  const expectEditorCode = (action: () => unknown, code: string): void => {
    try {
      action()
      throw new Error(`Expected EditorOpError ${code}`)
    } catch (error) {
      expect(error).toBeInstanceOf(EditorOpError)
      expect((error as EditorOpError).code).toBe(code)
    }
  }

  it('inserts, moves, trims, splits, carves, and ripples image/text clips', () => {
    const withTracks = doc({ tracks: [...doc().timeline.tracks, textTrack] })
    const inserted = applyOp(withTracks, {
      type: 'insertClips', clips: [image({ id: 'i1' }), textClip({ id: 't1' })], overwrite: false
    }, ctx())
    expectValid(inserted)
    const moved = applyOp(inserted, {
      type: 'moveClips', moves: [
        { clipId: 'i1', trackId: 'track-v1', timelineStart: 6 },
        { clipId: 't1', trackId: 'track-t1', timelineStart: 6 }
      ], overwrite: false
    }, ctx())
    expectValid(moved)
    const trimmed = applyOp(moved, {
      type: 'trimClip', clipId: 'i1', edge: 'end', delta: -2, ripple: false
    }, ctx())
    expect(clipDuration(requireClip(trimmed, 'i1'))).toBe(3)
    expectValid(trimmed)
    const trimmedText = applyOp(moved, {
      type: 'trimClip', clipId: 't1', edge: 'end', delta: -2, ripple: false
    }, ctx())
    expect(clipDuration(requireClip(trimmedText, 't1'))).toBe(3)
    expectValid(trimmedText)
    const split = applyOp(trimmed, { type: 'splitClips', time: 7, clipIds: ['i1'] }, ctx())
    expect(split.timeline.clips.filter((clip) => clip.kind === 'image')).toHaveLength(2)
    expectValid(split)
    const carved = applyOp(doc({ clips: [image({ id: 'span', duration: 10 })] }), {
      type: 'insertClips', clips: [image({ id: 'middle', timelineStart: 3, duration: 2 })], overwrite: true
    }, ctx())
    expect(carved.timeline.clips.filter((clip) => clip.kind === 'image')).toHaveLength(3)
    expectValid(carved)
    const textBase = doc({
      tracks: [...doc().timeline.tracks, textTrack],
      clips: [textClip({ id: 'text-span', duration: 10 })]
    })
    const carvedText = applyOp(textBase, {
      type: 'insertClips', clips: [textClip({ id: 'text-middle', timelineStart: 3, duration: 2 })], overwrite: true
    }, ctx())
    expect(carvedText.timeline.clips.filter((clip) => clip.kind === 'text')).toHaveLength(3)
    expectValid(carvedText)
    const rippledImage = applyOp(doc({
      tracks: [...doc().timeline.tracks, textTrack],
      clips: [image({ id: 'i-ripple' }), textClip({ id: 't-after', timelineStart: 6 })]
    }), { type: 'removeClips', clipIds: ['i-ripple'], ripple: true }, ctx())
    expect(requireClip(rippledImage, 't-after').timelineStart).toBe(1)
    expectValid(rippledImage)
    const rippledText = applyOp(doc({
      tracks: [...doc().timeline.tracks, textTrack],
      clips: [textClip({ id: 't-ripple' }), image({ id: 'i-after', timelineStart: 6 })]
    }), { type: 'removeClips', clipIds: ['t-ripple'], ripple: true }, ctx())
    expect(requireClip(rippledText, 'i-after').timelineStart).toBe(1)
    expectValid(rippledText)
  })

  it('rejects image/text clips on incompatible track kinds', () => {
    const withTracks = doc({ tracks: [...doc().timeline.tracks, textTrack] })
    expect(() => applyOp(withTracks, {
      type: 'insertClips', clips: [textClip({ id: 't1', trackId: 'track-v1' })], overwrite: false
    }, ctx())).toThrow(/text clip cannot be placed on video/)
    expect(() => applyOp(withTracks, {
      type: 'insertClips', clips: [image({ id: 'i1', trackId: 'track-t1' })], overwrite: false
    }, ctx())).toThrow(/image clip cannot be placed on text/)
    const valid = doc({
      tracks: [...doc().timeline.tracks, textTrack],
      clips: [image({ id: 'i1' }), textClip({ id: 't1' })]
    })
    expect(() => applyOp(valid, {
      type: 'moveClips', moves: [{ clipId: 't1', trackId: 'track-v1', timelineStart: 0 }], overwrite: false
    }, ctx())).toThrow(/text clip cannot move to video/)
    expect(() => applyOp(valid, {
      type: 'moveClips', moves: [{ clipId: 'i1', trackId: 'track-t1', timelineStart: 0 }], overwrite: false
    }, ctx())).toThrow(/image clip cannot move to text/)
  })

  it('sets text properties and preserves caption provenance through split', () => {
    const base = doc({ tracks: [...doc().timeline.tracks, textTrack], clips: [textClip({
      id: 'caption', role: 'caption', segmentId: SLOT_ID
    })] })
    const set = applyOp(base, {
      type: 'setTextProps', clipId: 'caption', content: '', role: 'title',
      style: { fontSize: 60 }, position: { x: 0.25, y: 0.75 }
    }, ctx())
    expect(requireClip(set, 'caption')).toMatchObject({ content: '', role: 'title', position: { x: 0.25, y: 0.75 } })
    expectValid(set)
    const split = applyOp(set, { type: 'splitClips', time: 2, clipIds: ['caption'] }, ctx())
    expect(split.timeline.clips.filter((clip): clip is TextClip => clip.kind === 'text').map((clip) => clip.segmentId)).toEqual([SLOT_ID, SLOT_ID])
    expectValid(split)
    expectEditorCode(() => applyOp(doc({ clips: [video({ id: 'v1' })] }), {
      type: 'setTextProps', clipId: 'v1', content: 'x'
    }, ctx()), 'NOT_TEXT')
    expectEditorCode(() => applyOp(base, { type: 'setTextProps', clipId: 'caption', style: { fontSize: 0 } }, ctx()), 'INVALID_TEXT_STYLE')
    expectEditorCode(() => applyOp(base, { type: 'setTextProps', clipId: 'caption', position: { x: 2, y: 0 } }, ctx()), 'INVALID_POSITION')
  })

  it('sets color correction and masks with every specified guard', () => {
    const base = doc({ clips: [image({ id: 'i1' }), audio({ id: 'a1' })] })
    const correction = {
      brightness: 1, contrast: 0, saturation: 0, temperature: 0, tint: 0,
      exposure: 0, highlights: 0, shadows: 0
    }
    const corrected = applyOp(base, { type: 'setColorCorrection', clipId: 'i1', colorCorrection: correction }, ctx())
    expect(requireClip(corrected, 'i1')).toMatchObject({ colorCorrection: correction })
    expectValid(corrected)
    const cleared = applyOp(corrected, { type: 'setColorCorrection', clipId: 'i1', colorCorrection: null }, ctx())
    expect(requireClip(cleared, 'i1')).toMatchObject({ colorCorrection: null })
    expectValid(cleared)
    expectEditorCode(() => applyOp(base, { type: 'setColorCorrection', clipId: 'a1', colorCorrection: null }, ctx()), 'NOT_VISUAL')
    expectEditorCode(() => applyOp(base, {
      type: 'setColorCorrection', clipId: 'i1', colorCorrection: { ...correction, tint: Number.NaN }
    }, ctx()), 'INVALID_COLOR_CORRECTION')

    const mask = { type: 'rectangle' as const, id: 'm1', centerX: 0.5, centerY: 0.5, width: 1, height: 1, feather: 0, inverted: false, rotation: 0 }
    const masked = applyOp(base, { type: 'setClipMasks', clipId: 'i1', masks: [mask] }, ctx())
    expect(requireClip(masked, 'i1')).toMatchObject({ masks: [mask] })
    expectValid(masked)
    expectEditorCode(() => applyOp(base, { type: 'setClipMasks', clipId: 'a1', masks: [] }, ctx()), 'NOT_MASKABLE')
    expectEditorCode(() => applyOp(base, { type: 'setClipMasks', clipId: 'i1', masks: [mask, mask] }, ctx()), 'DUPLICATE_MASK_ID')
    expectEditorCode(() => applyOp(base, { type: 'setClipMasks', clipId: 'i1', masks: [{
      type: 'freeform', id: 'p', feather: 0, inverted: false, points: [], closed: true,
      centerX: 0.5, centerY: 0.5, rotation: 0, scale: 1
    }] }, ctx()), 'INVALID_MASK_PATH')
  })

  it('sets pitch/visual properties and handles text track ordering/removal', () => {
    const base = doc({ clips: [video({ id: 'v1' }), audio({ id: 'a1' })] })
    const audioSet = applyOp(base, { type: 'setClipProps', clipId: 'a1', pitchPreserve: false }, ctx())
    expect(requireClip(audioSet, 'a1')).toMatchObject({ pitchPreserve: false })
    expectValid(audioSet)
    const visualSet = applyOp(base, { type: 'setClipProps', clipId: 'v1', opacity: 0.5, flipH: true, flipV: true }, ctx())
    expect(requireClip(visualSet, 'v1')).toMatchObject({ opacity: 0.5, flipH: true, flipV: true })
    expectValid(visualSet)
    expectEditorCode(() => applyOp(base, { type: 'setClipProps', clipId: 'v1', pitchPreserve: false }, ctx()), 'NOT_AUDIO')
    expectEditorCode(() => applyOp(base, { type: 'setClipProps', clipId: 'a1', opacity: 0.5 }, ctx()), 'NOT_VISUAL')
    expectEditorCode(() => applyOp(base, { type: 'setClipProps', clipId: 'v1', opacity: 2 }, ctx()), 'INVALID_OPACITY')

    const added = applyOp(doc(), { type: 'addTrack', track: textTrack }, ctx())
    expect(added.timeline.tracks[0]?.id).toBe('track-t1')
    expectValid(added)
    const removed = applyOp(added, { type: 'removeTrack', trackId: 'track-t1' }, ctx())
    expect(removed.timeline.tracks.some((track) => track.id === 'track-t1')).toBe(false)
    expectValid(removed)
    const oneEach = doc({ tracks: doc().timeline.tracks.slice(0, 2).map((track) => ({ ...track, assemblyManaged: false })) })
    expectEditorCode(() => applyOp(oneEach, {
      type: 'removeTrack', trackId: 'track-v1'
    }, ctx()), 'LAST_TRACK')
  })
})

describe('insertGap', () => {
  const expectEditorCode = (action: () => unknown, code: string, message: string): void => {
    try {
      action()
      throw new Error(`Expected EditorOpError ${code}`)
    } catch (error) {
      expect(error).toBeInstanceOf(EditorOpError)
      expect((error as EditorOpError).code).toBe(code)
      expect((error as EditorOpError).message).toBe(message)
    }
  }

  it('shifts clips at or after the gap across unlocked tracks and leaves earlier clips in place', () => {
    const base = doc({
      clips: [
        video({ id: 'before', sourceOut: 2 }),
        video({ id: 'at', timelineStart: 4 }),
        audio({ id: 'after', timelineStart: 7 })
      ]
    })
    const result = applyOp(base, { type: 'insertGap', time: 4, duration: 3 }, ctx())
    expect(requireClip(result, 'before').timelineStart).toBe(0)
    expect(requireClip(result, 'at').timelineStart).toBe(7)
    expect(requireClip(result, 'after').timelineStart).toBe(10)
    expectValid(result)
  })

  it('does not move, split, or trim a straddling clip but still shifts the following clip', () => {
    const base = doc({
      clips: [
        video({ id: 'straddling', sourceOut: 6 }),
        video({ id: 'after', timelineStart: 6 })
      ]
    })
    const original = requireClip(base, 'straddling')
    const result = applyOp(base, { type: 'insertGap', time: 4, duration: 2 }, ctx())
    expect(result.timeline.clips).toHaveLength(2)
    expect(requireClip(result, 'straddling')).toEqual(original)
    expect(requireClip(result, 'after').timelineStart).toBe(8)
    expectValid(result)
  })

  it('skips clips on locked tracks while shifting clips on unlocked tracks', () => {
    const base = doc({
      tracks: doc().timeline.tracks.map((track) =>
        track.id === 'track-a1' ? { ...track, locked: true } : track
      ),
      clips: [video({ id: 'video', timelineStart: 5 }), audio({ id: 'audio', timelineStart: 5 })]
    })
    const result = applyOp(base, { type: 'insertGap', time: 5, duration: 2 }, ctx())
    expect(requireClip(result, 'video').timelineStart).toBe(7)
    expect(requireClip(result, 'audio').timelineStart).toBe(5)
    expectValid(result)
  })

  it('shifts both members of a downstream linked A/V pair and preserves the link', () => {
    const base = doc({
      clips: [
        video({ id: 'video', timelineStart: 5, linkId: 'link-1' }),
        audio({ id: 'audio', timelineStart: 5, linkId: 'link-1' })
      ]
    })
    const result = applyOp(base, { type: 'insertGap', time: 5, duration: 2 }, ctx())
    expect(requireClip(result, 'video')).toMatchObject({ timelineStart: 7, linkId: 'link-1' })
    expect(requireClip(result, 'audio')).toMatchObject({ timelineStart: 7, linkId: 'link-1' })
    expectValid(result)
  })

  it('preserves a transition when both clips shift and drops it when the cut separates', () => {
    const transition = {
      id: 'transition',
      trackId: 'track-v1',
      leftClipId: 'left',
      rightClipId: 'right',
      type: 'dissolve' as const,
      duration: 0.5
    }
    const bothShift = doc({
      clips: [
        video({ id: 'left', timelineStart: 5, sourceOut: 5 }),
        video({ id: 'right', timelineStart: 10 })
      ],
      transitions: [transition]
    })
    const shifted = applyOp(bothShift, { type: 'insertGap', time: 5, duration: 2 }, ctx())
    expect(shifted.timeline.transitions).toEqual([transition])
    expectValid(shifted)

    const onlyRightShifts = doc({
      clips: [video({ id: 'left', sourceOut: 5 }), video({ id: 'right', timelineStart: 5 })],
      transitions: [transition]
    })
    const separated = applyOp(
      onlyRightShifts,
      { type: 'insertGap', time: 5, duration: 2 },
      ctx()
    )
    expect(separated.timeline.transitions).toEqual([])
    expectValid(separated)
  })

  it('rejects zero and negative durations before rejecting an invalid time', () => {
    for (const duration of [0, -1]) {
      expectEditorCode(
        () => applyOp(doc(), { type: 'insertGap', time: -1, duration }, ctx()),
        'INVALID_GAP',
        'Gap duration must be > 0'
      )
    }
    expectEditorCode(
      () => applyOp(doc(), { type: 'insertGap', time: -1, duration: 1 }, ctx()),
      'NEGATIVE_TIME',
      'Gap time cannot be before 0'
    )
  })

  it('rejects non-finite duration and time values', () => {
    for (const duration of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expectEditorCode(
        () => applyOp(doc(), { type: 'insertGap', time: 0, duration }, ctx()),
        'INVALID_GAP',
        'Gap duration must be > 0'
      )
    }
    for (const time of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expectEditorCode(
        () => applyOp(doc(), { type: 'insertGap', time, duration: 1 }, ctx()),
        'NEGATIVE_TIME',
        'Gap time cannot be before 0'
      )
    }
  })

  it('shifts a clip starting exactly at the gap time', () => {
    const result = applyOp(
      doc({ clips: [video({ id: 'at-boundary', timelineStart: 3 })] }),
      { type: 'insertGap', time: 3, duration: 1 },
      ctx()
    )
    expect(requireClip(result, 'at-boundary').timelineStart).toBe(4)
    expectValid(result)
  })

  it('leaves user and assembly markers byte-identical', () => {
    const base = doc({
      markers: [
        { id: 'act', kind: 'act', refId: 'act-1', name: 'Act', time: 0 },
        { id: 'scene', kind: 'scene', refId: 'scene-1', name: 'Scene', time: 3 },
        { id: 'user', kind: 'user', name: 'Note', time: 7 }
      ],
      clips: [video({ id: 'video', timelineStart: 5 })]
    })
    const before = JSON.stringify(base.timeline.markers)
    const result = applyOp(base, { type: 'insertGap', time: 5, duration: 2 }, ctx())
    expect(JSON.stringify(result.timeline.markers)).toBe(before)
    expect(result.timeline.markers).toBe(base.timeline.markers)
    expectValid(result)
  })
})

describe('moveTrack', () => {
  const trackIds = (document: ReturnType<typeof doc>): string[] =>
    document.timeline.tracks.map((track) => track.id)

  const expectEditorCode = (action: () => unknown, code: string, message: string): void => {
    try {
      action()
      throw new Error(`Expected EditorOpError ${code}`)
    } catch (error) {
      expect(error).toBeInstanceOf(EditorOpError)
      expect((error as EditorOpError).code).toBe(code)
      expect((error as EditorOpError).message).toBe(message)
    }
  }

  it('reorders middle to first and first to last without changing clip track ids', () => {
    const base = doc({
      clips: [video({ id: 'video', trackId: 'track-v2' }), audio({ id: 'audio' })]
    })
    const middleToFirst = applyOp(
      base,
      { type: 'moveTrack', trackId: 'track-v2', toIndex: 0 },
      ctx()
    )
    expect(trackIds(middleToFirst)).toEqual(['track-v2', 'track-v1', 'track-a1', 'track-a2'])
    expect(middleToFirst.timeline.clips.map((clip) => clip.trackId)).toEqual([
      'track-v2',
      'track-a1'
    ])
    expectValid(middleToFirst)

    const firstToLast = applyOp(
      middleToFirst,
      { type: 'moveTrack', trackId: 'track-v2', toIndex: 3 },
      ctx()
    )
    expect(trackIds(firstToLast)).toEqual(['track-v1', 'track-a1', 'track-a2', 'track-v2'])
    expect(firstToLast.timeline.clips.map((clip) => clip.trackId)).toEqual([
      'track-v2',
      'track-a1'
    ])
    expectValid(firstToLast)
  })

  it('clamps indices beyond the track count to last and negative indices to first', () => {
    const base = doc()
    const last = applyOp(base, { type: 'moveTrack', trackId: 'track-v1', toIndex: 99 }, ctx())
    expect(trackIds(last)).toEqual(['track-a1', 'track-v2', 'track-a2', 'track-v1'])
    expectValid(last)

    const first = applyOp(base, { type: 'moveTrack', trackId: 'track-a2', toIndex: -99 }, ctx())
    expect(trackIds(first)).toEqual(['track-a2', 'track-v1', 'track-a1', 'track-v2'])
    expectValid(first)
  })

  it('keeps the track order unchanged for a same-index move', () => {
    const base = doc()
    const result = applyOp(base, { type: 'moveTrack', trackId: 'track-a1', toIndex: 1 }, ctx())
    expect(trackIds(result)).toEqual(trackIds(base))
    expectValid(result)
  })

  it('rejects an unknown track and non-finite target indices', () => {
    expectEditorCode(
      () => applyOp(doc(), { type: 'moveTrack', trackId: 'missing', toIndex: 0 }, ctx()),
      'TRACK_NOT_FOUND',
      'Track not found: missing'
    )
    for (const toIndex of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expectEditorCode(
        () => applyOp(doc(), { type: 'moveTrack', trackId: 'track-v1', toIndex }, ctx()),
        'INVALID_TRACK_INDEX',
        'Track index must be finite'
      )
    }
  })

  it('allows an assembly-managed track to move', () => {
    const base = doc()
    const result = applyOp(base, { type: 'moveTrack', trackId: 'track-v1', toIndex: 3 }, ctx())
    expect(trackIds(result)).toEqual(['track-a1', 'track-v2', 'track-a2', 'track-v1'])
    expect(result.timeline.tracks[3]).toMatchObject({
      id: 'track-v1',
      assemblyManaged: true
    })
    expectValid(result)
  })

  it('touches only the tracks array', () => {
    const base = doc({
      clips: [video({ id: 'left', sourceOut: 5 }), video({ id: 'right', timelineStart: 5 })],
      transitions: [
        {
          id: 'transition',
          trackId: 'track-v1',
          leftClipId: 'left',
          rightClipId: 'right',
          type: 'dissolve',
          duration: 0.5
        }
      ],
      markers: [{ id: 'user', kind: 'user', name: 'Note', time: 2 }]
    })
    const result = applyOp(base, { type: 'moveTrack', trackId: 'track-a2', toIndex: 0 }, ctx())
    expect(result.timeline.tracks).not.toBe(base.timeline.tracks)
    expect(result.timeline.clips).toBe(base.timeline.clips)
    expect(result.timeline.transitions).toBe(base.timeline.transitions)
    expect(result.timeline.markers).toBe(base.timeline.markers)
    expect(result.timeline.clips).toEqual(base.timeline.clips)
    expect(result.timeline.transitions).toEqual(base.timeline.transitions)
    expect(result.timeline.markers).toEqual(base.timeline.markers)
    expectValid(result)
  })
})

describe('slipClips (RF-EDIT W11)', () => {
  const REVISION_A = '33333333-3333-4333-8333-333333333333'

  it('shifts the source window without moving timeline placement', () => {
    const base = doc({ clips: [video({ id: 'v1', timelineStart: 3, sourceIn: 1, sourceOut: 4 })] })
    const result = applyOp(
      base,
      { type: 'slipClips', clipIds: ['v1'], delta: 2 },
      ctx({ sourceDurations: new Map([[REVISION_A, 10]]) })
    )
    const clip = requireClip(result, 'v1') as VideoClip
    expect(clip.timelineStart).toBe(3)
    expect(clip.sourceIn).toBe(3)
    expect(clip.sourceOut).toBe(6)
    expect(clipDuration(clip)).toBeCloseTo(3)
    expectValid(result)
  })

  it('clamps at the head of the media (sourceIn 0)', () => {
    const base = doc({ clips: [video({ id: 'v1', sourceIn: 1, sourceOut: 4 })] })
    const result = applyOp(base, { type: 'slipClips', clipIds: ['v1'], delta: -5 }, ctx())
    const clip = requireClip(result, 'v1') as VideoClip
    expect(clip.sourceIn).toBe(0)
    expect(clip.sourceOut).toBe(3)
  })

  it('clamps at the tail when the source duration is known', () => {
    const base = doc({ clips: [video({ id: 'v1', sourceIn: 0, sourceOut: 4 })] })
    const result = applyOp(
      base,
      { type: 'slipClips', clipIds: ['v1'], delta: 3 },
      ctx({ sourceDurations: new Map([[REVISION_A, 5]]) })
    )
    const clip = requireClip(result, 'v1') as VideoClip
    expect(clip.sourceIn).toBe(1)
    expect(clip.sourceOut).toBe(5)
  })

  it('clamps jointly so a linked pair moves in lockstep', () => {
    const base = doc({
      clips: [
        video({ id: 'v1', linkId: 'link', sourceIn: 2, sourceOut: 5 }),
        audio({ id: 'a1', linkId: 'link', sourceIn: 0.5, sourceOut: 3.5 })
      ]
    })
    const result = applyOp(base, { type: 'slipClips', clipIds: ['v1', 'a1'], delta: -3 }, ctx())
    expect((requireClip(result, 'v1') as VideoClip).sourceIn).toBe(1.5)
    expect((requireClip(result, 'a1') as AudioClip).sourceIn).toBe(0)
  })

  it('converts the timeline delta through clip speed', () => {
    const base = doc({ clips: [video({ id: 'v1', sourceIn: 0, sourceOut: 8, speed: 2 })] })
    const result = applyOp(
      base,
      { type: 'slipClips', clipIds: ['v1'], delta: 1 },
      ctx({ sourceDurations: new Map([[REVISION_A, 20]]) })
    )
    const clip = requireClip(result, 'v1') as VideoClip
    expect(clip.sourceIn).toBe(2)
    expect(clip.sourceOut).toBe(10)
  })

  it('refuses clips without a source window', () => {
    const base = doc({ clips: [placeholder({ id: 'p1' })] })
    expect(() => applyOp(base, { type: 'slipClips', clipIds: ['p1'], delta: 1 }, ctx())).toThrow(
      EditorOpError
    )
  })

  it('refuses locked tracks', () => {
    const base = doc({ clips: [video({ id: 'v1', sourceIn: 1 })] })
    const locked = {
      ...base,
      timeline: {
        ...base.timeline,
        tracks: base.timeline.tracks.map((track) =>
          track.id === 'track-v1' ? { ...track, locked: true } : track
        )
      }
    }
    expect(() => applyOp(locked, { type: 'slipClips', clipIds: ['v1'], delta: -1 }, ctx())).toThrow(
      EditorOpError
    )
  })

  it('is a no-op below the timeline epsilon and when the window is pinned', () => {
    const base = doc({ clips: [video({ id: 'v1', sourceIn: 0, sourceOut: 5 })] })
    // sourceIn 0 pins negative slips entirely.
    expect(applyOp(base, { type: 'slipClips', clipIds: ['v1'], delta: -2 }, ctx())).toBe(base)
    expect(applyOp(base, { type: 'slipClips', clipIds: ['v1'], delta: 0 }, ctx())).toBe(base)
  })
})

describe('rollCuts (RF-EDIT W11)', () => {
  const REVISION_A = '33333333-3333-4333-8333-333333333333'
  const rollBase = () =>
    doc({
      clips: [
        video({ id: 'left', timelineStart: 0, sourceIn: 0, sourceOut: 4 }),
        video({ id: 'right', timelineStart: 4, sourceIn: 2, sourceOut: 8 })
      ]
    })

  it('moves the cut both ways, clamped by source material and minimum durations', () => {
    const base = rollBase()
    const sourceDurations = new Map([[REVISION_A, 10]])
    const forward = applyOp(
      base,
      { type: 'rollCuts', cuts: [{ leftClipId: 'left', rightClipId: 'right' }], delta: 2 },
      ctx({ sourceDurations })
    )
    expect(clipEnd(requireClip(forward, 'left'))).toBeCloseTo(6)
    expect(requireClip(forward, 'right').timelineStart).toBeCloseTo(6)
    // Backward wants -10; right's sourceIn allows only -2.
    const backward = applyOp(
      base,
      { type: 'rollCuts', cuts: [{ leftClipId: 'left', rightClipId: 'right' }], delta: -10 },
      ctx({ sourceDurations })
    )
    expect(clipEnd(requireClip(backward, 'left'))).toBeCloseTo(2)
    expect(requireClip(backward, 'right').timelineStart).toBeCloseTo(2)
    expect((requireClip(backward, 'right') as VideoClip).sourceIn).toBeCloseTo(0)
    expectValid(forward)
    expectValid(backward)
  })

  it('a transition on the rolled cut SURVIVES (single finalize — the P1 regression pin)', () => {
    const base = doc({
      clips: [
        video({ id: 'left', timelineStart: 0, sourceIn: 0, sourceOut: 4 }),
        video({ id: 'right', timelineStart: 4, sourceIn: 2, sourceOut: 8 })
      ],
      transitions: [
        {
          id: 'tr',
          trackId: 'track-v1',
          leftClipId: 'left',
          rightClipId: 'right',
          type: 'dissolve',
          duration: 0.5
        }
      ]
    })
    const result = applyOp(
      base,
      { type: 'rollCuts', cuts: [{ leftClipId: 'left', rightClipId: 'right' }], delta: 1.5 },
      ctx({ sourceDurations: new Map([[REVISION_A, 10]]) })
    )
    expect(result.timeline.transitions).toHaveLength(1)
    expect(result.timeline.transitions[0]?.id).toBe('tr')
    expect(result.timeline.transitions[0]?.duration).toBe(0.5)
    expectValid(result)
  })

  it('refuses non-adjacent clips, shared clips, and locked tracks', () => {
    const gapped = doc({
      clips: [
        video({ id: 'left', timelineStart: 0, sourceOut: 4 }),
        video({ id: 'right', timelineStart: 6 })
      ]
    })
    expect(() =>
      applyOp(gapped, { type: 'rollCuts', cuts: [{ leftClipId: 'left', rightClipId: 'right' }], delta: 1 }, ctx())
    ).toThrow(EditorOpError)

    const triple = doc({
      clips: [
        video({ id: 'a', timelineStart: 0, sourceOut: 2 }),
        video({ id: 'b', timelineStart: 2, sourceOut: 2 }),
        video({ id: 'c', timelineStart: 4, sourceOut: 2 })
      ]
    })
    expect(() =>
      applyOp(
        triple,
        {
          type: 'rollCuts',
          cuts: [
            { leftClipId: 'a', rightClipId: 'b' },
            { leftClipId: 'b', rightClipId: 'c' }
          ],
          delta: 0.5
        },
        ctx()
      )
    ).toThrow(EditorOpError)

    const base = rollBase()
    const locked = {
      ...base,
      timeline: {
        ...base.timeline,
        tracks: base.timeline.tracks.map((track) =>
          track.id === 'track-v1' ? { ...track, locked: true } : track
        )
      }
    }
    expect(() =>
      applyOp(locked, { type: 'rollCuts', cuts: [{ leftClipId: 'left', rightClipId: 'right' }], delta: 1 }, ctx())
    ).toThrow(EditorOpError)
  })
})
