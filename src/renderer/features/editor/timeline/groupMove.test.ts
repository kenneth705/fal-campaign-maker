import { describe, expect, it } from 'vitest'
import { applyOp } from '@shared/editor/ops'
import { validateDocument } from '@shared/editor/query'
import { audio, doc, video } from '@shared/editor/test-fixtures'
import {
  buildMoveGroup,
  plannedTrackToEditorTrack,
  resolveGroupMove,
  snapGroupEdges
} from './groupMove'

/**
 * Group-move resolution tests (RF-EDIT W5). Port-informed by OpenCut-classic's
 * group-move suite (MIT, pinned cf5e79e9), re-fixtured to our flat tracks and
 * linkId expansion. Default fixture rows:
 * [0 track-v1 video, 1 track-a1 audio, 2 track-v2 video, 3 track-a2 audio].
 */

function pairedDoc() {
  return doc({
    clips: [
      video({ id: 'v', trackId: 'track-v1', timelineStart: 2, sourceOut: 4, linkId: 'link-1' }),
      audio({ id: 'a', trackId: 'track-a1', timelineStart: 2, sourceOut: 4, linkId: 'link-1' }),
      video({ id: 'other', trackId: 'track-v2', timelineStart: 10, sourceOut: 4 })
    ]
  })
}

describe('buildMoveGroup', () => {
  it('expands the selection through linkIds so A/V pairs travel together', () => {
    const group = buildMoveGroup({
      document: pairedDoc(),
      anchorClipId: 'v',
      selectedClipIds: []
    })
    expect(group).not.toBeNull()
    expect(group!.members.map((member) => member.clipId).sort()).toEqual(['a', 'v'])
    expect(group!.anchor.clipId).toBe('v')
    const audioMember = group!.members.find((member) => member.clipId === 'a')!
    expect(audioMember.timeOffset).toBe(0)
    expect(audioMember.trackType).toBe('audio')
    expect(audioMember.rowIndex).toBe(1)
  })

  it('dedupes an explicitly selected link partner', () => {
    const group = buildMoveGroup({
      document: pairedDoc(),
      anchorClipId: 'v',
      selectedClipIds: ['a', 'v']
    })
    expect(group!.members).toHaveLength(2)
  })

  it('excludes locked-track members; a locked anchor kills the drag', () => {
    const base = pairedDoc()
    const lockedAudio = {
      ...base,
      timeline: {
        ...base.timeline,
        tracks: base.timeline.tracks.map((track) =>
          track.id === 'track-a1' ? { ...track, locked: true } : track
        )
      }
    }
    const group = buildMoveGroup({
      document: lockedAudio,
      anchorClipId: 'v',
      selectedClipIds: []
    })
    expect(group!.members.map((member) => member.clipId)).toEqual(['v'])

    const lockedVideo = {
      ...base,
      timeline: {
        ...base.timeline,
        tracks: base.timeline.tracks.map((track) =>
          track.id === 'track-v1' ? { ...track, locked: true } : track
        )
      }
    }
    expect(
      buildMoveGroup({ document: lockedVideo, anchorClipId: 'v', selectedClipIds: [] })
    ).toBeNull()
  })
})

describe('resolveGroupMove — existing tracks', () => {
  it('moves the pair in time on their own tracks', () => {
    const document = pairedDoc()
    const group = buildMoveGroup({ document, anchorClipId: 'v', selectedClipIds: [] })!
    const result = resolveGroupMove({
      document,
      group,
      anchorStart: 6,
      target: { kind: 'existingTrack', anchorTargetTrackId: 'track-v1' }
    })
    expect(result).not.toBeNull()
    expect(result!.createTracks).toEqual([])
    expect(result!.moves).toEqual(
      expect.arrayContaining([
        { clipId: 'v', trackId: 'track-v1', timelineStart: 6 },
        { clipId: 'a', trackId: 'track-a1', timelineStart: 6 }
      ])
    )
    // The result feeds ONE moveClips op and the document stays valid.
    const next = applyOp(document, { type: 'moveClips', moves: result!.moves, overwrite: false })
    expect(validateDocument(next)).toEqual([])
  })

  it('re-homes members preserving relative row order when the anchor changes rows', () => {
    const document = pairedDoc()
    const group = buildMoveGroup({ document, anchorClipId: 'v', selectedClipIds: [] })!
    // Anchor video drops on track-v2 (row 2); the audio partner walks DOWN to track-a2 (row 3).
    const result = resolveGroupMove({
      document,
      group,
      anchorStart: 2,
      target: { kind: 'existingTrack', anchorTargetTrackId: 'track-v2' }
    })
    expect(result).not.toBeNull()
    const byClip = Object.fromEntries(result!.moves.map((move) => [move.clipId, move.trackId]))
    expect(byClip).toEqual({ v: 'track-v2', a: 'track-a2' })
  })

  it('clamps the anchor so no member lands before 0', () => {
    const document = doc({
      clips: [
        video({ id: 'late', trackId: 'track-v1', timelineStart: 5, sourceOut: 4 }),
        video({ id: 'early', trackId: 'track-v2', timelineStart: 3, sourceOut: 4 })
      ]
    })
    const group = buildMoveGroup({
      document,
      anchorClipId: 'late',
      selectedClipIds: ['early']
    })!
    // early's offset is −2 — anchor below 2 must clamp to 2.
    const result = resolveGroupMove({
      document,
      group,
      anchorStart: 0.5,
      target: { kind: 'existingTrack', anchorTargetTrackId: 'track-v1' }
    })
    expect(result).not.toBeNull()
    const late = result!.moves.find((move) => move.clipId === 'late')!
    const early = result!.moves.find((move) => move.clipId === 'early')!
    expect(late.timelineStart).toBe(2)
    expect(early.timelineStart).toBe(0)
  })

  it('rejects a move that overlaps stationary clips', () => {
    const document = pairedDoc()
    const group = buildMoveGroup({ document, anchorClipId: 'v', selectedClipIds: [] })!
    // Dropping the video onto track-v2 at t=9 collides with 'other' [10,14).
    const result = resolveGroupMove({
      document,
      group,
      anchorStart: 9,
      target: { kind: 'existingTrack', anchorTargetTrackId: 'track-v2' }
    })
    expect(result).toBeNull()
  })

  it('rejects when a member has no compatible row left', () => {
    const base = pairedDoc()
    const document = {
      ...base,
      timeline: {
        ...base.timeline,
        tracks: base.timeline.tracks.filter((track) => track.id !== 'track-a2')
      }
    }
    const group = buildMoveGroup({ document, anchorClipId: 'v', selectedClipIds: [] })!
    // Anchor on track-v2 (last row now) — the audio partner has no row below.
    const result = resolveGroupMove({
      document,
      group,
      anchorStart: 2,
      target: { kind: 'existingTrack', anchorTargetTrackId: 'track-v2' }
    })
    expect(result).toBeNull()
  })

  it('rejects an incompatible or locked anchor target', () => {
    const document = pairedDoc()
    const group = buildMoveGroup({ document, anchorClipId: 'v', selectedClipIds: [] })!
    expect(
      resolveGroupMove({
        document,
        group,
        anchorStart: 2,
        target: { kind: 'existingTrack', anchorTargetTrackId: 'track-a1' }
      })
    ).toBeNull()
  })
})

