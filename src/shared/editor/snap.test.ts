import { describe, expect, it } from 'vitest'
import { collectSnapCandidates, resolveSnap } from './snap'
import { doc, video } from './test-fixtures'

describe('snap', () => {
  const document = doc({
    clips: [video({ id: 'v1' }), video({ id: 'v2', timelineStart: 8 })],
    markers: [{ id: 'm1', kind: 'user', name: 'M', time: 20 }]
  })

  it('collects timeline start, clip edges, markers, and playhead — excluding dragged clips', () => {
    const candidates = collectSnapCandidates(document, {
      excludeClipIds: new Set(['v2']),
      playhead: 6.5
    })
    const times = candidates.map((candidate) => candidate.time)
    expect(times).toEqual([0, 0, 5, 6.5, 20])
    expect(candidates.some((candidate) => candidate.refId === 'v2')).toBe(false)
  })

  it('snaps to the nearest candidate inside the threshold only', () => {
    const candidates = collectSnapCandidates(document, {})
    expect(resolveSnap(5.2, candidates, 0.3).time).toBe(5)
    expect(resolveSnap(5.2, candidates, 0.3).snapped?.kind).toBe('clip-edge')
    expect(resolveSnap(6.5, candidates, 0.3)).toEqual({ time: 6.5, snapped: null })
  })

  it('prefers the closest of several candidates', () => {
    const candidates = collectSnapCandidates(document, { playhead: 5.4 })
    expect(resolveSnap(5.3, candidates, 1).snapped?.kind).toBe('playhead')
  })
})
