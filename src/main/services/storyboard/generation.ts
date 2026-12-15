import { randomUUID } from 'node:crypto'
import { createProviderInput } from '@shared/generation/provider-input'
import { familyStyleTrigger } from '@shared/catalog/family-style'
import { loraExtraInputs } from '@shared/catalog/custom-lora'
import { cameraMoveLabel, transitionPrompt, type CameraMoveId } from '@shared/domain/camera-moves'
import type { ProjectCommand, ProjectSnapshot } from '@shared/domain/hierarchy'
import type { GenerationEvent, GenerationJob, SubmitGenerationRequest } from '@shared/domain/jobs'
import type { MentionDocument } from '@shared/domain/mention-document'
import type { StoryboardClip, StoryboardDraft } from '@shared/domain/storyboard'
import { DEFAULT_STORYBOARD_MODEL } from '@shared/domain/storyboard'
import { AppError } from '@shared/ipc/envelope'
import { keyBetween } from '@shared/util/order-key'
import { renderDocument } from '@shared/prompting/resolve'
import { buildEnhancePrompts, type BreakdownPromptInput } from '../storyboard-prompt'
import type { StoryboardDrafts, StoryboardServiceOptions } from './drafts'
import type { EntityRosterItem } from './drafts'
import { textDocument } from './drafts'
import type { StoryboardLlm } from './llm'
import type { Database } from '../../db/driver'
import {
  imageBindingCommands,
  planSlotOrderMirror,
  slotPromptDocument,
  type StoryboardSyncEngine
} from './sync-engine'

const MAX_ENHANCE_INPUT_CHARS = 8_000
/** ~700 words: far above the length rule, but bounds a runaway rewrite. */
const MAX_ENHANCE_OUTPUT_TOKENS = 1_000
/** A one-line rewrite; the 15-minute breakdown deadline reads as a hung app. */
const ENHANCE_TIMEOUT_MS = 90 * 1000

const activeJobStates = new Set([
  'draft',
  'uploading-inputs',
  'submitting',
  'queued',
  'running',
  'downloading-result',
  'ingesting-result',
  'cancelling'
])

export class StoryboardGeneration {
  constructor(
    private readonly options: StoryboardServiceOptions,
    private readonly drafts: StoryboardDrafts,
    private readonly sync: StoryboardSyncEngine,
    private readonly llm: StoryboardLlm,
    private readonly entityRoster: (projectId: string) => EntityRosterItem[],
    private readonly promptGuidanceContext: (
      snapshot: ProjectSnapshot,
      picks?: { videoFamilyId?: string | null; imageFamilyId?: string | null }
    ) => Pick<BreakdownPromptInput, 'videoModel' | 'imageModel' | 'screenwritingGuidance'>
  ) {}

