import { z } from 'zod'
import {
  MAX_ONBOARDING_MESSAGE_CHARS,
  onboardingCommandSchema,
  onboardingEventSchema,
  onboardingSessionSchema,
  proposalKindSchema
} from '../../domain/onboarding'
import { MAX_STORY_CHARS } from '../../domain/storyboard'

export const onboardingChannels = {
  getOnboarding: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ session: onboardingSessionSchema.nullable() })
  },
  startOnboarding: {
    input: z.object({
      projectId: z.string().uuid(),
      story: z.string().min(1).max(MAX_STORY_CHARS),
      modelId: z.string().optional()
    }),
    output: z.object({ session: onboardingSessionSchema })
  },
  sendOnboardingMessage: {
    input: z.object({
      projectId: z.string().uuid(),
      sessionId: z.string().uuid(),
      message: z.string().min(1).max(MAX_ONBOARDING_MESSAGE_CHARS)
    }),
    output: z.object({ session: onboardingSessionSchema })
  },
  finishOnboardingInterview: {
    input: z.object({ projectId: z.string().uuid(), sessionId: z.string().uuid() }),
    output: z.object({ session: onboardingSessionSchema })
  },
  completeOnboarding: {
    input: z.object({
      projectId: z.string().uuid(),
      sessionId: z.string().uuid(),
      videoFamilyId: z.string().uuid().optional()
    }),
    output: z.object({ session: onboardingSessionSchema, draftId: z.string().uuid() })
  },
  consumeOnboardingAutoVoiceover: {
    input: z.object({
      projectId: z.string().uuid(),
      acknowledge: z.object({ narration: z.boolean(), monologue: z.boolean() }).optional()
    }),
    output: z.object({ narration: z.boolean(), monologue: z.boolean() })
  },
  applyOnboardingFilmBible: {
    input: z.object({
      projectId: z.string().uuid(),
      sessionId: z.string().uuid(),
      overwriteStyle: z.boolean().default(false)
    }),
    output: z.object({ session: onboardingSessionSchema })
  },
  proposeOnboardingEntities: {
    input: z.object({
      projectId: z.string().uuid(),
      sessionId: z.string().uuid(),
      kind: proposalKindSchema
    }),
    output: z.object({ session: onboardingSessionSchema })
  },
  approveOnboardingProposal: {
    input: z.object({
      projectId: z.string().uuid(),
      sessionId: z.string().uuid(),
      kind: proposalKindSchema,
      key: z.string()
    }),
    output: z.object({ session: onboardingSessionSchema })
  },
  generateOnboardingSheet: {
    input: z.object({
      projectId: z.string().uuid(),
      sessionId: z.string().uuid(),
      kind: proposalKindSchema,
      key: z.string(),
      critique: z.string().optional(),
      sourceRevisionId: z.string().uuid().optional(),
      mode: z.enum(['regenerate', 'edit']).optional()
    }),
    output: z.object({ session: onboardingSessionSchema })
  },
  reviewOnboardingSheet: {
    input: z.object({
      projectId: z.string().uuid(),
      sessionId: z.string().uuid(),
      kind: proposalKindSchema,
      key: z.string(),
      revisionId: z.string().uuid().optional(),
      verdict: z.enum(['approve', 'retry']),
      autoBuildSheet: z.boolean().optional(),
      critique: z.string().optional(),
      sourceRevisionId: z.string().uuid().optional(),
      mode: z.enum(['regenerate', 'edit']).optional()
    }),
    output: z.object({ session: onboardingSessionSchema })
  },
  addOnboardingLocationCoverage: {
    input: z.object({
      projectId: z.string().uuid(),
      sessionId: z.string().uuid(),
      key: z.string(),
      labels: z.array(z.string()).min(1)
    }),
    output: z.object({ session: onboardingSessionSchema })
  },
  // This invoke can run up to three generation + judge rounds and take several minutes.
  generateOnboardingCoverage: {
    input: z.object({
      projectId: z.string().uuid(),
      sessionId: z.string().uuid(),
      key: z.string(),
      viewLabel: z.string()
    }),
    output: z.object({ session: onboardingSessionSchema })
  },
  // The human override for a coverage view: accept the landed image as-is
  // (the judge's verdict is advisory — retry is generateOnboardingCoverage).
  reviewOnboardingCoverage: {
    input: z.object({
      projectId: z.string().uuid(),
      sessionId: z.string().uuid(),
      key: z.string(),
      viewLabel: z.string(),
      revisionId: z.string().uuid().optional(),
      verdict: z.enum(['approve'])
    }),
    output: z.object({ session: onboardingSessionSchema })
  },
  onboardingCommand: {
    input: z.object({
      projectId: z.string().uuid(),
      sessionId: z.string().uuid(),
      command: onboardingCommandSchema
    }),
    output: z.object({ session: onboardingSessionSchema })
  },
  judgeOnboardingImage: {
    input: z.object({
      projectId: z.string().uuid(),
      sessionId: z.string().uuid(),
      kind: proposalKindSchema,
      key: z.string(),
      revisionId: z.string().uuid()
    }),
    output: z.object({ session: onboardingSessionSchema })
  },
  discardOnboarding: {
    input: z.object({ projectId: z.string().uuid(), sessionId: z.string().uuid() }),
    output: z.object({ ok: z.boolean() })
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>

export const onboardingEvents = {
  onboardingEvent: { payload: onboardingEventSchema }
} as const satisfies Record<string, { payload: z.ZodType }>
