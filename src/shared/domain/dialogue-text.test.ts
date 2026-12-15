import { describe, expect, it } from 'vitest'
import {
  hasSpeech,
  isReservedSpeakerLabel,
  RESERVED_NON_CHARACTER_LABELS,
  speakingCharacters,
  spokenLines,
  spokenText
} from './dialogue-text'

describe('spokenLines', () => {
  it('preserves mixed-case names and every spoken word across screenplay lines', () => {
    expect(
      spokenLines(
        'Pushti: The leaf stays whole.\nLatoya Comfort: Keep its flavor.\njasmine: Precise picking matters.',
        ''
      )
    ).toEqual([
      { speaker: 'Pushti', text: 'The leaf stays whole.' },
      { speaker: 'Latoya Comfort', text: 'Keep its flavor.' },
      { speaker: 'jasmine', text: 'Precise picking matters.' }
    ])
  })
  it('reads screenplay lines with their speakers', () => {
    expect(spokenLines('MARA: We’re late.\nSAILOR: Then run.', '')).toEqual([
      { speaker: 'MARA', text: 'We’re late.' },
      { speaker: 'SAILOR', text: 'Then run.' }
    ])
  })

  it('keeps a line with no speaker label', () => {
    expect(spokenLines('Then run.', '')).toEqual([{ speaker: null, text: 'Then run.' }])
  })

  it('ignores a speaker label with no words after it', () => {
    expect(spokenLines('MARA:', '')).toEqual([])
  })

  it('treats whitespace-only dialogue as nothing spoken', () => {
    expect(spokenLines('   \n  \n', '')).toEqual([])
    expect(spokenLines(null, '')).toEqual([])
  })

  it('falls back to <d> spans for boards with no dialogue column', () => {
    expect(spokenLines(null, 'He turns. <d>We should go.</d> She nods.')).toEqual([
      { speaker: null, text: 'We should go.' }
    ])
  })

  it('strips bracketed directions out of a <d> span', () => {
    expect(spokenLines(null, '<d>[whispering] We should go.</d>')[0]?.text).toBe('We should go.')
  })

  it('falls back to quoted speech last', () => {
    expect(spokenLines(null, 'She whispers: "It is time."')).toEqual([
      { speaker: null, text: 'It is time.' }
    ])
  })

  it('accepts or rejects quoted prose explicitly', () => {
    const prose = 'She whispers: "It is time."'
    expect(spokenLines(null, prose, { quotedProse: 'accept' })).toHaveLength(1)
    expect(spokenLines(null, prose, { quotedProse: 'reject' })).toEqual([])
  })

  it('does not treat a quoted sign or title as speech when quoted prose is rejected', () => {
    expect(
      spokenLines(null, 'The marquee reads "The Final Picture".', { quotedProse: 'reject' })
    ).toEqual([])
  })

  it('keeps <d> spans when quoted prose is rejected', () => {
    expect(spokenLines(null, '<d>We should go.</d>', { quotedProse: 'reject' })).toEqual([
      { speaker: null, text: 'We should go.' }
    ])
  })

  it('does not read a single quoted word as speech', () => {
    // Signage, titles and emphasis all get quotes; one word is not a line.
    expect(spokenLines(null, 'A neon sign reads "OPEN".')).toEqual([])
    expect(spokenLines(null, 'the so-called "operative"')).toEqual([])
  })

  it('prefers the dialogue column over prose spans', () => {
    expect(spokenLines('MARA: Real line.', '<d>Old span.</d>')).toEqual([
      { speaker: 'MARA', text: 'Real line.' }
    ])
  })

  it('spokenText returns just the words', () => {
    expect(spokenText('MARA: We’re late.', '')).toEqual(['We’re late.'])
  })

  it('hasSpeech answers the question the video path actually asks', () => {
    expect(hasSpeech(null, 'A slow dolly zoom onto his face.')).toBe(false)
    expect(hasSpeech('MARA: We’re late.', '')).toBe(true)
  })
})