  async insertTransition(
    projectId: string,
    input: {
      fromClipId: string
      toClipId: string
      familyId: string
      cameraMove: CameraMoveId
    }
  ): Promise<{
    draft: StoryboardDraft
    clipId: string
    slotId: string
    durationSeconds: number
  }> {
    const { db } = this.options.session.getOpenProjectContext(projectId)

    const activeVideoRevision = (clip: StoryboardClip): string => {
      if (!clip.appliedSlotId) {
        throw new AppError('INVALID_INPUT', `Clip "${clip.title}" has no generated video`)
      }
      const row = db
        .prepare(
          `SELECT cs.active_video_take_id, ct.asset_revision_id
           FROM clip_slots cs
           LEFT JOIN clip_takes ct ON ct.id = cs.active_video_take_id
           WHERE cs.id = ?`
        )
        .get<{ active_video_take_id: string | null; asset_revision_id: string | null }>(
          clip.appliedSlotId
        )
      if (!row?.active_video_take_id || !row.asset_revision_id) {
        throw new AppError('INVALID_INPUT', `Clip "${clip.title}" has no generated video`)
      }
      return row.asset_revision_id
    }

    // Runs twice: once up front so bad input fails before any ffmpeg work, and
    // again after the extractions — the awaits leave room for the board to
    // change underneath us, and everything below must plan from fresh state.
    const validate = () => {
      const row = this.drafts.requireClipPatchableDraft(db, projectId)
      if (row.status !== 'applied') {
        throw new AppError(
          'CONFLICT',
          'Transitions bridge generated videos — generate videos (which applies the board) first.'
        )
      }
      const loaded = this.drafts.loadDraft(db, row)
      const clips = loaded.acts.flatMap((act) => act.scenes.flatMap((scene) => scene.clips))
      const fromIndex = clips.findIndex(({ id }) => id === input.fromClipId)
      const from = clips[fromIndex]
      const to = clips[fromIndex + 1]
      if (!from || !to || to.id !== input.toClipId) {
        throw new AppError('CONFLICT', 'These clips are no longer adjacent — the board changed.')
      }
      // Validate the materialized scene before inspecting its slots. A reverted
      // apply cascades those slots, but the actionable failure is still that the
      // board is no longer live, not that both clips coincidentally lack videos.
      const sceneId = this.sync.requireLiveScene(db, from.sceneId)
      return {
        draftRow: row,
        current: loaded,
        fromClip: from,
        toClip: to,
        liveSceneId: sceneId,
        fromRevisionId: activeVideoRevision(from),
        toRevisionId: activeVideoRevision(to)
      }
    }

    const first = validate()
    const { minDurationSeconds } = this.options.catalog.transitionEndpointFor(input.familyId)
    const frameA = await this.options.media.extractLastFrame(projectId, first.fromRevisionId, {
      kind: 'extracted-frame',
      sourceRevisionId: first.fromRevisionId,
      position: 'last'
    })
    const frameB = await this.options.media.extractFrame(projectId, first.toRevisionId, 0, {
      kind: 'extracted-frame',
      sourceRevisionId: first.toRevisionId,
      position: 0
    })
    const { draftRow, current, fromClip, toClip, liveSceneId, fromRevisionId, toRevisionId } =
      validate()
    if (fromRevisionId !== first.fromRevisionId || toRevisionId !== first.toRevisionId) {
      throw new AppError(
        'CONFLICT',
        'A clip video changed while its frame was being extracted — try again.'
      )
    }

    const timestamp = new Date().toISOString()
    const clipId = randomUUID()
    const slotId = randomUUID()
    const sameScene = fromClip.sceneId === toClip.sceneId
    const lastClip = sameScene
      ? null
      : current.acts
          .flatMap((act) => act.scenes)
          .find(({ id }) => id === fromClip.sceneId)
          ?.clips.at(-1)
    const orderKey = sameScene
      ? keyBetween(fromClip.orderKey, toClip.orderKey)
      : keyBetween(lastClip?.orderKey ?? fromClip.orderKey, null)
    const prompt = transitionPrompt(input.cameraMove)
    const populatedClip: StoryboardClip = {
      id: clipId,
      sceneId: fromClip.sceneId,
      orderKey,
      title: `Transition: ${cameraMoveLabel(input.cameraMove)}`,
      videoPrompt: prompt,
      imagePrompt: '',
      videoPromptDocument: textDocument(prompt),
      imagePromptDocument: textDocument(''),
      dialogue: null,
      monologue: null,
      imageRole: 'first-frame',
      durationSeconds: minDurationSeconds,
      entityTags: [],
      edited: true,
      imageStatus: 'ready',
      imageAssetRevisionId: frameA.revision.id,
      // A transition's frame still is machine-derived and never reviewed yet.
      confirmedImageRevisionId: null,
      imageJobId: null,
      imageError: null,
      appliedSlotId: slotId,
      createdAt: timestamp,
      updatedAt: timestamp
    }
    const { moves, incomingSlotKey } = planSlotOrderMirror(db, {
      draftSceneId: fromClip.sceneId,
      liveSceneId,
      change: { clipId, sceneId: fromClip.sceneId, orderKey },
      incomingSlotId: slotId
    })
    const forward: ProjectCommand[] = [
      ...this.sync.slotMaterializationCommands(populatedClip, {
        slotId,
        sceneId: liveSceneId,
        orderKey: incomingSlotKey ?? keyBetween(null, null),
        bindingId: randomUUID()
      }),
      ...moves.map((move): ProjectCommand => ({
        type: 'slot.move',
        slotId: move.slotId,
        sceneId: liveSceneId,
        orderKey: move.orderKey
      })),
      {
        type: 'ref.add',
        bindingId: randomUUID(),
        ownerType: 'clip',
        ownerId: slotId,
        role: 'last-frame',
        assetRevisionId: frameB.revision.id
      },
      {
        type: 'layer.setDefaults',
        ownerType: 'slot',
        ownerId: slotId,
        defaults: {
          durationSeconds: minDurationSeconds,
          videoModelFamilyId: input.familyId
        }
      }
    ]

    this.options.session.executeBatch(projectId, forward, (transactionDb) => {
      transactionDb
        .prepare(
          `INSERT INTO storyboard_clips
             (id, scene_id, order_key, title, video_prompt, image_prompt,
              video_prompt_document, image_prompt_document, dialogue, monologue, image_role,
              duration_seconds, entity_tags, edited, image_status, image_job_id,
              image_asset_revision_id, image_error, applied_slot_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, '', ?, ?, NULL, NULL, 'first-frame', ?, '[]', 1,
                   'ready', NULL, ?, NULL, ?, ?, ?)`
        )
        .run(
          clipId,
          fromClip.sceneId,
          orderKey,
          populatedClip.title,
          prompt,
          JSON.stringify(populatedClip.videoPromptDocument),
          JSON.stringify(populatedClip.imagePromptDocument),
          minDurationSeconds,
          frameA.revision.id,
          slotId,
          timestamp,
          timestamp
        )
      transactionDb
        .prepare('UPDATE storyboard_drafts SET updated_at = ? WHERE id = ?')
        .run(timestamp, draftRow.id)
    })

    return {
      draft: this.drafts.loadDraft(db, this.drafts.requireDraftRow(db, projectId, draftRow.id)),
      clipId,
      slotId,
      durationSeconds: minDurationSeconds
    }
  }

  /** Active-take video revision for a clip, or a loud error. */
  private activeVideoRevisionOf(db: Database, clip: StoryboardClip): string {
    if (!clip.appliedSlotId) {
      throw new AppError('INVALID_INPUT', `Clip "${clip.title}" has no generated video`)
    }
    const row = db
      .prepare(
        `SELECT cs.active_video_take_id, ct.asset_revision_id
         FROM clip_slots cs
         LEFT JOIN clip_takes ct ON ct.id = cs.active_video_take_id
         WHERE cs.id = ?`
      )
      .get<{ active_video_take_id: string | null; asset_revision_id: string | null }>(
        clip.appliedSlotId
      )
    if (!row?.active_video_take_id || !row.asset_revision_id) {
      throw new AppError('INVALID_INPUT', `Clip "${clip.title}" has no generated video`)
    }
    return row.asset_revision_id
  }

