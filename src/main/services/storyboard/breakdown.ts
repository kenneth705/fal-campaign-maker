import { assertCoverageSettled, copySceneCoverage } from './copy-coverage'
import { randomUUID } from 'node:crypto'
import type { ProjectSnapshot } from '@shared/domain/hierarchy'
import { AppError } from '@shared/ipc/envelope'
import { initialKeys } from '@shared/util/order-key'
import {
  DEFAULT_SCREENWRITING_GUIDANCE,
  MAX_STORY_CHARS,
  plannedRuntime,
  SCREENWRITING_GUIDANCE_SETTING,
  type LlmBreakdown,
  type StoryboardDraft,
  type StoryboardEntityTag
} from '@shared/domain/storyboard'
import {
  buildBreakdownPrompts,
  type BreakdownPromptInput,
  type ModelPromptContext,
  type PlanningTranscriptMessage
} from '../storyboard-prompt'
import { carryOverKey, type EntityRosterItem, type StoryboardServiceOptions } from './drafts'
import type { StoryboardDrafts } from './drafts'
import { JsonRetryError, MAX_COMPLETION_TOKENS, type StoryboardLlm } from './llm'
import type { StoryboardPlanning } from './planning'

/** Carry-over across a revision: clips the model reproduced unchanged keep
 *  their generated image and mention documents (user-added @mentions). */
export type ImageCarryOver = Map<
  string,
  {
    revisionId: string | null
    videoPrompt: string
    videoPromptDocument: string | null
    imagePromptDocument: string | null
  }
>

interface RevisionScope {
  actIndex: number
  affectedActIndexes: number[]
  completedActIndexes: number[]
  frozenBreakdown: LlmBreakdown
  originalDraft: StoryboardDraft
}

const formatCompactRuntime = (totalSeconds: number): string =>
  `${Math.floor(totalSeconds / 60)}m${totalSeconds % 60}s`

export class StoryboardBreakdown {
  constructor(
    private readonly options: StoryboardServiceOptions,
    private readonly drafts: StoryboardDrafts,
    private readonly llm: StoryboardLlm,
    private readonly planning: StoryboardPlanning,
    private readonly inflightBreakdowns: Set<string>
  ) {}

