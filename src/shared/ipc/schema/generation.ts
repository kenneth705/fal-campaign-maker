import { z } from 'zod'
import { controlSummarySchema } from '../../domain/jobs'

export const generationChannels = {
  // Endpoint resolution for the composer (spec §8.1 steps 3-5)
  resolveGenerationEndpoint: {
    input: z.object({
      projectId: z.string().uuid(),
      familyId: z.string().uuid(),
      mediaMode: z.enum(['video', 'image', 'audio']),
      inputs: z.object({
        hasFirstFrame: z.boolean(),
        hasLastFrame: z.boolean(),
        referenceImageCount: z.number().int().min(0),
        hasReferenceVideo: z.boolean(),
        hasSourceAudio: z.boolean()
      })
    }),
    output: z.object({ endpointId: z.string(), capability: z.string() })
  },
  getEndpointControls: {
    input: z.object({ endpointId: z.string().min(1) }),
    output: z.object({ controls: z.array(controlSummarySchema) })
  },
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>
