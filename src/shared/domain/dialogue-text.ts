// What a clip actually SAYS, read out of the two places speech can live.
//
// This is load-bearing for video generation, not just for TTS: a character's
// voice sample riding along as reference audio is an instruction to the video
// model, and on a silent shot it makes the character speak. A dolly-zoom on a
// face with no dialogue must not carry a voice sample.

/** A speaker label plus the words, when the source gives us both. */
export interface SpokenLine {
  /** Screenplay speaker label as written ("MRS. GLASS"), or null when unknown. */
  speaker: string | null
  text: string
}

export interface SpokenLineOptions {
  quotedProse?: 'accept' | 'reject'
}

/**
 * `NAME:` at the start of a screenplay line. Parentheses are allowed inside the
 * label so "MRS. GLASS (O.S.):" and "RABBIT (CONT'D):" still parse as a speaker
 * rather than falling through as an unattributed line. Author-entered names may
 * use title case; preserve their spelling and match known characters separately.
 */
export const SPEAKER_PREFIX = /^([A-Z0-9 .'()-]{2,}):\s*(.*)$/i

/**
 * Speech in this clip, from the dialogue column first (screenplay `NAME: line`),
 * falling back to `<d>…</d>` spans in the prompt prose (how older boards and
 * MiniMax H3 carry spoken words), then to quoted speech (the Veo convention,
 * where a line in quotes renders as lip-synced dialogue).
 *
 * Quotes are the loosest signal and deliberately last: they also appear around
 * signage and titles. A false positive here only means a voice sample travels on
 * a clip that may not speak; a false NEGATIVE is reported to the user by the
 * caller, never silent (spec §12).
 */
export function spokenLines(
  dialogue: string | null,
  prose: string,
  options: SpokenLineOptions = {}
): SpokenLine[] {
  const fromColumn = (dialogue ?? '')
    .split('\n')
    .map((raw) => raw.trim())
    .filter(Boolean)
    .map((raw): SpokenLine => {
      const match = SPEAKER_PREFIX.exec(raw)
      if (!match) return { speaker: null, text: raw }
      return { speaker: match[1]!.trim(), text: (match[2] ?? '').trim() }
    })
    .filter((line) => line.text.length > 0)
  if (fromColumn.length > 0) return fromColumn

  const spans = [...prose.matchAll(/<d>(.*?)<\/d>/gs)]
    .map((match) => (match[1] ?? '').replace(/\[[^\]]*\]/g, '').trim())
    .filter(Boolean)
    .map((text): SpokenLine => ({ speaker: null, text }))
  if (spans.length > 0) return spans

  if (options.quotedProse === 'reject') return []

  // Straight and curly double quotes. Requires at least two words so a quoted
  // single word (usually a sign, a title, or emphasis) does not read as speech.
  return [...prose.matchAll(/[“"]([^”"]{2,})[”"]/g)]
    .map((match) => (match[1] ?? '').trim())
    .filter((text) => /\s/.test(text) && /[a-z]/i.test(text))
    .map((text): SpokenLine => ({ speaker: null, text }))
}

/** Just the words, for callers that only need what is said (TTS, word counts). */
export function spokenText(dialogue: string | null, prose: string): string[] {
  return spokenLines(dialogue, prose).map((line) => line.text)
}

/** True when anything is spoken in this clip. */
export function hasSpeech(dialogue: string | null, prose: string): boolean {
  return spokenLines(dialogue, prose).length > 0
}

/** Comparable form of a name: case, punctuation and spacing all ignored. */
export function normalizeName(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/** Speaker labels that describe off-camera narration, not a character voice. */
export const RESERVED_NON_CHARACTER_LABELS: ReadonlySet<string> = new Set([
  normalizeName('NARRATOR'),
  normalizeName("NARRATOR (CONT'D)"),
  normalizeName('V.O.')
])

/** True when a screenplay speaker label denotes off-camera narration. */
export function isReservedSpeakerLabel(label: string): boolean {
  const normalized = normalizeName(label)
  return normalized.startsWith('narrator') || RESERVED_NON_CHARACTER_LABELS.has(normalized)
}

/** The same name matching used when attaching a character's voice reference. */
export function speakerMatchesCharacter(label: string, name: string): boolean {
  const normalizedLabel = normalizeName(label)
  const normalizedName = normalizeName(name)
  return Boolean(
    normalizedName &&
    (normalizedLabel === normalizedName ||
      normalizedLabel.includes(normalizedName) ||
      normalizedName.includes(normalizedLabel))
  )
}

/**
 * Which of `characterNames` speak in this clip.
 *
 * Returns null when the question cannot be answered — no speech at all, no
 * speaker labels (`<d>` spans and quotes carry none), or labels that match none
 * of the names. Null means "attach every mentioned character", because guessing
 * wrong and dropping all of them would silently strip voices the user wanted.
 * A NAME is only excluded when some OTHER mentioned character was positively
 * identified as a speaker.
 */
export function speakingCharacters(
  dialogue: string | null,
  prose: string,
  characterNames: string[],
  options: SpokenLineOptions = {}
): Set<string> | null {
  const lines = spokenLines(dialogue, prose, options)
  if (lines.length === 0) return null
  const labels = new Set(
    lines.flatMap((line) =>
      line.speaker && !isReservedSpeakerLabel(line.speaker) ? [normalizeName(line.speaker)] : []
    )
  )
  if (labels.size === 0) return null

  const speaking = new Set<string>()
  for (const name of characterNames) {
    const normalized = normalizeName(name)
    if (!normalized) continue
    // Exact match, or a label that contains the name (so "MRS. GLASS (O.S.)"
    // still resolves to "Mrs. Glass").
    for (const label of labels) {
      if (speakerMatchesCharacter(label, name)) {
        speaking.add(name)
        break
      }
    }
  }
  return speaking.size > 0 ? speaking : null
}
