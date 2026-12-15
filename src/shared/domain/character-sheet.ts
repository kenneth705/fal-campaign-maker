import { z } from 'zod'

export const sheetTypeSchema = z.enum(['production', 'turnaround', 'turnaround-expressions'])

export const missingCharacterSheetCandidateSchema = z.object({
  entityId: z.string().uuid(),
  name: z.string()
})

export const missingCharacterSheetSkipReasonSchema = z.enum(['no-description', 'no-portrait'])

export const missingCharacterSheetSkipSchema = missingCharacterSheetCandidateSchema.extend({
  reasons: z.array(missingCharacterSheetSkipReasonSchema).min(1)
})

export const missingCharacterSheetsSchema = z.object({
  candidates: z.array(missingCharacterSheetCandidateSchema),
  skipped: z.array(missingCharacterSheetSkipSchema)
})

export const sheetStylePresetSchema = z.enum([
  'photoreal-unretouched',
  'editorial',
  'anime',
  'stylized-3d',
  'game-concept'
])

export const characterSheetJudgeOutcomeSchema = z.enum([
  'judged-pass',
  'all-attempts-failed',
  'unjudged'
])

export const characterSheetResultSchema = z.object({
  mode: z.enum(['portrait', 'description']).optional(),
  identityAnchored: z.boolean().optional(),
  requiresHumanReview: z.boolean().optional(),
  viewId: z.string().uuid(),
  revisionId: z.string().uuid(),
  seed: z.number(),
  endpoint: z.string(),
  judgementScore: z.number().nullable(),
  judgeOutcome: characterSheetJudgeOutcomeSchema.nullable().default(null),
  attemptCount: z.number().int().positive().default(1),
  promptFallback: z.boolean().default(false),
  identityCheck: z
    .object({
      facesDetected: z.number(),
      minCosine: z.number(),
      meanCosine: z.number()
    })
    .nullable()
})

export const characterSheetEventSchema = z.object({
  projectId: z.string().uuid(),
  entityId: z.string().uuid(),
  viewId: z.string().uuid()
})

export type SheetType = z.infer<typeof sheetTypeSchema>
export type SheetStylePreset = z.infer<typeof sheetStylePresetSchema>
export type MissingCharacterSheetCandidate = z.infer<typeof missingCharacterSheetCandidateSchema>
export type MissingCharacterSheetSkipReason = z.infer<typeof missingCharacterSheetSkipReasonSchema>
export type MissingCharacterSheets = z.infer<typeof missingCharacterSheetsSchema>
export type CharacterSheetJudgeOutcome = z.infer<typeof characterSheetJudgeOutcomeSchema>
export type CharacterSheetResult = z.infer<typeof characterSheetResultSchema>
export type CharacterSheetEvent = z.infer<typeof characterSheetEventSchema>
