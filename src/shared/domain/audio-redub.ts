import { z } from 'zod'

/**
 * Per-character dialogue redub: each diarized dialogue segment tagged to a
 * character is cut from its disassembly's dialogue stem, voice-converted, and
 * ingested as a fresh asset. Two engines:
 *  - 'resemble' — chatterboxhd speech-to-speech against a target voice SAMPLE
 *    (an asset revision; only the first 10s are read).
 *  - 'elevenlabs' — fal-ai/elevenlabs/voice-changer against a STOCK voice name
 *    (no custom cloning on this endpoint).
 * One row per (segment, engine, voice identity). Re-running with the same
 * voice skips finished rows unless the caller asks for a redo, which bumps the
 * row's attempt counter so the fresh conversion mints a fresh asset.
 */

export const audioRedubStateSchema = z.enum(['running', 'succeeded', 'failed'])

export const audioRedubEngineSchema = z.enum(['resemble', 'elevenlabs'])

/**
 * Stock voices the fal EL voice-changer accepts — copied from the endpoint's
 * real schema (default + documented examples, 2026-08-21). The input is a free
 * string upstream, so this list is a UI vocabulary, not a validation cage.
 */
export const ELEVENLABS_STOCK_VOICES = [
  'Rachel',
  'Aria',
  'Roger',
  'Sarah',
  'Laura',
  'Charlie',
  'George',
  'Callum',
  'River',
  'Liam',
  'Charlotte',
  'Alice',
  'Matilda',
  'Will',
  'Jessica',
  'Eric',
  'Chris',
  'Brian',
  'Daniel',
  'Lily',
  'Bill'
] as const

export const audioRedubSegmentSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  segmentId: z.string().uuid(),
  characterId: z.string().uuid().nullable(),
  engine: audioRedubEngineSchema,
  /** Sample asset revision (resemble rows only). */
  voiceRevisionId: z.string().uuid().nullable(),
  /** Stock voice name (elevenlabs rows only). */
  elVoice: z.string().nullable(),
  /** Denormalized identity: the revision id, or `el:<voice>`. */
  voiceKey: z.string(),
  attempt: z.number().int().positive(),
  state: audioRedubStateSchema,
  assetId: z.string().uuid().nullable(),
  /** Active revision of the redub asset — what placement actually inserts. */
  resultRevisionId: z.string().uuid().nullable(),
  outputDurationSeconds: z.number().nullable(),
  errorMessage: z.string().nullable(),
  placedAt: z.string().nullable(),
  /** Segment timing in dialogue-stem source seconds (join for placement). */
  segmentStartSeconds: z.number(),
  segmentEndSeconds: z.number(),
  createdAt: z.string(),
  updatedAt: z.string()
})

export const audioRedubEventSchema = z.object({
  projectId: z.string().uuid(),
  characterId: z.string().uuid(),
  engine: audioRedubEngineSchema,
  voiceKey: z.string(),
  phase: z.enum(['segment', 'succeeded', 'failed']),
  done: z.number().int().nonnegative().optional(),
  total: z.number().int().nonnegative().optional(),
  failed: z.number().int().nonnegative().optional(),
  message: z.string().optional()
})

export type AudioRedubState = z.infer<typeof audioRedubStateSchema>
export type AudioRedubEngine = z.infer<typeof audioRedubEngineSchema>
export type AudioRedubSegment = z.infer<typeof audioRedubSegmentSchema>
export type AudioRedubEvent = z.infer<typeof audioRedubEventSchema>

/**
 * chatterboxhd preserves duration (bake-off: 0ms drift; live batches ≤21ms);
 * anything beyond this is a conversion gone wrong and the segment FAILS
 * instead of drifting lips. The EL voice-changer regenerates prosody, so it
 * needs more slack — the number is still tight enough that a passing take
 * stays lip-flap-plausible. Both are surfaced in the Redub dialog.
 */
export const REDUB_DRIFT_TOLERANCE_SECONDS: Record<AudioRedubEngine, number> = {
  resemble: 0.15,
  elevenlabs: 0.35
}

/** Denormalized voice identity: sample revision id, or `el:<stock voice>`. */
export function redubVoiceKey(
  engine: AudioRedubEngine,
  voice: { voiceRevisionId?: string | null; elVoice?: string | null }
): string {
  if (engine === 'resemble') {
    if (!voice.voiceRevisionId) throw new Error('resemble redub needs a voice sample revision')
    return voice.voiceRevisionId
  }
  if (!voice.elVoice) throw new Error('elevenlabs redub needs a stock voice name')
  return `el:${voice.elVoice}`
}

/**
 * Ingest idempotency key. Attempt 1 keeps the pre-engine format so assets
 * minted by earlier builds still dedupe straggler re-ingests; a redo bumps the
 * attempt and therefore mints a FRESH asset instead of returning the old one.
 */
export function redubJobId(segmentId: string, voiceKey: string, attempt = 1): string {
  const base = `${segmentId}:redub:${voiceKey}`
  return attempt <= 1 ? base : `${base}:r${attempt}`
}

export function checkRedubDuration(
  expectedSeconds: number,
  actualSeconds: number | undefined,
  engine: AudioRedubEngine = 'resemble'
): { ok: boolean; driftSeconds: number; toleranceSeconds: number } {
  const toleranceSeconds = REDUB_DRIFT_TOLERANCE_SECONDS[engine]
  if (actualSeconds === undefined || !Number.isFinite(actualSeconds)) {
    return { ok: false, driftSeconds: Number.NaN, toleranceSeconds }
  }
  const driftSeconds = actualSeconds - expectedSeconds
  return { ok: Math.abs(driftSeconds) <= toleranceSeconds, driftSeconds, toleranceSeconds }
}

export interface RedubBatchSummary {
  /** Rows already converted with this exact voice (succeeded, asset intact). */
  done: number
  /** Segments with no finished row for this voice — a normal run converts these. */
  pending: number
  /** Row ids of the finished set — what a re-place needs unplaced. */
  doneRedubIds: string[]
}

/**
 * What the Redub dialog needs to offer Redo / Re-place: given the character's
 * segments and the rows already stored for a (engine, voice) identity, how
 * many lines are already converted vs still to convert. Failed/running rows
 * count as pending — the normal start flow already resumes those.
 */
export function summarizeRedubBatch(
  segmentIds: readonly string[],
  rows: readonly Pick<AudioRedubSegment, 'id' | 'segmentId' | 'state' | 'assetId' | 'voiceKey' | 'engine'>[],
  engine: AudioRedubEngine,
  voiceKey: string
): RedubBatchSummary {
  const doneBySegment = new Map<string, string>()
  for (const row of rows) {
    if (
      row.engine === engine &&
      row.voiceKey === voiceKey &&
      row.state === 'succeeded' &&
      row.assetId !== null
    ) {
      doneBySegment.set(row.segmentId, row.id)
    }
  }
  const doneRedubIds: string[] = []
  let pending = 0
  for (const segmentId of segmentIds) {
    const rowId = doneBySegment.get(segmentId)
    if (rowId) doneRedubIds.push(rowId)
    else pending += 1
  }
  return { done: doneRedubIds.length, pending, doneRedubIds }
}
