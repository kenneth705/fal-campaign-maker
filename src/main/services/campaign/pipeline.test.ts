import { describe, expect, it } from 'vitest'
import { captionCues } from './pipeline'

const w = (text: string, start: number, end: number) => ({ text, start, end, type: 'word' })

describe('captionCues', () => {
  it('follows actual word timing, offset by the VO start, and merges fragments', () => {
    const cues = captionCues(
      [w('Fast,', 0, 0.4), w('cheap,', 0.5, 0.9), w('good', 1.0, 1.3), w('—', 1.3, 1.35), w('pick', 1.4, 1.6), w('two.', 1.6, 1.9), w('Done.', 2.4, 2.7)],
      0.4
    )
    expect(cues[0]!.start).toBeCloseTo(0.4)
    expect(cues.every((c) => c.text.split(' ').length > 1 || c.end - c.start >= 0.7)).toBe(true)
    expect(cues.map((c) => c.text).join(' ')).toContain('pick two. Done.')
  })
})

describe('alignToScript / voiceFor', () => {
  it('keeps timings but uses the script words when counts match', async () => {
    const { alignToScript } = await import('./pipeline')
    const out = alignToScript([w('Only', 0, 0.3), w('on', 0.3, 0.5), w('Fall.', 0.5, 0.9)], 'Only on fal.')
    expect(out.map((x) => x.text)).toEqual(['Only', 'on', 'fal.'])
    expect(out[2]!.start).toBe(0.5)
  })
  it('falls back to the transcript when counts differ', async () => {
    const { alignToScript } = await import('./pipeline')
    expect(alignToScript([w('a', 0, 1)], 'two words').map((x) => x.text)).toEqual(['a'])
  })
  it('picks a deep voice for trailer reads', async () => {
    const { voiceFor } = await import('./pipeline')
    expect(voiceFor('Big movie-trailer announcer. Low, gravelly')).toBe('Algenib')
    expect(voiceFor('warm and calm')).toBe('Charon')
  })
})

describe('brand ornaments and run detection', () => {
  it('fal glitch dust and the triangle are fal-only unless art direction asks', async () => {
    const { brandOrnamentsFor } = await import('./pipeline')
    expect(brandOrnamentsFor('fal', '', 'Three-sided triangle idea')).toEqual({ dust: true, triangle: true })
    expect(brandOrnamentsFor('Harbor Haulers', 'Keep our pixel-art style', 'pixel dust glitter, triangle sails')).toEqual({ dust: false, triangle: false })
    expect(brandOrnamentsFor('Acme', 'Add glitch dust around the logo and a triangle frame', '')).toEqual({ dust: true, triangle: true })
  })

  it('the current run is the one that started last, even without a background job', async () => {
    const { latestRunOf } = await import('./pipeline')
    const l = (purpose: string, run: string) => ({ link: { purpose }, target: { run } })
    expect(latestRunOf([l('bg:square', 'a'), l('vo', 'b'), l('music', 'b'), l('footage:tall', 'a'), l('regen:bg:square', 'c')])).toBe('b')
    expect(latestRunOf([])).toBeNull()
  })
})