  /**
   * Everything update/refresh needs about an EXISTING transition clip, freshly
   * read (call again after any await — the board can change underneath ffmpeg
   * work, same discipline as insertTransition's validate-twice).
   *
   * A transition is recognized by its slot's `last-frame` reference binding —
   * the storyboard flow mints those only in insertTransition.
   */
  private transitionContext(projectId: string, clipId: string) {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const draftRow = this.drafts.requireClipPatchableDraft(db, projectId)
    if (draftRow.status !== 'applied') {
      throw new AppError(
        'CONFLICT',
        'Transitions bridge generated videos — the board is not applied.'
      )
    }
    const loaded = this.drafts.loadDraft(db, draftRow)
    const clips = loaded.acts.flatMap((act) => act.scenes.flatMap((scene) => scene.clips))
    const index = clips.findIndex(({ id }) => id === clipId)
    const clip = clips[index]
    if (!clip) throw new AppError('NOT_FOUND', 'Transition clip not found on the board')
    const slotId = clip.appliedSlotId
    if (!slotId) {
      throw new AppError('CONFLICT', 'The transition has no live slot — re-apply the board first.')
    }
    const lastFrameBinding = db
      .prepare(
        `SELECT id, asset_revision_id FROM reference_bindings
         WHERE owner_type = 'clip' AND owner_id = ? AND role = 'last-frame'`
      )
      .get<{ id: string; asset_revision_id: string }>(slotId)
    if (!lastFrameBinding) {
      throw new AppError(
        'INVALID_INPUT',
        'This clip is not a camera-move transition (it has no last-frame reference)'
      )
    }
    const prev = clips[index - 1]
    const next = clips[index + 1]
    if (!prev || !next) {
      throw new AppError(
        'CONFLICT',
        'The transition no longer sits between two clips — the board changed.'
      )
    }
    const defaultsRow = db
      .prepare('SELECT settings_override FROM clip_slots WHERE id = ?')
      .get<{ settings_override: string }>(slotId)
    let defaults: Record<string, unknown>
    try {
      const parsed = JSON.parse(defaultsRow?.settings_override ?? '{}') as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
      defaults = parsed as Record<string, unknown>
    } catch {
      throw new AppError('INVALID_INPUT', `Clip slot ${slotId} has invalid default settings`)
    }
    return {
      db,
      draftRow,
      clip,
      slotId,
      lastFrameBinding: {
        id: lastFrameBinding.id,
        assetRevisionId: lastFrameBinding.asset_revision_id
      },
      defaults,
      prevClip: prev,
      nextClip: next,
      prevRevisionId: this.activeVideoRevisionOf(db, prev),
      nextRevisionId: this.activeVideoRevisionOf(db, next)
    }
  }

  /** Stored provenance of an extracted-frame asset revision, or null. */
  private frameProvenance(
    db: Database,
    revisionId: string | null
  ): { kind?: string; sourceRevisionId?: string } | null {
    if (!revisionId) return null
    const row = db
      .prepare('SELECT provenance FROM asset_revisions WHERE id = ?')
      .get<{ provenance: string | null }>(revisionId)
    if (!row?.provenance) return null
    try {
      const parsed = JSON.parse(row.provenance) as unknown
      return parsed && typeof parsed === 'object'
        ? (parsed as { kind?: string; sourceRevisionId?: string })
        : null
    } catch {
      return null
    }
  }

