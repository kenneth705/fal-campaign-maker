import { z } from 'zod'
import { identityQcEventSchema, takeIdentityScoreSchema } from '../../domain/identity-qc'

export const identityQcChannels = {
  listTakeIdentityScores: {
    input: z.object({
      projectId: z.string().uuid(),
      clipSlotId: z.string().uuid()
    }),
    output: z.object({ scores: z.array(takeIdentityScoreSchema) })
  },
  scoreClipTakes: {
    input: z.object({
      projectId: z.string().uuid(),
      clipSlotId: z.string().uuid(),
      rescore: z.boolean().optional()
    }),
    output: z.object({ queuedTakeIds: z.array(z.string()) })
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>

export const identityQcEvents = {
  identityQcEvent: { payload: identityQcEventSchema }
} as const satisfies Record<string, { payload: z.ZodType }>
