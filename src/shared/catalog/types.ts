import { z } from 'zod'
import { customLoraConfigSchema } from './custom-lora'
import { capabilitySchema } from './seed-list'

export const modelFamilySchema = z.object({
  id: z.string().uuid(),
  key: z.string(),
  displayName: z.string(),
  mediaType: z.enum(['video', 'image', 'audio']),
  enabled: z.boolean(),
  favorite: z.boolean(),
  defaultConcurrency: z.number().int().min(1).max(8).nullable(),
  /** EFFECTIVE prompting guide: user override ?? shipped default ?? null. */
  promptGuide: z.string().nullable(),
  /** True when a user override exists (even an empty one). */
  promptGuideCustom: z.boolean(),
  /** Non-null = user-added LoRA style family (bring-your-own-LoRA). */
  loraConfig: customLoraConfigSchema.nullable()
})

export const modelEndpointSchema = z.object({
  endpointId: z.string(),
  familyId: z.string().uuid(),
  capability: capabilitySchema,
  status: z.enum(['active', 'deprecated', 'unavailable', 'invalid-mapping']),
  schemaFingerprint: z.string(),
  fetchedAt: z.string(),
  hasSchema: z.boolean(),
  hasMapping: z.boolean(),
  unmappedRequired: z.array(z.string())
})

export const familyWithEndpointsSchema = modelFamilySchema.extend({
  endpoints: z.array(modelEndpointSchema)
})

export const schemaDiffSchema = z.object({
  fingerprintChanged: z.boolean(),
  statusBefore: modelEndpointSchema.shape.status,
  statusAfter: modelEndpointSchema.shape.status,
  addedInputKeys: z.array(z.string()),
  removedInputKeys: z.array(z.string())
})

export type ModelFamily = z.infer<typeof modelFamilySchema>
export type ModelEndpoint = z.infer<typeof modelEndpointSchema>
export type FamilyWithEndpoints = z.infer<typeof familyWithEndpointsSchema>
export type SchemaDiff = z.infer<typeof schemaDiffSchema>