  /**
   * Rewrite an EXISTING transition: new camera move and/or bridge model.
   * Both frames are ALWAYS re-extracted from the neighbors' current videos —
   * changing the transition means rebuilding it against what the board shows
   * now. One command batch: title, slot prompt mirror, both frame bindings,
   * duration + family defaults, and the clip row, atomically.
   */
  async updateTransition(
    projectId: string,
    input: { clipId: string; familyId: string; cameraMove: CameraMoveId }
  ): Promise<{ draft: StoryboardDraft; durationSeconds: number }> {
    const first = this.transitionContext(projectId, input.clipId)
    const { minDurationSeconds } = this.options.catalog.transitionEndpointFor(input.familyId)
    const frameA = await this.options.media.extractLastFrame(projectId, first.prevRevisionId, {
      kind: 'extracted-frame',
      sourceRevisionId: first.prevRevisionId,
      position: 'last'
    })
    const frameB = await this.options.media.extractFrame(projectId, first.nextRevisionId, 0, {
      kind: 'extracted-frame',
      sourceRevisionId: first.nextRevisionId,
      position: 0
    })
    const ctx = this.transitionContext(projectId, input.clipId)
    if (
      ctx.prevRevisionId !== first.prevRevisionId ||
      ctx.nextRevisionId !== first.nextRevisionId
    ) {
      throw new AppError(
        'CONFLICT',
        'A neighboring video changed while its frame was being extracted — try again.'
      )
    }

    const prompt = transitionPrompt(input.cameraMove)
    const title = `Transition: ${cameraMoveLabel(input.cameraMove)}`
    // A user-lengthened duration survives a move change; anything below the new
    // model's minimum is raised to it (the same floor insert starts from).
    const durationSeconds =
      ctx.clip.durationSeconds && ctx.clip.durationSeconds >= minDurationSeconds
        ? ctx.clip.durationSeconds
        : minDurationSeconds
    const promptDoc = textDocument(prompt)
    const commands: ProjectCommand[] = [
      { type: 'slot.rename', slotId: ctx.slotId, name: title },
      {
        type: 'layer.setPromptDocument',
        ownerType: 'slot',
        ownerId: ctx.slotId,
        document: slotPromptDocument({ videoPromptDocument: promptDoc, entityTags: [] })
      },
      ...imageBindingCommands(ctx.db, {
        slotId: ctx.slotId,
        oldRole: 'first-frame',
        newRole: 'first-frame',
        oldRevisionId: ctx.clip.imageAssetRevisionId,
        newRevisionId: frameA.revision.id
      }),
      { type: 'ref.remove', bindingId: ctx.lastFrameBinding.id },
      {
        type: 'ref.add',
        bindingId: randomUUID(),
        ownerType: 'clip',
        ownerId: ctx.slotId,
        role: 'last-frame',
        assetRevisionId: frameB.revision.id
      },
      {
        type: 'layer.setDefaults',
        ownerType: 'slot',
        ownerId: ctx.slotId,
        defaults: { ...ctx.defaults, durationSeconds, videoModelFamilyId: input.familyId }
      }
    ]
    const timestamp = new Date().toISOString()
    this.options.session.executeBatch(projectId, commands, (transactionDb) => {
      transactionDb
        .prepare(
          `UPDATE storyboard_clips SET
             title = ?, video_prompt = ?, video_prompt_document = ?, duration_seconds = ?,
             image_status = 'ready', image_error = NULL, image_job_id = NULL,
             image_asset_revision_id = ?, confirmed_image_revision_id = NULL, updated_at = ?
           WHERE id = ?`
        )
        .run(
          title,
          prompt,
          JSON.stringify(promptDoc),
          durationSeconds,
          frameA.revision.id,
          timestamp,
          input.clipId
        )
      transactionDb
        .prepare('UPDATE storyboard_drafts SET updated_at = ? WHERE id = ?')
        .run(timestamp, ctx.draftRow.id)
    })
    return {
      draft: this.drafts.loadDraft(
        ctx.db,
        this.drafts.requireDraftRow(ctx.db, projectId, ctx.draftRow.id)
      ),
      durationSeconds
    }
  }

  /**
   * Re-extract a transition's frames from the neighbors' CURRENT videos when
   * a neighbor's active take changed since the frames were cut. Machine-derived
   * frames only: a still the user replaced by hand is never touched. Returns
   * changed=false (and does no ffmpeg work) when everything is already fresh —
   * callers run this unconditionally before regenerating a transition.
   */
  async refreshTransitionFrames(
    projectId: string,
    clipId: string
  ): Promise<{ draft: StoryboardDraft; changed: boolean }> {
    const first = this.transitionContext(projectId, clipId)
    const isStale = (frameRevisionId: string | null, sourceRevisionId: string): boolean => {
      const provenance = this.frameProvenance(first.db, frameRevisionId)
      return (
        provenance?.kind === 'extracted-frame' && provenance.sourceRevisionId !== sourceRevisionId
      )
    }
    const staleFirst = isStale(first.clip.imageAssetRevisionId, first.prevRevisionId)
    const staleLast = isStale(first.lastFrameBinding.assetRevisionId, first.nextRevisionId)
    if (!staleFirst && !staleLast) {
      return {
        draft: this.drafts.loadDraft(
          first.db,
          this.drafts.requireDraftRow(first.db, projectId, first.draftRow.id)
        ),
        changed: false
      }
    }
    const frameA = staleFirst
      ? await this.options.media.extractLastFrame(projectId, first.prevRevisionId, {
          kind: 'extracted-frame',
          sourceRevisionId: first.prevRevisionId,
          position: 'last'
        })
      : null
    const frameB = staleLast
      ? await this.options.media.extractFrame(projectId, first.nextRevisionId, 0, {
          kind: 'extracted-frame',
          sourceRevisionId: first.nextRevisionId,
          position: 0
        })
      : null
    const ctx = this.transitionContext(projectId, clipId)
    if (
      ctx.prevRevisionId !== first.prevRevisionId ||
      ctx.nextRevisionId !== first.nextRevisionId
    ) {
      throw new AppError(
        'CONFLICT',
        'A neighboring video changed while its frame was being extracted — try again.'
      )
    }

    const commands: ProjectCommand[] = []
    if (frameA) {
      commands.push(
        ...imageBindingCommands(ctx.db, {
          slotId: ctx.slotId,
          oldRole: 'first-frame',
          newRole: 'first-frame',
          oldRevisionId: ctx.clip.imageAssetRevisionId,
          newRevisionId: frameA.revision.id
        })
      )
    }
    if (frameB) {
      commands.push(
        { type: 'ref.remove', bindingId: ctx.lastFrameBinding.id },
        {
          type: 'ref.add',
          bindingId: randomUUID(),
          ownerType: 'clip',
          ownerId: ctx.slotId,
          role: 'last-frame',
          assetRevisionId: frameB.revision.id
        }
      )
    }
    const timestamp = new Date().toISOString()
    this.options.session.executeBatch(projectId, commands, (transactionDb) => {
      if (frameA) {
        transactionDb
          .prepare(
            `UPDATE storyboard_clips SET
               image_status = 'ready', image_error = NULL, image_job_id = NULL,
               image_asset_revision_id = ?, confirmed_image_revision_id = NULL, updated_at = ?
             WHERE id = ?`
          )
          .run(frameA.revision.id, timestamp, clipId)
      }
      transactionDb
        .prepare('UPDATE storyboard_drafts SET updated_at = ? WHERE id = ?')
        .run(timestamp, ctx.draftRow.id)
    })
    return {
      draft: this.drafts.loadDraft(
        ctx.db,
        this.drafts.requireDraftRow(ctx.db, projectId, ctx.draftRow.id)
      ),
      changed: true
    }
  }

