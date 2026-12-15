import { z } from 'zod'
import { audioDenoiseEventSchema, audioDenoiseRunSchema } from '../../domain/audio-denoise'

export const audioDenoiseChannels = {
  startAudioDenoise: {
    input: z.object({
      projectId: z.string().uuid(),
      editorDocumentId: z.string(),
      timelineClipId: z.string(),
      revisionId: z.string().uuid(),
      sourceInSeconds: z.number().finite().nonnegative(),
      sourceOutSeconds: z.number().finite().positive()
    }),
    output: z.object({ runId: z.string().uuid() })
  },
  listAudioDenoiseRuns: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ runs: z.array(audioDenoiseRunSchema) })
  },
  markAudioDenoisePlaced: {
    input: z.object({
      projectId: z.string().uuid(),
      runId: z.string().uuid()
    }),
    output: z.object({})
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>

export const audioDenoiseEvents = {
  audioDenoiseEvent: { payload: audioDenoiseEventSchema }
} as const satisfies Record<string, { payload: z.ZodType }>
