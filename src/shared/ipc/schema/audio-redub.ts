import { z } from 'zod'
import {
  audioRedubEngineSchema,
  audioRedubEventSchema,
  audioRedubSegmentSchema,
  audioRedubStateSchema
} from '../../domain/audio-redub'

export const audioRedubChannels = {
  /**
   * Start (or resume) a redub batch: every listed dialogue segment is voice-
   * converted with the chosen engine — 'resemble' against a sample audio
   * revision, 'elevenlabs' against a stock voice name. Finished
   * (segment, voice) pairs are skipped so a re-run picks up stragglers;
   * `redo: true` re-converts them from scratch instead (fresh takes).
   */
  startAudioRedub: {
    input: z.object({
      projectId: z.string().uuid(),
      characterId: z.string().uuid(),
      engine: audioRedubEngineSchema.default('resemble'),
      voiceRevisionId: z.string().uuid().optional(),
      elVoice: z.string().min(1).max(64).optional(),
      segmentIds: z.array(z.string().uuid()).min(1),
      redo: z.boolean().default(false)
    }),
    output: z.object({
      state: audioRedubStateSchema,
      total: z.number().int().nonnegative(),
      alreadyDone: z.number().int().nonnegative()
    })
  },
  listAudioRedubs: {
    input: z.object({
      projectId: z.string().uuid(),
      characterId: z.string().uuid().optional(),
      voiceRevisionId: z.string().uuid().optional()
    }),
    output: z.object({
      redubs: z.array(audioRedubSegmentSchema),
      /**
       * Every asset revision this project ever minted as a redub result (any
       * engine/voice/attempt) — placement may only replace clips playing one
       * of these, and superseded takes fall out of the rows themselves.
       */
      knownResultRevisionIds: z.array(z.string().uuid())
    })
  },
  markAudioRedubsPlaced: {
    input: z.object({
      projectId: z.string().uuid(),
      redubIds: z.array(z.string().uuid()).min(1)
    }),
    output: z.object({})
  },
  /**
   * Clear placed_at so the next landing sweep re-places these rows — the
   * explicit "put the redub clips back" path after the user deleted them.
   */
  resetAudioRedubPlacement: {
    input: z.object({
      projectId: z.string().uuid(),
      redubIds: z.array(z.string().uuid()).min(1)
    }),
    output: z.object({})
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>

export const audioRedubEvents = {
  audioRedubEvent: {
    payload: audioRedubEventSchema
  }
} as const satisfies Record<string, { payload: z.ZodType }>
