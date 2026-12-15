import { z } from 'zod'
import {
  approvalSchema,
  approvalSubjectSchema,
  campaignBriefSchema,
  campaignMessageSchema,
  campaignStageSchema,
  changeSetSchema,
  conceptEditPatchSchema,
  conceptSchema,
  deliverableViewSchema
} from '@shared/campaign/domain'
import { compositionSchema } from '@shared/campaign/composition'
import { compositionOpSchema } from '@shared/campaign/ops'
import { designOpSchema } from '@shared/campaign/design-ops'
import { targetScopeSchema } from '@shared/campaign/scope'
import { aeCompSchema, psdDocumentSchema } from '@shared/campaign/export-types'

const projectId = z.string().min(1)

/** Roles a user can give an imported asset; production understands each one. */
export const ASSIGNABLE_ASSET_ROLES = ['logo', 'product', 'background', 'footage', 'character', 'reference'] as const
export type AssignableAssetRole = (typeof ASSIGNABLE_ASSET_ROLES)[number]

export const campaignAssetSchema = z.object({
  assetId: z.string(),
  source: z.enum(['import', 'library', 'generated']),
  revisionId: z.string(),
  name: z.string(),
  role: z.string(),
  mediaKind: z.enum(['image', 'video', 'audio']),
  width: z.number().nullable(),
  height: z.number().nullable(),
  durationSec: z.number().nullable(),
  /** Protocol URL the renderer may load (authorized by main). */
  url: z.string(),
  /** Library origin (A10), when adopted from the brand library. */
  libraryRevisionId: z.string().nullable(),
  provenance: z.string()
})
export type CampaignAsset = z.infer<typeof campaignAssetSchema>

export const campaignJobSchema = z.object({
  id: z.string(),
  purpose: z.string(),
  displayName: z.string(),
  state: z.string(),
  endpointId: z.string(),
  error: z.string().nullable(),
  falRequestId: z.string().nullable(),
  createdAt: z.string(),
  completedAt: z.string().nullable()
})
export type CampaignJob = z.infer<typeof campaignJobSchema>

export const brandFontSchema = z.object({
  family: z.string(),
  url: z.string(),
  weight: z.string(),
  style: z.enum(['normal', 'italic']),
  postscriptName: z.string(),
  libraryRevisionId: z.string()
})

export const campaignStateSchema = z.object({
  projectId: z.string(),
  campaign: z.object({
    id: z.string(),
    name: z.string(),
    stage: campaignStageSchema,
    brand: z.string().nullable(),
    product: z.string().nullable(),
    brief: campaignBriefSchema,
    briefRevision: z.number().int(),
    placementCatalogVersion: z.string().nullable()
  }),
  messages: z.array(campaignMessageSchema),
  concepts: z.array(conceptSchema),
  deliverables: z.array(deliverableViewSchema),
  approvals: z.array(approvalSchema),
  changeSets: z.array(changeSetSchema),
  jobs: z.array(campaignJobSchema),
  assets: z.array(campaignAssetSchema),
  sources: z.array(z.object({ id: z.string(), originalName: z.string(), mime: z.string() })),
  fonts: z.array(brandFontSchema),
  /** Long-running agent work (LLM turns, generation fan-out). */
  busy: z.string().nullable(),
  issues: z.array(z.string())
})
export type CampaignState = z.infer<typeof campaignStateSchema>

export const campaignSummarySchema = z.object({
  projectId: z.string(),
  name: z.string(),
  brand: z.string().nullable(),
  stage: campaignStageSchema,
  updatedAt: z.string(),
  deliverableCount: z.number().int()
})

export const exportSnapshotItemSchema = z.object({
  deliverableId: z.string(),
  label: z.string(),
  documentId: z.string(),
  revision: z.number().int(),
  approval: z.enum(['approved', 'draft', 'stale']),
  fileStem: z.string(),
  /** Pinned placement upload limit (MB), when the platform states one. */
  maxFileSizeMB: z.number().nullable(),
  doc: compositionSchema
})
export type ExportSnapshotItem = z.infer<typeof exportSnapshotItemSchema>

