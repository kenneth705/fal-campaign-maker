import { z } from 'zod'
import { dialoguePerformanceSchema } from '../../domain/dialogue-performance'

export const dialoguePerformanceChannels = {
  prepareDialoguePerformance: {
    input: z.object({ projectId: z.string().uuid(), clipId: z.string().uuid() }),
    output: z.object({
      result: z.discriminatedUnion('status', [
        z.object({
          status: z.literal('ready'),
          performance: dialoguePerformanceSchema,
          reason: z.string().optional()
        }),
        z.object({ status: z.literal('fallback'), reason: z.string() }),
        z.object({ status: z.literal('skipped'), reason: z.string() })
      ])
    })
  }
}
