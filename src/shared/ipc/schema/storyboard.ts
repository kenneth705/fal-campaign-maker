import { z } from 'zod'
import { projectCommandSchema, projectSnapshotSchema } from '../../domain/hierarchy'
import { generationJobSchema } from '../../domain/jobs'
import {
  MAX_STORY_CHARS,
  planningSessionSchema,
  storyboardCommandSchema,
  storyboardDraftSchema,
  storyboardEventSchema
} from '../../domain/storyboard'
import { cameraMoveIdSchema } from '../../domain/camera-moves'
import {
  cropRectSchema,
  sceneCardCommandSchema,
  sceneCardSchema,
  sceneSetupSchema
} from '../../domain/scene-card'

export const storyboardChannels = {
  upscaleSceneCrop: {
    input: z.object({
      projectId: z.string().uuid(),
      setupId: z.string().uuid(),
      sourceRevisionId: z.string().uuid(),
      scale: z.union([z.literal(2), z.literal(4)])
    }),
    output: z.object({ setup: sceneSetupSchema })
  },
  // Storyboard (LLM story breakdown → draft board → apply)
  getStoryboard: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ draft: storyboardDraftSchema.nullable() })
  },
  startStoryboardBreakdown: {
    // Returns immediately with the new draft id; the breakdown continues in
    // main and reports via storyboardEvent (breakdown-ready / breakdown-failed).
    // planningSessionId consumes that session and binds its transcript.
    input: z.object({
      projectId: z.string().uuid(),
      story: z.string().min(1).max(MAX_STORY_CHARS),
      modelId: z.string().min(1).max(200),
      planningSessionId: z.string().uuid().optional(),
      /** Image family targeted by this breakdown (toolbar pick) — persisted on
       *  the draft so revise injects the same image prompting guide. */
      imageFamilyId: z.string().uuid().optional(),
      /** Video family targeted by this breakdown — persisted on the draft so
       *  revise injects the same video prompting guide and apply writes
       *  act-level defaults for the chosen family. */
      videoFamilyId: z.string().uuid().optional(),
      targetFilmDurationSeconds: z.number().int().positive().optional()
    }),
    output: z.object({ draftId: z.string().uuid() })
  },
  // Pre-breakdown planning conversation. Turns are synchronous invokes (the
  // LLM reply is in the response); the transcript persists per turn.
  getStoryboardPlanning: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ session: planningSessionSchema.nullable() })
  },
  startStoryboardPlanning: {
    input: z.object({
      projectId: z.string().uuid(),
      story: z.string().min(1).max(MAX_STORY_CHARS),
      modelId: z.string().min(1).max(200),
      /** Family picks the conversation targets (persisted on the session so
       *  every turn injects the same prompting guides). */
      videoFamilyId: z.string().uuid().optional(),
      imageFamilyId: z.string().uuid().optional()
    }),
    output: z.object({ session: planningSessionSchema })
  },
  sendStoryboardPlanningMessage: {
    input: z.object({
      projectId: z.string().uuid(),
      sessionId: z.string().uuid(),
      message: z.string().min(1).max(10_000)
    }),
    output: z.object({ session: planningSessionSchema })
  },
  discardStoryboardPlanning: {
    input: z.object({ projectId: z.string().uuid(), sessionId: z.string().uuid() }),
    output: z.object({})
  },
  // Regenerate the breakdown applying the user's feedback; unchanged clips
  // keep their generated images. Archives the current draft (new draft id).
  /** Rewrite a rough clip prompt in the target video model's idiom, using that
   *  family's prompting guide. Text in, text out — mentions travel as @Name. */
  enhanceVideoPrompt: {
    input: z.object({
      projectId: z.string().uuid(),
      text: z.string().min(1),
      videoFamilyId: z.string().uuid().nullable().optional()
    }),
    output: z.object({ text: z.string() })
  },
  reviseStoryboard: {
    input: z.object({
      projectId: z.string().uuid(),
      draftId: z.string().uuid(),
      actId: z.string().uuid().optional(),
      // Same ceiling as the story itself: users paste full revision briefs,
      // and a 10k cap silently killed the revise before a draft even existed.
      feedback: z.string().min(1).max(MAX_STORY_CHARS)
    }),
    output: z.object({ draftId: z.string().uuid() })
  },
  expandStoryboardTowardTarget: {
    input: z.object({
      projectId: z.string().uuid(),
      actId: z.string().uuid().optional(),
      // Optional override so drafts created before the target column (or with a
      // stale target) can still be expanded: persisted onto the current draft
      // before the expansion runs. Capped at 4 hours.
      targetFilmDurationSeconds: z.number().int().positive().max(14400).optional()
    }),
    output: z.object({ draftId: z.string().uuid() })
  },
  storyboardCommand: {
    input: z.object({ projectId: z.string().uuid(), command: storyboardCommandSchema }),
    output: z.object({ draft: storyboardDraftSchema })
  },
  // Clears the NEW badge by stamping the confirmed pointer to the active media.
  // Not undoable (an acknowledgment, not a structural edit).
  confirmStoryboardClipMedia: {
    input: z.object({
      projectId: z.string().uuid(),
      clipId: z.string().uuid(),
      media: z.enum(['image', 'video'])
    }),
    output: z.object({ draft: storyboardDraftSchema })
  },
  insertStoryboardTransition: {
    input: z.object({
      projectId: z.string().uuid(),
      fromClipId: z.string().uuid(),
      toClipId: z.string().uuid(),
      familyId: z.string().uuid(),
      cameraMove: cameraMoveIdSchema
    }),
    output: z.object({
      draft: storyboardDraftSchema,
      clipId: z.string().uuid(),
      slotId: z.string().uuid(),
      durationSeconds: z.number()
    })
  },
  // Rewrites an EXISTING transition clip: new camera move and/or bridge model,
  // and always re-extracts both frames from the neighbors' CURRENT videos.
  updateStoryboardTransition: {
    input: z.object({
      projectId: z.string().uuid(),
      clipId: z.string().uuid(),
      familyId: z.string().uuid(),
      cameraMove: cameraMoveIdSchema
    }),
    output: z.object({
      draft: storyboardDraftSchema,
      durationSeconds: z.number()
    })
  },
  // Re-extracts a transition's first/last frames from the neighbors' CURRENT
  // videos when they changed (a neighbor got a new take). Machine-derived
  // frames only — a still the user replaced by hand is never touched.
  refreshStoryboardTransitionFrames: {
    input: z.object({
      projectId: z.string().uuid(),
      clipId: z.string().uuid()
    }),
    output: z.object({
      draft: storyboardDraftSchema,
      changed: z.boolean()
    })
  },
  listTransitionVideoFamilies: {
    input: z.object({}),
    output: z.object({
      families: z.array(
        z.object({
          familyId: z.string().uuid(),
          familyKey: z.string(),
          displayName: z.string(),
          endpointId: z.string(),
          minDurationSeconds: z.number()
        })
      )
    })
  },
  generateStoryboardImages: {
    input: z.object({
      projectId: z.string().uuid(),
      clipIds: z.array(z.string().uuid()).min(1).max(200),
      familyId: z.string().uuid().optional()
    }),
    output: z.object({ jobs: z.array(generationJobSchema) })
  },
  // "Almost right" round-trip: the clip's current image + an instruction go
  // through the family's image-edit endpoint; the result replaces the
  // storyboard image (the old one stays in Media).
  editStoryboardClipImage: {
    input: z.object({
      projectId: z.string().uuid(),
      clipId: z.string().uuid(),
      instruction: z.string().min(1).max(2000),
      familyId: z.string().uuid().optional()
    }),
    output: z.object({ job: generationJobSchema })
  },
  getSceneCard: {
    input: z.object({ projectId: z.string().uuid(), sceneId: z.string().uuid() }),
    output: z.object({ card: sceneCardSchema.nullable() })
  },
  planSceneCoverage: {
    input: z.object({
      projectId: z.string().uuid(),
      sceneId: z.string().uuid(),
      modelId: z.string().min(1).max(200).optional()
    }),
    output: z.object({ cardId: z.string().uuid() })
  },
  refreshSceneCoverage: {
    input: z.object({
      projectId: z.string().uuid(),
      sceneId: z.string().uuid(),
      feedback: z.string().max(20_000).optional()
    }),
    output: z.object({ cardId: z.string().uuid() })
  },
  sceneCardCommand: {
    input: z.object({ projectId: z.string().uuid(), command: sceneCardCommandSchema }),
    output: z.object({ card: sceneCardSchema })
  },
  generateSetupStill: {
    input: z.object({
      projectId: z.string().uuid(),
      setupId: z.string().uuid(),
      feedback: z.string().max(2_000).optional()
    }),
    output: z.object({ job: generationJobSchema })
  },
  cropSetupStill: {
    input: z.object({
      projectId: z.string().uuid(),
      setupId: z.string().uuid(),
      rect: cropRectSchema
    }),
    output: z.object({ setup: sceneSetupSchema })
  },
  approveSetupStill: {
    input: z.object({
      projectId: z.string().uuid(),
      setupId: z.string().uuid(),
      revisionId: z.string().uuid()
    }),
    output: z.object({ setup: sceneSetupSchema })
  },
  stampSceneCoverage: {
    input: z.object({
      projectId: z.string().uuid(),
      sceneId: z.string().uuid(),
      setupId: z.string().uuid().optional()
    }),
    output: z.object({ stamped: z.number().int().nonnegative() })
  },
  removeSceneCoverage: {
    input: z.object({
      projectId: z.string().uuid(),
      sceneId: z.string().uuid(),
      restorePrompts: z.boolean()
    }),
    output: z.object({ warnings: z.array(z.string()) })
  },
  applyStoryboard: {
    // Executes in main (hierarchy commands + draft stamps, one transaction);
    // forward/inverse let the renderer record the apply as ONE undo entry.
    input: z.object({
      projectId: z.string().uuid(),
      draftId: z.string().uuid(),
      /** Tri-state: undefined = the draft's stored video family, null = project
       *  default (no act defaults), uuid = override (persisted on the draft). */
      videoFamilyId: z.string().uuid().nullable().optional()
    }),
    output: z.object({
      snapshot: projectSnapshotSchema,
      forward: z.array(projectCommandSchema),
      inverse: z.array(projectCommandSchema),
      createdActIds: z.array(z.string().uuid())
    })
  },
  // Archives a draft. For a REVISION draft (revisedFromDraftId set), the
  // predecessor is restored in the same transaction — Decline on the Review
  // sheet is this channel.
  discardStoryboard: {
    input: z.object({ projectId: z.string().uuid(), draftId: z.string().uuid() }),
    output: z.object({})
  },
  /** Archived boards, newest first — "Start new storyboard" archives, never
   *  deletes, so everything listed here can come back. */
  listArchivedStoryboardDrafts: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({
      drafts: z.array(
        z.object({
          id: z.string().uuid(),
          sourceStoryExcerpt: z.string(),
          appliedAt: z.string().nullable(),
          updatedAt: z.string(),
          actCount: z.number().int().nonnegative(),
          clipCount: z.number().int().nonnegative()
        })
      )
    })
  },
  /** The undo for "Start new storyboard": an archived board returns to the
   *  status it held (applied boards come back live). Refused while another
   *  draft is active. */
  restoreStoryboardDraft: {
    input: z.object({ projectId: z.string().uuid(), draftId: z.string().uuid() }),
    output: z.object({ draft: storyboardDraftSchema })
  },
  /** What accepting a revision would keep/change/add/remove vs the board it
   *  revised — the Review sheet's diff summary. Fresh drafts return null. */
  storyboardRevisionPreview: {
    input: z.object({ projectId: z.string().uuid(), draftId: z.string().uuid() }),
    output: z.object({
      preview: z
        .object({
          kept: z.number().int().nonnegative(),
          changed: z.number().int().nonnegative(),
          added: z.array(z.string()),
          removed: z.array(z.string())
        })
        .nullable()
    })
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>

export const storyboardEvents = {
  // Light payload by design: the renderer refetches getStoryboard on receipt.
  storyboardEvent: {
    payload: storyboardEventSchema
  }
} as const satisfies Record<string, { payload: z.ZodType }>