  /**
   * Rewrite a rough clip prompt into a shot description in the target video
   * model's own idiom, using the SAME per-family prompt guide that generation
   * injects — so "slow zoom in as the light gets better" comes back written the
   * way that model wants to be asked.
   *
   * Text in, text out: mentions are flattened to `@Name` by the caller and
   * matched back afterwards, so this never has to understand documents.
   */
  async enhanceVideoPrompt(
    projectId: string,
    text: string,
    videoFamilyId?: string | null
  ): Promise<{ text: string }> {
    const draft = text.trim()
    if (!draft) throw new AppError('INVALID_INPUT', 'Write something to enhance first')
    if (draft.length > MAX_ENHANCE_INPUT_CHARS) {
      throw new AppError(
        'INVALID_INPUT',
        `Prompts to enhance are limited to ${MAX_ENHANCE_INPUT_CHARS.toLocaleString()} characters`
      )
    }
    const snapshot = this.options.session.getSnapshot(projectId)
    const guidance = this.promptGuidanceContext(snapshot, { videoFamilyId })
    if (!guidance.videoModel) {
      throw new AppError(
        'INVALID_INPUT',
        'No video model is selected for this project, so there is no prompting guide to enhance against. Pick one in the toolbar or project settings.'
      )
    }
    const { systemPrompt, userPrompt } = buildEnhancePrompts({
      note: draft,
      videoModel: guidance.videoModel
    })

    // Tighter sampling than the breakdown shares by default: a one-line rewrite
    // has one right answer shape, and 0.4 is where "and then she's in an alleyway"
    // comes from. The token cap is far above the length rule but bounds a
    // runaway, and a 15-minute deadline on a one-liner reads as a hung app.
    const { output, truncated } = await this.llm.submitAndWait(
      DEFAULT_STORYBOARD_MODEL,
      systemPrompt,
      userPrompt,
      { temperature: 0.2, maxTokens: MAX_ENHANCE_OUTPUT_TOKENS, timeoutMs: ENHANCE_TIMEOUT_MS }
    )
    if (truncated) {
      throw new AppError(
        'INVALID_OUTPUT',
        'The rewrite ran past its length limit and came back unfinished. Try enhancing a shorter note.'
      )
    }
    const enhanced = output
      .trim()
      .replace(/^```[a-z]*\n?|```$/g, '')
      .trim()
    if (!enhanced) throw new AppError('INVALID_OUTPUT', 'The rewrite came back empty')
    return { text: enhanced }
  }

