import { z } from 'zod'
import { floorplanSchema } from './floorplan'

const idSchema = z.string().uuid()
const timestampSchema = z.iso.datetime()

export const cropRectSchema = z
  .object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().min(0.05).max(1),
    height: z.number().min(0.05).max(1)
  })
  .superRefine((rect, ctx) => {
    if (rect.x + rect.width > 1) ctx.addIssue({ code: 'custom', message: 'x + width must be <= 1' })
    if (rect.y + rect.height > 1)
      ctx.addIssue({ code: 'custom', message: 'y + height must be <= 1' })
  })

export const sceneSetupAttemptSchema = z.object({
  id: idSchema,
  setupId: idSchema,
  assetRevisionId: idSchema,
  generationJobId: idSchema.nullable(),
  note: z.string().nullable(),
  createdAt: timestampSchema
})

export const sceneSetupSchema = z.object({
  id: idSchema,
  cardId: idSchema,
  code: z.string().regex(/^S\d{1,2}$/),
  name: z.string(),
  kind: z.enum(['master', 'crop', 'generated']),
  framing: z.string(),
  eyeline: z.string(),
  cropRect: cropRectSchema.nullable(),
  stillPrompt: z.string(),
  stillStatus: z.enum(['none', 'queued', 'generating', 'ready', 'approved', 'failed']),
  stillJobId: idSchema.nullable(),
  stillAssetRevisionId: idSchema.nullable(),
  approvedRevisionId: idSchema.nullable(),
  stale: z.boolean(),
  error: z.string().nullable(),
  orderKey: z.string(),
  attempts: z.array(sceneSetupAttemptSchema).optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema
})

export const sceneLedgerRowSchema = z.object({
  id: idSchema,
  cardId: idSchema,
  clipId: idSchema,
  setupId: idSchema.nullable(),
  blocking: z.record(z.string(), z.string()),
  stateAxis: z.string(),
  deltaPrompt: z.string(),
  originalVideoPrompt: z.string().nullable(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema
})

export const sceneCardSchema = z.object({
  id: idSchema,
  sceneId: idSchema,
  status: z.enum(['generating', 'draft', 'approved', 'failed']),
  floorPlan: z.string(),
  floorPlanLayout: floorplanSchema.nullable().optional(),
  lineOfAction: z.string(),
  fixedNotes: z.string(),
  stateAxisLabel: z.string(),
  modelId: z.string(),
  llmRawOutput: z.string().nullable(),
  error: z.string().nullable(),
  setups: z.array(sceneSetupSchema),
  ledger: z.array(sceneLedgerRowSchema),
  createdAt: timestampSchema,
  updatedAt: timestampSchema
})

export const llmSceneSetupSchema = z.object({
  code: z.string().regex(/^S\d{1,2}$/),
  name: z.string().min(1),
  kind: z.enum(['master', 'crop', 'generated']),
  framing: z.string(),
  eyeline: z.string(),
  cropRect: cropRectSchema.optional(),
  stillPrompt: z.string().min(1)
})

export const llmLedgerRowSchema = z.object({
  clipIndex: z.number().int().positive(),
  setupCode: z.string().regex(/^S\d{1,2}$/),
  blocking: z.record(z.string(), z.string()),
  stateAxis: z.string(),
  deltaPrompt: z.string()
})

export const llmSceneCardSchema = z.object({
  setups: z.array(llmSceneSetupSchema).min(2).max(8),
  ledger: z.array(llmLedgerRowSchema),
  floorPlan: z.string(),
  lineOfAction: z.string(),
  fixedNotes: z.string(),
  stateAxisLabel: z.string()
})

export const sceneCardCommandSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('card.update'),
    sceneId: idSchema,
    patch: z.object({
      floorPlan: z.string().optional(),
      floorPlanLayout: floorplanSchema.nullable().optional(),
      lineOfAction: z.string().optional(),
      fixedNotes: z.string().optional(),
      stateAxisLabel: z.string().optional(),
      status: z.enum(['draft', 'approved']).optional()
    })
  }),
  z.object({
    type: z.literal('setup.update'),
    setupId: idSchema,
    patch: z.object({
      name: z.string().optional(),
      framing: z.string().optional(),
      eyeline: z.string().optional(),
      cropRect: cropRectSchema.nullable().optional(),
      stillPrompt: z.string().optional(),
      orderKey: z.string().optional()
    })
  }),
  z.object({
    type: z.literal('setup.add'),
    sceneId: idSchema,
    setup: z.object({
      code: z.string().regex(/^S\d{1,2}$/),
      name: z.string().min(1),
      kind: z.enum(['master', 'crop', 'generated']),
      framing: z.string(),
      eyeline: z.string(),
      cropRect: cropRectSchema.nullable().optional(),
      stillPrompt: z.string(),
      orderKey: z.string().optional()
    })
  }),
  z.object({ type: z.literal('setup.remove'), setupId: idSchema }),
  z.object({
    type: z.literal('ledger.update'),
    ledgerRowId: idSchema,
    patch: z.object({
      blocking: z.record(z.string(), z.string()).optional(),
      stateAxis: z.string().optional(),
      deltaPrompt: z.string().optional(),
      setupId: idSchema.nullable().optional()
    })
  })
])

export type CropRect = z.infer<typeof cropRectSchema>
export type SceneSetupAttempt = z.infer<typeof sceneSetupAttemptSchema>
export type SceneSetup = z.infer<typeof sceneSetupSchema>
export type SceneLedgerRow = z.infer<typeof sceneLedgerRowSchema>
export type SceneCard = z.infer<typeof sceneCardSchema>
export type LlmSceneCard = z.infer<typeof llmSceneCardSchema>
export type SceneCardCommand = z.infer<typeof sceneCardCommandSchema>
