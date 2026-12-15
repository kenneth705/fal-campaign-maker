import type { Database } from '../../db/driver'
import type { ReferenceEntityType } from '@shared/domain/entities'
import type { FalQueueAdapter } from '../../generation/adapter'
import type { GenerationQueue } from '../../generation/queue'
import type { SettingsRepository } from '../../repositories/settings'
import type { MentionDocument } from '@shared/domain/mention-document'
import { mentionDocumentSchema } from '@shared/domain/mention-document'
import type {
  PlanningSession,
  StoryboardAct,
  StoryboardClip,
  StoryboardDraft,
  StoryboardEntityTag,
  StoryboardEvent,
  StoryboardScene
} from '@shared/domain/storyboard'
import { storyboardEntityTagSchema } from '@shared/domain/storyboard'
import type { EntityLookup } from '@shared/prompting/resolve'
import { AppError } from '@shared/ipc/envelope'
import type { CatalogService } from '../catalog'
import type { EntityService } from '../entities'
import type { Logger } from '../logger'
import type { ImageJudgeService } from '../image-judge'
import type { ImageJudgement } from '@shared/domain/image-judgement'
import type { MediaService } from '../media'
import type { ProjectSessionService } from '../project-session'
import type { ProductionOperationsService } from '../production-operations'
import type { ProjectWorkService } from '../project-work'

export interface DraftRow {
  id: string
  project_id: string
  status: StoryboardDraft['status']
  source_story: string
  model_id: string
  llm_raw_output: string | null
  error: string | null
  usage_input_tokens: number | null
  usage_output_tokens: number | null
  created_at: string
  updated_at: string
  applied_at: string | null
  planning_session_id: string | null
  revision_feedback: string | null
  /** Total film runtime requested for this draft, if one was set. */
  target_film_duration_seconds: number | null
  /** Image family targeted by this breakdown — revise reuses it so the image
   *  prompting guide stays identical across revisions. */
  image_family_id: string | null
  /** Video family targeted by this breakdown (same revise-reuse rationale);
   *  Apply also writes it as act-level defaults. */
  video_family_id: string | null
  /** The draft this one revised (0018) — the reconciling accept's link to the
   *  predecessor's applied acts/slots; Decline restores that draft. */
  revised_from_draft_id: string | null
}

/** Clip fields mirrored onto the applied slot (captured before/after edit). */
export interface ClipSyncState {
  slotId: string | null
  title: string
  videoPromptDocument: MentionDocument
  entityTags: StoryboardEntityTag[]
  durationSeconds: number | null
  imageRole: StoryboardClip['imageRole']
  imageAssetRevisionId: string | null
}

export interface PlanningRow {
  id: string
  project_id: string
  status: PlanningSession['status']
  story: string
  model_id: string
  transcript: string
  /** Family picks at session start — every stateless planning turn resolves
   *  the same prompting guides from these (null = project default). */
  video_family_id: string | null
  image_family_id: string | null
  created_at: string
  updated_at: string
}

export interface ActRow {
  id: string
  draft_id: string
  title: string
  summary: string
  order_key: string
  applied_act_id: string | null
}

export interface SceneRow {
  id: string
  act_id: string
  title: string
  description: string
  order_key: string
  applied_scene_id: string | null
}

export interface ClipRow {
  id: string
  scene_id: string
  order_key: string
  title: string
  video_prompt: string
  image_prompt: string
  video_prompt_document: string | null
  image_prompt_document: string | null
  image_role: StoryboardClip['imageRole']
  dialogue: string | null
  monologue: string | null
  duration_seconds: number | null
  entity_tags: string
  edited: number
  image_status: StoryboardClip['imageStatus']
  image_job_id: string | null
  image_asset_revision_id: string | null
  confirmed_image_revision_id: string | null
  image_error: string | null
  applied_slot_id: string | null
  created_at: string
  updated_at: string
}

export interface EntityRosterItem {
  id: string
  name: string
  type: ReferenceEntityType
  description: string
  defaultRevisionId: string | null
}