  generateImages(
    projectId: string,
    clipIds: string[],
    familyId?: string,
    opts?: {
      promptAddendum?: string
      promptDocumentOverride?: MentionDocument
      extraProvenance?: Record<string, unknown>
    }
  ): GenerationJob[] {
    const snapshot = this.options.session.getSnapshot(projectId)
    const selectedFamily =
      familyId ?? snapshot.project.defaultSettings.imageModelFamilyId ?? undefined
    if (!selectedFamily) {
      throw new AppError(
        'INVALID_INPUT',
        'No image model: pick one in the storyboard toolbar (or set a project image default in Overview)'
      )
    }
    const family = this.options.catalog.listFamilies().find(({ id }) => id === selectedFamily)
    if (!family) throw new AppError('INVALID_INPUT', 'The selected image model no longer exists')
    if (!family.enabled) {
      throw new AppError(
        'INVALID_INPUT',
        `Image model "${family.displayName}" is disabled — enable it in Settings → Models`
      )
    }
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const draft = this.drafts.getDraft(projectId)
    if (!draft) throw new AppError('NOT_FOUND', 'No active storyboard draft was found')
    const clips = draft.acts.flatMap(({ scenes }) => scenes.flatMap(({ clips }) => clips))
    const byId = new Map(clips.map((clip) => [clip.id, clip]))
    const roster = this.entityRoster(projectId)
    const entitiesById = new Map(roster.map((entity) => [entity.id, entity]))
    const requested = clipIds.map((clipId) => {
      const clip = byId.get(clipId)
      if (!clip) throw new AppError('NOT_FOUND', `Storyboard clip ${clipId} was not found`)
      return clip
    })
    const runnable = requested.filter((clip) => {
      if (!clip.imageJobId) return true
      const state = db
        .prepare('SELECT state FROM generation_jobs WHERE id = ?')
        .get<{ state: string }>(clip.imageJobId)?.state
      return !state || !activeJobStates.has(state)
    })
    const lookups = this.drafts.entityLookups(projectId)
    // Stills carry the SAME [Project] style layer as video requests — a still
    // generated off-style becomes the clip's first frame and drags every take
    // after it off-style too (field-hit: su-s102 full-color stills vs the
    // monochrome bible, 2026-09-05). LoRA families swap prose style for their
    // trigger phrase exactly like request-builder does.
    const styleTrigger =
      family.loraConfig?.triggerPhrase ?? (family.key ? familyStyleTrigger(family.key) : null)
    const projectStyleText = (
      styleTrigger ??
      (snapshot.project.promptDocument
        ? renderDocument(snapshot.project.promptDocument, lookups).text
        : '')
    ).trim()
    const requests: SubmitGenerationRequest[] = runnable.map((clip) => {
      // The rendered document gives the model real names/descriptions for
      // @mentions; mentioned entities also contribute their view image as a
      // reference, alongside the tag chips.
      const rendered = renderDocument(
        opts?.promptDocumentOverride ?? clip.imagePromptDocument,
        lookups
      )
      const imagePromptText =
        opts?.promptDocumentOverride || rendered.text.trim() ? rendered.text : clip.imagePrompt
      const tagRefs = clip.entityTags.flatMap((tag) => {
        const entity = tag.entityId ? entitiesById.get(tag.entityId) : undefined
        return entity?.defaultRevisionId ? [entity.defaultRevisionId] : []
      })
      const mentionRefs = rendered.mentions.flatMap((m) => (m.revisionId ? [m.revisionId] : []))
      const referenceCandidates = [...new Set([...tagRefs, ...mentionRefs])]
      const endpoint = this.options.catalog.resolveEndpointForRequest(selectedFamily, 'image', {
        hasFirstFrame: false,
        hasLastFrame: false,
        referenceImageCount: referenceCandidates.length,
        hasReferenceVideo: false,
        hasSourceAudio: false
      })
      const mapping = this.options.catalog.getEndpointMapping(endpoint.endpointId)
      const promptControl = mapping.controls.find(({ control }) => control === 'prompt')
      if (!promptControl) throw new AppError('CONFLICT', 'Image endpoint has no prompt mapping')
      const aspectControl = mapping.controls.find(({ control }) => control === 'aspectRatio')
      const referenceControl = mapping.controls.find(({ control }) => control === 'referenceImages')
      const builder = createProviderInput(
        mapping.controls,
        endpoint.endpointId,
        family.loraConfig ? loraExtraInputs(family.loraConfig) : undefined
      )
      // The prompt is set AFTER references resolve, with each one named.
      // setControl drops out-of-enum values (a 4:3 project default against a
      // 16:9/9:16-only endpoint) — provenance must record what actually rode.
      const aspectApplied =
        aspectControl && snapshot.project.defaultSettings.aspectRatio
          ? builder.setControl('aspectRatio', snapshot.project.defaultSettings.aspectRatio)
          : false
      const usedReferences = referenceControl
        ? referenceControl.schemaType === 'array'
          ? referenceCandidates
          : referenceCandidates.slice(0, 1)
        : []
      for (const revisionId of usedReferences) {
        builder.pushUpload('referenceImages', revisionId)
      }
      // Name every attached reference in the prompt — unlabeled uploads are
      // just numbered images the model was never told about. Neutral ordinals
      // ("Image 1"): image-edit schemas document no #ImageN token convention.
      const nameByRevision = new Map<string, string>()
      const entityIdByRevision = new Map<string, string>()
      for (const tag of clip.entityTags) {
        const entity = tag.entityId ? entitiesById.get(tag.entityId) : undefined
        if (entity?.defaultRevisionId) {
          nameByRevision.set(entity.defaultRevisionId, entity.name)
          entityIdByRevision.set(entity.defaultRevisionId, entity.id)
        }
      }
      for (const mention of rendered.mentions) {
        if (mention.revisionId && !nameByRevision.has(mention.revisionId)) {
          nameByRevision.set(mention.revisionId, mention.entityName)
          entityIdByRevision.set(mention.revisionId, mention.entityId)
        }
      }
      // Each entity's first reference carries its full locked description —
      // a bare "Image 1 shows Rob." tells the model nothing about Rob (same
      // field hit as above: wardrobe/props drifted with name-only labels).
      const describedEntityIds = new Set<string>()
      const referenceLines = usedReferences.map((revisionId, index) => {
        const name = nameByRevision.get(revisionId)
        if (!name) return `Image ${index + 1} is a visual reference.`
        const entityId = entityIdByRevision.get(revisionId)
        const description = entityId
          ? entitiesById.get(entityId)?.description.trim()
          : undefined
        if (entityId && description && !describedEntityIds.has(entityId)) {
          describedEntityIds.add(entityId)
          const punctuated = /[.!?]$/.test(description) ? description : `${description}.`
          return `Image ${index + 1} shows ${name}: ${punctuated}`
        }
        return `Image ${index + 1} shows ${name}.`
      })
      const styledPrompt = projectStyleText
        ? `[Project]\n${projectStyleText}\n\n[${clip.title || 'Clip'}]\n${imagePromptText}`
        : imagePromptText
      const labeledPrompt =
        referenceLines.length > 0
          ? `${styledPrompt}\n\n${referenceLines.join(' ')}`
          : styledPrompt
      const effectivePrompt = opts?.promptAddendum?.trim()
        ? `${labeledPrompt}\n\n${opts.promptAddendum.trim()}`
        : labeledPrompt
      builder.setControl('prompt', effectivePrompt)
      return {
        projectId,
        ownerType: 'storyboard-clip',
        ownerId: clip.id,
        mediaKind: 'image',
        familyId: selectedFamily,
        endpointId: endpoint.endpointId,
        capability: endpoint.capability,
        providerInput: builder.input,
        uploads: builder.uploads,
        provenance: {
          promptLayers: projectStyleText
            ? [
                {
                  ownerType: 'project',
                  ownerId: snapshot.project.id,
                  renderedText: projectStyleText
                }
              ]
            : [],
          effectivePrompt,
          referenceRevisionIds: usedReferences,
          normalizedSettings: {
            ...opts?.extraProvenance,
            ...(aspectApplied ? { aspectRatio: snapshot.project.defaultSettings.aspectRatio } : {}),
            omittedReferences: clip.entityTags.length - usedReferences.length
          }
        },
        displayName: `Storyboard — ${clip.title}`,
        attachToSlot: false
      }
    })
    if (!requests.length) return []
    const jobs = this.options.generation.submitBatch(requests)
    db.transaction(() => {
      for (const job of jobs) {
        db.prepare(
          `UPDATE storyboard_clips SET image_status = 'queued', image_job_id = ?,
           image_error = NULL, updated_at = ? WHERE id = ?`
        ).run(job.id, new Date().toISOString(), job.ownerId)
      }
    })
    return jobs
  }

