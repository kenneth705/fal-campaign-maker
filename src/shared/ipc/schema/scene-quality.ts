import { z } from 'zod'
import { imageJudgementSchema } from '../../domain/image-judgement'

export const sceneQualityChannels = {
  reviewSceneQuality: {
    input: z.object({
      projectId: z.string().uuid(),
      sceneIds: z.array(z.string().uuid()).min(1).max(100)
    }),
    output: z.object({
      advisory: z.literal(true),
      evidence: z.array(
        z.object({
          sceneId: z.string().uuid(),
          clipId: z.string().uuid(),
          sourceRevisionId: z.string().uuid(),
          sampleSeconds: z.number().nullable(),
          judgement: imageJudgementSchema
        })
      ),
      skipped: z.array(z.object({ clipId: z.string().uuid(), reason: z.string() }))
    })
  }
} as const
