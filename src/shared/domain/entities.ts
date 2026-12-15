import { z } from 'zod'

export const referenceEntityTypeSchema = z.enum(['character', 'location', 'prop'])

export const referenceEntitySchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  type: referenceEntityTypeSchema,
  name: z.string(),
  description: z.string(),
  /** Explicit display color (#rrggbb); null = deterministic palette fallback. */
  color: z.string().nullable(),
  defaultViewId: z.string().uuid().nullable(),
  createdAt: z.string(),
  updatedAt: z.string()
})

export const entityViewMetadataSchema = z.object({
  angle: z.string().optional(),
  pose: z.string().optional(),
  expression: z.string().optional(),
  costume: z.string().optional(),
  notes: z.string().optional()
})

export const entityViewSchema = z.object({
  id: z.string().uuid(),
  entityId: z.string().uuid(),
  label: z.string(),
  metadata: entityViewMetadataSchema,
  activeRevisionId: z.string().uuid().nullable(),
  orderKey: z.string(),
  createdAt: z.string(),
  updatedAt: z.string()
})

export const entityWithViewsSchema = z.object({
  entity: referenceEntitySchema,
  views: z.array(entityViewSchema)
})

export type ReferenceEntityType = z.infer<typeof referenceEntityTypeSchema>
export type ReferenceEntity = z.infer<typeof referenceEntitySchema>
export type EntityViewMetadata = z.infer<typeof entityViewMetadataSchema>
export type EntityView = z.infer<typeof entityViewSchema>
export type EntityWithViews = z.infer<typeof entityWithViewsSchema>
