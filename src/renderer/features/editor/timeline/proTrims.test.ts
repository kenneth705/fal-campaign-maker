import { describe, expect, it } from 'vitest'
import { MIN_CLIP_DURATION_SECONDS } from '@shared/editor/document'
import { MIN_TRANSITION_DURATION_SECONDS, applyOp } from '@shared/editor/ops'
import { clipDuration, clipEnd, requireClip } from '@shared/editor/query'
import { REVISION_A, audio, doc, placeholder, textClip, video } from '@shared/editor/test-fixtures'
import { resolveRollPlan, resolveRollPlanNearPointer, rollOp, slipTargetIds } from './proTrims'

describe('slipTargetIds', () => {
  it('returns the clip plus linked media partners', () => {
    const clips = [
      video({ id: 'v1', linkId: 'link' }),
      audio({ id: 'a1', linkId: 'link' }),
      video({ id: 'v2' })
    ]
    expect(slipTargetIds(clips, 'v1').sort()).toEqual(['a1', 'v1'])
    expect(slipTargetIds(clips, 'v2')).toEqual(['v2'])
  })

  it('is empty for clips without a source window', () => {
    const clips = [placeholder({ id: 'p1' }), textClip({ id: 't1' })]
    expect(slipTargetIds(clips, 'p1')).toEqual([])
    expect(slipTargetIds(clips, 't1')).toEqual([])
  })
})

describe('resolveRollPlan', () => {
  const durations = new Map([[REVISION_A, 10]])

  it('finds the cut from either side and pre-clamps δ by both neighbors', () => {
    const base = doc({
      clips: [
        video({ id: 'left', timelineStart: 0, sourceIn: 0, sourceOut: 4 }),
        video({ id: 'right', timelineStart: 4, sourceIn: 2, sourceOut: 8 })
      ]
    })
    const fromLeft = resolveRollPlan(base, requireClip(base, 'left'), 'end', durations)
    const fromRight = resolveRollPlan(base, requireClip(base, 'right'), 'start', durations)
    expect(fromLeft).not.toBeNull()
    expect(fromRight).toEqual(fromLeft)
    expect(fromLeft!.cutTime).toBe(4)
    expect(fromLeft!.cuts).toEqual([{ leftClipId: 'left', rightClipId: 'right' }])
    // Forward: left can extend 10-4=6 of source, right can shrink to MIN → min wins at 6.
    expect(fromLeft!.max).toBeCloseTo(Math.min(6, 6 - MIN_CLIP_DURATION_SECONDS))
    // Backward: left shrinks to MIN (−(4−MIN)), right extends by its sourceIn 2 → −2 wins.
    expect(fromLeft!.min).toBeCloseTo(-2)
  })

  it('returns null when the grabbed edge has no abutting neighbor', () => {
    const base = doc({
      clips: [
        video({ id: 'left', timelineStart: 0, sourceOut: 4 }),
        video({ id: 'right', timelineStart: 6 })
      ]
    })
    expect(resolveRollPlan(base, requireClip(base, 'left'), 'end', durations)).toBeNull()
    expect(resolveRollPlan(base, requireClip(base, 'left'), 'start', durations)).toBeNull()
  })

  it('expands to linked-partner cuts that share the cut time', () => {
    const base = doc({
      clips: [
        video({ id: 'vL', timelineStart: 0, sourceOut: 4, linkId: 'L' }),
        audio({ id: 'aL', timelineStart: 0, sourceOut: 4, linkId: 'L' }),
        video({ id: 'vR', timelineStart: 4, sourceIn: 1, sourceOut: 5, linkId: 'R' }),
        audio({ id: 'aR', timelineStart: 4, sourceIn: 1, sourceOut: 5, linkId: 'R' })
      ]
    })
    const plan = resolveRollPlan(base, requireClip(base, 'vL'), 'end', durations)
    expect(plan!.cuts).toEqual([
      { leftClipId: 'vL', rightClipId: 'vR' },
      { leftClipId: 'aL', rightClipId: 'aR' }
    ])
    // aR's sourceIn 1 gives the tightest backward clamp among the pairs.
    expect(plan!.min).toBeCloseTo(-1)
  })

  it('keeps a transitioned cut long enough for the chip to survive', () => {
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
    const plan = resolveRollPlan(base, requireClip(base, 'left'), 'end', durations)
    expect(plan!.max).toBeCloseTo(6 - MIN_TRANSITION_DURATION_SECONDS)
    expect(plan!.min).toBeCloseTo(-2)
  })

  it('collapses a degenerate window to zero instead of inverting', () => {
    const base = doc({
      clips: [
        // Left is already at its source tail AND right has no head room.
        video({ id: 'left', timelineStart: 0, sourceIn: 6, sourceOut: 10 }),
        video({ id: 'right', timelineStart: 4, sourceIn: 0, sourceOut: 4 })
      ]
    })
    const plan = resolveRollPlan(base, requireClip(base, 'left'), 'end', durations)
    // max from left source = 0, min from right sourceIn = 0 — window is [0, 0].
    expect(plan!.min).toBeCloseTo(0)
    expect(plan!.max).toBeCloseTo(0)
    expect(plan!.min).toBeLessThanOrEqual(plan!.max)
  })
})

