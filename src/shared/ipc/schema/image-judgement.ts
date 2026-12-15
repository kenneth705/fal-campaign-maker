import { z } from 'zod'
import {
  imageJudgementEventSchema,
  imageJudgementSchema
} from '../../domain/image-judgement'

export const imageJudgementChannels = {
  // A manual judgeImage channel is expected in a later phase.
  listImageJudgements: {
    input: z.object({
      projectId: z.string().uuid(),
      revisionIds: z.array(z.string())
    }),
    output: z.object({ judgements: z.array(imageJudgementSchema) })
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>

export const imageJudgementEvents = {
  imageJudgementEvent: { payload: imageJudgementEventSchema }
} as const satisfies Record<string, { payload: z.ZodType }>