describe('speakingCharacters', () => {
  it.each(['Pushti', 'Latoya Comfort', 'Jasmine', 'jasmine (O.S.)'])(
    'resolves mixed-case known speaker %s without attaching the others',
    (label) => {
      const name = label.startsWith('jasmine') ? 'Jasmine' : label
      expect(
        speakingCharacters(`${label}: Preserve the leaf.`, '', [
          'Pushti',
          'Latoya Comfort',
          'Jasmine'
        ])
      ).toEqual(new Set([name]))
    }
  )
  it('keeps mixed-case unknown and prose-only speakers unresolved', () => {
    expect(speakingCharacters('Stranger: Elsewhere.', '', ['Pushti', 'Jasmine'])).toBeNull()
    expect(
      speakingCharacters(null, 'Pushti: "The Final Picture"', ['Pushti'], { quotedProse: 'reject' })
    ).toBeNull()
  })
  it('never resolves reserved mixed-case narration to a named character', () => {
    expect(
      speakingCharacters('Narrator: Time passes.\nJasmine: Pick carefully.', '', [
        'Narrator',
        'Jasmine',
        'Latoya Comfort'
      ])
    ).toEqual(new Set(['Jasmine']))
    expect(speakingCharacters('v.o.: Time passes.', '', ['V.O.', 'Jasmine'])).toBeNull()
  })
  it('identifies the speaker among mentioned characters', () => {
    expect(speakingCharacters('FOX: Then run.', '', ['Rabbit', 'Fox'])).toEqual(new Set(['Fox']))
  })

  it('ignores case, punctuation and parentheticals in the label', () => {
    expect(speakingCharacters('MRS. GLASS (O.S.): Soon.', '', ['Mrs. Glass'])).toEqual(
      new Set(['Mrs. Glass'])
    )
  })

  it('returns null when nothing is spoken', () => {
    expect(speakingCharacters(null, 'A slow dolly zoom.', ['Rabbit'])).toBeNull()
  })

  it('returns null when the source carries no speaker labels', () => {
    // <d> spans and quotes say WHAT is said, never who says it.
    expect(speakingCharacters(null, '<d>We should go.</d>', ['Rabbit'])).toBeNull()
    expect(speakingCharacters(null, 'She whispers: "It is time."', ['Rabbit'])).toBeNull()
  })

  it('rejects quoted prose as speech evidence when requested', () => {
    expect(
      speakingCharacters(null, 'A sign reads "The Final Picture".', ['Rabbit'], {
        quotedProse: 'reject'
      })
    ).toBeNull()
  })

  it('returns null when no label matches any mentioned character', () => {
    // Null means "send everyone" — dropping every voice on a speaking clip
    // because a genuinely unknown label matched nobody would silently strip a
    // voice the user deliberately attached.
    expect(speakingCharacters('STRANGER: Elsewhere.', '', ['Rabbit', 'Fox'])).toBeNull()
  })

  it('excludes a mentioned character only when another one positively speaks', () => {
    const speaking = speakingCharacters('RABBIT: We should go.', '', ['Rabbit', 'Fox'])
    expect(speaking).toEqual(new Set(['Rabbit']))
    expect(speaking?.has('Fox')).toBe(false)
  })

  it('handles two speakers in one clip', () => {
    expect(
      speakingCharacters('RABBIT: We should go.\nFOX: Then run.', '', ['Rabbit', 'Fox'])
    ).toEqual(new Set(['Rabbit', 'Fox']))
  })
})

describe('isReservedSpeakerLabel', () => {
  it('recognizes narrator and voiceover variants after name normalization', () => {
    expect(RESERVED_NON_CHARACTER_LABELS).toEqual(new Set(['narrator', 'narrator cont d', 'v o']))
    expect(isReservedSpeakerLabel('NARRATOR')).toBe(true)
    expect(isReservedSpeakerLabel("NARRATOR (CONT'D)")).toBe(true)
    expect(isReservedSpeakerLabel('(V.O.)')).toBe(true)
  })

  it('reserves any narrator parenthetical but not unknown character labels', () => {
    expect(isReservedSpeakerLabel('NARRATOR (WHISPERING)')).toBe(true)
    expect(isReservedSpeakerLabel('STRANGER')).toBe(false)
  })
})
