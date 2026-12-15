import { z } from 'zod'

const intervalSchema = z.object({
  speaker: z.string().min(1),
  text: z.string().min(1),
  startSeconds: z.number().nonnegative(),
  endSeconds: z.number().positive()
})

export const dialoguePerformanceSchema = z.object({
  revisionId: z.string().uuid(),
  durationSeconds: z.number().int().min(5).max(15),
  leadingSeconds: z.number().nonnegative(),
  trailingSeconds: z.number().nonnegative(),
  intervals: z.array(intervalSchema)
})

export type DialoguePerformance = z.infer<typeof dialoguePerformanceSchema>

/** Field-verified complete-speech timing. Measured speech is never shortened. */
export function referenceTiming(
  minimumDurationSeconds: number,
  segments: Array<{ speaker: string; text: string; durationSeconds: number }>
): Omit<DialoguePerformance, 'revisionId'> {
  if (segments.some((s) => !Number.isFinite(s.durationSeconds) || s.durationSeconds <= 0))
    throw Error('Invalid measured audio duration')
  let cursor = 0.25
  const intervals = segments.map((s, i) => {
    const startSeconds = cursor
    cursor += s.durationSeconds
    const result = { speaker: s.speaker, text: s.text, startSeconds, endSeconds: cursor }
    if (i < segments.length - 1) cursor += 0.6
    return result
  })
  const durationSeconds = Math.ceil(
    Math.max(5, minimumDurationSeconds, segments.length ? cursor + 0.75 : 0)
  )
  if (durationSeconds > 15)
    throw Error(
      'Complete speech exceeds 15 seconds; no trim, speed change or automatic regeneration permitted'
    )
  return {
    durationSeconds,
    leadingSeconds: segments.length ? 0.25 : 0,
    trailingSeconds: segments.length ? durationSeconds - cursor : 0,
    intervals
  }
}

/** Ordered, unambiguous FNV-1a content key; safe in the renderer bundle. */
export function performanceContentHash(
  lines: Array<{ speaker: string; text: string; voiceRevisionId: string }>
): string {
  const content = JSON.stringify(
    lines.map(({ speaker, text, voiceRevisionId }) => [speaker, text, voiceRevisionId])
  )
  let hash = 0x811c9dc5
  for (let i = 0; i < content.length; i += 1) {
    hash ^= content.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}
