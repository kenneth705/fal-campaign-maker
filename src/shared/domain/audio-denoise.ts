import { z } from 'zod'

export const DENOISE_DRIFT_TOLERANCE_SECONDS = 0.15

export const audioDenoiseStateSchema = z.enum(['running', 'succeeded', 'failed'])

export const audioDenoiseRunSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  editorDocumentId: z.string(),
  timelineClipId: z.string(),
  sourceRevisionId: z.string().uuid(),
  sourceInSeconds: z.number(),
  sourceOutSeconds: z.number(),
  state: audioDenoiseStateSchema,
  resultAssetId: z.string().uuid().nullable(),
  resultRevisionId: z.string().uuid().nullable(),
  outputDurationSeconds: z.number().nullable(),
  errorMessage: z.string().nullable(),
  placedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string()
})

export const audioDenoiseEventSchema = z.object({
  projectId: z.string().uuid(),
  run: audioDenoiseRunSchema,
  phase: audioDenoiseStateSchema
})

export type AudioDenoiseState = z.infer<typeof audioDenoiseStateSchema>
export type AudioDenoiseRun = z.infer<typeof audioDenoiseRunSchema>
export type AudioDenoiseEvent = z.infer<typeof audioDenoiseEventSchema>

export function checkDenoiseDuration(
  inputSeconds: number,
  outputSeconds: number | undefined
): { ok: boolean; driftSeconds: number; toleranceSeconds: number } {
  const toleranceSeconds = DENOISE_DRIFT_TOLERANCE_SECONDS
  if (outputSeconds === undefined || !Number.isFinite(outputSeconds)) {
    return { ok: false, driftSeconds: Number.NaN, toleranceSeconds }
  }
  const driftSeconds = outputSeconds - inputSeconds
  return { ok: Math.abs(driftSeconds) <= toleranceSeconds, driftSeconds, toleranceSeconds }
}
