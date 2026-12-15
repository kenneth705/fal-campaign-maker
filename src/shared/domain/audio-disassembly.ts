import { z } from 'zod'
import { normalizeName, type SpokenLine } from './dialogue-text'
import { storyboardEntityTagSchema } from './storyboard'

export const GAP_SPLIT_SECONDS = 0.6
export const SEGMENT_PAD_SECONDS = 0.12
export const MIN_SEGMENT_SECONDS = 0.25
export const MATCH_SIMILARITY_THRESHOLD = 0.45

export const audioDisassemblyStateSchema = z.enum(['running', 'succeeded', 'failed'])
export const audioDisassemblyStepSchema = z.enum([
  'extract',
  'separate-speech',
  'separate-music',
  'ingest',
  'transcribe',
  'match',
  'done'
])

export const audioDialogueSegmentSchema = z.object({
  id: z.string().uuid(),
  disassemblyId: z.string().uuid(),
  idx: z.number().int().nonnegative(),
  startSeconds: z.number().finite().nonnegative(),
  endSeconds: z.number().finite().positive(),
  speakerKey: z.string(),
  text: z.string(),
  characterId: z.string().uuid().nullable()
})

export const audioDisassemblySchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  clipSlotId: z.string().uuid().nullable(),
  sourceRevisionId: z.string().uuid(),
  state: audioDisassemblyStateSchema,
  step: audioDisassemblyStepSchema,
  dialogueAssetId: z.string().uuid().nullable(),
  musicAssetId: z.string().uuid().nullable(),
  sfxAssetId: z.string().uuid().nullable(),
  errorMessage: z.string().nullable(),
  placedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string()
})

/** Script-side evidence for the clip a disassembly came from. Read-only echo of
 *  what the match step already consults — the review panel shows it so a human
 *  can check the speaker guess against the screenplay instead of trusting it. */
export const audioDisassemblyClipEvidenceSchema = z.object({
  dialogue: z.string().nullable(),
  monologue: z.string().nullable(),
  entityTags: z.array(storyboardEntityTagSchema)
})

export const audioDisassemblyEventSchema = z.object({
  projectId: z.string().uuid(),
  disassemblyId: z.string().uuid(),
  revisionId: z.string().uuid(),
  phase: z.enum(['step', 'succeeded', 'failed']),
  step: audioDisassemblyStepSchema.optional(),
  message: z.string().optional()
})

export const scribeWordSchema = z.looseObject({
  text: z.string(),
  start: z.number().finite(),
  end: z.number().finite(),
  type: z.string().optional(),
  speaker_id: z.string().nullish()
})

export type ScribeWord = z.infer<typeof scribeWordSchema>
export type AudioDisassembly = z.infer<typeof audioDisassemblySchema>
export type AudioDialogueSegment = z.infer<typeof audioDialogueSegmentSchema>
export type AudioDisassemblyEvent = z.infer<typeof audioDisassemblyEventSchema>
export type AudioDisassemblyClipEvidence = z.infer<typeof audioDisassemblyClipEvidenceSchema>
export type AudioDisassemblyState = z.infer<typeof audioDisassemblyStateSchema>
export type AudioDisassemblyStep = z.infer<typeof audioDisassemblyStepSchema>

export interface SegmentDraft {
  startSeconds: number
  endSeconds: number
  speakerKey: string
  text: string
}

interface WordRun {
  speakerKey: string
  words: ScribeWord[]
}

function isTiny(run: WordRun): boolean {
  const first = run.words[0]!
  const last = run.words.at(-1)!
  return (
    last.end - first.start < MIN_SEGMENT_SECONDS ||
    (run.words.length === 1 && first.text.trim().length < 3)
  )
}

function gapBetween(left: WordRun, right: WordRun): number {
  return right.words[0]!.start - left.words.at(-1)!.end
}

