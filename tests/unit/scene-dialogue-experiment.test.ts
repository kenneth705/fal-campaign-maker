import { describe, it, expect } from 'vitest'
import {
  referenceTiming,
  sceneExperimentSourceSchema
} from '../../tools/production/scene-dialogue-experiment'
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
function source() {
  return {
    experimentId: 'sample',
    projectId: uuid(1),
    evidence: 'retained',
    clips: Array.from({ length: 5 }, (_, i) => ({
      id: String(i),
      title: 'Scene',
      slotId: uuid(i + 10),
      stillRevisionId: uuid(i + 20),
      stillSha256: 'a'.repeat(64),
      plannedDurationSeconds: 8,
      promptFile: `prompts/${i}.txt`,
      evidence: 'clip',
      segments: [
        {
          id: String(i),
          kind: 'inner',
          text: 'Exact words.',
          voiceId: uuid(40),
          ttsFamilyId: uuid(41),
          presetVoice: 'Rachel'
        }
      ]
    }))
  }
}
describe('isolated scene experiment validation', () => {
  it('retains documentary fields and accepts exactly five unique segments', () => {
    expect(sceneExperimentSourceSchema.parse(source()).evidence).toBe('retained')
  })
  it('rejects duplicate speech admission identities', () => {
    const s = source()
    s.clips[1]!.segments[0]!.id = '0'
    expect(sceneExperimentSourceSchema.safeParse(s).success).toBe(false)
  })
  it('rejects duplicate slots and excess segment purchases', () => {
    const s = source()
    s.clips[1]!.slotId = s.clips[0]!.slotId
    expect(sceneExperimentSourceSchema.safeParse(s).success).toBe(false)
    s.clips[0]!.segments.push({ ...s.clips[0]!.segments[0]!, id: 'extra' })
    expect(sceneExperimentSourceSchema.safeParse(s).success).toBe(false)
  })
  it('preserves complete text whitespace', () => {
    const s = source()
    s.clips[0]!.segments[0]!.text = ' Exact words. '
    expect(sceneExperimentSourceSchema.parse(s).clips[0]!.segments[0]!.text).toBe(' Exact words. ')
  })
  it('places full speech then INNER with leading, middle and trailing silence', () => {
    const t = referenceTiming(5, [
      { id: 'a', kind: 'spoken', durationSeconds: 2 },
      { id: 'b', kind: 'inner', durationSeconds: 3 }
    ])
    expect(t.duration).toBe(7)
    expect(t.intervals.map((s) => [s.start, s.end])).toEqual([
      [0.25, 2.25],
      [2.85, 5.85]
    ])
    expect(t.trailingSeconds).toBeCloseTo(1.15)
  })
  it('preserves original picture duration and silent-shot minimum', () => {
    expect(referenceTiming(12, [{ id: 'a', kind: 'inner', durationSeconds: 2 }]).duration).toBe(12)
    expect(referenceTiming(3, []).duration).toBe(5)
  })
  it('refuses too-long complete speech instead of trimming or changing speed', () => {
    expect(() => referenceTiming(5, [{ id: 'a', kind: 'spoken', durationSeconds: 14.1 }])).toThrow(
      'no trim'
    )
    expect(() => referenceTiming(5, [{ id: 'a', kind: 'inner', durationSeconds: NaN }])).toThrow(
      'Invalid measured'
    )
  })
})
