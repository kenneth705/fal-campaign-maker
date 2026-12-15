import { z } from 'zod'

export const mediaKindSchema = z.enum(['video', 'image', 'audio'])
export const assetOriginSchema = z.enum(['imported', 'generated', 'recorded', 'rendered'])

export const assetSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  kind: mediaKindSchema,
  displayName: z.string(),
  origin: assetOriginSchema,
  activeRevisionId: z.string().uuid(),
  createdAt: z.string(),
  updatedAt: z.string()
})

export const assetRevisionSchema = z.object({
  id: z.string().uuid(),
  assetId: z.string().uuid(),
  version: z.number().int().positive(),
  relativePath: z.string(),
  mimeType: z.string(),
  checksum: z.string(),
  byteSize: z.number().int().nonnegative(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  durationSeconds: z.number().nonnegative().optional(),
  fps: z.number().positive().optional(),
  hasAudio: z.boolean().optional(),
  thumbnailRelativePath: z.string().optional(),
  /** GenerationProvenance JSON for generated revisions (spec §5.3). */
  provenance: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.string()
})

export const assetUsageSchema = z.object({
  kind: z.string(),
  id: z.string(),
  label: z.string()
})

export const assetWithRevisionsSchema = z.object({
  asset: assetSchema,
  revisions: z.array(assetRevisionSchema),
  activeRevision: assetRevisionSchema
})

export type MediaKind = z.infer<typeof mediaKindSchema>
export type AssetOrigin = z.infer<typeof assetOriginSchema>
export type Asset = z.infer<typeof assetSchema>
export type AssetRevision = z.infer<typeof assetRevisionSchema>
export type AssetUsage = z.infer<typeof assetUsageSchema>
export type AssetWithRevisions = z.infer<typeof assetWithRevisionsSchema>
