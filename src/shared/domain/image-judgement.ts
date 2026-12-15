import { z } from 'zod'

export const judgeRubricKindSchema = z.enum([
  'character-sheet',
  'character-turnaround',
  'location-master',
  'coverage-view',
  'setup-still',
  'clip-still',
  'clip-video'
])

export const rawJudgeVerdictSchema = z.object({
  pass: z.boolean(),
  score: z.number().min(0).max(10),
  issues: z.array(z.string()),
  fix_instructions: z.string()
})

export const imageJudgementSchema = z.object({
  id: z.string(),
  candidateRevisionId: z.string(),
  rubricKind: judgeRubricKindSchema,
  status: z.enum(['judged', 'error']),
  verdict: z.enum(['pass', 'fail']).nullable(),
  score: z.number().nullable(),
  issues: z.array(z.string()),
  critique: z.string().nullable(),
  referenceRevisionIds: z.array(z.string()),
  brief: z.string(),
  judgeModel: z.string(),
  promptVersion: z.string(),
  errorMessage: z.string().nullable(),
  createdAt: z.string()
})

export type JudgeRubricKind = z.infer<typeof judgeRubricKindSchema>
export type RawJudgeVerdict = z.infer<typeof rawJudgeVerdictSchema>
export type ImageJudgement = z.infer<typeof imageJudgementSchema>

export const JUDGE_PASS_THRESHOLD = 7
export const MAX_JUDGED_ATTEMPTS = 3
export const DEFAULT_JUDGE_MODEL = 'anthropic/claude-sonnet-5'
export const JUDGE_PROMPT_VERSION = 'v2'
export const JUDGE_MAX_TOKENS = 2048
export const JUDGE_TEMPERATURE = 0.2
export const JUDGE_IMAGE_MAX_PX = 1400

export function deriveVerdict(score: number): 'pass' | 'fail' {
  return score >= JUDGE_PASS_THRESHOLD ? 'pass' : 'fail'
}

export const imageJudgementEventSchema = z.object({
  projectId: z.string().uuid(),
  revisionId: z.string(),
  rubricKind: judgeRubricKindSchema,
  phase: z.enum(['judging', 'judged', 'judge-error']),
  judgement: imageJudgementSchema.optional()
})

export type ImageJudgementEvent = z.infer<typeof imageJudgementEventSchema>
