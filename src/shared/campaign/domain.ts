/**
 * Campaign workflow domain (spec §3, §6): brief, interview transcript,
 * concepts, approvals, change sets and jobs. Pure Zod schemas shared by main,
 * renderer and IPC.
 */
import { z } from 'zod'
import { compositionOpSchema } from './ops'
import { targetScopeSchema } from './scope'
import { mediaKindSchema } from './deliverables'

const ts = z.string() // ISO timestamp

export const campaignStageSchema = z.enum(['brief', 'concepts', 'masters', 'deliverables', 'export'])
export type CampaignStage = z.infer<typeof campaignStageSchema>

export const channelChoiceSchema = z.object({
  platform: z.string(),
  placement: z.string().nullable().default(null),
  /** Preset ids the user accepted for this channel. */
  presetIds: z.array(z.string()).default([]),
  paid: z.boolean().nullable().default(null)
})

export const claimSchema = z.object({
  claim: z.string(),
  /** Source / evidence. Null = qualitative only; never invent figures. */
  evidence: z.string().nullable().default(null)
})

/** Everything the interview discovers. Every field may still be unknown. */
export const campaignBriefSchema = z.object({
  brand: z.string().default(''),
  product: z.string().default(''),
  purpose: z.string().default(''),
  audience: z.string().default(''),
  message: z.string().default(''),
  tone: z.string().default(''),
  cta: z.string().default(''),
  destination: z.string().default(''),
  requiredCopy: z.array(z.string()).default([]),
  constraints: z.array(z.string()).default([]),
  claims: z.array(claimSchema).default([]),
  channels: z.array(channelChoiceSchema).default([]),
  wantsStatic: z.boolean().nullable().default(null),
  wantsVideo: z.boolean().nullable().default(null),
  videoDurationsSec: z.array(z.number().positive()).default([]),
  sound: z
    .object({
      voiceover: z.boolean().nullable().default(null),
      music: z.boolean().nullable().default(null),
      sfx: z.boolean().nullable().default(null),
      captions: z.boolean().nullable().default(null)
    })
    .default({ voiceover: null, music: null, sfx: null, captions: null }),
  /**
   * Creative versions (A/B hooks). `count` null = not yet asked. A "one
   * version" answer is count 1 and produces no unsolicited variants (A03).
   */
  variants: z
    .object({
      count: z.number().int().min(1).max(6).nullable().default(null),
      scope: z.string().default(''),
      notes: z.string().default('')
    })
    .default({ count: null, scope: '', notes: '' }),
  suppliedAssets: z.array(z.string()).default([]),
  missingAssets: z.array(z.string()).default([]),
  mayGenerate: z.array(z.string()).default([]),
  artDirection: z.string().default(''),
  assumptions: z.array(z.string()).default([]),
  /** Interview decides it has enough to propose concepts. */
  readyForConcepts: z.boolean().default(false)
})
export type CampaignBrief = z.infer<typeof campaignBriefSchema>

export const emptyBrief = (): CampaignBrief => campaignBriefSchema.parse({})

export const campaignMessageSchema = z.object({
  id: z.string(),
  role: z.enum(['user', 'assistant', 'system']),
  text: z.string(),
  at: ts,
  /** Structured context shown in the chat: scope chips, change set, question. */
  meta: z
    .object({
      changeSetId: z.string().optional(),
      scopeLabel: z.string().optional(),
      targetIds: z.array(z.string()).optional(),
      ambiguousCandidates: z.array(z.string()).optional(),
      jobIds: z.array(z.string()).optional(),
      /** Images attached to this message (content-addressed files in the project). */
      attachments: z.array(z.object({ file: z.string(), name: z.string(), source: z.enum(['user', 'app']).default('user') })).optional(),
      kind: z.enum(['interview', 'edit', 'status', 'error', 'question', 'concept-revision']).optional(),
      conceptId: z.string().optional(),
      version: z.number().int().positive().optional(),
      /** Model that wrote this assistant message (provenance). */
      model: z.string().optional()
    })
    .default({})
})
export type CampaignMessage = z.infer<typeof campaignMessageSchema>

export const mediaPlanItemSchema = z.object({
  role: z.enum(['background', 'hero', 'footage', 'vo', 'music', 'sfx', 'product', 'other']),
  description: z.string(),
  /** Prompt the generator will use (reviewable, editable). */
  prompt: z.string().default(''),
  /** Endpoint id, when the concept suggests one. */
  endpoint: z.string().nullable().default(null),
  /** 'supplied' = build this from the user's own assets (named in `assets`), never a generated substitute. */
  source: z.enum(['generate', 'supplied']).catch('generate').default('generate'),
  /** Campaign asset names (or #tokens) this item uses. */
  assets: z.array(z.string()).default([])
})

