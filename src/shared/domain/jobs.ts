import { z } from 'zod'

export const generationJobStateSchema = z.enum([
  'draft',
  'uploading-inputs',
  'submitting',
  'queued',
  'running',
  'downloading-result',
  'ingesting-result',
  'succeeded',
  'failed',
  'cancelling',
  'cancelled'
])

export const generationOwnerTypeSchema = z.enum([
  'clip',
  'entity-view',
  'voice',
  'dialogue',
  'free',
  'storyboard-clip',
  'scene-setup',
  // Campaign Maker media (backgrounds, footage, VO, music, SFX).
  'campaign'
])
export const generationMediaKindSchema = z.enum(['video', 'image', 'audio'])

export const generationJobSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  ownerType: generationOwnerTypeSchema,
  ownerId: z.string().nullable(),
  batchId: z.string().nullable(),
  state: generationJobStateSchema,
  mediaKind: generationMediaKindSchema,
  /** The submit-time label; the only human name a job row can show. */
  displayName: z.string(),
  familyId: z.string(),
  endpointId: z.string(),
  capability: z.string(),
  falRequestId: z.string().nullable(),
  attempts: z.number().int().nonnegative(),
  progressMessage: z.string().nullable(),
  errorMessage: z.string().nullable(),
  orderKey: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  resultAssetId: z.string().nullable()
})

/** Slimmed control info the composer needs to render setting chips. */
export const controlSummarySchema = z.object({
  control: z.string(),
  path: z.string(),
  schemaType: z.enum(['string', 'number', 'integer', 'boolean', 'array', 'object']),
  required: z.boolean(),
  enumValues: z.array(z.union([z.string(), z.number()])).optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  maxItems: z.number().optional()
})
export type ControlSummary = z.infer<typeof controlSummarySchema>

export const generationEventSchema = z.object({
  projectId: z.string(),
  job: generationJobSchema
})

export const generationProvenanceRequestSchema = z.object({
  promptLayers: z.array(
    z.object({ ownerType: z.string(), ownerId: z.string(), renderedText: z.string() })
  ),
  effectivePrompt: z.string(),
  referenceRevisionIds: z.array(z.string()),
  normalizedSettings: z.record(z.string(), z.unknown()),
  seed: z.number().optional()
})

export const submitGenerationRequestSchema = z.object({
  projectId: z.string(),
  ownerType: generationOwnerTypeSchema,
  ownerId: z.string().nullable(),
  mediaKind: generationMediaKindSchema,
  familyId: z.string(),
  endpointId: z.string(),
  capability: z.string(),
  providerInput: z.record(z.string(), z.unknown()),
  // Uploads reference project media by revision id; the queue resolves local
  // paths in the main process (the sandboxed renderer never sees paths).
  uploads: z.array(z.object({ payloadPath: z.string(), revisionId: z.string().uuid() })),
  provenance: generationProvenanceRequestSchema,
  displayName: z.string(),
  attachToSlot: z.boolean()
})

export type GenerationJobState = z.infer<typeof generationJobStateSchema>
export type GenerationJob = z.infer<typeof generationJobSchema>
export type GenerationEvent = z.infer<typeof generationEventSchema>
export type SubmitGenerationRequest = z.infer<typeof submitGenerationRequestSchema>