describe('resolveRollPlan — linked partner discipline', () => {
  it('excludes partner cuts that sit at a DIFFERENT time (desynchronized pair)', () => {
    const durations = new Map([[REVISION_A, 10]])
    const base = doc({
      clips: [
        video({ id: 'vL', timelineStart: 0, sourceOut: 4, linkId: 'L' }),
        // Audio pair was Alt-trimmed: its cut lives at 3, not 4.
        audio({ id: 'aL', timelineStart: 0, sourceOut: 3, linkId: 'L' }),
        video({ id: 'vR', timelineStart: 4, sourceIn: 1, sourceOut: 5, linkId: 'R' }),
        audio({ id: 'aR', timelineStart: 3, sourceIn: 1, sourceOut: 5, linkId: 'R' })
      ]
    })
    const plan = resolveRollPlan(base, requireClip(base, 'vL'), 'end', durations)
    expect(plan!.cuts).toEqual([{ leftClipId: 'vL', rightClipId: 'vR' }])
  })
})

describe('resolveRollPlanNearPointer', () => {
  const durations = new Map([[REVISION_A, 10]])
  const base = doc({
    clips: [
      // First clip: nothing before it — only its END edge has a cut.
      video({ id: 'first', timelineStart: 0, sourceIn: 0, sourceOut: 4 }),
      video({ id: 'second', timelineStart: 4, sourceIn: 2, sourceOut: 8 })
    ]
  })

  it('falls back to the other edge when the nearest one has no cut', () => {
    // Pointer in the LEFT half of the first clip — the start edge has no
    // neighbor, so the end cut (at 4) must still be grabbed.
    const plan = resolveRollPlanNearPointer(base, requireClip(base, 'first'), 0.5, undefined, durations)
    expect(plan!.cutTime).toBe(4)
  })

  it('honors an explicitly grabbed edge handle', () => {
    const plan = resolveRollPlanNearPointer(base, requireClip(base, 'first'), 0.5, 'start', durations)
    expect(plan).toBeNull()
  })
})

describe('rollOp application', () => {
  it('moves the cut atomically: placement, source windows, and totals stay consistent', () => {
    const base = doc({
      clips: [
        video({ id: 'left', timelineStart: 0, sourceIn: 0, sourceOut: 4 }),
        video({ id: 'right', timelineStart: 4, sourceIn: 2, sourceOut: 8 })
      ]
    })
    const durations = new Map([[REVISION_A, 10]])
    const plan = resolveRollPlan(base, requireClip(base, 'left'), 'end', durations)!
    for (const delta of [1.5, -1.5]) {
      const document = applyOp(base, rollOp(plan.cuts, delta), { sourceDurations: durations })
      const left = requireClip(document, 'left')
      const right = requireClip(document, 'right')
      expect(clipEnd(left)).toBeCloseTo(4 + delta)
      expect(right.timelineStart).toBeCloseTo(4 + delta)
      expect(clipDuration(left) + clipDuration(right)).toBeCloseTo(10)
      expect(clipEnd(right)).toBeCloseTo(10)
    }
  })
})