export const overlayPositionSchema = z.enum(['bottom-left', 'bottom-right', 'top-left', 'top-right', 'center'])
export type OverlayPosition = z.infer<typeof overlayPositionSchema>
export const overlayMotionSchema = z.enum(['idle', 'pop', 'none'])
export type OverlayMotion = z.infer<typeof overlayMotionSchema>

/** A supplied character/mascot image placed over the frame (corner slot, optional motion). */
export const conceptOverlaySchema = z.object({
  asset: z.string().min(1),
  position: overlayPositionSchema.catch('bottom-left').default('bottom-left'),
  motion: overlayMotionSchema.catch('pop').default('pop')
})
export type ConceptOverlay = z.infer<typeof conceptOverlaySchema>

export const conceptSchema = z.object({
  id: z.string(),
  lineageId: z.string().optional(),
  version: z.number().int().positive().optional(),
  revisionOf: z.string().optional(),
  revisionNote: z.string().max(200).optional(),
  /** Who made this version: the chat model, a hand edit on the card, or an undo. Absent on older rows. */
  revisionSource: z.enum(['chat', 'hand', 'undo']).optional(),
  changedFields: z.array(z.string()).optional(),
  title: z.string(),
  hook: z.string(),
  message: z.string(),
  compositionIdea: z.string(),
  headline: z.string(),
  subhead: z.string().default(''),
  cta: z.string().default(''),
  voScript: z.string().default(''),
  voDirection: z.string().default(''),
  musicDirection: z.string().default(''),
  sfxDirection: z.string().default(''),
  mediaPlan: z.array(mediaPlanItemSchema).default([]),
  /**
   * Showcase montage (video): distinct subjects generated as longer H3 shots
   * and cut into a rapid-fire sequence — H3 can't make sub-second clips.
   */
  montage: z.array(z.object({ subject: z.string(), prompt: z.string() })).default([]),
  /** 2–4 short kinetic beat words/phrases slammed over the montage. */
  beats: z.array(z.string()).default([]),
  /** Supplied character/mascot overlays (absent on older concepts = none). */
  overlays: z.array(conceptOverlaySchema).default([]),
  palette: z
    .object({
      background: z.string(),
      text: z.string(),
      accent: z.string(),
      ctaText: z.string(),
      dust: z.string(),
      dustSecondary: z.string().nullable()
    })
    .optional(),
  whyItFits: z.string().default(''),
  status: z.enum(['proposed', 'selected', 'rejected']).default('proposed'),
  createdAt: ts
})
export type Concept = z.infer<typeof conceptSchema>

/** Text fields a person may edit by hand on a concept card (campaignEditConcept). */
export const conceptEditPatchSchema = z
  .object({
    title: z.string().trim().min(1, 'The title cannot be empty').max(300),
    hook: z.string().max(2000),
    headline: z.string().trim().min(1, 'The headline cannot be empty').max(500),
    subhead: z.string().max(1000),
    cta: z.string().max(200),
    message: z.string().max(4000),
    compositionIdea: z.string().max(8000),
    voScript: z.string().max(8000),
    voDirection: z.string().max(4000),
    musicDirection: z.string().max(4000),
    sfxDirection: z.string().max(4000),
    beats: z.array(z.string().trim().min(1).max(200)).max(12)
  })
  .partial()
  .strict()
export type ConceptEditPatch = z.infer<typeof conceptEditPatchSchema>

export const approvalSubjectSchema = z.enum(['concept', 'master-still', 'master-motion', 'deliverable'])

export const approvalSchema = z.object({
  id: z.string(),
  subject: approvalSubjectSchema,
  subjectId: z.string(),
  /** Exact immutable revision approved (documents) or 0 for concepts. */
  revision: z.number().int().min(0),
  contentHash: z.string(),
  note: z.string().default(''),
  /** 'human' only — machine QC never writes approvals. */
  by: z.literal('human'),
  at: ts
})
export type Approval = z.infer<typeof approvalSchema>

export const changeSetStatusSchema = z.enum(['applied', 'undone', 'failed'])

/**
 * Who made a change set (design-edit dataset): 'editor' = WYSIWYG / inspector
 * hand edit, 'chat' = a chat request (verbatim text in `userText`), 'agent' =
 * design call / redesign / QC fix / regeneration, 'undo' = a human undo or
 * redo. Rows written before this field existed have no origin ('unknown').
 */
