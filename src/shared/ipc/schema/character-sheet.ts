import { z } from 'zod'
import {
  characterSheetEventSchema,
  characterSheetResultSchema,
  missingCharacterSheetsSchema,
  sheetStylePresetSchema,
  sheetTypeSchema
} from '../../domain/character-sheet'

export const characterSheetChannels = {
  reviewCharacterSheet: {
    input: z.object({
      projectId: z.string().uuid(),
      entityId: z.string().uuid(),
      revisionId: z.string().uuid(),
      verdict: z.enum(['judge', 'approve'])
    }),
    output: z.object({
      revisionId: z.string().uuid(),
      approved: z.boolean(),
      score: z.number().nullable(),
      issues: z.array(z.string())
    })
  },
  listMissingCharacterSheets: {
    input: z.object({ projectId: z.string().uuid() }),
    output: missingCharacterSheetsSchema
  },
  buildCharacterSheet: {
    input: z.object({
      projectId: z.string().uuid(),
      entityId: z.string().uuid(),
      sheetType: sheetTypeSchema.optional(),
      stylePreset: sheetStylePresetSchema.optional(),
      portraitRevisionId: z.string().uuid().optional(),
      mode: z.enum(['portrait', 'description']).optional()
    }),
    output: characterSheetResultSchema
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>

export const characterSheetEvents = {
  characterSheetEvent: { payload: characterSheetEventSchema }
} as const satisfies Record<string, { payload: z.ZodType }>