  /**
   * "This image is almost right — remove the X": send the clip's CURRENT
   * storyboard image back through an image-edit endpoint with the user's
   * instruction as the prompt. The result lands through the normal
   * storyboard-clip completion path (image swap + applied-slot sync +
   * clip-image-updated), and the old image stays in Media.
   */
  editClipImage(
    projectId: string,
    clipId: string,
    instruction: string,
    familyId?: string
  ): GenerationJob {
    const snapshot = this.options.session.getSnapshot(projectId)
    const selectedFamily =
      familyId ?? snapshot.project.defaultSettings.imageModelFamilyId ?? undefined
    if (!selectedFamily) {
      throw new AppError(
        'INVALID_INPUT',
        'No image model: pick one in the storyboard toolbar (or set a project image default in Overview)'
      )
    }
    const family = this.options.catalog.listFamilies().find(({ id }) => id === selectedFamily)
    if (!family) throw new AppError('INVALID_INPUT', 'The selected image model no longer exists')
    if (!family.enabled) {
      throw new AppError(
        'INVALID_INPUT',
        `Image model "${family.displayName}" is disabled — enable it in Settings → Models`
      )
    }
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const draft = this.drafts.getDraft(projectId)
    if (!draft) throw new AppError('NOT_FOUND', 'No active storyboard draft was found')
    const clip = draft.acts
      .flatMap(({ scenes }) => scenes.flatMap(({ clips }) => clips))
      .find(({ id }) => id === clipId)
    if (!clip) throw new AppError('NOT_FOUND', `Storyboard clip ${clipId} was not found`)
    if (!clip.imageAssetRevisionId) {
      throw new AppError('INVALID_INPUT', 'This clip has no storyboard image to edit yet')
    }
    if (clip.imageJobId) {
      const state = db
        .prepare('SELECT state FROM generation_jobs WHERE id = ?')
        .get<{ state: string }>(clip.imageJobId)?.state
      if (state && activeJobStates.has(state)) {
        throw new AppError('CONFLICT', 'An image job for this clip is already running')
      }
    }
    // referenceImageCount: 1 routes to the family's image-edit endpoint; a
    // family without one throws loudly here rather than falling back to t2i.
    const endpoint = this.options.catalog.resolveEndpointForRequest(selectedFamily, 'image', {
      hasFirstFrame: false,
      hasLastFrame: false,
      referenceImageCount: 1,
      hasReferenceVideo: false,
      hasSourceAudio: false
    })
    const mapping = this.options.catalog.getEndpointMapping(endpoint.endpointId)
    const promptControl = mapping.controls.find(({ control }) => control === 'prompt')
    if (!promptControl) throw new AppError('CONFLICT', 'Image endpoint has no prompt mapping')
    const referenceControl = mapping.controls.find(({ control }) => control === 'referenceImages')
    if (!referenceControl) {
      throw new AppError(
        'CONFLICT',
        `"${family.displayName}" resolved an endpoint with no image input — it cannot edit an existing image`
      )
    }
    const builder = createProviderInput(
      mapping.controls,
      endpoint.endpointId,
      family.loraConfig ? loraExtraInputs(family.loraConfig) : undefined
    )
    builder.setControl('prompt', instruction)
    builder.pushUpload('referenceImages', clip.imageAssetRevisionId)
    const [job] = this.options.generation.submitBatch([
      {
        projectId,
        ownerType: 'storyboard-clip',
        ownerId: clip.id,
        mediaKind: 'image',
        familyId: selectedFamily,
        endpointId: endpoint.endpointId,
        capability: endpoint.capability,
        providerInput: builder.input,
        uploads: builder.uploads,
        provenance: {
          promptLayers: [],
          effectivePrompt: instruction,
          referenceRevisionIds: [clip.imageAssetRevisionId],
          normalizedSettings: { editOfRevisionId: clip.imageAssetRevisionId }
        },
        displayName: `Storyboard edit — ${clip.title}`,
        attachToSlot: false
      }
    ])
    if (!job) throw new AppError('INTERNAL', 'The edit job was not created')
    db.prepare(
      `UPDATE storyboard_clips SET image_status = 'queued', image_job_id = ?,
       image_error = NULL, updated_at = ? WHERE id = ?`
    ).run(job.id, new Date().toISOString(), clip.id)
    return job
  }