export interface StoryboardServiceOptions {
  work?: ProjectWorkService
  operations?: ProductionOperationsService
  session: ProjectSessionService
  entities: EntityService
  catalog: CatalogService
  media: MediaService
  generation: GenerationQueue
  imageJudge: ImageJudgeService
  onSetupStillJudged?: (info: {
    projectId: string
    setupId: string
    revisionId: string
    judgement: ImageJudgement
    brief: string
    referenceRevisionIds: string[]
    jobId: string
    provenance: Record<string, unknown>
  }) => void
  adapter: FalQueueAdapter
  /** Global settings (screenwriting guidance lives there). */
  settings: SettingsRepository
  logger: Logger
  emit: (event: StoryboardEvent) => void
}
export const textDocument = (text: string): MentionDocument => ({
  version: 1,
  nodes: text ? [{ type: 'text', text }] : []
})

export const carryOverKey = (title: string, imagePrompt: string): string =>
  `${title}\u0000${imagePrompt}`

export class StoryboardDrafts {
  constructor(
    readonly options: StoryboardServiceOptions,
    private readonly inflightBreakdowns: Set<string>,
    private readonly matchRevisionClips: (
      revision: StoryboardDraft,
      predecessor: StoryboardDraft
    ) => Map<string, StoryboardClip>,
    private readonly entityRoster: (projectId: string) => EntityRosterItem[],
    private readonly reactivatePlanningForFailedBreakdown: (
      db: Database,
      projectId: string,
      draftId: string
    ) => void
  ) {}

  getDraft(projectId: string): StoryboardDraft | null {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = db
      .prepare(
        `SELECT * FROM storyboard_drafts
         WHERE project_id = ? AND status != 'archived' ORDER BY created_at DESC, rowid DESC LIMIT 1`
      )
      .get<DraftRow>(projectId)
    return row ? this.loadDraft(db, row) : null
  }

  /**
   * The Review sheet's diff summary for a revision draft: what accepting it
   * keeps, changes, adds, and removes vs the board it revised. Null for fresh
   * breakdowns (nothing to diff against).
   */
  revisionPreview(
    projectId: string,
    draftId: string
  ): { kept: number; changed: number; added: string[]; removed: string[] } | null {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.requireDraftRow(db, projectId, draftId)
    if (!row.revised_from_draft_id) return null
    const predecessorRow = db
      .prepare('SELECT * FROM storyboard_drafts WHERE id = ? AND project_id = ?')
      .get<DraftRow>(row.revised_from_draft_id, projectId)
    if (!predecessorRow) return null
    const revision = this.loadDraft(db, row)
    const predecessor = this.loadDraft(db, predecessorRow)
    const matches = this.matchRevisionClips(revision, predecessor)
    const matchedPredecessorIds = new Set([...matches.values()].map((clip) => clip.id))
    let kept = 0
    let changed = 0
    const added: string[] = []
    for (const act of revision.acts)
      for (const scene of act.scenes)
        for (const clip of scene.clips) {
          const match = matches.get(clip.id)
          if (!match) {
            added.push(clip.title)
          } else if (
            match.title === clip.title &&
            match.videoPrompt === clip.videoPrompt &&
            match.imagePrompt === clip.imagePrompt &&
            (match.dialogue ?? null) === (clip.dialogue ?? null) &&
            (match.monologue ?? null) === (clip.monologue ?? null)
          ) {
            kept += 1
          } else {
            changed += 1
          }
        }
    const removed = predecessor.acts
      .flatMap((a) => a.scenes)
      .flatMap((s) => s.clips)
      .filter((clip) => !matchedPredecessorIds.has(clip.id))
      .map((clip) => clip.title)
    return { kept, changed, added, removed }
  }

