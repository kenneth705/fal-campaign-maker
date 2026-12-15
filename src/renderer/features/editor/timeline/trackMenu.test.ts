import { describe, expect, it } from 'vitest'
import { applyOp } from '@shared/editor/ops'
import { doc, textClip, video } from '@shared/editor/test-fixtures'
import { removeTrackEligibility } from './trackMenu'

const textTrack = (id: string, name: string) => ({
  id,
  type: 'text' as const,
  name,
  muted: false,
  locked: false,
  assemblyManaged: false
})

describe('removeTrackEligibility', () => {
  it('refuses unknown tracks', () => {
    expect(removeTrackEligibility(doc(), 'nope')).toEqual({
      allowed: false,
      reason: 'Track not found'
    })
  })

  it('refuses assembly-managed tracks', () => {
    expect(removeTrackEligibility(doc(), 'track-v1')).toEqual({
      allowed: false,
      reason: 'Assembly-managed tracks cannot be removed'
    })
  })

  it('refuses tracks that still have clips', () => {
    const base = doc({ clips: [video({ id: 'v1', trackId: 'track-v2' })] })
    expect(removeTrackEligibility(base, 'track-v2')).toEqual({
      allowed: false,
      reason: 'Track has clips'
    })
  })

  it('refuses the last track of a media type, even when unmanaged', () => {
    const base = doc({
      tracks: [
        { id: 'only-v', type: 'video', name: 'V1', muted: false, locked: false, assemblyManaged: false },
        { id: 'only-a', type: 'audio', name: 'A1', muted: false, locked: false, assemblyManaged: false }
      ]
    })
    expect(removeTrackEligibility(base, 'only-v')).toEqual({
      allowed: false,
      reason: 'Cannot remove the last video track'
    })
    expect(removeTrackEligibility(base, 'only-a')).toEqual({
      allowed: false,
      reason: 'Cannot remove the last audio track'
    })
  })

  it('allows the last text track (text has no last-track guard)', () => {
    const base = doc({
      tracks: [
        { id: 'only-v', type: 'video', name: 'V1', muted: false, locked: false, assemblyManaged: false },
        { id: 'only-a', type: 'audio', name: 'A1', muted: false, locked: false, assemblyManaged: false },
        textTrack('track-t1', 'Titles')
      ]
    })
    expect(removeTrackEligibility(base, 'track-t1')).toEqual({ allowed: true })
  })

  it('an empty text track with clips on a SIBLING text track stays removable', () => {
    const base = doc({
      tracks: [
        { id: 'only-v', type: 'video', name: 'V1', muted: false, locked: false, assemblyManaged: false },
        { id: 'only-a', type: 'audio', name: 'A1', muted: false, locked: false, assemblyManaged: false },
        textTrack('track-t1', 'Titles'),
        textTrack('track-t2', 'Titles 2')
      ],
      clips: [textClip({ id: 't1', trackId: 'track-t1' })]
    })
    expect(removeTrackEligibility(base, 'track-t2')).toEqual({ allowed: true })
    expect(removeTrackEligibility(base, 'track-t1')).toEqual({
      allowed: false,
      reason: 'Track has clips'
    })
  })

  it('allowed:true means the op itself succeeds (guards stay in sync)', () => {
    const base = doc()
    const eligibility = removeTrackEligibility(base, 'track-v2')
    expect(eligibility).toEqual({ allowed: true })
    const next = applyOp(base, { type: 'removeTrack', trackId: 'track-v2' })
    expect(next.timeline.tracks.map((track) => track.id)).not.toContain('track-v2')
  })

  it('decision matches applyOp on every guard case (drift pin, both directions)', () => {
    const cases: Array<{ document: ReturnType<typeof doc>; trackId: string }> = [
      { document: doc(), trackId: 'nope' },
      { document: doc(), trackId: 'track-v1' },
      { document: doc(), trackId: 'track-v2' },
      { document: doc({ clips: [video({ id: 'v1', trackId: 'track-v2' })] }), trackId: 'track-v2' },
      {
        document: doc({
          tracks: [
            { id: 'only-v', type: 'video', name: 'V1', muted: false, locked: false, assemblyManaged: false },
            { id: 'only-a', type: 'audio', name: 'A1', muted: false, locked: false, assemblyManaged: false }
          ]
        }),
        trackId: 'only-v'
      },
      {
        document: doc({
          tracks: [
            { id: 'only-v', type: 'video', name: 'V1', muted: false, locked: false, assemblyManaged: false },
            { id: 'only-a', type: 'audio', name: 'A1', muted: false, locked: false, assemblyManaged: false },
            textTrack('track-t1', 'Titles')
          ]
        }),
        trackId: 'track-t1'
      }
    ]
    for (const { document, trackId } of cases) {
      const allowed = removeTrackEligibility(document, trackId).allowed
      const opSucceeds = (() => {
        try {
          applyOp(document, { type: 'removeTrack', trackId })
          return true
        } catch {
          return false
        }
      })()
      expect(allowed, `trackId=${trackId}`).toBe(opSucceeds)
    }
  })
})
