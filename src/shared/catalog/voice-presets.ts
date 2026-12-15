/**
 * Stock voice names for TTS endpoints whose `voice` field is a free-form string
 * rather than a schema enum — ElevenLabs v3 is the case that matters.
 *
 * fal validates the name server-side ("Voice not found: Hank"), and the schema
 * gives no list, so these were checked against the live endpoint on 2026-08-13.
 * The legacy ElevenLabs names (Antoni, Arnold, Bella, Domi, Elli, Josh, Sam)
 * are NOT in the v3 lineup and were rejected — do not add them back untested.
 *
 * A model whose schema DOES declare an enum needs no entry here; the mapping's
 * enumValues are used directly.
 */
export const VERIFIED_VOICE_PRESETS: Readonly<Record<string, readonly string[]>> = {
  'fal-ai/elevenlabs/tts/eleven-v3': [
    'Rachel',
    'Adam',
    'Alice',
    'Brian',
    'Callum',
    'Charlotte',
    'Daniel',
    'George',
    'Jessica',
    'Matilda',
    'River',
    'Sarah',
    'Will'
  ]
}

export function voicePresetsFor(endpointId: string): readonly string[] {
  return VERIFIED_VOICE_PRESETS[endpointId] ?? []
}