  /** Restore a scored QC candidate while keeping the board and its slot in sync. */
  restoreClipQcStill(
    projectId: string,
    clipId: string,
    expectedRevisionId: string,
    bestRevisionId: string
  ): boolean {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const restored = db.transaction(() => {
      const clip = db.prepare(
        'SELECT image_asset_revision_id,image_role,applied_slot_id FROM storyboard_clips WHERE id=?'
      ).get<{
        image_asset_revision_id: string | null
        image_role: StoryboardClip['imageRole']
        applied_slot_id: string | null
      }>(clipId)
      if (!clip || clip.image_asset_revision_id !== expectedRevisionId) return false
      if (bestRevisionId === expectedRevisionId) return true
      // An inspector may have replaced or removed this attachment independently.
      // The normal landing helper intentionally overwrites first frames; QC must
      // preserve that explicit choice instead of borrowing its permissive fallback.
      if (clip.applied_slot_id && db.prepare('SELECT 1 FROM clip_slots WHERE id=?').get(clip.applied_slot_id)) {
        const role = clip.image_role === 'first-frame' ? 'first-frame' : 'general'
        if (!db.prepare(`SELECT 1 FROM reference_bindings WHERE owner_type='clip'
          AND owner_id=? AND role=? AND asset_revision_id=?`).get(clip.applied_slot_id, role, expectedRevisionId)) return false
      }
      const changed = db.prepare(`UPDATE storyboard_clips SET image_asset_revision_id=?,updated_at=?
        WHERE id=? AND image_asset_revision_id=?`).run(bestRevisionId, new Date().toISOString(), clipId, expectedRevisionId)
      if (!changed.changes) return false
      if (clip.applied_slot_id) this.sync.syncAppliedSlotImage(projectId, {
        slotId: clip.applied_slot_id,
        imageRole: clip.image_role,
        oldRevisionId: expectedRevisionId,
        newRevisionId: bestRevisionId
      })
      return true
    })
    if (restored) this.options.emit({
      projectId,
      draftId: this.drafts.draftIdForClip(db, clipId),
      phase: 'clip-image-updated',
      clipId
    })
    return restored
  }

  onGenerationEvent(event: GenerationEvent): void {
    try {
      if (event.job.ownerType !== 'storyboard-clip' || !event.job.ownerId) return
      const { db } = this.options.session.getOpenProjectContext(event.projectId)
      const clip = db
        .prepare(
          `SELECT image_job_id, image_asset_revision_id, image_role, image_prompt, applied_slot_id
           FROM storyboard_clips WHERE id = ?`
        )
        .get<{
          image_job_id: string | null
          image_asset_revision_id: string | null
          image_role: StoryboardClip['imageRole']
          image_prompt: string
          applied_slot_id: string | null
        }>(event.job.ownerId)
      if (clip?.image_job_id !== event.job.id) return
      let status: StoryboardClip['imageStatus'] | null = null
      let error: string | null = null
      let revisionId: string | null = null
      if (['failed', 'cancelled'].includes(event.job.state)) {
        status = 'failed'
        error = event.job.errorMessage
      } else if (event.job.state === 'succeeded') {
        status = 'ready'
        revisionId = event.job.resultAssetId
          ? (db
              .prepare('SELECT active_revision_id FROM assets WHERE id = ?')
              .get<{ active_revision_id: string | null }>(event.job.resultAssetId)
              ?.active_revision_id ?? null)
          : null
        if (!revisionId) {
          status = 'failed'
          error = 'Generated image asset has no active revision'
        }
      } else if (event.job.state !== 'draft') {
        status = 'generating'
      }
      if (!status) return
      // Scoped revisions copy only untouched jobs. They have new storyboard row
      // IDs, but must keep receiving the accepted job's state after publication.
      const copies = db
        .prepare(
          `SELECT id FROM storyboard_clips
        WHERE image_job_id = ? AND image_prompt = ? AND image_role = ?`
        )
        .all<{ id: string }>(event.job.id, clip.image_prompt, clip.image_role)
      const timestamp = new Date().toISOString()
      if (status === 'ready') {
        db.prepare(
          `UPDATE storyboard_clips SET image_status = ?, image_error = ?,
           image_asset_revision_id = ?, updated_at = ? WHERE image_job_id = ? AND image_prompt = ? AND image_role = ?`
        ).run(
          status,
          error,
          revisionId,
          timestamp,
          event.job.id,
          clip.image_prompt,
          clip.image_role
        )
        // Post-apply regeneration: point the applied slot's binding at the
        // fresh image so the next video generation uses it.
        if (clip.applied_slot_id) {
          this.sync.syncAppliedSlotImage(event.projectId, {
            slotId: clip.applied_slot_id,
            imageRole: clip.image_role,
            oldRevisionId: clip.image_asset_revision_id,
            newRevisionId: revisionId
          })
        }
      } else {
        db.prepare(
          `UPDATE storyboard_clips SET image_status = ?, image_error = ?, updated_at = ?
           WHERE image_job_id = ? AND image_prompt = ? AND image_role = ?`
        ).run(status, error, timestamp, event.job.id, clip.image_prompt, clip.image_role)
      }
      for (const copy of copies)
        this.options.emit({
          projectId: event.projectId,
          draftId: this.drafts.draftIdForClip(db, copy.id),
          phase: 'clip-image-updated',
          clipId: copy.id
        })
    } catch (error) {
      this.options.logger.warn('Storyboard generation event handling failed', {
        error: error instanceof Error ? error.message : String(error),
        jobId: event.job.id
      })
    }
  }
}
