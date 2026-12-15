import { randomUUID } from 'node:crypto'
import {
  planningMessageSchema,
  type PlanningMessage,
  type PlanningSession
} from '@shared/domain/storyboard'
import type { ProjectSnapshot } from '@shared/domain/hierarchy'
import { AppError } from '@shared/ipc/envelope'
import { buildPlanningPrompts, type BreakdownPromptInput } from '../storyboard-prompt'
import type { Database } from '../../db/driver'
import type { EntityRosterItem, PlanningRow, StoryboardServiceOptions } from './drafts'
import type { StoryboardLlm } from './llm'

interface PlanningHelpers {
  validateStoryInput: (story: string, modelId: string) => void
  entityRoster: (projectId: string) => EntityRosterItem[]
  promptGuidanceContext: (
    snapshot: ProjectSnapshot,
    picks?: { videoFamilyId?: string | null; imageFamilyId?: string | null }
  ) => Pick<BreakdownPromptInput, 'videoModel' | 'imageModel' | 'screenwritingGuidance'>
}

export class StoryboardPlanning {
  constructor(
    private readonly options: StoryboardServiceOptions,
    private readonly llm: StoryboardLlm,
    private readonly helpers: PlanningHelpers
  ) {}

  getPlanning(projectId: string): PlanningSession | null {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = db
      .prepare(
        `SELECT * FROM storyboard_planning_sessions WHERE project_id = ? AND status = 'active'`
      )
      .get<PlanningRow>(projectId)
    return row ? this.toPlanningSession(row) : null
  }

  async startPlanning(
    projectId: string,
    story: string,
    modelId: string,
    opts: { videoFamilyId?: string; imageFamilyId?: string } = {}
  ): Promise<PlanningSession> {
    this.helpers.validateStoryInput(story, modelId)
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const sessionId = randomUUID()
    const timestamp = new Date().toISOString()
    db.transaction(() => {
      db.prepare(
        `UPDATE storyboard_planning_sessions SET status = 'archived', updated_at = ?
         WHERE project_id = ? AND status = 'active'`
      ).run(timestamp, projectId)
      db.prepare(
        `INSERT INTO storyboard_planning_sessions
           (id, project_id, status, story, model_id, transcript, video_family_id, image_family_id, created_at, updated_at)
         VALUES (?, ?, 'active', ?, ?, '[]', ?, ?, ?, ?)`
      ).run(
        sessionId,
        projectId,
        story,
        modelId,
        opts.videoFamilyId ?? null,
        opts.imageFamilyId ?? null,
        timestamp,
        timestamp
      )
    })
    return this.runPlanningTurn(projectId, sessionId)
  }

  async sendPlanningMessage(
    projectId: string,
    sessionId: string,
    message: string
  ): Promise<PlanningSession> {
    if (!message.trim()) throw new AppError('INVALID_INPUT', 'Message cannot be empty')
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.requirePlanningRow(db, projectId, sessionId)
    if (row.status !== 'active') {
      throw new AppError('CONFLICT', `Planning session is ${row.status}, not active`)
    }
    // Persist the user's message first — a failed LLM turn must not lose it.
    const transcript = this.parseTranscript(row)
    transcript.push({ role: 'user', text: message, at: new Date().toISOString() })
    this.saveTranscript(db, sessionId, transcript)
    return this.runPlanningTurn(projectId, sessionId)
  }

  discardPlanning(projectId: string, sessionId: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const changed = db
      .prepare(
        `UPDATE storyboard_planning_sessions SET status = 'archived', updated_at = ?
         WHERE id = ? AND project_id = ? AND status = 'active'`
      )
      .run(new Date().toISOString(), sessionId, projectId).changes
    if (!changed) throw new AppError('NOT_FOUND', `Planning session ${sessionId} is not active`)
  }

  async runPlanningTurn(projectId: string, sessionId: string): Promise<PlanningSession> {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.requirePlanningRow(db, projectId, sessionId)
    const snapshot = this.options.session.getSnapshot(projectId)
    const roster = this.helpers.entityRoster(projectId)
    const transcript = this.parseTranscript(row)
    const prompts = buildPlanningPrompts({
      story: row.story,
      projectStyleText: snapshot.project.promptText,
      defaults: snapshot.project.defaultSettings,
      entities: roster.map(({ name, type, description }) => ({ name, type, description })),
      ...this.helpers.promptGuidanceContext(snapshot, {
        videoFamilyId: row.video_family_id,
        imageFamilyId: row.image_family_id
      }),
      transcript
    })
    const response = await this.llm.submitAndWait(
      row.model_id,
      prompts.systemPrompt,
      prompts.userPrompt
    )
    transcript.push({
      role: 'assistant',
      text: response.output.trim(),
      at: new Date().toISOString()
    })
    this.saveTranscript(db, sessionId, transcript)
    return this.toPlanningSession(this.requirePlanningRow(db, projectId, sessionId))
  }

  parseTranscript(row: PlanningRow): PlanningMessage[] {
    try {
      const validated = planningMessageSchema.array().safeParse(JSON.parse(row.transcript))
      if (validated.success) return validated.data
      throw validated.error
    } catch (error) {
      this.options.logger.warn('Ignoring corrupt planning transcript', {
        sessionId: row.id,
        error: error instanceof Error ? error.message : String(error)
      })
      return []
    }
  }

  saveTranscript(db: Database, sessionId: string, transcript: PlanningMessage[]): void {
    db.prepare(
      `UPDATE storyboard_planning_sessions SET transcript = ?, updated_at = ? WHERE id = ?`
    ).run(JSON.stringify(transcript), new Date().toISOString(), sessionId)
  }

  requirePlanningRow(db: Database, projectId: string, sessionId: string): PlanningRow {
    const row = db
      .prepare('SELECT * FROM storyboard_planning_sessions WHERE id = ? AND project_id = ?')
      .get<PlanningRow>(sessionId, projectId)
    if (!row) throw new AppError('NOT_FOUND', `Planning session ${sessionId} was not found`)
    return row
  }

  toPlanningSession(row: PlanningRow): PlanningSession {
    return {
      id: row.id,
      projectId: row.project_id,
      status: row.status,
      story: row.story,
      modelId: row.model_id,
      videoFamilyId: row.video_family_id,
      imageFamilyId: row.image_family_id,
      transcript: this.parseTranscript(row),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  /** A failed FIRST breakdown hands its planning conversation back: the
   *  session was consumed by a draft that never delivered, so the user lands
   *  back in the chat with the whole transcript instead of losing it.
   *  Revision failures keep their session consumed (the board still exists),
   *  and an already-started new session is never displaced (unique active
   *  index per project). */
  reactivatePlanningForFailedBreakdown(db: Database, projectId: string, draftId: string): void {
    const draft = db
      .prepare('SELECT planning_session_id, revision_feedback FROM storyboard_drafts WHERE id = ?')
      .get<{ planning_session_id: string | null; revision_feedback: string | null }>(draftId)
    if (!draft?.planning_session_id || draft.revision_feedback !== null) return
    const activeExists = db
      .prepare(
        `SELECT 1 FROM storyboard_planning_sessions WHERE project_id = ? AND status = 'active'`
      )
      .get(projectId)
    if (activeExists) return
    db.prepare(
      `UPDATE storyboard_planning_sessions SET status = 'active', updated_at = ?
       WHERE id = ? AND status = 'consumed'`
    ).run(new Date().toISOString(), draft.planning_session_id)
  }
}