describe('resolveGroupMove — new tracks', () => {
  it('creates a same-type block and lands the members on the fresh tracks', () => {
    const document = doc({
      clips: [
        video({ id: 'v1', trackId: 'track-v1', timelineStart: 0, sourceOut: 4 }),
        video({ id: 'v2', trackId: 'track-v2', timelineStart: 1, sourceOut: 4 })
      ]
    })
    const group = buildMoveGroup({ document, anchorClipId: 'v1', selectedClipIds: ['v2'] })!
    const result = resolveGroupMove({
      document,
      group,
      anchorStart: 0,
      target: { kind: 'newTracks', anchorInsertIndex: 0, newTrackIds: ['new-1', 'new-2'] }
    })
    expect(result).not.toBeNull()
    expect(result!.createTracks.map((track) => track.index)).toEqual([0, 1])
    expect(result!.moves.map((move) => move.trackId)).toEqual(['new-1', 'new-2'])

    // addTrack ops (in order) + one moveClips keep the document valid.
    let next = document
    for (const planned of result!.createTracks) {
      next = applyOp(next, {
        type: 'addTrack',
        track: plannedTrackToEditorTrack(planned),
        index: planned.index
      })
    }
    next = applyOp(next, { type: 'moveClips', moves: result!.moves, overwrite: false })
    expect(validateDocument(next)).toEqual([])
    expect(next.timeline.tracks.map((track) => track.id).slice(0, 2)).toEqual(['new-1', 'new-2'])
  })

  it('refuses a mixed-type group (A/V pair falls back to existing tracks)', () => {
    const document = pairedDoc()
    const group = buildMoveGroup({ document, anchorClipId: 'v', selectedClipIds: [] })!
    expect(
      resolveGroupMove({
        document,
        group,
        anchorStart: 2,
        target: { kind: 'newTracks', anchorInsertIndex: 0, newTrackIds: ['new-1', 'new-2'] }
      })
    ).toBeNull()
  })
})

describe('snapGroupEdges', () => {
  it('snaps the group by its best member edge and adjusts the anchor', () => {
    const document = pairedDoc()
    const group = buildMoveGroup({ document, anchorClipId: 'v', selectedClipIds: [] })!
    // 'other' starts at 10; dragging the 4s-long pair near 5.9 puts the pair's
    // END edge (9.9) within threshold of nothing, but near 6.05 its end (10.05)
    // is 0.05 from 10 → anchor snaps to 6.
    const snapped = snapGroupEdges({
      document,
      group,
      anchorStart: 6.05,
      thresholdSeconds: 0.1
    })
    expect(snapped.snapped).not.toBeNull()
    expect(snapped.snappedAnchorStart).toBeCloseTo(6, 9)
  })

  it('members own edges never attract the group; playhead does when passed', () => {
    const document = pairedDoc()
    const group = buildMoveGroup({ document, anchorClipId: 'v', selectedClipIds: [] })!
    const noSnap = snapGroupEdges({
      document,
      group,
      anchorStart: 2.001,
      thresholdSeconds: 0.05
    })
    // Own start edges (2.0) are excluded — nothing else within 0.05s of 2.001.
    expect(noSnap.snapped).toBeNull()
    const playheadSnap = snapGroupEdges({
      document,
      group,
      anchorStart: 4.02,
      thresholdSeconds: 0.05,
      playhead: 4
    })
    expect(playheadSnap.snapped?.kind).toBe('playhead')
    expect(playheadSnap.snappedAnchorStart).toBeCloseTo(4, 9)
  })
})