  /**
   * Mark the clip's current media as reviewed: stamps the confirmed pointer to
   * whatever is active NOW, clearing the NEW badge. Not undoable on purpose
   * (an acknowledgment, not a structural edit — same stance as entity edits).
   */
  confirmClipMedia(projectId: string, clipId: string, media: 'image' | 'video'): StoryboardDraft {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const timestamp = new Date().toISOString()
    const clip = db
      .prepare(
        `SELECT c.id, c.image_asset_revision_id, c.applied_slot_id
         FROM storyboard_clips c
         JOIN storyboard_scenes s ON s.id = c.scene_id
         JOIN storyboard_acts a ON a.id = s.act_id
         JOIN storyboard_drafts d ON d.id = a.draft_id
         WHERE c.id = ? AND d.project_id = ? AND d.status != 'archived'`
      )
      .get<{
        id: string
        image_asset_revision_id: string | null
        applied_slot_id: string | null
      }>(clipId, projectId)
    if (!clip) {
      throw new AppError('NOT_FOUND', `Storyboard clip ${clipId} was not found on the active board`)
    }
    if (media === 'image') {
      db.prepare(
        'UPDATE storyboard_clips SET confirmed_image_revision_id = image_asset_revision_id, updated_at = ? WHERE id = ?'
      ).run(timestamp, clipId)
    } else {
      if (!clip.applied_slot_id) {
        throw new AppError(
          'INVALID_INPUT',
          'This clip has no applied slot — video takes only exist once the board is applied'
        )
      }
      db.prepare(
        'UPDATE clip_slots SET confirmed_video_take_id = active_video_take_id, updated_at = ? WHERE id = ?'
      ).run(timestamp, clip.applied_slot_id)
    }
    const draft = this.getDraft(projectId)
    if (!draft) throw new AppError('NOT_FOUND', 'No active storyboard draft')
    return draft
  }

  /** Archived boards, newest first — the "Start new storyboard" flow archives
   *  (never deletes), so everything here is restorable. */
  listArchived(projectId: string): Array<{
    id: string
    sourceStoryExcerpt: string
    appliedAt: string | null
    updatedAt: string
    actCount: number
    clipCount: number
  }> {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    return db
      .prepare(
        `SELECT d.id,
                substr(d.source_story, 1, 160) AS excerpt,
                d.applied_at,
                d.updated_at,
                (SELECT count(*) FROM storyboard_acts a WHERE a.draft_id = d.id) AS act_count,
                (SELECT count(*) FROM storyboard_clips c
                   JOIN storyboard_scenes s ON s.id = c.scene_id
                   JOIN storyboard_acts a ON a.id = s.act_id
                 WHERE a.draft_id = d.id) AS clip_count
         FROM storyboard_drafts d
         WHERE d.project_id = ? AND d.status = 'archived'
         ORDER BY d.updated_at DESC, d.id`
      )
      .all<{
        id: string
        excerpt: string
        applied_at: string | null
        updated_at: string
        act_count: number
        clip_count: number
      }>(projectId)
      .map((row) => ({
        id: row.id,
        sourceStoryExcerpt: row.excerpt,
        appliedAt: row.applied_at,
        updatedAt: row.updated_at,
        actCount: row.act_count,
        clipCount: row.clip_count
      }))
  }

  /**
   * Bring an archived board back — the undo for "Start new storyboard". The
   * draft returns to the status its applied_at remembers ('applied' boards
   * come back live; a merely-ready one comes back ready). Refused while
   * another draft is active: one board owns the tab at a time.
   */
  restore(projectId: string, draftId: string): StoryboardDraft {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const timestamp = new Date().toISOString()
    db.transaction(() => {
      const row = db
        .prepare('SELECT * FROM storyboard_drafts WHERE id = ? AND project_id = ?')
        .get<DraftRow>(draftId, projectId)
      if (!row) throw new AppError('NOT_FOUND', `Storyboard draft ${draftId} was not found`)
      if (row.status !== 'archived') {
        throw new AppError('INVALID_INPUT', 'Only archived storyboards can be restored')
      }
      const active = db
        .prepare(
          `SELECT id FROM storyboard_drafts
           WHERE project_id = ? AND status != 'archived' LIMIT 1`
        )
        .get<{ id: string }>(projectId)
      if (active) {
        throw new AppError(
          'CONFLICT',
          'Another storyboard is active — archive it (Start new storyboard) before restoring this one.'
        )
      }
      db.prepare(`UPDATE storyboard_drafts SET status = ?, updated_at = ? WHERE id = ?`).run(
        row.applied_at ? 'applied' : 'ready',
        timestamp,
        draftId
      )
    })
    const draft = this.getDraft(projectId)
    if (!draft) throw new AppError('NOT_FOUND', 'Restored storyboard could not be loaded')
    return draft
  }

