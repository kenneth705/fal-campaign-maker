import { describe, expect, it } from 'vitest'
import type { AudioDisassemblyClipEvidence } from '@shared/domain/audio-disassembly'
import { suggestSegmentSpeaker } from './segmentSpeakerSuggestion'

const MARA = { id: '11111111-1111-4111-8111-111111111111', name: 'Mara' }
const IVO = { id: '22222222-2222-4222-8222-222222222222', name: 'Ivo' }
const CAST = [MARA, IVO]

function evidence(patch: Partial<AudioDisassemblyClipEvidence>): AudioDisassemblyClipEvidence {
  return { dialogue: null, monologue: null, entityTags: [], ...patch }
}

describe('suggestSegmentSpeaker', () => {
  it('suggests the single named speaker from the dialogue column', () => {
    const result = suggestSegmentSpeaker(
      evidence({ dialogue: 'MARA: We are not going back.' }),
      CAST
    )
    expect(result).toMatchObject({ characterId: MARA.id, characterName: 'Mara' })
    expect(result?.reason).toContain('dialogue')
  })

  it('refuses to guess when two characters both speak', () => {
    expect(
      suggestSegmentSpeaker(evidence({ dialogue: 'MARA: Go.\nIVO: Not yet.' }), CAST)
    ).toBeNull()
  })

  it('ignores reserved narration labels and falls through', () => {
    expect(
      suggestSegmentSpeaker(evidence({ dialogue: 'NARRATOR: The salt flats went quiet.' }), CAST)
    ).toBeNull()
  })

  it('falls back to the only tagged character', () => {
    const result = suggestSegmentSpeaker(
      evidence({ entityTags: [{ name: 'Ivo', entityType: 'character', entityId: IVO.id }] }),
      CAST
    )
    expect(result).toMatchObject({ characterId: IVO.id })
    expect(result?.reason).toContain('only character tagged')
  })

  it('does not guess when two characters are tagged', () => {
    expect(
      suggestSegmentSpeaker(
        evidence({
          entityTags: [
            { name: 'Mara', entityType: 'character', entityId: MARA.id },
            { name: 'Ivo', entityType: 'character', entityId: IVO.id }
          ]
        }),
        CAST
      )
    ).toBeNull()
  })

  it('matches an unlinked tag by name', () => {
    const result = suggestSegmentSpeaker(
      evidence({ entityTags: [{ name: 'MARA', entityType: 'character', entityId: null }] }),
      CAST
    )
    expect(result).toMatchObject({ characterId: MARA.id })
  })

  it('uses the inner-voice speaker last', () => {
    const result = suggestSegmentSpeaker(evidence({ monologue: 'IVO: Say nothing.' }), CAST)
    expect(result).toMatchObject({ characterId: IVO.id })
    expect(result?.reason).toContain('inner voice')
  })

  it('prefers the dialogue label over the inner voice', () => {
    const result = suggestSegmentSpeaker(
      evidence({ dialogue: 'MARA: Now.', monologue: 'IVO: Say nothing.' }),
      CAST
    )
    expect(result?.characterId).toBe(MARA.id)
  })

  it('returns null without evidence or without cast', () => {
    expect(suggestSegmentSpeaker(null, CAST)).toBeNull()
    expect(suggestSegmentSpeaker(evidence({ dialogue: 'MARA: Go.' }), [])).toBeNull()
  })

  it('does not match a name that is not in the cast', () => {
    expect(suggestSegmentSpeaker(evidence({ dialogue: 'RABBIT: Hello.' }), CAST)).toBeNull()
  })
})
