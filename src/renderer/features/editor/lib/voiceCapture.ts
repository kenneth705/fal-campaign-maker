/**
 * Pure span math for "Use this voice for <Name>" — capturing a character's
 * voice from a disassembled clip's dialogue stem.
 *
 * The sample is the LONGEST single tagged segment, not a stitch of all of
 * them: one clean continuous span beats fragments glued across cuts, and the
 * speech-to-speech engines only listen to the first seconds anyway.
 */

export interface CaptureSpanSegment {
  id: string
  text: string
  startSeconds: number
  endSeconds: number
}

export interface CaptureSpan {
  segmentId: string
  text: string
  startSeconds: number
  endSeconds: number
  durationSeconds: number
}

/** MiniMax refuses clone samples under 10s; chatterbox-family synthesis still
 *  works with less, so a short span is a WARNING, not a block. */
export const CLONE_SAMPLE_WARN_SECONDS = 10

/** Ballpark per-line cost of a chatterboxhd speech-to-speech conversion —
 *  shown the way DisassembleAllDialog shows its per-clip estimate: a rough
 *  order of magnitude, never a quote. */
export const APPROX_REDUB_COST_PER_LINE_USD = 0.05

export function pickCaptureSpan(segments: readonly CaptureSpanSegment[]): CaptureSpan | null {
  let best: CaptureSpan | null = null
  for (const segment of segments) {
    const durationSeconds = segment.endSeconds - segment.startSeconds
    if (!(durationSeconds > 0)) continue
    if (best === null || durationSeconds > best.durationSeconds) {
      best = {
        segmentId: segment.id,
        text: segment.text,
        startSeconds: segment.startSeconds,
        endSeconds: segment.endSeconds,
        durationSeconds
      }
    }
  }
  return best
}

export function isShortForCloning(durationSeconds: number): boolean {
  return durationSeconds < CLONE_SAMPLE_WARN_SECONDS
}