  discard(projectId: string, draftId: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const timestamp = new Date().toISOString()
    db.transaction(() => {
      const row = db
        .prepare('SELECT * FROM storyboard_drafts WHERE id = ? AND project_id = ?')
        .get<DraftRow>(draftId, projectId)
      if (!row || row.status === 'archived') {
        throw new AppError('NOT_FOUND', `Storyboard draft ${draftId} was not found`)
      }
      db.prepare(
        `UPDATE storyboard_drafts SET status = 'archived', updated_at = ? WHERE id = ?`
      ).run(timestamp, draftId)
      // Declining a revision restores the board it revised — the predecessor
      // was archived by revise() and its applied ids are intact. applied_at
      // remembers whether it was live (an accepted board) or merely ready.
      // Only PROPOSALS restore: archiving an APPLIED draft ("start new
      // storyboard") must not resurrect the board it once revised.
      if (row.revised_from_draft_id && row.status !== 'applied') {
        const predecessor = db
          .prepare(
            `SELECT id, applied_at FROM storyboard_drafts
             WHERE id = ? AND project_id = ? AND status = 'archived'`
          )
          .get<{ id: string; applied_at: string | null }>(row.revised_from_draft_id, projectId)
        if (predecessor) {
          db.prepare(`UPDATE storyboard_drafts SET status = ?, updated_at = ? WHERE id = ?`).run(
            predecessor.applied_at ? 'applied' : 'ready',
            timestamp,
            predecessor.id
          )
        }
      }
    })
  }

  recoverProject(projectId: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const timestamp = new Date().toISOString()
    // Only drafts orphaned by a restart — never one this process is still
    // generating. openProject runs this on EVERY open, so sweeping blindly
    // means opening a project cancels its own in-flight breakdown.
    const rows = db
      .prepare(`SELECT id FROM storyboard_drafts WHERE project_id = ? AND status = 'generating'`)
      .all<{ id: string }>(projectId)
      .filter((row) => !this.inflightBreakdowns.has(row.id))
    if (rows.length === 0) return
    const placeholders = rows.map(() => '?').join(', ')
    db.prepare(
      `UPDATE storyboard_drafts SET status = 'failed', error = ?, updated_at = ?
       WHERE id IN (${placeholders})`
    ).run('Breakdown interrupted by app restart', timestamp, ...rows.map((row) => row.id))
    for (const row of rows) {
      this.reactivatePlanningForFailedBreakdown(db, projectId, row.id)
      this.options.emit({
        projectId,
        draftId: row.id,
        phase: 'breakdown-failed',
        message: 'Breakdown interrupted by app restart'
      })
    }
  }

