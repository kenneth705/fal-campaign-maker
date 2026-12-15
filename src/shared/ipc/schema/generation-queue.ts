import { z } from 'zod'
import {
  generationEventSchema,
  generationJobSchema,
  submitGenerationRequestSchema
} from '../../domain/jobs'

export const generationQueueChannels = {
  // Persistent fal generation queue
  submitGeneration: {
    input: z.object({ request: submitGenerationRequestSchema }),
    output: z.object({ job: generationJobSchema })
  },
  submitGenerationBatch: {
    input: z.object({ requests: z.array(submitGenerationRequestSchema).min(1).max(500) }),
    output: z.object({ jobs: z.array(generationJobSchema) })
  },
  cancelGeneration: {
    input: z.object({ jobId: z.string() }),
    output: z.object({})
  },
  retryGeneration: {
    input: z.object({ jobId: z.string() }),
    output: z.object({ job: generationJobSchema })
  },
  reorderGenerationJob: {
    input: z.object({
      jobId: z.string(),
      targetJobId: z.string(),
      side: z.enum(['before', 'after'])
    }),
    output: z.object({ moved: z.boolean() })
  },
  listGenerationJobs: {
    input: z.object({ projectId: z.string() }),
    output: z.object({ jobs: z.array(generationJobSchema) })
  },
  getGenerationConcurrency: {
    input: z.object({}),
    output: z.object({ limit: z.number().int().min(1).max(8) })
  },
  setGenerationConcurrency: {
    input: z.object({ limit: z.number().int().min(1).max(8) }),
    output: z.object({})
  },
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>

export const generationQueueEvents = {
  generationEvent: {
    payload: generationEventSchema
  },
} as const satisfies Record<string, { payload: z.ZodType }>
