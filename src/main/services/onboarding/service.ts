import { randomUUID } from 'node:crypto'
import {
  filmBibleSchema,
  llmEntityProposalsSchema,
  llmFilmBibleSchema,
  MAX_ONBOARDING_MESSAGE_CHARS,
  onboardingMessageSchema,
  onboardingStateSchema,
  proposalKindSchema,
  proposalKindToReferenceEntityType,
  type FilmBible,
  type OnboardingCommand,
  type OnboardingEvent,
  type OnboardingMessage,
  type OnboardingProposal,
  type ProposalKind,
  type ValidatedOnboardingSession as OnboardingSession,
  type OnboardingStage,
  type ValidatedOnboardingState as OnboardingState
} from '@shared/domain/onboarding'
import type { GenerationDefaults } from '@shared/domain/hierarchy'
import {
  DEFAULT_SCREENWRITING_GUIDANCE,
  DEFAULT_STORYBOARD_MODEL,
  MAX_STORY_CHARS,
  SCREENWRITING_GUIDANCE_SETTING
} from '@shared/domain/storyboard'
import { AppError } from '@shared/ipc/envelope'
import type { Database } from '../../db/driver'
import type { FalQueueAdapter } from '../../generation/adapter'
import type { SettingsRepository } from '../../repositories/settings'
import type { CatalogService } from '../catalog'
import type { CharacterSheetService } from '../character-sheet'
import type { EntityService } from '../entities'
import type {
  EntityViewGenerationOutcome,
  EntityViewGenerationService
} from '../entity-view-generation'
import type { ImageJudgeService } from '../image-judge'
import type { JudgedAttempt, JudgedGenerationRunner } from '../judged-generation-runner'
import type { Logger } from '../logger'
import type { ProjectWorkService } from '../project-work'
import type { ProjectSessionService } from '../project-session'
import type { StoryboardService } from '../storyboard'
import { textDocument } from '../storyboard/drafts'
import { parseJson, StoryboardLlm } from '../storyboard/llm'
import {
  buildBibleExtractionPrompts,
  buildInterviewPrompts,
  buildProposalPrompts,
  type OnboardingPromptInput
} from './prompts'

interface OnboardingRow {
  id: string
  project_id: string
  status: OnboardingSession['status']
  stage: OnboardingStage
  story: string
  model_id: string
  transcript: string
  state: string
  planning_session_id: string | null
  created_at: string
  updated_at: string
}

export interface OnboardingServiceOptions {
  session: ProjectSessionService
  storyboard: Pick<StoryboardService, 'startBreakdown'>
  catalog: CatalogService
  entities: EntityService
  settings: SettingsRepository
  adapter: FalQueueAdapter
  logger: Logger
  entityViewGeneration: EntityViewGenerationService
  imageJudge: ImageJudgeService
  judgedRunner: JudgedGenerationRunner
  work?: ProjectWorkService
  emit: (event: OnboardingEvent) => void
}

interface PendingViewGeneration {
  resolve: (revisionId: string) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/** Empty inputs intentionally produce an empty style layer. */
export function buildStyleText(
  bible: Pick<FilmBible, 'visualStyle' | 'styleKeywords' | 'tone'>
): string {
  const sentences: string[] = []
  if (bible.visualStyle.trim()) sentences.push(`Visual direction: ${bible.visualStyle.trim()}.`)
  if (bible.styleKeywords.length) {
    sentences.push(
      `Style keywords: ${bible.styleKeywords
        .map((item) => item.trim())
        .filter(Boolean)
        .join(', ')}.`
    )
  }
  if (bible.tone.trim()) sentences.push(`Tone: ${bible.tone.trim()}.`)
  return sentences.join(' ')
}

export class OnboardingService {
  private readonly llm: StoryboardLlm
  private readonly activeCoverageRuns = new Set<string>()
  private readonly pendingViewGenerations = new Map<string, PendingViewGeneration>()
  private characterSheetService?: Pick<CharacterSheetService, 'buildSheet'> &
    Partial<Pick<CharacterSheetService, 'isBuildActive'>>

  constructor(private readonly options: OnboardingServiceOptions) {
    this.llm = new StoryboardLlm({ adapter: options.adapter, logger: options.logger })
  }

  setCharacterSheetService(
    service: Pick<CharacterSheetService, 'buildSheet'> &
      Partial<Pick<CharacterSheetService, 'isBuildActive'>>
  ): void {
    this.characterSheetService = service
  }

