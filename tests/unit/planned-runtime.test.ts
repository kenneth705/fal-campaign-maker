import { describe, expect, it } from 'vitest'
import { plannedRuntime } from '@shared/domain/storyboard'

describe('plannedRuntime', () => {
  it('returns zeroes for an empty draft', () => {
    expect(plannedRuntime({ acts: [] })).toEqual({
      totalSeconds: 0,
      clipCount: 0,
      missingDurations: 0
    })
  })

  it('sums durations and counts every clip', () => {
    expect(
      plannedRuntime({
        acts: [
          {
            scenes: [
              { clips: [{ durationSeconds: 8 }, { durationSeconds: 12 }] },
              { clips: [{ durationSeconds: 15 }] }
            ]
          }
        ]
      })
    ).toEqual({ totalSeconds: 35, clipCount: 3, missingDurations: 0 })
  })

  it('counts null durations as missing and contributes zero to the sum', () => {
    expect(
      plannedRuntime({
        acts: [
          {
            scenes: [
              {
                clips: [
                  { durationSeconds: 10 },
                  { durationSeconds: null },
                  { durationSeconds: 5 }
                ]
              }
            ]
          }
        ]
      })
    ).toEqual({ totalSeconds: 15, clipCount: 3, missingDurations: 1 })
  })
})