  loadDraft(db: Database, row: DraftRow): StoryboardDraft {
    const actRows = db
      .prepare('SELECT * FROM storyboard_acts WHERE draft_id = ? ORDER BY order_key, id')
      .all<ActRow>(row.id)
    const sceneRows = db
      .prepare(
        `SELECT ss.* FROM storyboard_scenes ss JOIN storyboard_acts sa ON sa.id = ss.act_id
         WHERE sa.draft_id = ? ORDER BY ss.order_key, ss.id`
      )
      .all<SceneRow>(row.id)
    const clipRows = db
      .prepare(
        `SELECT sc.* FROM storyboard_clips sc
         JOIN storyboard_scenes ss ON ss.id = sc.scene_id
         JOIN storyboard_acts sa ON sa.id = ss.act_id
         WHERE sa.draft_id = ? ORDER BY sc.order_key, sc.id`
      )
      .all<ClipRow>(row.id)
    const clipsByScene = new Map<string, StoryboardClip[]>()
    for (const clipRow of clipRows) {
      const clips = clipsByScene.get(clipRow.scene_id) ?? []
      clips.push(this.toClip(clipRow))
      clipsByScene.set(clipRow.scene_id, clips)
    }
    const scenesByAct = new Map<string, StoryboardScene[]>()
    for (const sceneRow of sceneRows) {
      const scenes = scenesByAct.get(sceneRow.act_id) ?? []
      scenes.push({
        id: sceneRow.id,
        actId: sceneRow.act_id,
        title: sceneRow.title,
        description: sceneRow.description,
        orderKey: sceneRow.order_key,
        appliedSceneId: sceneRow.applied_scene_id,
        clips: clipsByScene.get(sceneRow.id) ?? []
      })
      scenesByAct.set(sceneRow.act_id, scenes)
    }
    return {
      id: row.id,
      projectId: row.project_id,
      status: row.status,
      sourceStory: row.source_story,
      modelId: row.model_id,
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      appliedAt: row.applied_at,
      planningSessionId: row.planning_session_id,
      revisionFeedback: row.revision_feedback,
      targetFilmDurationSeconds: row.target_film_duration_seconds,
      revisedFromDraftId: row.revised_from_draft_id,
      videoFamilyId: row.video_family_id,
      usage:
        row.usage_input_tokens === null && row.usage_output_tokens === null
          ? null
          : { inputTokens: row.usage_input_tokens, outputTokens: row.usage_output_tokens },
      acts: actRows.map((actRow): StoryboardAct => ({
        id: actRow.id,
        draftId: actRow.draft_id,
        title: actRow.title,
        summary: actRow.summary,
        orderKey: actRow.order_key,
        appliedActId: actRow.applied_act_id,
        scenes: scenesByAct.get(actRow.id) ?? []
      }))
    }
  }