  /** Character-sheet builds outlive their initiating IPC call. Re-reading the
   *  active row here prevents a minutes-old snapshot from overwriting edits. */
  updateCharacterSheetBuild(
    projectId: string,
    entityId: string,
    sheetBuild: NonNullable<OnboardingProposal['sheetBuild']>
  ): void {
    try {
      const { db: projectDb } = this.options.session.getOpenProjectContext(projectId)
      const row = projectDb
        .prepare(
          'SELECT * FROM onboarding_sessions WHERE project_id = ? ORDER BY updated_at DESC LIMIT 1'
        )
        .get<OnboardingRow>(projectId)
      if (!row) return
      const { db } = this.options.session.getOpenProjectContext(projectId)
      const state = this.parseState(row)
      const proposal = state.characters.find((item) => item.entityId === entityId)
      if (!proposal) return
      proposal.sheetBuild = sheetBuild
      this.saveState(db, row.id, state)
      this.options.emit({ projectId, sessionId: row.id, phase: 'sheet-build-updated' })
    } catch (error) {
      this.options.logger.warn('sheet-build status not persisted — project no longer open', {
        projectId,
        entityId,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  get(projectId: string): OnboardingSession | null {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = db
      .prepare(
        `SELECT * FROM onboarding_sessions
         WHERE project_id = ?
         ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, updated_at DESC, id DESC
         LIMIT 1`
      )
      .get<OnboardingRow>(projectId)
    if (!row) return null
    const state = this.parseState(row)
    const before = JSON.stringify(state)
    for (const kind of proposalKindSchema.options) {
      const views = this.options.entities
        .list(projectId, proposalKindToReferenceEntityType[kind])
        .flatMap((entity) => entity.views)
      for (const proposal of state[kind]) {
        if (
          proposal.entityId &&
          proposal.sheetBuild &&
          ['queued', 'building'].includes(proposal.sheetBuild.status) &&
          this.characterSheetService?.isBuildActive &&
          !this.characterSheetService.isBuildActive(projectId, proposal.entityId)
        ) {
          proposal.sheetBuild.status = 'interrupted'
          proposal.sheetBuild.error =
            'The previous build was interrupted. Review any completed sheet before rebuilding.'
        }
        for (const sheet of [proposal.sheet, ...proposal.coverageViews]) {
          const view = views.find((item) => item.id === sheet.viewId)
          if (!view) continue
          const activeId = view.activeRevisionId
          if (activeId) {
            sheet.selectedRevisionId = activeId
            if (
              !['queued', 'generating'].includes(sheet.imageStatus) &&
              !sheet.attempts.some((attempt) => attempt.revisionId === activeId)
            ) {
              sheet.attempts.push({
                jobId: `import:${activeId}`,
                revisionId: activeId,
                critique: null,
                judgementScore: null,
                at: new Date().toISOString()
              })
            }
            if (
              sheet.imageStatus === 'none' ||
              sheet.imageStatus === 'failed' ||
              (sheet === proposal.sheet &&
                sheet.imageStatus === 'approved' &&
                proposal.sheet.approvedRevisionId !== activeId)
            )
              sheet.imageStatus = 'ready'
          }
          if (
            (sheet.imageStatus === 'queued' || sheet.imageStatus === 'generating') &&
            !this.activeCoverageRuns.has(`${projectId}:${sheet.viewId}`)
          ) {
            const last = sheet.attempts.at(-1)
            const job = last
              ? db
                  .prepare('SELECT state FROM generation_jobs WHERE id = ?')
                  .get<{ state: string }>(last.jobId)
              : undefined
            if (!job || ['succeeded', 'failed', 'cancelled'].includes(job.state)) {
              sheet.imageStatus = job?.state === 'succeeded' && activeId ? 'ready' : 'failed'
              if (job?.state === 'succeeded' && activeId && last) last.revisionId = activeId
            }
          }
        }
      }
    }
    if (JSON.stringify(state) !== before) this.saveState(db, row.id, state)
    return this.toSession(this.requireRow(db, projectId, row.id))
  }

  getApprovedPortrait(projectId: string, entityId: string): string | null | undefined {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const rows = db
      .prepare('SELECT * FROM onboarding_sessions WHERE project_id = ? ORDER BY updated_at DESC')
      .all<OnboardingRow>(projectId)
    for (const row of rows) {
      const proposal = this.parseState(row).characters.find((item) => item.entityId === entityId)
      if (proposal) return proposal.sheet.approvedRevisionId
    }
    return undefined
  }

  getActiveFilmBible(
    projectId: string
  ): Pick<FilmBible, 'visualStyle' | 'styleKeywords'> | undefined {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = db
      .prepare(
        `SELECT * FROM onboarding_sessions
         WHERE project_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 1`
      )
      .get<OnboardingRow>(projectId)
    if (!row) return undefined
    const bible = this.parseState(row).filmBible
    return bible
      ? { visualStyle: bible.visualStyle, styleKeywords: bible.styleKeywords }
      : undefined
  }

  async start(
    projectId: string,
    input: { story: string; modelId?: string }
  ): Promise<OnboardingSession> {
    const modelId = input.modelId ?? DEFAULT_STORYBOARD_MODEL
    this.validateStory(input.story, modelId)
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const sessionId = randomUUID()
    const timestamp = new Date().toISOString()
    const initialState = onboardingStateSchema.parse({})
    db.transaction(() => {
      db.prepare(
        `UPDATE onboarding_sessions SET status = 'archived', updated_at = ?
         WHERE project_id = ? AND status = 'active'`
      ).run(timestamp, projectId)
      db.prepare(
        `INSERT INTO onboarding_sessions
           (id, project_id, status, stage, story, model_id, transcript, state,
            planning_session_id, created_at, updated_at)
         VALUES (?, ?, 'active', 'interview', ?, ?, '[]', ?, NULL, ?, ?)`
      ).run(
        sessionId,
        projectId,
        input.story,
        modelId,
        JSON.stringify(initialState),
        timestamp,
        timestamp
      )
    })
    return this.runInterviewTurn(projectId, sessionId)
  }

  async sendMessage(
    projectId: string,
    sessionId: string,
    text: string
  ): Promise<OnboardingSession> {
    if (!text.trim()) throw new AppError('INVALID_INPUT', 'Message cannot be empty')
    if (text.length > MAX_ONBOARDING_MESSAGE_CHARS) {
      throw new AppError(
        'INVALID_INPUT',
        `Message exceeds ${MAX_ONBOARDING_MESSAGE_CHARS} characters`
      )
    }
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.requireRow(db, projectId, sessionId)
    this.requireActive(row)
    const transcript = this.parseTranscript(row)
    transcript.push({
      role: 'user',
      text,
      at: new Date().toISOString(),
      stage: row.stage
    })
    this.saveTranscript(db, sessionId, transcript)
    return this.runInterviewTurn(projectId, sessionId)
  }

  async finishInterview(projectId: string, sessionId: string): Promise<OnboardingSession> {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.requireRow(db, projectId, sessionId)
    this.requireActive(row)
    try {
      const prompts = buildBibleExtractionPrompts(this.promptInput(projectId, row))
      const result = await this.llm.submitJsonWithRetry(
        row.model_id,
        prompts.systemPrompt,
        prompts.userPrompt,
        (raw) => parseJson(raw, llmFilmBibleSchema)
      )
      const families = this.options.catalog.listFamilies()
      const resolveFamily = (name: string | null, mediaType: 'video' | 'image'): string | null => {
        const normalized = name?.trim().toLocaleLowerCase()
        if (!normalized) return null
        return (
          families.find(
            (family) =>
              family.mediaType === mediaType &&
              family.displayName.trim().toLocaleLowerCase() === normalized
          )?.id ?? null
        )
      }
      const filmBible = filmBibleSchema.parse({
        ...result.data,
        videoFamilyId: resolveFamily(result.data.suggestedVideoModel, 'video'),
        imageFamilyId: resolveFamily(result.data.suggestedImageModel, 'image')
      })
      const current = this.requireRow(db, projectId, sessionId)
      const state = this.parseState(current)
      // Re-extraction may enrich untouched fields, but user rulings are durable.
      const protectedValues = Object.fromEntries(
        state.editedBibleKeys
          .filter((key) => state.filmBible && key in state.filmBible)
          .map((key) => [key, state.filmBible![key as keyof FilmBible]])
      )
      state.filmBible = filmBibleSchema.parse({ ...filmBible, ...protectedValues })
      this.saveState(db, sessionId, state)
      this.options.emit({ projectId, sessionId, phase: 'bible-ready' })
      return this.toSession(this.requireRow(db, projectId, sessionId))
    } catch (error) {
      this.options.emit({ projectId, sessionId, phase: 'failed' })
      throw error
    }
  }

  async completeOnboarding(
    projectId: string,
    sessionId: string,
    opts: { videoFamilyId?: string } = {}
  ): Promise<{ session: OnboardingSession; draftId: string }> {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.requireRow(db, projectId, sessionId)
    this.requireActive(row)
    const state = this.parseState(row)
    const bible = state.filmBible
    if (!bible) {
      throw new AppError('CONFLICT', 'Extract a film bible before completing onboarding')
    }
    if (!row.story.trim()) {
      throw new AppError(
        'INVALID_INPUT',
        'Add a story before completing onboarding — draft one or use "Use this as the story" first'
      )
    }

    const transcript = this.parseTranscript(row).map(({ role, text, at }) => ({ role, text, at }))
    transcript.push({
      role: 'assistant',
      text: this.renderHandoffMessage(bible, state),
      at: new Date().toISOString()
    })

    const planningSessionId = randomUUID()
    const previousPlanningSessionId = db
      .prepare(
        `SELECT id FROM storyboard_planning_sessions
         WHERE project_id = ? AND status = 'active'
         ORDER BY updated_at DESC, id DESC LIMIT 1`
      )
      .get<{ id: string }>(projectId)?.id
    const videoFamilyId = opts.videoFamilyId ?? bible.videoFamilyId ?? undefined
    const imageFamilyId = bible.imageFamilyId ?? undefined
    const timestamp = new Date().toISOString()
    state.autoVoiceover = { narration: true, monologue: true, requestedAt: timestamp }
    try {
      db.transaction(() => {
        db.prepare(
          `UPDATE storyboard_planning_sessions SET status = 'archived', updated_at = ?
           WHERE project_id = ? AND status = 'active'`
        ).run(timestamp, projectId)
        db.prepare(
          `INSERT INTO storyboard_planning_sessions
             (id, project_id, status, story, model_id, transcript, video_family_id,
              image_family_id, created_at, updated_at)
           VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          planningSessionId,
          projectId,
          row.story,
          row.model_id,
          JSON.stringify(transcript),
          videoFamilyId ?? null,
          imageFamilyId ?? null,
          timestamp,
          timestamp
        )
        db.prepare(
          `UPDATE onboarding_sessions
           SET planning_session_id = ?, stage = 'breakdown', status = 'completed', state = ?, updated_at = ?
           WHERE id = ? AND project_id = ?`
        ).run(planningSessionId, JSON.stringify(state), timestamp, sessionId, projectId)
      })
    } catch (error) {
      if (error instanceof AppError) throw error
      throw new AppError('INTERNAL', 'Failed to create onboarding planning handoff', {
        cause: error instanceof Error ? error.message : String(error)
      })
    }

    this.options.emit({ projectId, sessionId, phase: 'updated' })

    try {
      const { draftId } = this.options.storyboard.startBreakdown(
        projectId,
        row.story,
        row.model_id,
        {
          planningSessionId,
          ...(videoFamilyId ? { videoFamilyId } : {}),
          ...(imageFamilyId ? { imageFamilyId } : {}),
          ...(bible.targetDurationSeconds
            ? { targetFilmDurationSeconds: bible.targetDurationSeconds }
            : {})
        }
      )
      return {
        session: this.toSession(this.requireRow(db, projectId, sessionId)),
        draftId
      }
    } catch (error) {
      const recoveryTimestamp = new Date().toISOString()
      state.autoVoiceover = null
      try {
        db.transaction(() => {
          db.prepare(
            `UPDATE storyboard_planning_sessions SET status = 'archived', updated_at = ?
             WHERE id = ? AND project_id = ?`
          ).run(recoveryTimestamp, planningSessionId, projectId)
          if (previousPlanningSessionId) {
            db.prepare(
              `UPDATE storyboard_planning_sessions SET status = 'active', updated_at = ?
               WHERE id = ? AND project_id = ?`
            ).run(recoveryTimestamp, previousPlanningSessionId, projectId)
          }
          db.prepare(
            `UPDATE onboarding_sessions
             SET status = 'active', planning_session_id = NULL, state = ?, updated_at = ?
             WHERE id = ? AND project_id = ?`
          ).run(JSON.stringify(state), recoveryTimestamp, sessionId, projectId)
        })
        this.options.emit({ projectId, sessionId, phase: 'updated' })
      } catch (recoveryError) {
        throw new AppError(
          'INTERNAL',
          'Failed to recover onboarding after breakdown start failed',
          {
            cause: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
            originalError: error instanceof Error ? error.message : String(error)
          }
        )
      }
      if (error instanceof AppError) throw error
      throw new AppError('INTERNAL', error instanceof Error ? error.message : String(error))
    }
  }

  /** Claims the newest completed onboarding VO request. The read and clear share
   *  one SQLite transaction, so competing successful sync callers cannot both
   *  observe the same intent. Completed rows deliberately bypass requireActive. */
  consumeAutoVoiceover(
    projectId: string,
    acknowledge = { narration: true, monologue: true }
  ): { narration: boolean; monologue: boolean } {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const consumed = db.transaction(() => {
      const rows = db
        .prepare(
          `SELECT * FROM onboarding_sessions
           WHERE project_id = ? AND status = 'completed'
           ORDER BY updated_at DESC, id DESC`
        )
        .all<OnboardingRow>(projectId)
      for (const row of rows) {
        const state = this.parseState(row)
        if (!state.autoVoiceover) continue
        const intent = {
          narration: state.autoVoiceover.narration,
          monologue: state.autoVoiceover.monologue
        }
        state.autoVoiceover.narration &&= !acknowledge.narration
        state.autoVoiceover.monologue &&= !acknowledge.monologue
        if (!state.autoVoiceover.narration && !state.autoVoiceover.monologue)
          state.autoVoiceover = null
        this.saveState(db, row.id, state)
        return { sessionId: row.id, ...intent }
      }
      return null
    })
    if (!consumed) return { narration: false, monologue: false }
    this.options.logger.info('Consumed onboarding auto-voiceover intent', {
      projectId,
      sessionId: consumed.sessionId,
      narration: consumed.narration,
      monologue: consumed.monologue
    })
    return { narration: consumed.narration, monologue: consumed.monologue }
  }

  async applyFilmBible(
    projectId: string,
    sessionId: string,
    input: { overwriteStyle: boolean }
  ): Promise<OnboardingSession> {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.requireRow(db, projectId, sessionId)
    const state = this.parseState(row)
    const bible = state.filmBible
    if (!bible) throw new AppError('CONFLICT', 'No film bible to apply')
    const snapshot = this.options.session.getSnapshot(projectId)
    if (snapshot.project.promptText.trim() && !input.overwriteStyle) {
      throw new AppError('CONFLICT', 'Project already has style guidance', {
        currentText: snapshot.project.promptText
      })
    }
    const defaults: GenerationDefaults = { ...snapshot.project.defaultSettings }
    if (bible.aspectRatio !== null) defaults.aspectRatio = bible.aspectRatio
    if (bible.videoFamilyId !== null) defaults.videoModelFamilyId = bible.videoFamilyId
    if (bible.imageFamilyId !== null) defaults.imageModelFamilyId = bible.imageFamilyId
    this.options.session.executeBatch(projectId, [
      {
        type: 'layer.setPromptDocument',
        ownerType: 'project',
        ownerId: projectId,
        document: textDocument(buildStyleText(bible))
      },
      {
        type: 'layer.setDefaults',
        ownerType: 'project',
        ownerId: projectId,
        defaults
      }
    ])
    state.bibleAppliedAt = new Date().toISOString()
    this.saveState(db, sessionId, state)
    this.options.emit({ projectId, sessionId, phase: 'updated' })
    return this.toSession(this.requireRow(db, projectId, sessionId))
  }

  async proposeEntities(
    projectId: string,
    sessionId: string,
    kind: ProposalKind
  ): Promise<OnboardingSession> {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.requireRow(db, projectId, sessionId)
    this.requireActive(row)
    const state = this.parseState(row)
    const existingNames = [
      ...this.entityNamesForProposalKind(projectId, kind),
      ...state[kind].filter(({ status }) => status !== 'discarded').map(({ name }) => name)
    ]
    const prompts = buildProposalPrompts(kind, {
      ...this.promptInput(projectId, row),
      existingNames,
      filmBible: state.filmBible
    })
    const result = await this.llm.submitJsonWithRetry(
      row.model_id,
      prompts.systemPrompt,
      prompts.userPrompt,
      (raw) => parseJson(raw, llmEntityProposalsSchema),
      { maxTokens: 8_000, timeoutMs: 5 * 60_000 }
    )
    const current = this.requireRow(db, projectId, sessionId)
    this.requireActive(current)
    const currentState = this.parseState(current)
    const currentNames = [
      ...this.entityNamesForProposalKind(projectId, kind),
      ...currentState[kind].filter(({ status }) => status !== 'discarded').map(({ name }) => name)
    ]
    const seen = new Set(currentNames.map(normalizedName))
    for (const proposal of result.data.proposals) {
      const normalized = normalizedName(proposal.name)
      if (seen.has(normalized)) continue
      seen.add(normalized)
      currentState[kind].push(
        this.newProposal({
          name: proposal.name,
          description: proposal.description,
          speaks: kind === 'characters' ? (proposal.speaks ?? false) : false,
          voiceProfile: kind === 'characters' ? (proposal.voiceProfile ?? null) : null,
          coverageLabels: kind === 'characters' ? [] : (proposal.coverageLabels ?? [])
        })
      )
    }
    this.saveState(db, sessionId, currentState)
    this.options.emit({ projectId, sessionId, phase: 'proposals-ready' })
    return this.toSession(this.requireRow(db, projectId, sessionId))
  }

  approveProposal(
    projectId: string,
    sessionId: string,
    kind: ProposalKind,
    key: string
  ): OnboardingSession {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.requireRow(db, projectId, sessionId)
    this.requireActive(row)
    const state = this.parseState(row)
    const proposal = this.requireProposal(state, kind, key)
    if (proposal.status !== 'proposed') {
      throw new AppError('CONFLICT', `Proposal ${key} is ${proposal.status}, not proposed`)
    }
    const created = this.options.entities.create(
      projectId,
      proposalKindToReferenceEntityType[kind],
      proposal.name,
      proposal.description
    )
    const view = created.views[0]
    if (!view) throw new AppError('INTERNAL', 'Approved entity has no default view')
    proposal.entityId = created.entity.id
    proposal.sheet.viewId = view.id
    proposal.status = 'approved'
    this.saveState(db, sessionId, state)
    this.options.emit({ projectId, sessionId, phase: 'updated' })
    return this.toSession(this.requireRow(db, projectId, sessionId))
  }

  generateSheet(
    projectId: string,
    sessionId: string,
    kind: ProposalKind,
    key: string,
    opts: { critique?: string; mode?: 'regenerate' | 'edit'; sourceRevisionId?: string } = {}
  ): OnboardingSession {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.requireRow(db, projectId, sessionId)
    this.requireActive(row)
    const state = this.parseState(row)
    const proposal = this.requireApprovedProposal(state, kind, key)
    const viewId = proposal.sheet.viewId!
    const styleText = this.styleText(projectId, state)
    let referenceRevisionId: string | undefined
    let prompt = [proposal.description, styleText].filter(Boolean).join('\n\n')
    if (opts.mode === 'edit') {
      const rejected =
        opts.sourceRevisionId ??
        proposal.sheet.selectedRevisionId ??
        this.findEntityView(projectId, kind, viewId).activeRevisionId
      if (!rejected) throw new AppError('CONFLICT', 'An edit retry needs a completed prior attempt')
      if (!this.revisionSharesViewLineage(projectId, viewId, rejected))
        throw new AppError('INVALID_INPUT', 'The edit image does not belong to this view')
      referenceRevisionId = rejected
      prompt = [
        proposal.description,
        `Fix: ${opts.critique?.trim() || 'Apply the requested corrections.'}`,
        styleText
      ]
        .filter(Boolean)
        .join('\n\n')
    } else if (
      state.styleAnchorRevisionId &&
      !this.revisionSharesViewLineage(projectId, viewId, state.styleAnchorRevisionId)
    ) {
      referenceRevisionId = state.styleAnchorRevisionId
      prompt = [
        proposal.description,
        'Image 1 is the approved STYLE ANCHOR. Match its rendering style, palette, and tonal system exactly. Do NOT copy its subject, props, or setting.',
        styleText
      ]
        .filter(Boolean)
        .join('\n\n')
    }
    const familyId = state.filmBible?.imageFamilyId ?? undefined
    const job = this.options.entityViewGeneration.generateViewImage(projectId, {
      viewId,
      ...(familyId ? { familyId } : {}),
      prompt,
      ...(referenceRevisionId ? { referenceRevisionId } : {}),
      ...(opts.critique !== undefined && opts.mode !== 'edit' ? { critique: opts.critique } : {})
    })
    proposal.sheet.attempts.push({
      jobId: job.id,
      revisionId: null,
      critique: opts.critique ?? null,
      judgementScore: null,
      at: new Date().toISOString()
    })
    proposal.sheet.imageStatus = 'queued'
    this.saveState(db, sessionId, state)
    this.options.emit({ projectId, sessionId, phase: 'sheet-updated' })
    return this.toSession(this.requireRow(db, projectId, sessionId))
  }

  async reviewSheet(
    projectId: string,
    sessionId: string,
    kind: ProposalKind,
    key: string,
    input: {
      verdict: 'approve' | 'retry'
      critique?: string
      mode?: 'regenerate' | 'edit'
      autoBuildSheet?: boolean
      revisionId?: string
      sourceRevisionId?: string
    }
  ): Promise<OnboardingSession> {
    if (input.verdict === 'retry') {
      return this.generateSheet(projectId, sessionId, kind, key, {
        ...(input.critique !== undefined ? { critique: input.critique } : {}),
        ...(input.mode !== undefined ? { mode: input.mode } : {}),
        ...(input.sourceRevisionId ? { sourceRevisionId: input.sourceRevisionId } : {})
      })
    }
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.requireRow(db, projectId, sessionId)
    this.requireActive(row)
    const state = this.parseState(row)
    const proposal = this.requireApprovedProposal(state, kind, key)
    const current = this.findEntityView(projectId, kind, proposal.sheet.viewId!)
    const revisionId = input.revisionId ?? current.activeRevisionId
    if (!revisionId) {
      throw new AppError('CONFLICT', 'The sheet has no completed image to approve')
    }
    if (current.activeRevisionId !== revisionId)
      this.options.entities.setViewActiveRevision(projectId, current.id, revisionId)
    proposal.sheet.selectedRevisionId = revisionId
    proposal.sheet.approvedRevisionId = revisionId
    proposal.sheet.imageStatus = 'approved'
    this.saveState(db, sessionId, state)
    this.options.emit({ projectId, sessionId, phase: 'sheet-updated' })
    if (kind === 'characters' && input.autoBuildSheet) {
      const entityId = proposal.entityId!
      const portraitRevisionId = proposal.sheet.approvedRevisionId!
      if (!this.characterSheetService) {
        const error = 'Character-sheet service is unavailable'
        this.options.logger.error(error, { projectId, sessionId, entityId })
        this.updateCharacterSheetBuild(projectId, entityId, {
          status: 'failed',
          revisionId: null,
          score: null,
          outcome: null,
          attempts: 0,
          error
        })
      } else {
        // Approval must return immediately; the long FIFO build owns its status
        // lifecycle, and this terminal catch prevents an unhandled rejection.
        void this.characterSheetService
          .buildSheet(projectId, {
            entityId,
            sheetType: 'production',
            portraitRevisionId
          })
          .catch((cause) => {
            if (
              cause instanceof AppError &&
              cause.code === 'CONFLICT' &&
              this.characterSheetService?.isBuildActive?.(projectId, entityId)
            )
              return
            const error = cause instanceof Error ? cause.message : String(cause)
            this.options.logger.error('Automatic character-sheet build failed', {
              projectId,
              sessionId,
              entityId,
              error
            })
            this.updateCharacterSheetBuild(projectId, entityId, {
              status: 'failed',
              revisionId: null,
              score: null,
              outcome: null,
              attempts: 0,
              error
            })
          })
      }
    }
    return this.toSession(this.requireRow(db, projectId, sessionId))
  }

  addLocationCoverage(
    projectId: string,
    sessionId: string,
    key: string,
    labels: string[]
  ): OnboardingSession {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.requireRow(db, projectId, sessionId)
    this.requireActive(row)
    const state = this.parseState(row)
    const proposal = this.requireApprovedProposal(state, 'locations', key)
    if (!proposal.sheet.approvedRevisionId) {
      throw new AppError('CONFLICT', 'Approve the location master before adding coverage views')
    }
    const existing = new Set(proposal.coverageViews.map(({ label }) => normalizedName(label)))
    for (const rawLabel of labels) {
      const label = rawLabel.trim()
      if (!label) throw new AppError('INVALID_INPUT', 'Coverage label cannot be empty')
      if (existing.has(normalizedName(label))) continue
      const view = this.options.entities.addView(projectId, proposal.entityId!, label)
      proposal.coverageViews.push({
        label,
        viewId: view.id,
        imageStatus: 'none',
        attempts: []
      })
      existing.add(normalizedName(label))
    }
    this.saveState(db, sessionId, state)
    this.options.emit({ projectId, sessionId, phase: 'updated' })
    return this.toSession(this.requireRow(db, projectId, sessionId))
  }

  async generateCoverage(
    projectId: string,
    sessionId: string,
    key: string,
    viewLabel: string
  ): Promise<OnboardingSession> {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.requireRow(db, projectId, sessionId)
    this.requireActive(row)
    const initialState = this.parseState(row)
    const proposal = this.requireApprovedProposal(initialState, 'locations', key)
    const masterRevisionId = proposal.sheet.approvedRevisionId
    if (!masterRevisionId) {
      throw new AppError('CONFLICT', 'Approve the location master before generating coverage')
    }
    const coverage = proposal.coverageViews.find(
      ({ label }) => normalizedName(label) === normalizedName(viewLabel)
    )
    if (!coverage?.viewId)
      throw new AppError('NOT_FOUND', `Coverage view ${viewLabel} was not found`)
    const viewId = coverage.viewId
    const familyId = initialState.filmBible?.imageFamilyId ?? undefined
    const styleText = this.styleText(projectId, initialState)
    const referenceRevisionIds = [masterRevisionId]
    if (
      initialState.styleAnchorRevisionId &&
      initialState.styleAnchorRevisionId !== masterRevisionId
    ) {
      referenceRevisionIds.push(initialState.styleAnchorRevisionId)
    }
    const runKey = `${projectId}:${viewId}`
    if (this.activeCoverageRuns.has(runKey))
      throw new AppError('CONFLICT', 'Coverage is already generating')
    this.activeCoverageRuns.add(runKey)
    const critiques = new Map<string, string | null>()
    coverage.imageStatus = 'queued'
    this.saveState(db, sessionId, initialState)
    this.options.emit({ projectId, sessionId, phase: 'sheet-updated' })
    const result = await this.options.judgedRunner
      .runJudged({
        projectId,
        rubricKind: 'coverage-view',
        brief: [proposal.description, `View: ${coverage.label}`, styleText]
          .filter(Boolean)
          .join('\n\n'),
        referenceRevisionIds,
        judgeEnabled: true,
        generateAttempt: async (_attemptIndex, retryAddendum) => {
          const job = this.options.entityViewGeneration.generateViewImage(projectId, {
            viewId,
            ...(familyId ? { familyId } : {}),
            referenceRevisionId: masterRevisionId,
            ...(retryAddendum ? { critique: retryAddendum } : {})
          })
          const pendingState = this.parseState(this.requireRow(db, projectId, sessionId))
          const pendingCoverage = this.requireApprovedProposal(
            pendingState,
            'locations',
            key
          ).coverageViews.find((item) => item.viewId === viewId)!
          pendingCoverage.attempts.push({
            jobId: job.id,
            revisionId: null,
            critique: retryAddendum,
            judgementScore: null,
            at: new Date().toISOString()
          })
          pendingCoverage.imageStatus = 'generating'
          this.saveState(db, sessionId, pendingState)
          critiques.set(job.id, retryAddendum)
          const revisionId = await this.awaitViewGeneration(job.id)
          return { jobId: job.id, revisionId }
        },
        onAttempt: (attempt) => {
          this.persistCoverageAttempt(projectId, sessionId, key, viewId, attempt, critiques)
        }
      })
      .catch((error: unknown) => {
        const failedState = this.parseState(this.requireRow(db, projectId, sessionId))
        const failed = this.requireApprovedProposal(
          failedState,
          'locations',
          key
        ).coverageViews.find((item) => item.viewId === viewId)
        if (failed) failed.imageStatus = 'failed'
        this.saveState(db, sessionId, failedState)
        this.options.emit({ projectId, sessionId, phase: 'sheet-updated' })
        throw error
      })
      .finally(() => {
        this.activeCoverageRuns.delete(runKey)
      })
    const current = this.requireRow(db, projectId, sessionId)
    const state = this.parseState(current)
    const currentProposal = this.requireApprovedProposal(state, 'locations', key)
    const currentCoverage = currentProposal.coverageViews.find((item) => item.viewId === viewId)
    if (!currentCoverage)
      throw new AppError('NOT_FOUND', `Coverage view ${viewLabel} was not found`)
    currentCoverage.selectedRevisionId = result.finalRevisionId
    if (result.outcome === 'judged-pass') {
      this.options.entities.setViewActiveRevision(projectId, viewId, result.finalRevisionId)
      currentCoverage.imageStatus = 'approved'
    } else if (result.outcome === 'all-attempts-failed') {
      this.options.entities.setViewActiveRevision(projectId, viewId, result.finalRevisionId)
      currentCoverage.imageStatus = 'ready'
    } else {
      currentCoverage.imageStatus = 'ready'
    }
    this.saveState(db, sessionId, state)
    this.options.emit({
      projectId,
      sessionId,
      phase: result.outcome === 'all-attempts-failed' ? 'coverage-failed-review' : 'sheet-updated'
    })
    return this.toSession(this.requireRow(db, projectId, sessionId))
  }

  /** The human override for a coverage view the judge never passed (or any
   *  landed coverage view): accept the image in place as-is. Retry stays
   *  generateCoverage — this is the "your eye decides: keep it" half. */
  reviewCoverage(
    projectId: string,
    sessionId: string,
    key: string,
    viewLabel: string,
    input: { verdict: 'approve'; revisionId?: string }
  ): OnboardingSession {
    // 'approve' is the only verdict today (retry = generateCoverage); the
    // parameter keeps the channel shape ready for more.
    void input
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.requireRow(db, projectId, sessionId)
    this.requireActive(row)
    const state = this.parseState(row)
    const proposal = this.requireApprovedProposal(state, 'locations', key)
    const coverage = proposal.coverageViews.find(
      ({ label }) => normalizedName(label) === normalizedName(viewLabel)
    )
    if (!coverage?.viewId) {
      throw new AppError('NOT_FOUND', `Coverage view ${viewLabel} was not found`)
    }
    const view = this.findEntityView(projectId, 'locations', coverage.viewId)
    const revisionId = input.revisionId ?? coverage.selectedRevisionId ?? view.activeRevisionId
    if (!revisionId) throw new AppError('CONFLICT', 'The coverage view has no image to accept yet')
    this.options.entities.setViewActiveRevision(projectId, coverage.viewId, revisionId)
    coverage.selectedRevisionId = revisionId
    coverage.imageStatus = 'approved'
    this.saveState(db, sessionId, state)
    this.options.emit({ projectId, sessionId, phase: 'sheet-updated' })
    return this.toSession(this.requireRow(db, projectId, sessionId))
  }

  handleViewGenerationOutcome(outcome: EntityViewGenerationOutcome): void {
    try {
      const row = this.findActiveRow(outcome.projectId)
      if (row) this.applyViewGenerationOutcome(row, outcome)
    } catch (error) {
      this.options.logger.error('Onboarding view generation outcome handling failed', {
        projectId: outcome.projectId,
        viewId: outcome.viewId,
        jobId: outcome.jobId,
        error: error instanceof Error ? error.message : String(error)
      })
    }
    const pending = this.pendingViewGenerations.get(outcome.jobId)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pendingViewGenerations.delete(outcome.jobId)
    if (outcome.outcome === 'succeeded' && outcome.revisionId) {
      pending.resolve(outcome.revisionId)
    } else {
      pending.reject(
        new AppError(
          'INTERNAL',
          outcome.outcome === 'succeeded'
            ? `Entity view job ${outcome.jobId} completed without a revision`
            : `Entity view job ${outcome.jobId} ${outcome.outcome}`
        )
      )
    }
  }

  command(projectId: string, sessionId: string, command: OnboardingCommand): OnboardingSession {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.requireRow(db, projectId, sessionId)
    if (command.type === 'session.resume') {
      if (row.status !== 'archived')
        throw new AppError('CONFLICT', 'Only an archived session can resume')
      if (this.findActiveRow(projectId))
        throw new AppError('CONFLICT', 'Another onboarding session is active')
      db.prepare(
        "UPDATE onboarding_sessions SET status = 'active', updated_at = ? WHERE id = ?"
      ).run(new Date().toISOString(), sessionId)
      this.options.emit({ projectId, sessionId, phase: 'updated' })
      return this.get(projectId)!
    }
    this.requireActive(row)
    if (command.type === 'bible.update') {
      const state = this.parseState(row)
      if (!state.filmBible) throw new AppError('CONFLICT', 'No film bible to edit')
      state.filmBible = filmBibleSchema.parse({ ...state.filmBible, ...command.patch })
      state.editedBibleKeys = [
        ...new Set([...state.editedBibleKeys, ...Object.keys(command.patch)])
      ]
      this.saveState(db, sessionId, state)
    } else if (command.type === 'story.update') {
      const story = command.story.trim()
      if (!story) throw new AppError('INVALID_INPUT', 'Story cannot be empty')
      this.saveStory(db, sessionId, story)
    } else if (command.type === 'stage.advance' || command.type === 'stage.skip') {
      const target = command.type === 'stage.advance' ? command.to : command.stage
      this.assertCanSetStage(row.stage, target)
      this.saveStage(db, sessionId, target)
    } else {
      const state = this.parseState(row)
      if (command.type === 'anchor.set') {
        state.styleAnchorRevisionId = command.revisionId
      } else if (command.type === 'proposal.add') {
        if (!command.name.trim() || !command.description.trim()) {
          throw new AppError('INVALID_INPUT', 'Proposal name and description are required')
        }
        state[command.kind].push(
          this.newProposal({ name: command.name, description: command.description })
        )
      } else {
        const proposal = this.requireProposal(state, command.kind, command.key)
        if (command.type === 'proposal.discard') {
          proposal.status = 'discarded'
        } else {
          if (command.patch.name !== undefined && !command.patch.name.trim()) {
            throw new AppError('INVALID_INPUT', 'Proposal name cannot be empty')
          }
          if (command.patch.description !== undefined && !command.patch.description.trim()) {
            throw new AppError('INVALID_INPUT', 'Proposal description cannot be empty')
          }
          Object.assign(proposal, command.patch)
          if (command.kind === 'props') {
            // Props cannot accidentally acquire character-only voice state
            // through the generic proposal patch command.
            proposal.speaks = false
            proposal.voiceProfile = null
          }
          if (proposal.entityId && command.patch.description !== undefined) {
            this.options.entities.setDescription(
              projectId,
              proposal.entityId,
              command.patch.description
            )
          }
        }
      }
      this.saveState(db, sessionId, state)
    }
    this.options.emit({ projectId, sessionId, phase: 'updated' })
    return this.toSession(this.requireRow(db, projectId, sessionId))
  }

  discard(projectId: string, sessionId: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const changed = db
      .prepare(
        `UPDATE onboarding_sessions SET status = 'archived', updated_at = ?
         WHERE id = ? AND project_id = ? AND status = 'active'`
      )
      .run(new Date().toISOString(), sessionId, projectId).changes
    if (!changed) throw new AppError('NOT_FOUND', `Onboarding session ${sessionId} is not active`)
    this.options.emit({ projectId, sessionId, phase: 'updated' })
  }

  private async runInterviewTurn(projectId: string, sessionId: string): Promise<OnboardingSession> {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.requireRow(db, projectId, sessionId)
    this.requireActive(row)
    try {
      const prompts = buildInterviewPrompts(this.promptInput(projectId, row))
      const response = await this.llm.submitAndWait(
        row.model_id,
        prompts.systemPrompt,
        prompts.userPrompt,
        { temperature: 0.5, maxTokens: 2000, timeoutMs: 5 * 60 * 1000 }
      )
      const current = this.requireRow(db, projectId, sessionId)
      const transcript = this.parseTranscript(current)
      transcript.push({
        role: 'assistant',
        text: response.output.trim(),
        at: new Date().toISOString(),
        stage: row.stage
      })
      this.saveTranscript(db, sessionId, transcript)
      this.options.emit({ projectId, sessionId, phase: 'turn-complete' })
      return this.toSession(this.requireRow(db, projectId, sessionId))
    } catch (error) {
      this.options.emit({ projectId, sessionId, phase: 'failed' })
      throw error
    }
  }

  private newProposal(
    input: Pick<OnboardingProposal, 'name' | 'description'> &
      Partial<Pick<OnboardingProposal, 'speaks' | 'voiceProfile' | 'coverageLabels'>>
  ): OnboardingProposal {
    return {
      key: randomUUID(),
      name: input.name.trim(),
      description: input.description.trim(),
      status: 'proposed',
      speaks: input.speaks ?? false,
      voiceProfile: input.voiceProfile ?? null,
      coverageLabels: (input.coverageLabels ?? []).map((label) => label.trim()).filter(Boolean),
      entityId: null,
      sheet: {
        viewId: null,
        imageStatus: 'none',
        approvedRevisionId: null,
        attempts: []
      },
      sheetBuild: null,
      coverageViews: []
    }
  }

  private renderHandoffMessage(bible: FilmBible, state: OnboardingState): string {
    const lines = [
      'Film bible:',
      `- Genre: ${bible.genre}`,
      `- Audience: ${bible.audience}`,
      `- Tone: ${bible.tone}`,
      `- Visual style: ${bible.visualStyle}`,
      `- Themes: ${bible.themes.length ? bible.themes.join(', ') : '(none)'}`,
      `- Format: ${bible.aspectRatio ?? 'unspecified aspect ratio'}, target duration ${bible.targetDurationSeconds ?? 'unspecified'} seconds`
    ]
    if (bible.notes) lines.push(`- Notes: ${bible.notes}`)

    const cast = state.characters
      .filter(({ status }) => status === 'approved')
      .map(({ name, description }) => `${name} — ${description}.`)
    const locations = state.locations
      .filter(({ status }) => status === 'approved')
      .map(({ name, description }) => `${name} — ${description}.`)
    const props = state.props
      .filter(({ status }) => status === 'approved')
      .map(({ name, description }) => `${name} — ${description}.`)
    if (cast.length || locations.length || props.length) lines.push('')
    if (cast.length) lines.push(`Cast: ${cast.join(' ')}`)
    if (locations.length) lines.push(`Locations: ${locations.join(' ')}`)
    if (props.length) lines.push(`Props: ${props.join(' ')}`)
    return lines.join('\n')
  }

  private entityNamesForProposalKind(projectId: string, kind: ProposalKind): string[] {
    return this.options.entities
      .list(projectId, proposalKindToReferenceEntityType[kind])
      .map(({ entity }) => entity.name)
  }

  private requireProposal(
    state: OnboardingState,
    kind: ProposalKind,
    key: string
  ): OnboardingProposal {
    const proposal = state[kind].find((item) => item.key === key)
    if (!proposal) throw new AppError('NOT_FOUND', `Onboarding proposal ${key} was not found`)
    return proposal
  }

  private requireApprovedProposal(
    state: OnboardingState,
    kind: ProposalKind,
    key: string
  ): OnboardingProposal {
    const proposal = this.requireProposal(state, kind, key)
    if (proposal.status !== 'approved' || !proposal.entityId || !proposal.sheet.viewId) {
      throw new AppError('CONFLICT', `Proposal ${key} must be approved first`)
    }
    return proposal
  }

  private findEntityView(projectId: string, kind: ProposalKind, viewId: string) {
    const view = this.options.entities
      .list(projectId, proposalKindToReferenceEntityType[kind])
      .flatMap(({ views }) => views)
      .find(({ id }) => id === viewId)
    if (!view) throw new AppError('NOT_FOUND', `Entity view ${viewId} was not found`)
    return view
  }

  private revisionSharesViewLineage(
    projectId: string,
    viewId: string,
    revisionId: string
  ): boolean {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = db
      .prepare(
        `SELECT active.asset_id AS active_asset_id, anchor.asset_id AS anchor_asset_id
         FROM entity_views ev
         LEFT JOIN asset_revisions active ON active.id = ev.active_revision_id
         LEFT JOIN asset_revisions anchor ON anchor.id = ?
         WHERE ev.id = ?`
      )
      .get<{ active_asset_id: string | null; anchor_asset_id: string | null }>(revisionId, viewId)
    return Boolean(row?.active_asset_id && row.active_asset_id === row.anchor_asset_id)
  }

  private styleText(projectId: string, state: OnboardingState): string {
    return state.filmBible
      ? buildStyleText(state.filmBible)
      : this.options.session.getSnapshot(projectId).project.promptText
  }

  private findActiveRow(projectId: string): OnboardingRow | null {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    return (
      db
        .prepare(
          `SELECT * FROM onboarding_sessions
           WHERE project_id = ? AND status = 'active'
           ORDER BY updated_at DESC, id DESC LIMIT 1`
        )
        .get<OnboardingRow>(projectId) ?? null
    )
  }

  private applyViewGenerationOutcome(
    row: OnboardingRow,
    outcome: EntityViewGenerationOutcome
  ): void {
    const { db } = this.options.session.getOpenProjectContext(outcome.projectId)
    const state = this.parseState(row)
    let matched:
      | {
          proposal: OnboardingProposal
          sheet: Pick<OnboardingProposal['sheet'], 'imageStatus' | 'attempts'>
          kind: ProposalKind
        }
      | undefined
    for (const kind of proposalKindSchema.options) {
      for (const proposal of state[kind]) {
        if (proposal.sheet.viewId === outcome.viewId) {
          const latest = proposal.sheet.attempts.at(-1)
          if (latest?.jobId === outcome.jobId && latest.revisionId === null) {
            matched = { proposal, sheet: proposal.sheet, kind }
            break
          }
        }
        const coverage = proposal.coverageViews.find(({ viewId, attempts }) => {
          const latest = attempts.at(-1)
          return (
            viewId === outcome.viewId &&
            latest?.jobId === outcome.jobId &&
            latest.revisionId === null
          )
        })
        if (coverage) {
          matched = { proposal, sheet: coverage, kind }
          break
        }
      }
      if (matched) break
    }
    if (!matched) return
    const attempt = matched.sheet.attempts.at(-1)!
    if (outcome.outcome === 'succeeded' && outcome.revisionId) {
      attempt.revisionId = outcome.revisionId
      matched.sheet.imageStatus = this.activeCoverageRuns.has(
        `${outcome.projectId}:${outcome.viewId}`
      )
        ? 'generating'
        : 'ready'
    } else {
      matched.sheet.imageStatus = 'failed'
    }
    this.saveState(db, row.id, state)
    this.options.emit({ projectId: outcome.projectId, sessionId: row.id, phase: 'sheet-updated' })
    if (
      outcome.outcome === 'succeeded' &&
      outcome.revisionId &&
      matched.sheet === matched.proposal.sheet
    ) {
      const judging = this.judgeSheetAttempt(
        outcome.projectId,
        row.id,
        matched.kind,
        matched.proposal.key,
        outcome.jobId,
        outcome.revisionId
      )
      if (this.options.work) void this.options.work.track(outcome.projectId, judging)
      else void judging
    }
  }

  async judgeImage(
    projectId: string,
    sessionId: string,
    kind: ProposalKind,
    key: string,
    revisionId: string
  ): Promise<OnboardingSession> {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.requireRow(db, projectId, sessionId)
    this.requireActive(row)
    const proposal = this.requireApprovedProposal(this.parseState(row), kind, key)
    if (!this.revisionSharesViewLineage(projectId, proposal.sheet.viewId!, revisionId)) {
      throw new AppError('INVALID_INPUT', 'The review image does not belong to this view')
    }
    // Reconcile imported revisions before recording the advisory result.
    this.get(projectId)
    const attempt = this.requireProposal(
      this.parseState(this.requireRow(db, projectId, sessionId)),
      kind,
      key
    ).sheet.attempts.find((item) => item.revisionId === revisionId)
    if (!attempt) throw new AppError('NOT_FOUND', 'Review image was not found')
    await this.judgeSheetAttempt(projectId, sessionId, kind, key, attempt.jobId, revisionId, true)
    return this.toSession(this.requireRow(db, projectId, sessionId))
  }

  private async judgeSheetAttempt(
    projectId: string,
    sessionId: string,
    kind: ProposalKind,
    key: string,
    jobId: string,
    revisionId: string,
    propagateError = false
  ): Promise<void> {
    try {
      const active = this.findActiveRow(projectId)
      if (!active || active.id !== sessionId) return
      const state = this.parseState(active)
      const proposal = this.requireProposal(state, kind, key)
      const referenceRevisionIds =
        state.styleAnchorRevisionId && state.styleAnchorRevisionId !== revisionId
          ? [state.styleAnchorRevisionId]
          : []
      const judgement = await this.options.imageJudge.judgeImage(projectId, {
        candidateRevisionId: revisionId,
        brief: [proposal.description, this.styleText(projectId, state)]
          .filter(Boolean)
          .join('\n\n'),
        referenceRevisionIds,
        rubricKind: kind === 'characters' ? 'character-sheet' : 'location-master'
      })
      const current = this.findActiveRow(projectId)
      if (!current || current.id !== sessionId) return
      const currentState = this.parseState(current)
      const currentProposal = this.requireProposal(currentState, kind, key)
      const attempt = currentProposal.sheet.attempts.find(
        (item) => item.jobId === jobId && item.revisionId === revisionId
      )
      if (!attempt) return
      attempt.judgementScore = judgement.score
      attempt.judgementIssues = judgement.issues
      attempt.judgementError = judgement.errorMessage
      const { db } = this.options.session.getOpenProjectContext(projectId)
      this.saveState(db, sessionId, currentState)
      this.options.emit({ projectId, sessionId, phase: 'sheet-updated' })
    } catch (error) {
      if (propagateError) throw error
      this.options.logger.error('Onboarding sheet advisory judge failed', {
        projectId,
        sessionId,
        jobId,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  private awaitViewGeneration(jobId: string, timeoutMs = 10 * 60_000): Promise<string> {
    if (this.pendingViewGenerations.has(jobId)) {
      throw new AppError('CONFLICT', `Entity view job ${jobId} is already being awaited`)
    }
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingViewGenerations.delete(jobId)
        reject(new AppError('INTERNAL', `Entity view job ${jobId} timed out`))
      }, timeoutMs)
      this.pendingViewGenerations.set(jobId, { resolve, reject, timer })
    })
  }

  private persistCoverageAttempt(
    projectId: string,
    sessionId: string,
    key: string,
    viewId: string,
    attempt: JudgedAttempt,
    critiques: Map<string, string | null>
  ): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.requireRow(db, projectId, sessionId)
    const state = this.parseState(row)
    const proposal = this.requireApprovedProposal(state, 'locations', key)
    const coverage = proposal.coverageViews.find((item) => item.viewId === viewId)
    if (!coverage) throw new AppError('NOT_FOUND', `Coverage view ${viewId} was not found`)
    const existing = coverage.attempts.find(({ jobId }) => jobId === attempt.jobId)
    if (existing) {
      existing.revisionId = attempt.revisionId
      existing.judgementScore = attempt.judgement?.score ?? null
    } else {
      coverage.attempts.push({
        jobId: attempt.jobId,
        revisionId: attempt.revisionId,
        critique: critiques.get(attempt.jobId) ?? null,
        judgementScore: attempt.judgement?.score ?? null,
        at: new Date().toISOString()
      })
    }
    coverage.imageStatus = this.activeCoverageRuns.has(`${projectId}:${viewId}`)
      ? 'generating'
      : 'ready'
    this.saveState(db, sessionId, state)
    this.options.emit({ projectId, sessionId, phase: 'sheet-updated' })
  }

  private promptInput(projectId: string, row: OnboardingRow): OnboardingPromptInput {
    const snapshot = this.options.session.getSnapshot(projectId)
    const families = this.options.catalog.listFamilies().filter((family) => family.enabled)
    const modelContext = (familyId: string | null | undefined) => {
      if (!familyId) return undefined
      const family = this.options.catalog.getFamilyLite(familyId)
      return family?.promptGuide?.trim()
        ? { name: family.displayName, guide: family.promptGuide }
        : undefined
    }
    const entities = (['character', 'location', 'prop'] as const).flatMap((type) =>
      this.options.entities.list(projectId, type).map(({ entity }) => ({
        name: entity.name,
        type,
        description: entity.description
      }))
    )
    const guidance = (
      this.options.settings.get<string>(SCREENWRITING_GUIDANCE_SETTING) ??
      DEFAULT_SCREENWRITING_GUIDANCE
    ).trim()
    const videoModel = modelContext(snapshot.project.defaultSettings.videoModelFamilyId)
    const imageModel = modelContext(snapshot.project.defaultSettings.imageModelFamilyId)
    return {
      story: row.story,
      transcript: this.parseTranscript(row).map(({ role, text }) => ({ role, text })),
      projectStyleText: snapshot.project.promptText,
      defaults: snapshot.project.defaultSettings,
      entities,
      availableVideoModels: families
        .filter((family) => family.mediaType === 'video')
        .map((family) => family.displayName),
      availableImageModels: families
        .filter((family) => family.mediaType === 'image')
        .map((family) => family.displayName),
      ...(guidance ? { screenwritingGuidance: guidance } : {}),
      ...(videoModel ? { videoModel } : {}),
      ...(imageModel ? { imageModel } : {})
    }
  }

  private validateStory(story: string, modelId: string): void {
    if (!story.trim()) throw new AppError('INVALID_INPUT', 'Story cannot be empty')
    if (story.length > MAX_STORY_CHARS) {
      throw new AppError(
        'INVALID_INPUT',
        `Story exceeds ${MAX_STORY_CHARS} characters; split it into smaller parts`
      )
    }
    if (!modelId.trim()) throw new AppError('INVALID_INPUT', 'Storyboard model id cannot be empty')
  }

  private requireActive(row: OnboardingRow): void {
    if (row.status !== 'active') {
      throw new AppError('CONFLICT', `Onboarding session is ${row.status}, not active`)
    }
  }

  private assertCanSetStage(current: OnboardingStage, target: OnboardingStage): void {
    if (current === 'breakdown' && target !== 'breakdown') {
      throw new AppError('CONFLICT', 'Cannot move out of the breakdown stage')
    }
  }

  private requireRow(db: Database, projectId: string, sessionId: string): OnboardingRow {
    const row = db
      .prepare('SELECT * FROM onboarding_sessions WHERE id = ? AND project_id = ?')
      .get<OnboardingRow>(sessionId, projectId)
    if (!row) throw new AppError('NOT_FOUND', `Onboarding session ${sessionId} was not found`)
    return row
  }

  private parseTranscript(row: OnboardingRow): OnboardingMessage[] {
    try {
      const parsed = onboardingMessageSchema.array().safeParse(JSON.parse(row.transcript))
      if (parsed.success) return parsed.data
      throw parsed.error
    } catch (error) {
      this.options.logger.warn('Ignoring corrupt onboarding transcript', {
        sessionId: row.id,
        error: error instanceof Error ? error.message : String(error)
      })
      return []
    }
  }

  private parseState(row: OnboardingRow): OnboardingState {
    try {
      const raw = JSON.parse(row.state) as Record<string, unknown>
      const state = onboardingStateSchema.parse(raw)
      // Older sessions only kept edited flags in renderer preferences. Preserve
      // their existing bible rather than guessing which rulings were manual.
      if (!('editedBibleKeys' in raw) && state.filmBible)
        state.editedBibleKeys = Object.keys(state.filmBible)
      return state
    } catch (error) {
      throw new AppError('INTERNAL', `Onboarding session ${row.id} has corrupt state`, {
        cause: error instanceof Error ? error.message : String(error)
      })
    }
  }

  private saveTranscript(db: Database, sessionId: string, transcript: OnboardingMessage[]): void {
    db.prepare('UPDATE onboarding_sessions SET transcript = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(transcript),
      new Date().toISOString(),
      sessionId
    )
  }

  private saveState(db: Database, sessionId: string, state: OnboardingState): void {
    const validated = onboardingStateSchema.parse(state)
    db.prepare('UPDATE onboarding_sessions SET state = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(validated),
      new Date().toISOString(),
      sessionId
    )
  }

  private saveStage(db: Database, sessionId: string, stage: OnboardingStage): void {
    db.prepare('UPDATE onboarding_sessions SET stage = ?, updated_at = ? WHERE id = ?').run(
      stage,
      new Date().toISOString(),
      sessionId
    )
  }

  private saveStory(db: Database, sessionId: string, story: string): void {
    db.prepare('UPDATE onboarding_sessions SET story = ?, updated_at = ? WHERE id = ?').run(
      story,
      new Date().toISOString(),
      sessionId
    )
  }

  private toSession(row: OnboardingRow): OnboardingSession {
    return {
      id: row.id,
      projectId: row.project_id,
      status: row.status,
      stage: row.stage,
      story: row.story,
      modelId: row.model_id,
      transcript: this.parseTranscript(row),
      state: this.parseState(row),
      planningSessionId: row.planning_session_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }
}

function normalizedName(value: string): string {
  return value.trim().toLocaleLowerCase()
}
