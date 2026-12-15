import { describe, expect, it } from 'vitest'
import { minDurationFromControls } from './duration'

describe('minDurationFromControls', () => {
  it.each([
    [['3', '4', '15'], 3],
    [[6, 8, 10], 6],
    [['auto', '4', '8'], 4]
  ] as const)('finds the smallest numeric enum in %j', (enumValues, expected) => {
    expect(minDurationFromControls([{ control: 'durationSeconds', enumValues: [...enumValues] }])).toBe(
      expected
    )
  })

  it('uses a numeric minimum when there is no enum', () => {
    expect(minDurationFromControls([{ control: 'durationSeconds', minimum: 5 }])).toBe(5)
  })

  it('throws when duration has neither usable enum values nor a minimum', () => {
    expect(() => minDurationFromControls([{ control: 'durationSeconds' }])).toThrow(
      'cannot determine the minimum duration'
    )
  })

  it('throws when the endpoint has no duration control', () => {
    expect(() => minDurationFromControls([{ control: 'fps', minimum: 1 }])).toThrow(
      'cannot determine the minimum duration'
    )
  })
})
