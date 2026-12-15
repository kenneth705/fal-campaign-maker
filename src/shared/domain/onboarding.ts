import { z } from 'zod'
import type { ReferenceEntityType } from './entities'
import { characterSheetJudgeOutcomeSchema, characterSheetResultSchema } from './character-sheet'
import { MAX_STORY_CHARS } from './storyboard'

const idSchema = z.string().uuid()
const timestampSchema = z.iso.datetime()

export const onboardingStageSchema = z.enum([
  'interview',
  'characters',
  'voices',
  'locations',
  'props',
  'breakdown'
])

export const proposalKindSchema = z.enum(['characters', 'locations', 'props'])
export type ProposalKind = z.infer<typeof proposalKindSchema>

// Keep this total so a new proposal kind cannot silently become the wrong
// Library entity type.
export const proposalKindToReferenceEntityType: Record<ProposalKind, ReferenceEntityType> = {
  characters: 'character',
  locations: 'location',
  props: 'prop'
}

export const onboardingMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  text: z.string(),
  at: timestampSchema,
  stage: onboardingStageSchema
})

export const filmBibleSchema = z.object({
  genre: z.string().default(''),
  audience: z.string().default(''),
  tone: z.string().default(''),
  visualStyle: z.string().default(''),
  themes: z.array(z.string()).default([]),
  styleKeywords: z.array(z.string()).default([]),
  aspectRatio: z.string().nullable().default(null),
  targetDurationSeconds: z.number().positive().nullable().default(null),
  suggestedVideoModel: z.string().nullable().default(null),
  suggestedImageModel: z.string().nullable().default(null),
  videoFamilyId: idSchema.nullable().default(null),
  imageFamilyId: idSchema.nullable().default(null),
  significantObjects: z
    .array(
      z.object({
        name: z.string(),
        description: z.string(),
        ownerName: z.string().optional()
      })
    )
    .default([]),
  notes: z.string().default('')
})

export const llmFilmBibleSchema = filmBibleSchema.omit({
  videoFamilyId: true,
  imageFamilyId: true
})

export const sheetAttemptSchema = z.object({
  jobId: z.string(),
  revisionId: z.string().nullable(),
  critique: z.string().nullable(),
  judgementScore: z.number().nullable(),
  judgementIssues: z.array(z.string()).optional(),
  judgementError: z.string().nullable().optional(),
  at: timestampSchema
})

const imageStatusSchema = z.enum(['none', 'queued', 'generating', 'ready', 'approved', 'failed'])

export const voiceProfileSchema = z.object({
  gender: z.enum(['male', 'female', 'nonbinary', 'unknown']),
  ageRange: z.enum(['child', 'teen', 'young-adult', 'middle-aged', 'elderly', 'unknown']),
  quality: z.string()
})

export const onboardingProposalSchema = z.object({
  key: z.string(),
  name: z.string(),
  description: z.string(),
  status: z.enum(['proposed', 'approved', 'discarded']),
  speaks: z.boolean().default(false),
  voiceProfile: voiceProfileSchema.nullable().default(null),
  coverageLabels: z.array(z.string()).default([]),
  entityId: idSchema.nullable(),
  sheet: z.object({
    viewId: idSchema.nullable(),
    imageStatus: imageStatusSchema.default('none'),
    approvedRevisionId: idSchema.nullable(),
    selectedRevisionId: idSchema.nullable().optional(),
    attempts: z.array(sheetAttemptSchema).default([])
  }),
  sheetBuild: z
    .object({
      status: z.enum(['queued', 'building', 'succeeded', 'failed', 'interrupted', 'cancelled']),
      revisionId: z.string().nullable(),
      score: z.number().nullable(),
      outcome: characterSheetJudgeOutcomeSchema.nullable(),
      attempts: z.number().int().nonnegative(),
      error: z.string().nullable(),
      result: characterSheetResultSchema.optional()
    })
    .nullable()
    .default(null),
  coverageViews: z
    .array(
      z.object({
        label: z.string(),
        viewId: idSchema.nullable(),
        imageStatus: imageStatusSchema.default('none'),
        selectedRevisionId: idSchema.nullable().optional(),
        attempts: z.array(sheetAttemptSchema).default([])
      })
    )
    .default([])
})

