import { z } from 'zod'
import { imageJudgementSchema } from './image-judgement'

export const MAX_CLIP_QC_REGENS = 2
export const CLIP_QC_SAMPLE_FRACTIONS = [0.1, 0.5, 0.9] as const
export const CLIP_QC_MAX_REFERENCES = 6

export const clipQcStatusSchema = z.enum([
  'judging',
  'passed',
  'failed',
  'regenerating',
  'exhausted',
  'regen-blocked',
  'judge-error',
  'needs-approval'
])
export const clipQcTargetKindSchema = z.enum(['take', 'clip-still', 'setup-still'])

export const clipQcResultSchema = z.object({
  id: z.string(),
  lineageId: z.string(),
  targetKind: clipQcTargetKindSchema,
  clipSlotId: z.string().nullable(),
  takeId: z.string().nullable(),
  storyboardClipId: z.string().nullable(),
  setupId: z.string().nullable(),
  candidateRevisionId: z.string(),
  frameRevisionIds: z.array(z.string()),
  attempt: z.number().int().nonnegative(),
  status: clipQcStatusSchema,
  judgementId: z.string().nullable(),
  critique: z.string().nullable(),
  regenJobId: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string()
})

export const clipQcEventSchema = z.object({
  projectId: z.string().uuid(),
  lineageId: z.string(),
  targetKind: clipQcTargetKindSchema,
  clipSlotId: z.string().optional(),
  storyboardClipId: z.string().optional(),
  setupId: z.string().optional(),
  takeId: z.string().optional(),
  attempt: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
  phase: clipQcStatusSchema,
  rewritten: z.boolean().optional(),
  judgement: imageJudgementSchema.optional()
})

export const clipQcPreferencesSchema = z.object({
  autoJudgeVideos: z.boolean().default(true),
  autoJudgeStills: z.boolean().default(true),
  autoRegen: z.boolean().default(true),
  maxRegens: z.number().int().nonnegative().default(MAX_CLIP_QC_REGENS)
})

export type ClipQcStatus = z.infer<typeof clipQcStatusSchema>
export type ClipQcTargetKind = z.infer<typeof clipQcTargetKindSchema>
export type ClipQcResult = z.infer<typeof clipQcResultSchema>
export type ClipQcEvent = z.infer<typeof clipQcEventSchema>
export type ClipQcPreferences = z.infer<typeof clipQcPreferencesSchema>