  toClip(row: ClipRow): StoryboardClip {
    let entityTags: StoryboardEntityTag[] = []
    try {
      const parsed = JSON.parse(row.entity_tags) as unknown
      const validated = storyboardEntityTagSchema.array().safeParse(parsed)
      if (validated.success) entityTags = validated.data
      else throw validated.error
    } catch (error) {
      this.options.logger.warn('Ignoring corrupt storyboard entity tags', {
        clipId: row.id,
        error: error instanceof Error ? error.message : String(error)
      })
    }
    return {
      id: row.id,
      sceneId: row.scene_id,
      orderKey: row.order_key,
      title: row.title,
      videoPrompt: row.video_prompt,
      imagePrompt: row.image_prompt,
      videoPromptDocument: this.parseDocColumn(row.video_prompt_document, row.video_prompt, row.id),
      imagePromptDocument: this.parseDocColumn(row.image_prompt_document, row.image_prompt, row.id),
      imageRole: row.image_role,
      dialogue: row.dialogue,
      monologue: row.monologue,
      durationSeconds: row.duration_seconds,
      entityTags,
      edited: Boolean(row.edited),
      imageStatus: row.image_status,
      imageJobId: row.image_job_id,
      imageAssetRevisionId: row.image_asset_revision_id,
      confirmedImageRevisionId: row.confirmed_image_revision_id,
      imageError: row.image_error,
      appliedSlotId: row.applied_slot_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  /** NULL/corrupt document column → wrap the plain text in a single text node. */
  parseDocColumn(raw: string | null, fallbackText: string, clipId: string): MentionDocument {
    if (!raw) return textDocument(fallbackText)
    try {
      const parsed = mentionDocumentSchema.safeParse(JSON.parse(raw))
      if (parsed.success) return parsed.data
      throw parsed.error
    } catch (error) {
      this.options.logger.warn('Ignoring corrupt storyboard prompt document', {
        clipId,
        error: error instanceof Error ? error.message : String(error)
      })
      return textDocument(fallbackText)
    }
  }

  /** Readable plain text for cards/LLM serialization: mentions render as @Name. */
  docPlainText(document: MentionDocument, projectId: string): string {
    const names = new Map(this.entityRoster(projectId).map(({ id, name }) => [id, name]))
    return document.nodes
      .map((node) =>
        node.type === 'text' ? node.text : `@${names.get(node.entityId) ?? 'unknown'}`
      )
      .join('')
  }

  entityLookups(projectId: string): Map<string, EntityLookup> {
    return new Map(
      (['character', 'location', 'prop'] as const).flatMap((type) =>
        this.options.entities.list(projectId, type).map(({ entity, views }) => [
          entity.id,
          {
            id: entity.id,
            type: entity.type,
            name: entity.name,
            description: entity.description,
            defaultViewId: entity.defaultViewId,
            views: views.map((view) => ({
              id: view.id,
              label: view.label,
              activeRevisionId: view.activeRevisionId,
              metadata: view.metadata
            }))
          }
        ])
      )
    )
  }

  requireEditableDraft(db: Database, projectId: string): DraftRow {
    const draft = db
      .prepare(
        `SELECT * FROM storyboard_drafts WHERE project_id = ? AND status != 'archived' ORDER BY created_at DESC, rowid DESC LIMIT 1`
      )
      .get<DraftRow>(projectId)
    if (!draft) throw new AppError('NOT_FOUND', 'No active storyboard draft was found')
    if (['applied', 'archived', 'generating'].includes(draft.status)) {
      throw new AppError('CONFLICT', `Storyboard draft cannot be edited while ${draft.status}`)
    }
    return draft
  }

  /** Like requireEditableDraft, but clip edits are also allowed on an applied
   *  draft (syncAppliedSlot mirrors them onto the live slot). */
  requireClipPatchableDraft(db: Database, projectId: string): DraftRow {
    const draft = db
      .prepare(
        `SELECT * FROM storyboard_drafts WHERE project_id = ? AND status != 'archived' ORDER BY created_at DESC, rowid DESC LIMIT 1`
      )
      .get<DraftRow>(projectId)
    if (!draft) throw new AppError('NOT_FOUND', 'No active storyboard draft was found')
    if (draft.status === 'generating') {
      throw new AppError('CONFLICT', 'Storyboard draft cannot be edited while generating')
    }
    return draft
  }

  requireDraftRow(db: Database, projectId: string, draftId: string): DraftRow {
    const row = db
      .prepare('SELECT * FROM storyboard_drafts WHERE id = ? AND project_id = ?')
      .get<DraftRow>(draftId, projectId)
    if (!row) throw new AppError('NOT_FOUND', `Storyboard draft ${draftId} was not found`)
    return row
  }

  requireActInDraft(db: Database, draftId: string, actId: string): void {
    if (
      !db.prepare('SELECT 1 FROM storyboard_acts WHERE id = ? AND draft_id = ?').get(actId, draftId)
    )
      throw new AppError('NOT_FOUND', `Storyboard act ${actId} was not found`)
  }

  requireSceneInDraft(db: Database, draftId: string, sceneId: string): void {
    if (
      !db
        .prepare(
          `SELECT 1 FROM storyboard_scenes ss JOIN storyboard_acts sa ON sa.id = ss.act_id
           WHERE ss.id = ? AND sa.draft_id = ?`
        )
        .get(sceneId, draftId)
    )
      throw new AppError('NOT_FOUND', `Storyboard scene ${sceneId} was not found`)
  }

  requireClipInDraft(db: Database, draftId: string, clipId: string): void {
    if (
      !db
        .prepare(
          `SELECT 1 FROM storyboard_clips sc JOIN storyboard_scenes ss ON ss.id = sc.scene_id
           JOIN storyboard_acts sa ON sa.id = ss.act_id WHERE sc.id = ? AND sa.draft_id = ?`
        )
        .get(clipId, draftId)
    )
      throw new AppError('NOT_FOUND', `Storyboard clip ${clipId} was not found`)
  }

  draftIdForClip(db: Database, clipId: string): string {
    const row = db
      .prepare(
        `SELECT sa.draft_id FROM storyboard_clips sc
         JOIN storyboard_scenes ss ON ss.id = sc.scene_id
         JOIN storyboard_acts sa ON sa.id = ss.act_id WHERE sc.id = ?`
      )
      .get<{ draft_id: string }>(clipId)
    if (!row) throw new AppError('NOT_FOUND', `Storyboard clip ${clipId} was not found`)
    return row.draft_id
  }
}
