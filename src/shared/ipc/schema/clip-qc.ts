import { z } from 'zod'
import {
  clipQcEventSchema,
  clipQcPreferencesSchema,
  clipQcResultSchema
} from '../../domain/clip-qc'
const projectId = z.string().uuid()
export const clipQcChannels = {
  runClipQc: {
    input: z.object({
      projectId,
      clipIds: z.array(z.string().uuid()).min(1).max(500),
      targets: z.array(z.enum(['still', 'video'])).min(1),
      regen: z.boolean().optional(),
      force: z.boolean().optional()
    }),
    output: z.object({ queued: z.number().int().nonnegative() })
  },
  listClipQcResults: {
    input: z.object({
      projectId,
      clipSlotIds: z.array(z.string().uuid()).optional(),
      storyboardClipIds: z.array(z.string().uuid()).optional()
    }),
    output: z.object({ results: z.array(clipQcResultSchema) })
  },
  getClipQcPreferences: {
    input: z.object({ projectId }),
    output: z.object({ preferences: clipQcPreferencesSchema })
  },
  setClipQcPreferences: {
    input: z.object({
      projectId,
      preferences: z.object({
        autoJudgeVideos: clipQcPreferencesSchema.shape.autoJudgeVideos.removeDefault().optional(),
        autoJudgeStills: clipQcPreferencesSchema.shape.autoJudgeStills.removeDefault().optional(),
        autoRegen: clipQcPreferencesSchema.shape.autoRegen.removeDefault().optional(),
        maxRegens: clipQcPreferencesSchema.shape.maxRegens.removeDefault().optional()
      })
    }),
    output: z.object({ preferences: clipQcPreferencesSchema })
  }
} as const
export const clipQcEvents = { clipQcEvent: { payload: clipQcEventSchema } } as const
