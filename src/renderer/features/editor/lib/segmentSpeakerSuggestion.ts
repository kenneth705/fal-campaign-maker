import {
  isReservedSpeakerLabel,
  normalizeName,
  spokenLines
} from '@shared/domain/dialogue-text'
import type { AudioDisassemblyClipEvidence } from '@shared/domain/audio-disassembly'

export interface SuggestionCharacter {
  id: string
  name: string
}

export interface SpeakerSuggestion {
  characterId: string
  characterName: string
  /** Why this character is suggested — shown verbatim so the guess is auditable. */
  reason: string
}

/**
 * Who probably speaks an untagged dialogue segment.
 *
 * This is the renderer-side twin of `monologueRoute` (voiceover.ts): the same
 * label → tags → single-tagged-character ladder, applied to the clip's script
 * evidence. It only ever SUGGESTS — the main-process match step still owns what
 * gets written, and nothing here auto-assigns (spec §12: a guess the user did
 * not confirm must not look like a fact).
 *
 * Returns null when the ladder cannot answer, which is the honest outcome for a
 * clip with no dialogue column, only reserved NARRATOR/V.O. labels, or several
 * equally plausible tagged characters.
 */
export function suggestSegmentSpeaker(
  evidence: AudioDisassemblyClipEvidence | null,
  characters: SuggestionCharacter[]
): SpeakerSuggestion | null {
  if (!evidence || characters.length === 0) return null

  const byName = new Map(characters.map((character) => [normalizeName(character.name), character]))

  // 1. A screenplay `NAME:` label is the strongest signal the clip carries.
  //    quotedProse 'reject' keeps signage and titles out of the ladder.
  const labels = spokenLines(evidence.dialogue, '', { quotedProse: 'reject' })
    .flatMap((line) => (line.speaker ? [line.speaker] : []))
    .filter((label) => !isReservedSpeakerLabel(label))
  const distinctLabels = [...new Set(labels.map(normalizeName))]
  if (distinctLabels.length === 1) {
    const match = byName.get(distinctLabels[0]!)
    if (match) {
      return {
        characterId: match.id,
        characterName: match.name,
        reason: 'named in the clip’s dialogue'
      }
    }
  }

  // 2. The clip's entity tags, when exactly one tagged character exists.
  const taggedCharacters = evidence.entityTags
    .filter((tag) => tag.entityType === 'character')
    .flatMap((tag) => {
      const match = tag.entityId
        ? characters.find((character) => character.id === tag.entityId)
        : byName.get(normalizeName(tag.name))
      return match ? [match] : []
    })
  const distinctTagged = [...new Map(taggedCharacters.map((c) => [c.id, c])).values()]
  if (distinctTagged.length === 1) {
    const only = distinctTagged[0]!
    return {
      characterId: only.id,
      characterName: only.name,
      reason: 'the only character tagged on this clip'
    }
  }

  // 3. The inner-voice speaker, when the clip has one and nothing above fired.
  const monologueLabel = spokenLines(evidence.monologue, '', { quotedProse: 'reject' }).find(
    (line) => line.speaker && !isReservedSpeakerLabel(line.speaker)
  )?.speaker
  if (monologueLabel) {
    const match = byName.get(normalizeName(monologueLabel))
    if (match) {
      return {
        characterId: match.id,
        characterName: match.name,
        reason: 'speaks this clip’s inner voice'
      }
    }
  }

  return null
}
