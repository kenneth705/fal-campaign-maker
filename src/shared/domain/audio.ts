import { z } from 'zod'

const idSchema = z.string().uuid()
const timestampSchema = z.iso.datetime()
const orderKeySchema = z
  .string()
  .min(1)
  .regex(/^[0-9A-Za-z]+$/)

export const audioPlacementTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('clip'), clipSlotId: idSchema }),
  z.object({
    kind: z.literal('range'),
    startClipSlotId: idSchema,
    endClipSlotId: idSchema
  }),
  z.object({ kind: z.literal('scene'), sceneId: idSchema }),
  z.object({ kind: z.literal('project') })
])

export const audioPlacementSchema = z.object({
  id: idSchema,
  projectId: idSchema,
  target: audioPlacementTargetSchema,
  assetId: idSchema,
  trimStartSeconds: z.number().nonnegative(),
  trimEndSeconds: z.number().nullable(),
  loop: z.boolean(),
  volume: z.number().min(0).max(1),
  fadeInSeconds: z.number().nonnegative(),
  fadeOutSeconds: z.number().nonnegative(),
  orderKey: orderKeySchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema
})

export const audioPreferenceSchema = z.enum(['model-audio', 'replacement', 'mix', 'muted'])

export type AudioPlacementTarget = z.infer<typeof audioPlacementTargetSchema>
export type AudioPlacement = z.infer<typeof audioPlacementSchema>
export type AudioPreference = z.infer<typeof audioPreferenceSchema>
