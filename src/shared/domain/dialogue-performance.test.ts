import { describe, expect, it } from 'vitest'
import {
  dialoguePerformanceSchema,
  performanceContentHash,
  referenceTiming
} from './dialogue-performance'

const line = (speaker: string, durationSeconds: number) => ({
  speaker,
  text: `${speaker} speaks.`,
  durationSeconds
})

describe('referenceTiming', () => {
  it('uses the exact lead-in, measured length, minimum, and remaining tail for one line', () => {
    expect(referenceTiming(1, [line('Rabbit', 2.1)])).toEqual({
      durationSeconds: 5,
      leadingSeconds: 0.25,
      trailingSeconds: 2.65,
      intervals: [
        { speaker: 'Rabbit', text: 'Rabbit speaks.', startSeconds: 0.25, endSeconds: 2.35 }
      ]
    })
  })

  it('lays three measured lines in order with 0.6-second pauses and rounds up the tail', () => {
    const timing = referenceTiming(5, [line('Rabbit', 1.2), line('Fox', 2), line('Rabbit', 1.5)])
    expect(timing.durationSeconds).toBe(7)
    expect(timing.leadingSeconds).toBe(0.25)
    expect(timing.intervals.map((i) => i.speaker)).toEqual(['Rabbit', 'Fox', 'Rabbit'])
    for (const [index, expected] of [
      [0, [0.25, 1.45]],
      [1, [2.05, 4.05]],
      [2, [4.65, 6.15]]
    ] as const) {
      expect(timing.intervals[index]!.startSeconds).toBeCloseTo(expected[0])
      expect(timing.intervals[index]!.endSeconds).toBeCloseTo(expected[1])
    }
    expect(timing.trailingSeconds).toBeCloseTo(0.85)
    expect(timing.trailingSeconds).toBeGreaterThanOrEqual(0.75)
  })

  it('preserves a longer original shot and rounds it to a whole second', () => {
    expect(referenceTiming(10.2, [line('Rabbit', 1)]).durationSeconds).toBe(11)
  })

  it('keeps the exact empty-segment behavior of the production tool', () => {
    expect(referenceTiming(3, [])).toEqual({
      durationSeconds: 5,
      leadingSeconds: 0,
      trailingSeconds: 0,
      intervals: []
    })
  })

  it('allows exactly 15 seconds with the full 0.75-second tail', () => {
    const timing = referenceTiming(5, [line('Rabbit', 14)])
    expect(timing.durationSeconds).toBe(15)
    expect(timing.trailingSeconds).toBe(0.75)
  })

  it('rejects a complete performance over 15 seconds without trimming or speeding', () => {
    expect(() => referenceTiming(5, [line('Rabbit', 14.001)])).toThrowError(
      'Complete speech exceeds 15 seconds; no trim, speed change or automatic regeneration permitted'
    )
  })

  it.each([0, -1, Number.NaN, Infinity])(
    'rejects an invalid measured duration (%s)',
    (duration) => {
      expect(() => referenceTiming(5, [line('Rabbit', duration)])).toThrowError(
        'Invalid measured audio duration'
      )
    }
  )

  it('round-trips timing and a revision through the IPC domain schema', () => {
    const performance = {
      revisionId: '00000000-0000-4000-8000-000000000001',
      ...referenceTiming(5, [line('Rabbit', 1)])
    }
    expect(dialoguePerformanceSchema.parse(performance)).toEqual(performance)
  })
})

describe('performanceContentHash', () => {
  const lines = [
    { speaker: 'Rabbit', text: 'Go.', voiceRevisionId: 'voice-a' },
    { speaker: 'Fox', text: 'Wait.', voiceRevisionId: 'voice-b' }
  ]
  it('is stable even if object property order differs', () => {
    expect(performanceContentHash(lines)).toMatch(/^[0-9a-f]{8}$/)
    expect(performanceContentHash(lines)).toBe(
      performanceContentHash(
        lines.map(({ speaker, text, voiceRevisionId }) => ({ voiceRevisionId, text, speaker }))
      )
    )
  })
  it('changes when speaking order, words, speaker, or voice changes', () => {
    const hash = performanceContentHash(lines)
    expect(performanceContentHash([...lines].reverse())).not.toBe(hash)
    for (const change of [{ text: 'Stop.' }, { speaker: 'Hare' }, { voiceRevisionId: 'voice-c' }]) {
      expect(performanceContentHash([{ ...lines[0]!, ...change }, lines[1]!])).not.toBe(hash)
    }
  })
})