export const onboardingStateSchema = z.object({
  filmBible: filmBibleSchema.nullable().default(null),
  editedBibleKeys: z.array(z.string()).default([]),
  bibleAppliedAt: timestampSchema.nullable().default(null),
  styleAnchorRevisionId: z.string().nullable().default(null),
  characters: z.array(onboardingProposalSchema).default([]),
  locations: z.array(onboardingProposalSchema).default([]),
  props: z.array(onboardingProposalSchema).default([]),
  autoVoiceover: z
    .object({
      narration: z.boolean(),
      monologue: z.boolean(),
      requestedAt: timestampSchema
    })
    .nullable()
    .default(null)
})

export const llmEntityProposalsSchema = z.object({
  proposals: z
    .array(
      z.object({
        name: z.string().min(1),
        description: z.string().min(1),
        speaks: z.boolean().optional(),
        voiceProfile: voiceProfileSchema.optional(),
        coverageLabels: z.array(z.string()).optional()
      })
    )
    .max(12)
})

export const onboardingSessionSchema = z.object({
  id: idSchema,
  projectId: idSchema,
  status: z.enum(['active', 'completed', 'archived']),
  stage: onboardingStageSchema,
  story: z.string(),
  modelId: z.string(),
  transcript: z.array(onboardingMessageSchema),
  state: onboardingStateSchema,
  planningSessionId: idSchema.nullable(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema
})

const filmBiblePatchSchema = filmBibleSchema
  .omit({ videoFamilyId: true, imageFamilyId: true })
  .partial()

export const onboardingCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('session.resume') }),
  z.object({ type: z.literal('bible.update'), patch: filmBiblePatchSchema }),
  z.object({ type: z.literal('story.update'), story: z.string().min(1).max(MAX_STORY_CHARS) }),
  z.object({ type: z.literal('stage.advance'), to: onboardingStageSchema }),
  z.object({ type: z.literal('stage.skip'), stage: onboardingStageSchema }),
  z.object({
    type: z.literal('proposal.update'),
    kind: proposalKindSchema,
    key: z.string(),
    patch: z.object({
      name: z.string().optional(),
      description: z.string().optional(),
      speaks: z.boolean().optional(),
      voiceProfile: voiceProfileSchema.nullable().optional(),
      coverageLabels: z.array(z.string()).optional()
    })
  }),
  z.object({
    type: z.literal('proposal.add'),
    kind: proposalKindSchema,
    name: z.string(),
    description: z.string()
  }),
  z.object({
    type: z.literal('proposal.discard'),
    kind: proposalKindSchema,
    key: z.string()
  }),
  z.object({ type: z.literal('anchor.set'), revisionId: z.string().nullable() })
])

export const onboardingEventSchema = z.object({
  projectId: idSchema,
  sessionId: idSchema,
  phase: z.enum([
    'updated',
    'turn-complete',
    'bible-ready',
    'failed',
    'proposals-ready',
    'sheet-updated',
    'sheet-build-updated',
    'coverage-failed-review'
  ])
})

export const MAX_ONBOARDING_MESSAGE_CHARS = 10_000

export type OnboardingStage = z.infer<typeof onboardingStageSchema>
export type OnboardingMessage = z.infer<typeof onboardingMessageSchema>
export type FilmBible = z.infer<typeof filmBibleSchema>
export type LlmFilmBible = z.infer<typeof llmFilmBibleSchema>
export type LlmEntityProposals = z.infer<typeof llmEntityProposalsSchema>
export type SheetAttempt = z.infer<typeof sheetAttemptSchema>
export type VoiceProfileHint = z.infer<typeof voiceProfileSchema>
export type OnboardingProposal = z.infer<typeof onboardingProposalSchema>
export type ValidatedOnboardingState = z.infer<typeof onboardingStateSchema>
export type OnboardingState = Omit<
  ValidatedOnboardingState,
  'styleAnchorRevisionId' | 'editedBibleKeys'
> & {
  /** Optional in source literals for compatibility; parsing always defaults this to null. */
  editedBibleKeys?: string[]
  styleAnchorRevisionId?: string | null
}
export type ValidatedOnboardingSession = z.infer<typeof onboardingSessionSchema>
export type OnboardingSession = Omit<ValidatedOnboardingSession, 'state'> & {
  state: OnboardingState
}
export type OnboardingCommand = z.infer<typeof onboardingCommandSchema>
export type OnboardingEvent = z.infer<typeof onboardingEventSchema>
