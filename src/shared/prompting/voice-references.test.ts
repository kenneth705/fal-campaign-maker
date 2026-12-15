import { describe, expect, it } from 'vitest'
import {
  selectVoiceReferences,
  voiceReferenceInstruction,
  type VoiceSampleCandidate
} from './voice-references'

// The rules under test live in Minimax h3's field DESCRIPTION, not its schema:
// "2-15 seconds each, combined duration at most 15 seconds … Audio cannot be
// the only reference input". Breaking any of them is a 422 at submit, so they
// are enforced here with a reason attached to every rejection.

const sample = (
  name: string,
  revisionId: string,
  durationSeconds: number | null
): VoiceSampleCandidate => ({
  characterId: `char-${name}`,
  characterName: name,
  voiceName: `${name} voice`,
  revisionId,
  durationSeconds
})

const opts = { supported: true, hasVisualReference: true }

describe('selectVoiceReferences', () => {
  it('numbers selections 1-based in mention order', () => {
    const { selected, dropped } = selectVoiceReferences(
      [sample('Rob', 'r1', 3), sample('Rabbit', 'r2', 4)],
      opts
    )
    expect(selected.map((s) => [s.characterName, s.index])).toEqual([
      ['Rob', 1],
      ['Rabbit', 2]
    ])
    expect(dropped).toEqual([])
  })

  it('drops everything when the endpoint takes no reference audio', () => {
    const { selected, dropped } = selectVoiceReferences([sample('Rob', 'r1', 3)], {
      ...opts,
      supported: false
    })
    expect(selected).toEqual([])
    expect(dropped[0]?.reason).toContain('takes no reference audio')
  })

  it('drops everything when audio would be the only reference', () => {
    const { selected, dropped } = selectVoiceReferences([sample('Rob', 'r1', 3)], {
      ...opts,
      hasVisualReference: false
    })
    expect(selected).toEqual([])
    expect(dropped[0]?.reason).toContain('at least one reference image or video')
  })

  it('rejects clips outside the per-clip window', () => {
    const { selected, dropped } = selectVoiceReferences(
      [sample('Short', 'r1', 1), sample('Long', 'r2', 20), sample('Fine', 'r3', 5)],
      opts
    )
    expect(selected.map((s) => s.characterName)).toEqual(['Fine'])
    expect(dropped[0]?.reason).toContain('shorter than the 2s minimum')
    expect(dropped[1]?.reason).toContain('longer than the 15s maximum')
  })

  it('stops at the combined budget instead of over-filling it', () => {
    const { selected, dropped } = selectVoiceReferences(
      [sample('A', 'r1', 8), sample('B', 'r2', 6), sample('C', 'r3', 4)],
      opts
    )
    expect(selected.map((s) => s.characterName)).toEqual(['A', 'B'])
    expect(dropped[0]?.reason).toContain('past 15s')
  })

  it('budgets an unprobed sample as the worst case', () => {
    // No duration means it could be the full 15s; anything after it would risk
    // a 422, so it travels alone rather than gambling.
    const { selected, dropped } = selectVoiceReferences(
      [sample('Unknown', 'r1', null), sample('Known', 'r2', 3)],
      opts
    )
    expect(selected.map((s) => s.characterName)).toEqual(['Unknown'])
    expect(dropped[0]?.reason).toContain('no known duration already committed')
  })

  it('honors the clip-count cap and dedupes shared samples', () => {
    const { selected, dropped } = selectVoiceReferences(
      [
        sample('A', 'r1', 2),
        sample('B', 'r2', 2),
        sample('C', 'r3', 2),
        sample('D', 'r4', 2),
        // Same underlying revision as A (two characters, one voice profile).
        sample('E', 'r1', 2)
      ],
      opts
    )
    expect(selected).toHaveLength(3)
    expect(dropped).toHaveLength(1)
    expect(dropped[0]?.reason).toContain('at most 3 reference audio clips')
  })

  it('respects a smaller cap from the endpoint mapping', () => {
    const { selected } = selectVoiceReferences([sample('A', 'r1', 2), sample('B', 'r2', 2)], {
      ...opts,
      limits: { maxClips: 1 }
    })
    expect(selected).toHaveLength(1)
  })
})

describe('voiceReferenceInstruction', () => {
  it('names each attached clip in the model’s own token style', () => {
    const { selected } = selectVoiceReferences([sample('Rob', 'r1', 3), sample('Rabbit', 'r2', 3)], opts)
    expect(voiceReferenceInstruction(selected, (i) => `Audio ${i}`)).toBe(
      "Audio 1 is Rob's speaking voice. Audio 2 is Rabbit's speaking voice. Give each character that voice when they speak."
    )
  })

  it('is empty when nothing was attached', () => {
    expect(voiceReferenceInstruction([], (i) => `Audio ${i}`)).toBe('')
  })
})
