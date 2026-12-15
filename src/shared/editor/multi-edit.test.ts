import { describe, expect, it } from 'vitest'
import {
  applyTransitionToCuts,
  audioMixSummary,
  selectedAdjacentCuts,
  uniformTransition
} from './multi-edit'
import { validateDocument } from './query'
import { audio, doc, image, placeholder, video } from './test-fixtures'

describe('audioMixSummary', () => {
  it('returns null for an empty selection', () => {
    expect(audioMixSummary([])).toBeNull()
  })

  it('reports a single value when all volumes agree and nothing is muted', () => {
    const summary = audioMixSummary([
      audio({ id: 'a1', volume: 0.8 }),
      audio({ id: 'a2', volume: 0.8 })
    ])
    expect(summary).toEqual({ volumeMin: 0.8, volumeMax: 0.8, muted: 'none' })
  })

  it('reports the volume range and all-muted', () => {
    const summary = audioMixSummary([
      audio({ id: 'a1', volume: 0.4, muted: true }),
      audio({ id: 'a2', volume: 1, muted: true })
    ])
    expect(summary).toEqual({ volumeMin: 0.4, volumeMax: 1, muted: 'all' })
  })

  it('reports mixed mute when only some clips are muted', () => {
    const summary = audioMixSummary([
      audio({ id: 'a1', muted: true }),
      audio({ id: 'a2', muted: false })
    ])
    expect(summary?.muted).toBe('mixed')
  })
})

describe('selectedAdjacentCuts', () => {
  it('finds the cut between two adjacent selected videos', () => {
    const document = doc({
      clips: [video({ id: 'v1' }), video({ id: 'v2', timelineStart: 5 })]
    })
    expect(selectedAdjacentCuts(document, new Set(['v1', 'v2']))).toEqual([
      { trackId: 'track-v1', leftClipId: 'v1', rightClipId: 'v2' }
    ])
  })

  it('finds every cut in a selected chain, in time order', () => {
    const document = doc({
      clips: [
        video({ id: 'v1' }),
        video({ id: 'v2', timelineStart: 5 }),
        video({ id: 'v3', timelineStart: 10 })
      ]
    })
    expect(selectedAdjacentCuts(document, new Set(['v1', 'v2', 'v3']))).toEqual([
      { trackId: 'track-v1', leftClipId: 'v1', rightClipId: 'v2' },
      { trackId: 'track-v1', leftClipId: 'v2', rightClipId: 'v3' }
    ])
  })

  it('ignores gaps at or past the cut epsilon', () => {
    const document = doc({
      clips: [video({ id: 'v1' }), video({ id: 'v2', timelineStart: 5.2 })]
    })
    expect(selectedAdjacentCuts(document, new Set(['v1', 'v2']))).toEqual([])
  })

  it('requires BOTH sides of the cut to be selected', () => {
    const document = doc({
      clips: [video({ id: 'v1' }), video({ id: 'v2', timelineStart: 5 })]
    })
    expect(selectedAdjacentCuts(document, new Set(['v1']))).toEqual([])
  })

  it('excludes placeholder endpoints (single-clip section parity)', () => {
    const document = doc({
      clips: [video({ id: 'v1' }), placeholder({ id: 'p1', timelineStart: 5 })]
    })
    expect(selectedAdjacentCuts(document, new Set(['v1', 'p1']))).toEqual([])
  })

  it('pairs mixed video|image kinds', () => {
    const document = doc({
      clips: [video({ id: 'v1' }), image({ id: 'i1', timelineStart: 5 })]
    })
    expect(selectedAdjacentCuts(document, new Set(['v1', 'i1']))).toEqual([
      { trackId: 'track-v1', leftClipId: 'v1', rightClipId: 'i1' }
    ])
  })

  it('walks tracks independently and in track order', () => {
    const document = doc({
      clips: [
        video({ id: 'b1', trackId: 'track-v2' }),
        video({ id: 'b2', trackId: 'track-v2', timelineStart: 5 }),
        video({ id: 'a1' }),
        video({ id: 'a2', timelineStart: 5 })
      ]
    })
    expect(selectedAdjacentCuts(document, new Set(['a1', 'a2', 'b1', 'b2']))).toEqual([
      { trackId: 'track-v1', leftClipId: 'a1', rightClipId: 'a2' },
      { trackId: 'track-v2', leftClipId: 'b1', rightClipId: 'b2' }
    ])
  })

  it('never derives cuts from audio clips (audio tracks are skipped)', () => {
    const document = doc({
      clips: [audio({ id: 'a1' }), audio({ id: 'a2', timelineStart: 5 })]
    })
    expect(selectedAdjacentCuts(document, new Set(['a1', 'a2']))).toEqual([])
  })
})

