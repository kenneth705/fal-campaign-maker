import { z } from 'zod'

export const visualIdentityRoiSchema = z
  .object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().positive().max(1),
    height: z.number().positive().max(1)
  })
  .refine(
    (roi) => roi.x + roi.width <= 1.000001 && roi.y + roi.height <= 1.000001,
    'The subject region must stay inside the image'
  )

export const visualIdentityImageSchema = z
  .object({
    revisionId: z.string().uuid(),
    roi: visualIdentityRoiSchema.nullable(),
    subjectCount: z.number().int().positive()
  })
  .refine(
    (image) => image.subjectCount === 1 || image.roi !== null,
    'Select one subject region when an image contains multiple subjects or panels'
  )

export const visualIdentityInputSchema = z.object({
  candidate: visualIdentityImageSchema,
  reference: visualIdentityImageSchema,
  rendering: z.enum(['photoreal', 'stylized'])
})

export const visualIdentityModelInfoSchema = z.object({
  model: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  dimensions: z.literal(384)
})
export const visualIdentityEvidenceSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  input: visualIdentityInputSchema,
  model: z.string(),
  modelSha256: z.string().regex(/^[a-f0-9]{64}$/),
  cosineSimilarity: z.number().min(-1).max(1),
  advisory: z.literal(true),
  weakSignal: z.boolean(),
  notes: z.array(z.string()),
  createdAt: z.string()
})
export type VisualIdentityRoi = z.infer<typeof visualIdentityRoiSchema>
export type VisualIdentityInput = z.infer<typeof visualIdentityInputSchema>
export type VisualIdentityEvidence = z.infer<typeof visualIdentityEvidenceSchema>