  startBreakdown(
    projectId: string,
    story: string,
    modelId: string,
    opts: {
      planningSessionId?: string
      imageFamilyId?: string
      videoFamilyId?: string
      targetFilmDurationSeconds?: number
    } = {}
  ): { draftId: string } {
    const { planningSessionId, imageFamilyId, videoFamilyId, targetFilmDurationSeconds } = opts
    this.validateStoryInput(story, modelId)
    if (
      targetFilmDurationSeconds !== undefined &&
      (!Number.isInteger(targetFilmDurationSeconds) || targetFilmDurationSeconds <= 0)
    ) {
      throw new AppError(
        'INVALID_INPUT',
        'Film runtime target must be a positive whole number of seconds'
      )
    }
    const { db } = this.options.session.getOpenProjectContext(projectId)
    let transcript: PlanningTranscriptMessage[] = []
    if (planningSessionId) {
      const session = this.planning.requirePlanningRow(db, projectId, planningSessionId)
      if (session.status !== 'active') {
        throw new AppError('CONFLICT', `Planning session is ${session.status}, not active`)
      }
      transcript = this.planning.parseTranscript(session)
    }
    this.assertNoGeneratingDraft(db, projectId)
    const draftId = randomUUID()
    const timestamp = new Date().toISOString()
    db.transaction(() => {
      db.prepare(
        `UPDATE storyboard_drafts SET status = 'archived', updated_at = ?
         WHERE project_id = ? AND status = 'failed'`
      ).run(timestamp, projectId)
      db.prepare(
        `INSERT INTO storyboard_drafts
           (id, project_id, status, source_story, model_id, planning_session_id, image_family_id,
            video_family_id, target_film_duration_seconds, created_at, updated_at)
         VALUES (?, ?, 'generating', ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        draftId,
        projectId,
        story,
        modelId,
        planningSessionId ?? null,
        imageFamilyId ?? null,
        videoFamilyId ?? null,
        targetFilmDurationSeconds ?? null,
        timestamp,
        timestamp
      )
      if (planningSessionId) {
        db.prepare(
          `UPDATE storyboard_planning_sessions SET status = 'consumed', updated_at = ? WHERE id = ?`
        ).run(timestamp, planningSessionId)
      }
    })
    this.options.emit({ projectId, draftId, phase: 'breakdown-started' })
    this.inflightBreakdowns.add(draftId)
    const task = this.runBreakdown(projectId, draftId, story, modelId, {
      transcript,
      ...(imageFamilyId ? { imageFamilyId } : {}),
      ...(videoFamilyId ? { videoFamilyId } : {}),
      ...(targetFilmDurationSeconds ? { targetFilmDurationSeconds } : {})
    })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error)
        this.markBreakdownFailed(projectId, draftId, message, null)
      })
      .finally(() => this.inflightBreakdowns.delete(draftId))
    if (this.options.work) void this.options.work.track(projectId, task)
    return { draftId }
  }

  expandTowardTarget(
    projectId: string,
    targetFilmDurationSeconds?: number,
    actId?: string
  ): { draftId: string } {
    const active = this.drafts.getDraft(projectId)
    if (!active) throw new AppError('NOT_FOUND', 'No active storyboard draft')
    if (active.status === 'failed' && active.revisedFromDraftId && this.options.operations) {
      const prior = this.options.operations
        .list(projectId)
        .find(
          (operation) =>
            operation.targetId === active.id && operation.kind === 'storyboard-breakdown'
        )
      const scope = prior?.input.scope as RevisionScope | undefined
      const working = prior?.result.workingBreakdown as LlmBreakdown | undefined
      const completed = prior?.result.completedActIndexes as number[] | undefined
      if (scope && working && completed) {
        return this.revise(
          projectId,
          active.revisedFromDraftId,
          active.revisionFeedback ?? 'Continue the interrupted expansion.',
          undefined,
          {
            ...scope,
            frozenBreakdown: working,
            completedActIndexes: completed
          }
        )
      }
    }

    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.drafts.requireDraftRow(db, projectId, active.id)
    if (row.status !== 'ready' && row.status !== 'applied') {
      throw new AppError(
        'CONFLICT',
        `Only a ready or applied draft can be revised (currently ${row.status})`
      )
    }
    // A caller-supplied target adopts drafts that predate the target column (or
    // re-aims an existing one): persist it on THIS row first — revise's
    // carry-over then copies it onto the expansion draft like any other target.
    if (targetFilmDurationSeconds != null) {
      db.prepare(
        `UPDATE storyboard_drafts SET target_film_duration_seconds = ?, updated_at = ? WHERE id = ?`
      ).run(targetFilmDurationSeconds, new Date().toISOString(), row.id)
      row.target_film_duration_seconds = targetFilmDurationSeconds
    }
    const target = row.target_film_duration_seconds
    if (target == null) {
      throw new AppError(
        'INVALID_INPUT',
        'This breakdown has no runtime target — set one in onboarding or when starting the breakdown'
      )
    }
    this.assertNoGeneratingDraft(db, projectId)
    const current = this.drafts.loadDraft(db, row)
    const runtime = plannedRuntime(current)
    const lowerBound = Math.round(target * 0.9)
    const upperBound = Math.round(target * 1.1)
    if (runtime.totalSeconds >= lowerBound && runtime.totalSeconds <= upperBound) {
      throw new AppError(
        'INVALID_INPUT',
        `Already within 10% of the runtime target — no expansion needed (planned ${runtime.totalSeconds}s; target ${target}s; acceptable ${lowerBound}–${upperBound}s)`
      )
    }

    const actLines = current.acts.map((act) => {
      const actRuntime = plannedRuntime({ acts: [act] })
      const clips = `${actRuntime.clipCount} clip${actRuntime.clipCount === 1 ? '' : 's'}`
      return `- ${act.title}: ${clips}, ${formatCompactRuntime(actRuntime.totalSeconds)}`
    })
    const difference = target - runtime.totalSeconds
    const adjustment = difference >= 0 ? `add ~${difference}s` : `remove ~${Math.abs(difference)}s`
    const feedback = [
      'Expand this breakdown toward its film runtime target.',
      '',
      'Current planned runtime by act:',
      ...actLines,
      `Total ${formatCompactRuntime(runtime.totalSeconds)} of a ${formatCompactRuntime(target)} target — ${adjustment} to reach it.`,
      '',
      'Restore omitted causal beats and setups, expand acts proportionally, one beat per clip at 8–15s.'
    ].join('\n')
    return this.revise(projectId, row.id, feedback, actId, actId ? undefined : { expandAll: true })
  }

  revise(
    projectId: string,
    draftId: string,
    feedback: string,
    actId?: string,
    expansion?: RevisionScope | { expandAll: true }
  ): { draftId: string } {
    if (!feedback.trim()) throw new AppError('INVALID_INPUT', 'Describe what should change')
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.drafts.requireDraftRow(db, projectId, draftId)
    // Revising an APPLIED board is the normal flow (always-live board): the
    // board stays materialized while the revision generates; accepting the
    // revision reconciles it onto the live slots, declining restores this one.
    if (row.status !== 'ready' && row.status !== 'applied') {
      throw new AppError(
        'CONFLICT',
        `Only a ready or applied draft can be revised (currently ${row.status})`
      )
    }
    this.assertNoGeneratingDraft(db, projectId)
    const current = this.drafts.loadDraft(db, row)
    // Serialize the CURRENT tree (including manual edits), not the raw LLM output.
    const frozenBreakdown = this.toLlmShape(current)
    const actIndex = actId ? current.acts.findIndex((act) => act.id === actId) : -1
    if (actId && actIndex < 0)
      throw new AppError('NOT_FOUND', 'The requested act is not in this storyboard')
    const scope: RevisionScope | undefined =
      expansion && 'frozenBreakdown' in expansion
        ? expansion
        : actId || expansion
          ? {
              actIndex: actId ? actIndex : 0,
              affectedActIndexes: actId ? [actIndex] : current.acts.map((_act, index) => index),
              completedActIndexes: [],
              frozenBreakdown,
              originalDraft: current
            }
          : undefined
    if (scope)
      for (const [index, act] of current.acts.entries()) {
        if (!scope.affectedActIndexes.includes(index))
          for (const scene of act.scenes) assertCoverageSettled(db, scene.id)
      }
    const currentJson = JSON.stringify(
      scope
        ? {
            acts: [
              scope.frozenBreakdown.acts[
                scope.affectedActIndexes.find(
                  (index) => !scope.completedActIndexes.includes(index)
                ) ?? scope.actIndex
              ]
            ]
          }
        : frozenBreakdown
    )
    const scopedFeedback = scope
      ? `Revise only the supplied act. Return exactly one act in the acts array. Other acts are preserved by the application.\n\n${feedback}`
      : feedback
    const carryOver: ImageCarryOver = new Map()
    for (const act of current.acts)
      for (const scene of act.scenes)
        for (const clip of scene.clips) {
          carryOver.set(carryOverKey(clip.title, clip.imagePrompt), {
            revisionId:
              clip.imageStatus === 'ready' && clip.imageAssetRevisionId
                ? clip.imageAssetRevisionId
                : null,
            videoPrompt: clip.videoPrompt,
            videoPromptDocument: JSON.stringify(clip.videoPromptDocument),
            imagePromptDocument: JSON.stringify(clip.imagePromptDocument)
          })
        }
    const transcript = row.planning_session_id
      ? this.planning.parseTranscript(
          this.planning.requirePlanningRow(db, projectId, row.planning_session_id)
        )
      : []
    const newDraftId = randomUUID()
    const timestamp = new Date().toISOString()
    db.transaction(() => {
      db.prepare(
        `INSERT INTO storyboard_drafts
           (id, project_id, status, source_story, model_id, planning_session_id, image_family_id,
            video_family_id, target_film_duration_seconds, revision_feedback,
            revised_from_draft_id, created_at, updated_at)
         VALUES (?, ?, 'generating', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        newDraftId,
        projectId,
        row.source_story,
        row.model_id,
        row.planning_session_id,
        row.image_family_id,
        row.video_family_id,
        row.target_film_duration_seconds,
        feedback,
        draftId,
        timestamp,
        timestamp
      )
    })
    this.options.emit({ projectId, draftId: newDraftId, phase: 'breakdown-started' })
    this.inflightBreakdowns.add(newDraftId)
    const task = this.runBreakdown(projectId, newDraftId, row.source_story, row.model_id, {
      transcript,
      revision: { currentBreakdownJson: currentJson, feedback: scopedFeedback },
      ...(scope ? { scope } : {}),
      carryOver,
      ...(row.image_family_id ? { imageFamilyId: row.image_family_id } : {}),
      ...(row.video_family_id ? { videoFamilyId: row.video_family_id } : {}),
      ...(row.target_film_duration_seconds
        ? { targetFilmDurationSeconds: row.target_film_duration_seconds }
        : {})
    })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error)
        this.markBreakdownFailed(projectId, newDraftId, message, null)
      })
      .finally(() => this.inflightBreakdowns.delete(newDraftId))
    if (this.options.work) void this.options.work.track(projectId, task)
    return { draftId: newDraftId }
  }

  private assertNoGeneratingDraft(db: import('../../db/driver').Database, projectId: string): void {
    if (
      db
        .prepare("SELECT id FROM storyboard_drafts WHERE project_id = ? AND status = 'generating'")
        .get(projectId)
    ) {
      throw new AppError('CONFLICT', 'A storyboard breakdown is already running for this project')
    }
  }

  validateStoryInput(story: string, modelId: string): void {
    if (!story.trim()) throw new AppError('INVALID_INPUT', 'Story cannot be empty')
    if (story.length > MAX_STORY_CHARS) {
      throw new AppError(
        'INVALID_INPUT',
        `Story exceeds ${MAX_STORY_CHARS} characters; split it into smaller parts`
      )
    }
    if (!modelId.trim()) throw new AppError('INVALID_INPUT', 'Storyboard model id cannot be empty')
  }

  /** Current draft tree in the LLM breakdown JSON shape (for revision prompts). */
  toLlmShape(draft: StoryboardDraft): LlmBreakdown {
    return {
      acts: draft.acts.map((act) => ({
        title: act.title,
        summary: act.summary,
        scenes: act.scenes.map((scene) => ({
          title: scene.title,
          description: scene.description,
          clips: scene.clips.map((clip) => ({
            title: clip.title,
            videoPrompt: clip.videoPrompt,
            imagePrompt: clip.imagePrompt,
            imageRole: clip.imageRole,
            characters: clip.entityTags
              .filter((t) => t.entityType === 'character')
              .map((t) => t.name),
            locations: clip.entityTags
              .filter((t) => t.entityType === 'location')
              .map((t) => t.name),
            props: clip.entityTags.filter((t) => t.entityType === 'prop').map((t) => t.name),
            ...(clip.dialogue ? { dialogue: clip.dialogue } : {}),
            ...(clip.monologue ? { monologue: clip.monologue } : {}),
            ...(clip.durationSeconds != null ? { durationSeconds: clip.durationSeconds } : {})
          }))
        }))
      }))
    }
  }

  /** Guide/guidance sections for the LLM prompts: video/image models from the
   *  session/draft's stored picks (falling back to project defaults),
   *  screenwriting guidance from global settings. Unknown or deleted family
   *  ids resolve to nothing — never throw on this path. */
  promptGuidanceContext(
    snapshot: ProjectSnapshot,
    picks: { videoFamilyId?: string | null; imageFamilyId?: string | null } = {}
  ): Pick<
    BreakdownPromptInput,
    'videoModel' | 'imageModel' | 'screenwritingGuidance' | 'videoDurationLimits'
  > {
    const modelFor = (familyId: string | null | undefined): ModelPromptContext | undefined => {
      if (!familyId) return undefined
      const family = this.options.catalog.getFamilyLite(familyId)
      return family?.promptGuide?.trim()
        ? { name: family.displayName, guide: family.promptGuide }
        : undefined
    }
    const videoFamilyId = picks.videoFamilyId ?? snapshot.project.defaultSettings.videoModelFamilyId
    const videoModel = modelFor(videoFamilyId)
    const videoDurationLimits = videoFamilyId
      ? this.options.catalog.durationLimitsFor(videoFamilyId)
      : undefined
    const imageModel = modelFor(
      picks.imageFamilyId ?? snapshot.project.defaultSettings.imageModelFamilyId
    )
    const stored = this.options.settings.get<string>(SCREENWRITING_GUIDANCE_SETTING)
    const guidance = (stored ?? DEFAULT_SCREENWRITING_GUIDANCE).trim()
    return {
      ...(videoModel ? { videoModel } : {}),
      ...(videoDurationLimits ? { videoDurationLimits } : {}),
      ...(imageModel ? { imageModel } : {}),
      ...(guidance ? { screenwritingGuidance: guidance } : {})
    }
  }

  async runBreakdown(
    projectId: string,
    draftId: string,
    story: string,
    modelId: string,
    context: {
      transcript?: PlanningTranscriptMessage[]
      revision?: { currentBreakdownJson: string; feedback: string }
      carryOver?: ImageCarryOver
      scope?: RevisionScope
      imageFamilyId?: string
      videoFamilyId?: string
      targetFilmDurationSeconds?: number
    } = {}
  ): Promise<void> {
    const snapshot = this.options.session.getSnapshot(projectId)
    const roster = this.entityRoster(projectId)
    const prompts = buildBreakdownPrompts({
      story,
      projectStyleText: snapshot.project.promptText,
      defaults: snapshot.project.defaultSettings,
      entities: roster.map(({ name, type, description }) => ({ name, type, description })),
      ...this.promptGuidanceContext(snapshot, {
        imageFamilyId: context.imageFamilyId,
        videoFamilyId: context.videoFamilyId
      }),
      ...(context.transcript?.length ? { planningTranscript: context.transcript } : {}),
      ...(context.revision ? { revision: context.revision } : {}),
      ...(context.targetFilmDurationSeconds
        ? { targetFilmDurationSeconds: context.targetFilmDurationSeconds }
        : {})
    })
    const operation = this.options.operations?.start(projectId, {
      kind: 'storyboard-breakdown',
      targetId: draftId,
      input: {
        modelId,
        story,
        prompts,
        revision: context.revision ?? null,
        roster,
        scope: context.scope ?? null
      }
    })
    if (operation) this.options.operations!.update(projectId, operation.id, { status: 'running' })
    const rawOutputs: string[] = []
    const requestIds: string[] = []
    const completedActIndexes = [...(context.scope?.completedActIndexes ?? [])]
    const workingBreakdown = context.scope
      ? structuredClone(context.scope.frozenBreakdown)
      : undefined
    let result:
      | { data: LlmBreakdown; usage: { inputTokens: number | null; outputTokens: number | null } }
      | undefined
    const progressResult = () => ({
      rawOutputs: [...rawOutputs],
      ...(workingBreakdown
        ? { workingBreakdown, completedActIndexes: [...completedActIndexes] }
        : {}),
      draftId
    })
    try {
      const pendingIndexes = context.scope
        ? context.scope.affectedActIndexes.filter((index) => !completedActIndexes.includes(index))
        : [-1]
      for (const actIndex of pendingIndexes) {
        let userPrompt = prompts.userPrompt
        if (context.scope && workingBreakdown && context.revision) {
          userPrompt = userPrompt.replace(
            context.revision.currentBreakdownJson,
            JSON.stringify({ acts: [workingBreakdown.acts[actIndex]] })
          )
          if (context.targetFilmDurationSeconds && context.scope.affectedActIndexes.length > 1) {
            const total = plannedRuntime(context.scope.originalDraft).totalSeconds
            const actSeconds = plannedRuntime({
              acts: [context.scope.originalDraft.acts[actIndex]!]
            }).totalSeconds
            const target = Math.round(
              context.targetFilmDurationSeconds *
                (total > 0 ? actSeconds / total : 1 / context.scope.originalDraft.acts.length)
            )
            userPrompt += `\n\nThis request covers only act ${actIndex + 1}. Aim for approximately ${target} seconds in this act. Return exactly one act.`
          }
        }
        const attempt = await this.llm.submitJsonWithRetry(
          modelId,
          prompts.systemPrompt,
          userPrompt,
          (raw) => {
            rawOutputs.push(raw)
            this.storeRawAttempt(
              projectId,
              draftId,
              rawOutputs.join('\n\n--- RETRY ATTEMPT ---\n\n')
            )
            if (operation)
              this.options.operations!.update(projectId, operation.id, { result: progressResult() })
            const parsed = this.llm.parseBreakdown(raw)
            if (parsed.success && context.scope && parsed.data.acts.length !== 1)
              return {
                success: false as const,
                error: 'An act revision must return exactly one act'
              }
            return parsed
          },
          {
            onSubmitted: (requestId) => {
              requestIds.push(requestId)
              if (operation)
                this.options.operations!.update(projectId, operation.id, {
                  jobIds: [...requestIds]
                })
            }
          }
        )
        result = attempt
        if (workingBreakdown) {
          workingBreakdown.acts[actIndex] = attempt.data.acts[0]!
          completedActIndexes.push(actIndex)
          if (operation)
            this.options.operations!.update(projectId, operation.id, { result: progressResult() })
        }
      }
      if (!result && !workingBreakdown)
        throw new AppError('CONFLICT', 'No expansion result is available')
      // Preserve the old retry loop's raw-attempt writes before the final
      // successful persist (one write for every preceding failed attempt).
      this.storeFailedAttemptPrefixes(projectId, draftId, rawOutputs, rawOutputs.length - 1)
      const persisted = this.persistBreakdown(
        projectId,
        draftId,
        workingBreakdown ?? result!.data,
        roster,
        rawOutputs.join('\n\n--- RETRY ATTEMPT ---\n\n'),
        result?.usage ?? { inputTokens: null, outputTokens: null },
        context.carryOver,
        context.scope
      )
      if (operation)
        this.options.operations!.update(projectId, operation.id, {
          status: persisted ? 'ready' : 'cancelled',
          result: progressResult()
        })
      if (persisted) this.options.emit({ projectId, draftId, phase: 'breakdown-ready' })
    } catch (error) {
      if (operation)
        this.options.operations!.update(projectId, operation.id, {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
          result: progressResult()
        })
      if (!(error instanceof JsonRetryError)) throw error
      const accumulated = rawOutputs.join('\n\n--- RETRY ATTEMPT ---\n\n')
      // A truncated attempt used to fail before storeRawAttempt; every earlier
      // validation failure was still stored. A normal final failure stored all.
      this.storeFailedAttemptPrefixes(projectId, draftId, rawOutputs, rawOutputs.length)
      if (error.truncated) {
        this.markBreakdownFailed(
          projectId,
          draftId,
          `The breakdown is too large for one pass — the model's output hit the ${MAX_COMPLETION_TOKENS.toLocaleString()}-token limit and was cut off. Split the story into parts, or ask for fewer, denser clips (e.g. via planning or Revise).`,
          accumulated
        )
        return
      }
      this.markBreakdownFailed(
        projectId,
        draftId,
        `The model's output did not match the breakdown format after a retry — nothing was changed. Details: ${error.lastError}`,
        accumulated
      )
    }
  }

  private storeRawAttempt(projectId: string, draftId: string, raw: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    db.prepare(
      `UPDATE storyboard_drafts SET llm_raw_output = ?, updated_at = ?
       WHERE id = ? AND status = 'generating'`
    ).run(raw, new Date().toISOString(), draftId)
  }

  private storeFailedAttemptPrefixes(
    projectId: string,
    draftId: string,
    rawOutputs: string[],
    count: number
  ): void {
    for (let index = 0; index < count; index += 1) {
      this.storeRawAttempt(
        projectId,
        draftId,
        rawOutputs.slice(0, index + 1).join('\n\n--- RETRY ATTEMPT ---\n\n')
      )
    }
  }

  persistBreakdown(
    projectId: string,
    draftId: string,
    breakdown: LlmBreakdown,
    roster: EntityRosterItem[],
    rawOutput: string,
    usage: { inputTokens: number | null; outputTokens: number | null },
    carryOver?: ImageCarryOver,
    scope?: RevisionScope
  ): boolean {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const timestamp = new Date().toISOString()
    const byName = new Map(roster.map((entity) => [entity.name.trim().toLocaleLowerCase(), entity]))
    return db.transaction(() => {
      const current = db
        .prepare('SELECT status FROM storyboard_drafts WHERE id = ? AND project_id = ?')
        .get<{ status: StoryboardDraft['status'] }>(draftId, projectId)
      if (current?.status !== 'generating') return false
      // Image jobs can complete while the model revises another act. Carry the
      // latest image state for unchanged prompts, rather than freezing a queued
      // state whose job has already finished against the predecessor row.
      const latestOriginal = scope
        ? this.drafts.loadDraft(
            db,
            this.drafts.requireDraftRow(db, projectId, scope.originalDraft.id)
          )
        : undefined
      const latestClips = new Map(
        latestOriginal?.acts.flatMap((act) =>
          act.scenes.flatMap((scene) => scene.clips.map((clip) => [clip.id, clip] as const))
        )
      )
      // The predecessor remains usable until its complete replacement is durable.
      db.prepare(
        `UPDATE storyboard_drafts SET status = 'archived', updated_at = ? WHERE project_id = ? AND id != ? AND status != 'archived'`
      ).run(timestamp, projectId, draftId)
      for (const [actIndex, act] of breakdown.acts.entries()) {
        const actId = randomUUID()
        const untouchedAct =
          scope && !scope.affectedActIndexes.includes(actIndex)
            ? scope.originalDraft.acts[actIndex]
            : undefined
        db.prepare(
          `INSERT INTO storyboard_acts (id, draft_id, title, summary, order_key, applied_act_id)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(
          actId,
          draftId,
          act.title,
          act.summary,
          initialKeys(breakdown.acts.length)[actIndex],
          untouchedAct?.appliedActId ?? null
        )
        for (const [sceneIndex, scene] of act.scenes.entries()) {
          const copiedClipIds = new Map<string, string>()
          const sceneId = randomUUID()
          db.prepare(
            `INSERT INTO storyboard_scenes (id, act_id, title, description, order_key, applied_scene_id)
             VALUES (?, ?, ?, ?, ?, ?)`
          ).run(
            sceneId,
            actId,
            scene.title,
            scene.description,
            initialKeys(act.scenes.length)[sceneIndex],
            untouchedAct?.scenes[sceneIndex]?.appliedSceneId ?? null
          )
          for (const [clipIndex, clip] of scene.clips.entries()) {
            const tags: StoryboardEntityTag[] = [
              ...clip.characters.map((name) => ({ name, entityType: 'character' as const })),
              ...clip.locations.map((name) => ({ name, entityType: 'location' as const })),
              ...clip.props.map((name) => ({ name, entityType: 'prop' as const }))
            ].map(({ name, entityType }) => {
              const entity = byName.get(name.trim().toLocaleLowerCase())
              return {
                name,
                entityType,
                entityId: entity?.type === entityType ? entity.id : null
              }
            })
            // Revision carry-over: a clip the model reproduced unchanged
            // (same title + image prompt) keeps its generated image, and —
            // when the video prompt also matches — its mention documents.
            const untouched =
              scope && !scope.affectedActIndexes.includes(actIndex)
                ? scope.originalDraft.acts[actIndex]?.scenes[sceneIndex]?.clips[clipIndex]
                : undefined
            const latestClip = untouched ? latestClips.get(untouched.id) : undefined
            const imageSource =
              latestClip?.imagePrompt === untouched?.imagePrompt &&
              latestClip?.imageRole === untouched?.imageRole
                ? latestClip
                : untouched
            const carried = carryOver?.get(carryOverKey(clip.title, clip.imagePrompt))
            const docsMatch = carried?.videoPrompt === clip.videoPrompt
            const copiedClipId = randomUUID()
            if (untouched) copiedClipIds.set(untouched.id, copiedClipId)
            db.prepare(
              `INSERT INTO storyboard_clips
                 (id, scene_id, order_key, title, video_prompt, image_prompt,
                  video_prompt_document, image_prompt_document, image_role, dialogue, monologue,
                  duration_seconds, entity_tags, image_status, image_asset_revision_id,
                  confirmed_image_revision_id, image_job_id, image_error, edited, applied_slot_id, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(
              copiedClipId,
              sceneId,
              initialKeys(scene.clips.length)[clipIndex],
              clip.title,
              clip.videoPrompt,
              clip.imagePrompt,
              untouched
                ? JSON.stringify(untouched.videoPromptDocument)
                : docsMatch
                  ? (carried?.videoPromptDocument ?? null)
                  : null,
              untouched
                ? JSON.stringify(untouched.imagePromptDocument)
                : docsMatch
                  ? (carried?.imagePromptDocument ?? null)
                  : null,
              clip.imageRole,
              clip.dialogue ?? null,
              clip.monologue ?? null,
              clip.durationSeconds ?? null,
              JSON.stringify(untouched?.entityTags ?? tags),
              imageSource ? imageSource.imageStatus : carried?.revisionId ? 'ready' : 'none',
              imageSource ? imageSource.imageAssetRevisionId : (carried?.revisionId ?? null),
              // A carried-over image is one the user already saw — arrive reviewed.
              imageSource ? imageSource.confirmedImageRevisionId : (carried?.revisionId ?? null),
              imageSource?.imageJobId ?? null,
              imageSource?.imageError ?? null,
              untouched?.edited ? 1 : 0,
              untouched?.appliedSlotId ?? null,
              timestamp,
              timestamp
            )
          }
          const originalScene = untouchedAct?.scenes[sceneIndex]
          if (originalScene) copySceneCoverage(db, originalScene.id, sceneId, copiedClipIds)
        }
      }
      const changed = db
        .prepare(
          `UPDATE storyboard_drafts SET status = 'ready', llm_raw_output = ?, error = NULL,
         usage_input_tokens = ?, usage_output_tokens = ?, updated_at = ?
         WHERE id = ? AND status = 'generating'`
        )
        .run(rawOutput, usage.inputTokens, usage.outputTokens, timestamp, draftId).changes
      return changed > 0
    })
  }

  markBreakdownFailed(
    projectId: string,
    draftId: string,
    message: string,
    raw: string | null
  ): void {
    try {
      const { db } = this.options.session.getOpenProjectContext(projectId)
      const changed = db
        .prepare(
          `UPDATE storyboard_drafts SET status = 'failed', error = ?,
         llm_raw_output = COALESCE(?, llm_raw_output), updated_at = ?
         WHERE id = ? AND status = 'generating'`
        )
        .run(message, raw, new Date().toISOString(), draftId).changes
      if (changed) {
        this.planning.reactivatePlanningForFailedBreakdown(db, projectId, draftId)
        this.options.emit({ projectId, draftId, phase: 'breakdown-failed', message })
      }
    } catch (error) {
      this.options.logger.warn('Failed to persist storyboard breakdown failure', {
        draftId,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  entityRoster(projectId: string): EntityRosterItem[] {
    return (['character', 'location', 'prop'] as const).flatMap((type) =>
      this.options.entities.list(projectId, type).map(({ entity, views }) => ({
        id: entity.id,
        name: entity.name,
        type,
        description: entity.description,
        defaultRevisionId:
          views.find(({ id }) => id === entity.defaultViewId)?.activeRevisionId ?? null
      }))
    )
  }
}
