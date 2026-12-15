import { z } from 'zod'
import {
  audioDialogueSegmentSchema,
  audioDisassemblyClipEvidenceSchema,
  audioDisassemblyEventSchema,
  audioDisassemblySchema,
  audioDisassemblyStateSchema
} from '../../domain/audio-disassembly'

export const audioDisassemblyChannels = {
  startAudioDisassembly: {
    input: z.object({
      projectId: z.string().uuid(),
      revisionId: z.string().uuid(),
      clipSlotId: z.string().uuid().nullable().optional(),
      rerun: z.boolean().optional()
    }),
    output: z.object({
      disassemblyId: z.string().uuid(),
      state: audioDisassemblyStateSchema
    })
  },
  getAudioDisassembly: {
    input: z
      .object({
        projectId: z.string().uuid(),
        revisionId: z.string().uuid().optional(),
        segmentId: z.string().uuid().optional()
      })
      .refine(
        (input) => Number(Boolean(input.revisionId)) + Number(Boolean(input.segmentId)) === 1,
        {
          message: 'Exactly one of revisionId or segmentId is required'
        }
      ),
    output: z.object({
      disassembly: audioDisassemblySchema.nullable(),
      segments: z.array(audioDialogueSegmentSchema),
      stemRevisionIds: z.object({
        dialogue: z.string().uuid().nullable(),
        music: z.string().uuid().nullable(),
        sfx: z.string().uuid().nullable()
      }),
      // Null when the disassembly has no clip slot (a bare asset) or the slot
      // carries no live storyboard clip — the panel then shows segments alone.
      clipEvidence: audioDisassemblyClipEvidenceSchema.nullable().default(null)
    })
  },
  listAudioDisassemblies: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ disassemblies: z.array(audioDisassemblySchema) })
  },
  // Project-wide segment→character map — ONE read for timeline tinting
  // instead of a per-clip getAudioDisassembly fan-out.
  listDialogueSegmentTags: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({
      segments: z.array(
        z.object({ id: z.string().uuid(), characterId: z.string().uuid().nullable() })
      )
    })
  },
  markAudioDisassemblyPlaced: {
    input: z.object({ projectId: z.string().uuid(), disassemblyId: z.string().uuid() }),
    output: z.object({})
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>

export const audioDisassemblyEvents = {
  audioDisassemblyEvent: {
    payload: audioDisassemblyEventSchema
  }
} as const satisfies Record<string, { payload: z.ZodType }>
