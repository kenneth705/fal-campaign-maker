import { describe, expect, it } from 'vitest'
import {
  checkRedubDuration,
  redubJobId,
  redubVoiceKey,
  summarizeRedubBatch,
  type AudioRedubSegment
} from './audio-redub'

const SEG_A = '00000000-0000-4000-8000-0000000000a1'
const SEG_B = '00000000-0000-4000-8000-0000000000b1'
const SAMPLE = '00000000-0000-4000-8000-00000000fee1'

function row(over: Partial<AudioRedubSegment>): Pick<
  AudioRedubSegment,
  'id' | 'segmentId' | 'state' | 'assetId' | 'voiceKey' | 'engine'
> {
  return {
    id: over.id ?? '00000000-0000-4000-8000-00000000c0de',
    segmentId: over.segmentId ?? SEG_A,
    state: over.state ?? 'succeeded',
    assetId: over.assetId === undefined ? 'asset' : over.assetId,
    voiceKey: over.voiceKey ?? SAMPLE,
    engine: over.engine ?? 'resemble'
  }
}

describe('redubVoiceKey', () => {
  it('is the sample revision for resemble and el:<name> for elevenlabs', () => {
    expect(redubVoiceKey('resemble', { voiceRevisionId: SAMPLE })).toBe(SAMPLE)
    expect(redubVoiceKey('elevenlabs', { elVoice: 'Brian' })).toBe('el:Brian')
  })

  it('throws when the identity for the engine is missing', () => {
    expect(() => redubVoiceKey('resemble', {})).toThrow(/sample/)
    expect(() => redubVoiceKey('elevenlabs', {})).toThrow(/stock voice/)
  })
})

describe('redubJobId', () => {
  it('keeps the pre-engine format for attempt 1 (existing assets still dedupe)', () => {
    expect(redubJobId(SEG_A, SAMPLE)).toBe(`${SEG_A}:redub:${SAMPLE}`)
    expect(redubJobId(SEG_A, SAMPLE, 1)).toBe(`${SEG_A}:redub:${SAMPLE}`)
  })

  it('suffixes redo attempts so a fresh conversion mints a fresh asset', () => {
    expect(redubJobId(SEG_A, SAMPLE, 2)).toBe(`${SEG_A}:redub:${SAMPLE}:r2`)
    expect(redubJobId(SEG_A, 'el:Brian', 3)).toBe(`${SEG_A}:redub:el:Brian:r3`)
  })
})

describe('checkRedubDuration', () => {
  it('applies the per-engine tolerance', () => {
    expect(checkRedubDuration(2, 2.2, 'resemble').ok).toBe(false)
    expect(checkRedubDuration(2, 2.2, 'elevenlabs').ok).toBe(true)
    expect(checkRedubDuration(2, 2.5, 'elevenlabs').ok).toBe(false)
    expect(checkRedubDuration(2, 2.1).ok).toBe(true) // default = resemble
  })

  it('reports the tolerance it used', () => {
    expect(checkRedubDuration(2, 2, 'elevenlabs').toleranceSeconds).toBe(0.35)
  })
})

describe('summarizeRedubBatch', () => {
  it('splits done vs pending for the exact (engine, voice) identity', () => {
    const rows = [
      row({ id: 'r1', segmentId: SEG_A }),
      // Same segment, other sample: does not count.
      row({ id: 'r2', segmentId: SEG_B, voiceKey: 'other-sample' }),
      // Same voiceKey but other engine: does not count.
      row({ id: 'r3', segmentId: SEG_B, engine: 'elevenlabs' })
    ]
    const summary = summarizeRedubBatch([SEG_A, SEG_B], rows, 'resemble', SAMPLE)
    expect(summary).toEqual({ done: 1, pending: 1, doneRedubIds: ['r1'] })
  })

  it('counts failed/running/asset-less rows as pending (start resumes them)', () => {
    const rows = [
      row({ id: 'r1', segmentId: SEG_A, state: 'failed' }),
      row({ id: 'r2', segmentId: SEG_B, assetId: null })
    ]
    expect(summarizeRedubBatch([SEG_A, SEG_B], rows, 'resemble', SAMPLE)).toEqual({
      done: 0,
      pending: 2,
      doneRedubIds: []
    })
  })

  it('matches elevenlabs identities by el: voice key', () => {
    const rows = [row({ id: 'r1', segmentId: SEG_A, engine: 'elevenlabs', voiceKey: 'el:Brian' })]
    expect(summarizeRedubBatch([SEG_A], rows, 'elevenlabs', 'el:Brian').done).toBe(1)
    expect(summarizeRedubBatch([SEG_A], rows, 'elevenlabs', 'el:Lily').done).toBe(0)
  })
})