export const changeSetOriginSchema = z.enum(['editor', 'chat', 'agent', 'undo'])
export type ChangeSetOrigin = z.infer<typeof changeSetOriginSchema>

export const changeSetSchema = z.object({
  id: z.string(),
  campaignId: z.string(),
  request: z.string(),
  scope: targetScopeSchema,
  scopeLabel: z.string(),
  targetIds: z.array(z.string()),
  ops: z.array(compositionOpSchema),
  /** documentId → revision before / after. */
  before: z.record(z.string(), z.number().int()),
  after: z.record(z.string(), z.number().int()),
  summary: z.array(z.string()),
  skipped: z.array(z.string()),
  status: changeSetStatusSchema,
  /** Change set this one undid (undo is itself a change set). */
  undoOf: z.string().nullable(),
  at: ts,
  origin: changeSetOriginSchema.optional(),
  /** Verbatim user message for chat-origin change sets. */
  userText: z.string().max(20000).optional(),
  /** Editor action label (e.g. "Moved Logo") / inspector control for editor-origin change sets. */
  editorAction: z.string().max(500).optional()
})
export type ChangeSet = z.infer<typeof changeSetSchema>

export const deliverableStatusSchema = z.enum(['draft', 'approved', 'stale', 'failed'])

// ---------------------------------------------------------------------------
// Advisory machine QC (VLM legibility / composition). Never an approval.

export const qcVerdictSchema = z.enum(['pass', 'fixed', 'needs-attention', 'error'])
export type QcVerdict = z.infer<typeof qcVerdictSchema>

export const qcProblemSchema = z.enum(['low-contrast', 'illegible-size', 'collision', 'off-safe-area', 'cluttered', 'empty-composition', 'other'])
export type QcProblem = z.infer<typeof qcProblemSchema>

export const qcIssueSchema = z.object({
  layer: z.string().default(''),
  problem: qcProblemSchema.catch('other'),
  detail: z.string().default(''),
  /** Minor notes never fail a render, whatever their problem kind. */
  severity: z.enum(['blocking', 'minor']).catch('blocking').default('blocking')
})
export type QcIssue = z.infer<typeof qcIssueSchema>

/** Problems that fail a render regardless of score. */
export const QC_BLOCKING: ReadonlySet<QcProblem> = new Set(['low-contrast', 'illegible-size', 'collision'])
export const QC_PASS_SCORE = 7
/** Auto-fix rounds per document lineage before a human is asked to look. */
export const QC_MAX_FIX_ROUNDS = 2

export const qcCheckSchema = z.object({
  id: z.string(),
  campaignId: z.string(),
  documentId: z.string(),
  revision: z.number().int().positive(),
  round: z.number().int().min(0),
  verdict: qcVerdictSchema,
  score: z.number().nullable(),
  issues: z.array(qcIssueSchema),
  fixChangeSetId: z.string().nullable(),
  model: z.string(),
  images: z.array(z.string()),
  createdAt: ts
})
export type QcCheck = z.infer<typeof qcCheckSchema>

/** Latest QC for a deliverable's head revision, as the board shows it. */
export const qcSummarySchema = z.object({
  verdict: qcVerdictSchema,
  score: z.number().nullable(),
  issues: z.array(qcIssueSchema),
  /** Revision the verdict is about (a 'fixed' row judged the revision before the fix). */
  revision: z.number().int(),
  /** Number of issues an auto-fix addressed in this lineage. */
  fixedCount: z.number().int().min(0).default(0),
  /** True while the head revision still awaits its check. */
  pending: z.boolean().default(false)
})
export type QcSummary = z.infer<typeof qcSummarySchema>

/** Deliverable card as the board shows it. */
export const deliverableViewSchema = z.object({
  id: z.string(),
  label: z.string(),
  platform: z.string(),
  placement: z.string(),
  kind: mediaKindSchema,
  width: z.number().int(),
  height: z.number().int(),
  ratioClass: z.string(),
  duration: z.number(),
  creativeVersion: z.string(),
  isMaster: z.boolean(),
  documentId: z.string(),
  headRevision: z.number().int(),
  approvedRevision: z.number().int().nullable(),
  status: deliverableStatusSchema,
  staleReason: z.string().nullable(),
  rulesStatus: z.enum(['verified', 'partial', 'custom']),
  sourceUrl: z.string(),
  /** Advisory machine QC for the head revision (absent = never checked). */
  qc: qcSummarySchema.nullable().default(null)
})
export type DeliverableView = z.infer<typeof deliverableViewSchema>