export function buildSegments(words: ScribeWord[]): SegmentDraft[] {
  const kept = [...words]
    .filter((word) => (word.type === undefined || word.type === 'word') && /\S/.test(word.text))
    .sort((left, right) => left.start - right.start)
  const runs: WordRun[] = []
  for (const word of kept) {
    const speakerKey = word.speaker_id ?? 'speaker_unknown'
    const current = runs.at(-1)
    if (
      !current ||
      current.speakerKey !== speakerKey ||
      word.start - current.words.at(-1)!.end > GAP_SPLIT_SECONDS
    ) {
      runs.push({ speakerKey, words: [word] })
    } else {
      current.words.push(word)
    }
  }

  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index]!
    if (!isTiny(run)) continue
    const previous = runs[index - 1]
    const next = runs[index + 1]
    if (previous?.speakerKey === run.speakerKey && gapBetween(previous, run) <= GAP_SPLIT_SECONDS) {
      previous.words.push(...run.words)
      runs.splice(index, 1)
      index -= 1
    } else if (next?.speakerKey === run.speakerKey && gapBetween(run, next) <= GAP_SPLIT_SECONDS) {
      next.words.unshift(...run.words)
      runs.splice(index, 1)
      index -= 1
    }
  }

  const segments = runs.map((run) => ({
    startSeconds: Math.max(0, run.words[0]!.start - SEGMENT_PAD_SECONDS),
    endSeconds: run.words.at(-1)!.end + SEGMENT_PAD_SECONDS,
    speakerKey: run.speakerKey,
    text: run.words
      .map(({ text }) => text)
      .join(' ')
      .trim()
  }))
  for (let index = 1; index < segments.length; index += 1) {
    const previous = segments[index - 1]!
    const current = segments[index]!
    if (previous.endSeconds <= current.startSeconds) continue
    const previousRun = runs[index - 1]!
    const currentRun = runs[index]!
    const midpoint = (previousRun.words.at(-1)!.end + currentRun.words[0]!.start) / 2
    previous.endSeconds = midpoint
    current.startSeconds = midpoint
  }
  return segments
}

function similarity(left: string, right: string): number {
  const normalizedLeft = normalizeName(left)
  const normalizedRight = normalizeName(right)
  const leftTokens = new Set(normalizedLeft.split(' ').filter(Boolean))
  const rightTokens = new Set(normalizedRight.split(' ').filter(Boolean))
  if (leftTokens.size < 2 || rightTokens.size < 2) {
    return normalizedLeft.includes(normalizedRight) || normalizedRight.includes(normalizedLeft)
      ? 1
      : 0
  }
  let intersection = 0
  for (const token of leftTokens) if (rightTokens.has(token)) intersection += 1
  return (2 * intersection) / (leftTokens.size + rightTokens.size)
}

export function matchSegmentsToScript(
  segments: SegmentDraft[],
  scripted: SpokenLine[],
  characters: Array<{ id: string; name: string }>
): Array<string | null> {
  const matchedLines: Array<SpokenLine | null> = []
  let linePointer = 0
  for (const segment of segments) {
    let match: SpokenLine | null = null
    for (let index = linePointer; index < scripted.length; index += 1) {
      const line = scripted[index]!
      if (similarity(segment.text, line.text) < MATCH_SIMILARITY_THRESHOLD) continue
      match = line
      linePointer = index + 1
      break
    }
    matchedLines.push(match)
  }

  const normalizedCharacters = characters.map((character) => ({
    ...character,
    normalized: normalizeName(character.name)
  }))
  const votes = new Map<string, Map<string, number>>()
  for (const [index, line] of matchedLines.entries()) {
    if (!line?.speaker) continue
    const label = normalizeName(line.speaker)
    const character = normalizedCharacters.find(
      ({ normalized }) =>
        normalized &&
        (label === normalized || label.includes(normalized) || normalized.includes(label))
    )
    if (!character) continue
    const speakerVotes = votes.get(segments[index]!.speakerKey) ?? new Map<string, number>()
    speakerVotes.set(character.id, (speakerVotes.get(character.id) ?? 0) + 1)
    votes.set(segments[index]!.speakerKey, speakerVotes)
  }

  const winners = new Map<string, string>()
  for (const [speakerKey, speakerVotes] of votes) {
    const total = [...speakerVotes.values()].reduce((sum, count) => sum + count, 0)
    const winner = [...speakerVotes.entries()].find(([, count]) => count > total / 2)
    if (winner) winners.set(speakerKey, winner[0])
  }
  return segments.map(({ speakerKey }) => winners.get(speakerKey) ?? null)
}
