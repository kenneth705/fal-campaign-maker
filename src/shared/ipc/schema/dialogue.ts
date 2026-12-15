import { z } from 'zod'
import { submitGenerationRequestSchema } from '../../domain/jobs'

export const dialogueChannels = {
  // Multi-speaker dialogue authoring is handled through projectCommand;
  // these channels prepare and submit the durable generation jobs.
  prepareDialogueGeneration: {
    input: z.object({
      projectId: z.string().uuid(),
      scriptId: z.string().uuid(),
      familyId: z.string().uuid()
    }),
    output: z.object({
      mode: z.enum(['multi-speaker', 'per-line']),
      requests: z.array(submitGenerationRequestSchema).min(1)
    })
  },
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>