export const campaignChannels = {
  campaignList: {
    input: z.object({}),
    output: z.object({ campaigns: z.array(campaignSummarySchema) })
  },
  campaignCreate: {
    input: z.object({ name: z.string().min(1).max(120), brand: z.string().min(1).max(120), product: z.string().max(120).optional(), briefText: z.string().max(40_000).optional() }),
    output: z.object({ projectId: z.string() })
  },
  campaignOpen: {
    input: z.object({ projectId }),
    output: campaignStateSchema
  },
  campaignState: {
    input: z.object({ projectId }),
    output: campaignStateSchema
  },
  campaignGetDocument: {
    input: z.object({ projectId, documentId: z.string(), revision: z.number().int().optional() }),
    output: z.object({ doc: compositionSchema, revision: z.number().int(), contentHash: z.string() })
  },
  /** One chat turn: interview answer, scoped edit request or question. */
  campaignSendMessage: {
    input: z.object({
      projectId,
      text: z.string().min(1).max(20_000),
      selection: z.array(z.string()).default([]),
      /** Screenshots / images the user attaches so the agent can see what they mean. */
      attachments: z
        .array(
          z.object({
            name: z.string().max(200),
            mime: z.enum(['image/png', 'image/jpeg', 'image/webp']),
            /** 'user' = their screenshot; 'app' = render of what they are looking at. */
            source: z.enum(['user', 'app']).default('user'),
            bytes: z.instanceof(Uint8Array).refine((b) => b.byteLength > 0 && b.byteLength <= 15 * 1024 * 1024, 'image must be ≤ 15 MB')
          })
        )
        .max(8)
        .default([])
    }),
    output: campaignStateSchema
  },
  campaignUpdateBrief: {
    input: z.object({ projectId, brief: campaignBriefSchema, expectedRevision: z.number().int() }),
    output: campaignStateSchema
  },
  /** Hand edit of a concept card's copy: writes a new immutable concept version. */
  campaignEditConcept: {
    input: z.object({ projectId, conceptId: z.string().min(1), patch: conceptEditPatchSchema }),
    output: campaignStateSchema
  },
  campaignProposeConcepts: {
    input: z.object({ projectId, count: z.number().int().min(1).max(6).default(3) }),
    output: campaignStateSchema
  },
  campaignSelectConcept: {
    input: z.object({ projectId, conceptId: z.string() }),
    output: campaignStateSchema
  },
  /** Generate master media (still + motion + sound) for the selected concept. */
  campaignProduceMasters: {
    input: z.object({ projectId, conceptId: z.string(), again: z.boolean().default(false) }),
    output: campaignStateSchema
  },
  campaignApprove: {
    input: z.object({ projectId, subject: approvalSubjectSchema, subjectId: z.string(), revision: z.number().int().min(0), note: z.string().max(2000).default('') }),
    output: campaignStateSchema
  },
  /** Set the deliverable matrix from accepted presets + custom sizes, then derive from approved masters. */
  campaignBuildDeliverables: {
    input: z.object({
      projectId,
      presetIds: z.array(z.string()),
      custom: z
        .array(z.object({ platform: z.string(), placement: z.string(), kind: z.enum(['static', 'video']), width: z.number().int().min(16).max(8192), height: z.number().int().min(16).max(8192) }))
        .default([]),
      versions: z.array(z.string()).default(['A'])
    }),
    output: campaignStateSchema
  },
  /** Re-derive stale deliverables from the current approved master (explicit, never automatic). */
  campaignRefreshStale: {
    input: z.object({ projectId, deliverableIds: z.array(z.string()) }),
    output: campaignStateSchema
  },
  /** Direct typed edit (inspector / scope chips) — same path as chat edits. */
  campaignApplyEdit: {
    input: z.object({ projectId, changeSetId: z.string().min(1), request: z.string(), scope: targetScopeSchema, ops: z.array(compositionOpSchema).min(1) }),
    output: campaignStateSchema
  },
  /** WYSIWYG editor commit on one design document (new immutable revision; undo = campaignUndo). */
  campaignApplyDesignOps: {
    input: z.object({
      projectId,
      changeSetId: z.string().min(1),
      documentId: z.string().min(1),
      expectedRevision: z.number().int().positive(),
      request: z.string().max(500),
      ops: z.array(designOpSchema).min(1).max(64)
    }),
    output: campaignStateSchema
  },
  campaignUndo: {
    input: z.object({ projectId, changeSetId: z.string().optional() }),
    output: campaignStateSchema
  },
  campaignImportAssets: {
    input: z.object({
      projectId,
      role: z.enum(['logo', 'product', 'background', 'footage', 'character', 'ornament', 'audio', 'reference', 'font', 'guide', 'brief']),
      scope: z.enum(['brand', 'product', 'campaign']),
      /** Skip the dialog: paths must already be inside an authorized root (workspace or a prior dialog pick). */
      paths: z.array(z.string().min(1)).max(50).optional()
    }),
    output: campaignStateSchema
  },
  campaignImportPaths: {
    input: z.object({ projectId, paths: z.array(z.string().min(1)).max(200).optional() }),
    output: campaignStateSchema
  },
  campaignRemoveAssets: {
    input: z.object({ projectId, items: z.array(z.object({ kind: z.enum(['asset', 'source']), id: z.string().min(1) })).min(1).max(1000) }),
    output: campaignStateSchema
  },
  /** Correct the campaign role of an imported asset (Brief pane role menu). */
  campaignSetAssetRole: {
    input: z.object({ projectId, assetId: z.string().min(1), role: z.enum(ASSIGNABLE_ASSET_ROLES) }),
    output: campaignStateSchema
  },
  campaignCancelJob: {
    input: z.object({ projectId, jobId: z.string() }),
    output: campaignStateSchema
  },
  campaignRetryJob: {
    input: z.object({ projectId, jobId: z.string() }),
    output: campaignStateSchema
  },
  // --- Export: renderer renders pixels from a frozen snapshot; main writes files.
  campaignExportBegin: {
    input: z.object({ projectId, deliverableIds: z.array(z.string()).min(1), prefer: z.enum(['approved', 'latest']).default('approved') }),
    output: z.object({ exportId: z.string(), bundleName: z.string(), items: z.array(exportSnapshotItemSchema) })
  },
  campaignExportWriteFile: {
    input: z.object({
      /** Owning project: keeps export IO inside project work tracking (no close mid-write). */
      projectId,
      exportId: z.string(),
      relPath: z.string().min(1).max(400),
      bytes: z.instanceof(Uint8Array).refine((b) => b.byteLength <= 512 * 1024 * 1024, 'file exceeds 512MiB')
    }),
    output: z.object({ sha256: z.string(), bytes: z.number() })
  },
  campaignExportWritePsd: {
    input: z.object({
      /** Owning project: keeps export IO inside project work tracking (no close mid-write). */
      projectId, exportId: z.string(), relPath: z.string().min(1).max(400), psd: psdDocumentSchema }),
    output: z.object({ sha256: z.string(), bytes: z.number(), warnings: z.array(z.string()) })
  },
  campaignExportFinish: {
    input: z.object({
      /** Owning project: keeps export IO inside project work tracking (no close mid-write). */
      projectId,
      exportId: z.string(),
      aeComps: z.array(aeCompSchema),
      /** Renderer-side notes per deliverable (missing fonts, rasterized parts). */
      notes: z.array(z.string()).default([]),
      /** User pressed Stop: main discards staging instead of promoting. */
      cancelled: z.boolean().default(false)
    }),
    output: z.object({ path: z.string(), manifestPath: z.string(), files: z.number().int(), warnings: z.array(z.string()) })
  },
  campaignExportAbort: {
    input: z.object({
      /** Owning project: keeps export IO inside project work tracking (no close mid-write). */
      projectId, exportId: z.string(), reason: z.string() }),
    output: z.object({})
  },
  /**
   * HyperFrames design documents render in main (hidden Chromium capture +
   * HyperFrames CLI for MP4), straight into the open export session. Progress
   * streams as `campaignExportProgress` events.
   */
  campaignExportDesignItem: {
    input: z.object({ projectId, exportId: z.string(), deliverableId: z.string().min(1) }),
    output: z.object({ notes: z.array(z.string()), renderMs: z.number().optional() })
  },
  /** Cached JPEG of a design document's settled static frame (thumbnails). */
  campaignDesignThumbnail: {
    input: z.object({
      projectId,
      documentId: z.string().min(1).max(160),
      revision: z.number().int().positive(),
      family: z.enum(['square', 'tall', 'landscape']).optional(),
      maxEdge: z.number().int().min(64).max(2048).default(640)
    }),
    output: z.object({ bytes: z.instanceof(Uint8Array), width: z.number().int(), height: z.number().int(), failedFonts: z.array(z.string()) })
  },
  campaignRevealExport: {
    input: z.object({ path: z.string() }),
    output: z.object({})
  },
  /** Advisory VLM legibility QC of one exact revision, from the renderer's own renders. */
  campaignQcSubmit: {
    input: z.object({
      projectId,
      documentId: z.string().min(1),
      revision: z.number().int().positive(),
      images: z
        .array(
          z.object({
            label: z.string().max(300).optional(),
            mime: z.literal('image/png'),
            bytes: z.instanceof(Uint8Array).refine((b) => b.byteLength > 0 && b.byteLength <= 15 * 1024 * 1024, 'image must be ≤ 15 MB')
          })
        )
        .min(1)
        .max(4)
    }),
    output: z.object({ status: z.enum(['recorded', 'stale', 'duplicate']), verdict: z.enum(['pass', 'fixed', 'needs-attention', 'error']).nullable() })
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>

export const campaignEvents = {
  campaignChanged: { payload: z.object({ projectId: z.string(), reason: z.string() }) },
  campaignExportProgress: {
    payload: z.object({ exportId: z.string(), deliverableId: z.string(), message: z.string(), fraction: z.number().min(0).max(1) })
  }
} as const satisfies Record<string, { payload: z.ZodType }>