describe('uniformTransition', () => {
  it('returns the shared transition when type AND duration agree', () => {
    expect(
      uniformTransition([
        { type: 'dissolve', duration: 0.5 },
        { type: 'dissolve', duration: 0.5 }
      ])
    ).toEqual({ type: 'dissolve', duration: 0.5 })
  })

  it('is null when durations differ (post-clamp drift must not prefill)', () => {
    expect(
      uniformTransition([
        { type: 'dissolve', duration: 0.5 },
        { type: 'dissolve', duration: 0.3 }
      ])
    ).toBeNull()
  })

  it('is null when types differ, any cut lacks a transition, or the list is empty', () => {
    expect(
      uniformTransition([
        { type: 'dissolve', duration: 0.5 },
        { type: 'wipe-left', duration: 0.5 }
      ])
    ).toBeNull()
    expect(uniformTransition([{ type: 'dissolve', duration: 0.5 }, null])).toBeNull()
    expect(uniformTransition([null, { type: 'dissolve', duration: 0.5 }])).toBeNull()
    expect(uniformTransition([])).toBeNull()
  })
})

describe('applyTransitionToCuts', () => {
  const chain = () =>
    doc({
      clips: [
        video({ id: 'v1' }),
        video({ id: 'v2', timelineStart: 5 }),
        video({ id: 'v3', timelineStart: 10 })
      ]
    })
  const chainCuts = [
    { trackId: 'track-v1', leftClipId: 'v1', rightClipId: 'v2' },
    { trackId: 'track-v1', leftClipId: 'v2', rightClipId: 'v3' }
  ]

  it('applies the same transition to every cut', () => {
    const result = applyTransitionToCuts(chain(), chainCuts, { type: 'dissolve', duration: 0.5 })
    expect(result.applied).toBe(2)
    expect(result.skipped).toBe(0)
    expect(result.document.timeline.transitions).toHaveLength(2)
    for (const transition of result.document.timeline.transitions) {
      expect(transition.type).toBe('dissolve')
      expect(transition.duration).toBeCloseTo(0.5)
    }
    expect(validateDocument(result.document)).toEqual([])
  })

  it('skips a refused cut (too short) and keeps the rest', () => {
    const document = doc({
      clips: [
        video({ id: 'v1' }),
        // 0.04s clip: the op clamps duration to it, which is under the minimum → refuse.
        video({ id: 'tiny', timelineStart: 5, sourceIn: 0, sourceOut: 0.04 }),
        video({ id: 'v3', timelineStart: 5.04 })
      ]
    })
    const result = applyTransitionToCuts(
      document,
      [
        { trackId: 'track-v1', leftClipId: 'v1', rightClipId: 'tiny' },
        { trackId: 'track-v1', leftClipId: 'tiny', rightClipId: 'v3' }
      ],
      { type: 'dissolve', duration: 0.5 }
    )
    expect(result.applied).toBe(0)
    expect(result.skipped).toBe(2)
    expect(result.document.timeline.transitions).toHaveLength(0)
  })

  it('clamps the duration to the shorter clip (op semantics ride along)', () => {
    const document = doc({
      clips: [video({ id: 'v1' }), video({ id: 'v2', timelineStart: 5, sourceOut: 1 })]
    })
    const result = applyTransitionToCuts(
      document,
      [{ trackId: 'track-v1', leftClipId: 'v1', rightClipId: 'v2' }],
      { type: 'wipe-left', duration: 3 }
    )
    expect(result.applied).toBe(1)
    expect(result.document.timeline.transitions[0]?.duration).toBeCloseTo(1)
  })

  it('null removes transitions on the given cuts and leaves others alone', () => {
    const seeded = applyTransitionToCuts(chain(), chainCuts, { type: 'dissolve', duration: 0.5 })
    const result = applyTransitionToCuts(
      seeded.document,
      [{ trackId: 'track-v1', leftClipId: 'v1', rightClipId: 'v2' }],
      null
    )
    expect(result.applied).toBe(1)
    expect(result.document.timeline.transitions).toHaveLength(1)
    expect(result.document.timeline.transitions[0]?.leftClipId).toBe('v2')
  })
})
