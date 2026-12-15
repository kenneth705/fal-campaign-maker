import { floorplanSchema, floorplanPrompt } from '@shared/domain/floorplan'
import { randomUUID } from 'node:crypto'
import { loraExtraInputs } from '@shared/catalog/custom-lora'
import type { ProjectSnapshot } from '@shared/domain/hierarchy'
import type { GenerationEvent, GenerationJob } from '@shared/domain/jobs'
import {
  cropRectSchema,
  llmSceneCardSchema,
  type CropRect,
  type LlmSceneCard,
  type SceneCard,
  type SceneCardCommand,
  type SceneLedgerRow,
  type SceneSetup,
  type SceneSetupAttempt
} from '@shared/domain/scene-card'
import { createProviderInput } from '@shared/generation/provider-input'
import { AppError } from '@shared/ipc/envelope'
import { initialKeys, keyBetween } from '@shared/util/order-key'
import type { CompletionEvent } from '../../generation/queue'
import type { Database } from '../../db/driver'
import { buildSceneCardPrompts, type BreakdownPromptInput } from '../storyboard-prompt'
import {
  textDocument,
  type ClipRow,
  type EntityRosterItem,
  type StoryboardServiceOptions
} from './drafts'
import { JsonRetryError, parseJson, type StoryboardLlm } from './llm'
import type { StoryboardSyncEngine } from './sync-engine'

interface CardRow {
  id: string
  scene_id: string
  status: SceneCard['status']
  floor_plan: string
  floor_plan_json: string | null
  line_of_action: string
  fixed_notes: string
  state_axis_label: string
  model_id: string
  llm_raw_output: string | null
  error: string | null
  created_at: string
  updated_at: string
}

interface SetupRow {
  id: string
  card_id: string
  code: string
  name: string
  kind: SceneSetup['kind']
  framing: string
  eyeline: string
  crop_rect: string | null
  still_prompt: string
  still_status: SceneSetup['stillStatus']
  still_job_id: string | null
  still_asset_revision_id: string | null
  approved_revision_id: string | null
  stale: number
  error: string | null
  order_key: string
  created_at: string
  updated_at: string
}

interface LedgerRow {
  id: string
  card_id: string
  clip_id: string
  setup_id: string | null
  blocking: string
  state_axis: string
  delta_prompt: string
  original_video_prompt: string | null
  original_clip_json: string | null
  stamped_clip_json: string | null
  created_at: string
  updated_at: string
}

type CoverageClipSnapshot = Pick<
  ClipRow,
  | 'video_prompt'
  | 'video_prompt_document'
  | 'image_asset_revision_id'
  | 'image_role'
  | 'confirmed_image_revision_id'
>

function clipSnapshot(db: Database, clipId: string): CoverageClipSnapshot {
  const row = db
    .prepare(
      'SELECT video_prompt, video_prompt_document, image_asset_revision_id, image_role, confirmed_image_revision_id FROM storyboard_clips WHERE id = ?'
    )
    .get<CoverageClipSnapshot>(clipId)
  if (!row) throw new AppError('NOT_FOUND', 'Coverage clip was not found')
  return row
}

interface AttemptRow {
  id: string
  setup_id: string
  asset_revision_id: string
  generation_job_id: string | null
  note: string | null
  created_at: string
}

interface SceneContext {
  sceneId: string
  title: string
  description: string
  draftId: string
  draftStatus: string
  modelId: string
  imageFamilyId: string | null
}

interface EligibleClip {
  id: string
  title: string
  videoPrompt: string
  dialogue: string | null
  durationSeconds: number | null
  entityTags: Array<{ entityType: string; entityId: string | null; name: string }>
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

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

export class SceneCardCoverage {
  private readonly inflight = new Set<string>()

  constructor(
    private readonly options: StoryboardServiceOptions,
    private readonly sync: StoryboardSyncEngine,
    private readonly llm: StoryboardLlm,
    private readonly entityRoster: (projectId: string) => EntityRosterItem[],
    private readonly promptGuidanceContext: (
      snapshot: ProjectSnapshot,
      picks?: { videoFamilyId?: string | null; imageFamilyId?: string | null }
    ) => Pick<BreakdownPromptInput, 'videoModel' | 'imageModel' | 'screenwritingGuidance'>
  ) {}

  recoverProject(projectId: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const rows = db
      .prepare(
        `SELECT c.id, c.scene_id FROM scene_cards c
      JOIN storyboard_scenes s ON s.id = c.scene_id JOIN storyboard_acts a ON a.id = s.act_id
      JOIN storyboard_drafts d ON d.id = a.draft_id WHERE d.project_id = ? AND c.status = 'generating'`
      )
      .all<{ id: string; scene_id: string }>(projectId)
    for (const row of rows) {
      if (this.inflight.has(row.scene_id)) continue
      db.prepare(
        "UPDATE scene_cards SET status = 'failed', error = ?, updated_at = ? WHERE id = ?"
      ).run(
        'Coverage planning interrupted by app restart; existing setups and saved output were kept.',
        new Date().toISOString(),
        row.id
      )
    }
  }

  getCard(projectId: string, sceneId: string): SceneCard | null {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = db.prepare('SELECT * FROM scene_cards WHERE scene_id = ?').get<CardRow>(sceneId)
    return row ? this.assembleCard(db, row) : null
  }

  planCoverage(projectId: string, sceneId: string, modelId?: string): { cardId: string } {
    return this.startPlan(projectId, sceneId, modelId, undefined, false)
  }

  refreshCoverage(projectId: string, sceneId: string, feedback?: string): { cardId: string } {
    return this.startPlan(projectId, sceneId, undefined, feedback, true)
  }

  private startPlan(
    projectId: string,
    sceneId: string,
    modelId: string | undefined,
    feedback: string | undefined,
    forceRefresh: boolean
  ): { cardId: string } {
    if (this.inflight.has(sceneId)) {
      throw new AppError('CONFLICT', 'Coverage planning is already running for this scene')
    }
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const scene = this.requireSceneContext(db, projectId, sceneId)
    if (scene.draftStatus === 'archived')
      throw new AppError('CONFLICT', 'Archived scenes cannot be planned')
    const existing = db
      .prepare('SELECT * FROM scene_cards WHERE scene_id = ?')
      .get<CardRow>(sceneId)
    if (forceRefresh && !existing)
      throw new AppError('NOT_FOUND', 'No scene card exists to refresh')
    const cardId = existing?.id ?? randomUUID()
    const selectedModel = modelId ?? existing?.model_id ?? scene.modelId
    if (!selectedModel.trim())
      throw new AppError('INVALID_INPUT', 'A scene-card planning model is required')
    const now = new Date().toISOString()
    if (existing) {
      db.prepare(
        `UPDATE scene_cards SET status = 'generating', model_id = ?, error = NULL, updated_at = ? WHERE id = ?`
      ).run(selectedModel, now, cardId)
    } else {
      db.prepare(
        `INSERT INTO scene_cards
         (id, scene_id, status, floor_plan, line_of_action, fixed_notes, state_axis_label,
          model_id, llm_raw_output, error, created_at, updated_at)
         VALUES (?, ?, 'generating', '', '', '', '', ?, NULL, NULL, ?, ?)`
      ).run(cardId, sceneId, selectedModel, now, now)
    }
    this.options.emit({ projectId, draftId: scene.draftId, sceneId, phase: 'coverage-started' })
    this.inflight.add(sceneId)
    const task = this.runPlan(projectId, scene, cardId, selectedModel, feedback, Boolean(existing))
      .catch((error) => this.markFailed(projectId, scene, cardId, error, Boolean(existing)))
      .finally(() => this.inflight.delete(sceneId))
    if (this.options.work) void this.options.work.track(projectId, task)
    return { cardId }
  }

  private async runPlan(
    projectId: string,
    scene: SceneContext,
    cardId: string,
    modelId: string,
    feedback: string | undefined,
    refresh: boolean
  ): Promise<void> {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const clips = this.eligibleClips(db, scene.sceneId)
    if (!clips.length)
      throw new AppError('INVALID_INPUT', 'This scene has no eligible non-transition clips')
    const snapshot = this.options.session.getSnapshot(projectId)
    const roster = this.entityRoster(projectId)
    const locationTag = clips
      .flatMap((clip) => clip.entityTags)
      .find((tag) => tag.entityType === 'location')
    const locationItem = locationTag
      ? this.options.entities
          .list(projectId, 'location')
          .find(
            ({ entity }) => entity.id === locationTag.entityId || entity.name === locationTag.name
          )
      : undefined
    const current = refresh ? this.getCard(projectId, scene.sceneId) : null
    const prompts = buildSceneCardPrompts({
      scene: { title: scene.title, description: scene.description },
      ...(locationItem
        ? {
            location: {
              name: locationItem.entity.name,
              description: locationItem.entity.description,
              viewLabels: locationItem.views.map((view) => view.label)
            }
          }
        : {}),
      eligibleClips: clips.map((clip, index) => ({
        index: index + 1,
        title: clip.title,
        videoPrompt: clip.videoPrompt,
        dialogue: clip.dialogue,
        durationSeconds: clip.durationSeconds,
        characters: clip.entityTags
          .filter((tag) => tag.entityType === 'character')
          .map((tag) => tag.name)
      })),
      projectStyleText: snapshot.project.promptText,
      defaults: snapshot.project.defaultSettings,
      entities: roster.map(({ name, type, description }) => ({ name, type, description })),
      ...this.promptGuidanceContext(snapshot, { imageFamilyId: scene.imageFamilyId }),
      ...(current
        ? {
            currentCard: {
              json: JSON.stringify(current),
              keepCodesHint:
                'Reconcile by setup code and retain stable codes for unchanged coverage.'
            }
          }
        : {}),
      ...(feedback?.trim() || current?.floorPlanLayout
        ? {
            feedback: [feedback?.trim(), floorplanPrompt(current?.floorPlanLayout)]
              .filter(Boolean)
              .join('\n\n')
          }
        : {})
    })
    const operation = this.options.operations?.start(projectId, {
      kind: 'scene-coverage-plan',
      targetId: cardId,
      input: { modelId, prompts, clips, previousCard: current }
    })
    if (operation) this.options.operations!.update(projectId, operation.id, { status: 'running' })
    const rawOutputs: string[] = []
    const requestIds: string[] = []
    try {
      const result = await this.llm.submitJsonWithRetry(
        modelId,
        prompts.systemPrompt,
        prompts.userPrompt,
        (raw) => {
          rawOutputs.push(raw)
          db.prepare('UPDATE scene_cards SET llm_raw_output = ? WHERE id = ?').run(
            rawOutputs.join('\n\n--- RETRY ATTEMPT ---\n\n'),
            cardId
          )
          if (operation)
            this.options.operations!.update(projectId, operation.id, {
              result: { rawOutputs: [...rawOutputs] }
            })
          return this.parseAndValidate(raw, clips.length)
        },
        {
          maxTokens: 16_000,
          timeoutMs: 5 * 60_000,
          temperature: 0.4,
          attempts: 2,
          onSubmitted: (requestId) => {
            requestIds.push(requestId)
            if (operation)
              this.options.operations!.update(projectId, operation.id, { jobIds: [...requestIds] })
          }
        }
      )
      this.persistPlan(db, cardId, result.data, clips, result.rawOutput, refresh)
      if (operation)
        this.options.operations!.update(projectId, operation.id, {
          status: 'ready',
          result: { rawOutputs, cardId }
        })
      this.options.emit({
        projectId,
        draftId: scene.draftId,
        sceneId: scene.sceneId,
        phase: 'coverage-ready'
      })
    } catch (error) {
      if (operation)
        this.options.operations!.update(projectId, operation.id, {
          status: 'failed',
          error: errorMessage(error),
          result: { rawOutputs, cardId }
        })
      throw error
    }
  }

  private parseAndValidate(
    raw: string,
    clipCount: number
  ): { success: true; data: LlmSceneCard } | { success: false; error: string } {
    const parsed = parseJson(raw, llmSceneCardSchema)
    if (!parsed.success) return parsed
    const masters = parsed.data.setups.filter((setup) => setup.kind === 'master')
    if (masters.length !== 1)
      return {
        success: false,
        error: `Expected exactly one master setup; received ${masters.length}`
      }
    const codes = new Set(parsed.data.setups.map((setup) => setup.code))
    if (codes.size !== parsed.data.setups.length)
      return { success: false, error: 'Setup codes must be unique' }
    const missingSetup = parsed.data.ledger.find((row) => !codes.has(row.setupCode))
    if (missingSetup)
      return {
        success: false,
        error: `Ledger clip ${missingSetup.clipIndex} references unknown setup ${missingSetup.setupCode}`
      }
    const indexes = parsed.data.ledger.map((row) => row.clipIndex).sort((a, b) => a - b)
    const expected = Array.from({ length: clipCount }, (_, index) => index + 1)
    if (
      indexes.length !== expected.length ||
      indexes.some((value, index) => value !== expected[index])
    ) {
      return {
        success: false,
        error: `Ledger clipIndex values must be a bijection over 1..${clipCount}; received ${indexes.join(', ')}`
      }
    }
    return parsed
  }

  private persistPlan(
    db: Database,
    cardId: string,
    plan: LlmSceneCard,
    clips: EligibleClip[],
    raw: string,
    refresh: boolean
  ): void {
    const now = new Date().toISOString()
    db.transaction(() => {
      const existingSetups = refresh
        ? db.prepare('SELECT * FROM scene_setups WHERE card_id = ?').all<SetupRow>(cardId)
        : []
      const oldLedger = new Map(
        db
          .prepare('SELECT * FROM scene_ledger_rows WHERE card_id = ?')
          .all<LedgerRow>(cardId)
          .map((row) => [row.clip_id, row])
      )
      const byCode = new Map(existingSetups.map((row) => [row.code, row]))
      const setupIds = new Map<string, string>()
      const keys = initialKeys(plan.setups.length)
      for (const [index, setup] of plan.setups.entries()) {
        const old = byCode.get(setup.code)
        const id = old?.id ?? randomUUID()
        setupIds.set(setup.code, id)
        const crop = setup.cropRect ? JSON.stringify(setup.cropRect) : null
        if (old) {
          const changed =
            old.framing !== setup.framing ||
            old.still_prompt !== setup.stillPrompt ||
            old.crop_rect !== crop
          db.prepare(
            `UPDATE scene_setups SET name = ?, kind = ?, framing = ?, eyeline = ?, crop_rect = ?,
             still_prompt = ?, stale = CASE WHEN approved_revision_id IS NOT NULL AND ? THEN 1 ELSE stale END,
             order_key = ?, updated_at = ? WHERE id = ?`
          ).run(
            setup.name,
            setup.kind,
            setup.framing,
            setup.eyeline,
            crop,
            setup.stillPrompt,
            changed ? 1 : 0,
            keys[index],
            now,
            id
          )
        } else {
          db.prepare(
            `INSERT INTO scene_setups
             (id, card_id, code, name, kind, framing, eyeline, crop_rect, still_prompt,
              still_status, still_job_id, still_asset_revision_id, approved_revision_id, stale,
              error, order_key, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'none', NULL, NULL, NULL, 0, NULL, ?, ?, ?)`
          ).run(
            id,
            cardId,
            setup.code,
            setup.name,
            setup.kind,
            setup.framing,
            setup.eyeline,
            crop,
            setup.stillPrompt,
            keys[index],
            now,
            now
          )
        }
      }
      for (const old of existingSetups) {
        if (setupIds.has(old.code)) continue
        if (old.approved_revision_id) continue
        // ON DELETE SET NULL deliberately preserves ledger history for manual repair.
        db.prepare('DELETE FROM scene_setups WHERE id = ?').run(old.id)
      }
      db.prepare('DELETE FROM scene_ledger_rows WHERE card_id = ?').run(cardId)
      for (const row of plan.ledger) {
        const clip = clips[row.clipIndex - 1]!
        const old = oldLedger.get(clip.id)
        db.prepare(
          `INSERT INTO scene_ledger_rows
           (id, card_id, clip_id, setup_id, blocking, state_axis, delta_prompt,
            original_video_prompt, original_clip_json, stamped_clip_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          randomUUID(),
          cardId,
          clip.id,
          setupIds.get(row.setupCode) ?? null,
          JSON.stringify(row.blocking),
          row.stateAxis,
          row.deltaPrompt,
          old?.original_video_prompt ?? null,
          old?.original_clip_json ?? null,
          old?.stamped_clip_json ?? null,
          now,
          now
        )
      }
      db.prepare(
        `UPDATE scene_cards SET status = 'draft', floor_plan = ?, line_of_action = ?,
         fixed_notes = ?, state_axis_label = ?, llm_raw_output = ?, error = NULL, updated_at = ?
         WHERE id = ? AND status = 'generating'`
      ).run(
        plan.floorPlan,
        plan.lineOfAction,
        plan.fixedNotes,
        plan.stateAxisLabel,
        raw,
        now,
        cardId
      )
    })
  }

  private markFailed(
    projectId: string,
    scene: SceneContext,
    cardId: string,
    error: unknown,
    preserveExistingChildren: boolean
  ): void {
    try {
      const { db } = this.options.session.getOpenProjectContext(projectId)
      const raw =
        error instanceof JsonRetryError
          ? error.rawOutputs.join('\n\n--- RETRY ATTEMPT ---\n\n')
          : null
      db.transaction(() => {
        if (!preserveExistingChildren) {
          db.prepare('DELETE FROM scene_ledger_rows WHERE card_id = ?').run(cardId)
          db.prepare('DELETE FROM scene_setups WHERE card_id = ?').run(cardId)
        }
        db.prepare(
          `UPDATE scene_cards SET status = 'failed', error = ?, llm_raw_output = COALESCE(?, llm_raw_output), updated_at = ? WHERE id = ?`
        ).run(errorMessage(error), raw, new Date().toISOString(), cardId)
      })
      this.options.emit({
        projectId,
        draftId: scene.draftId,
        sceneId: scene.sceneId,
        phase: 'coverage-failed',
        message: errorMessage(error)
      })
    } catch (persistError) {
      this.options.logger.error('Failed to land scene-card planning failure', {
        projectId,
        sceneId: scene.sceneId,
        error: errorMessage(persistError)
      })
    }
  }

  sceneCardCommand(projectId: string, command: SceneCardCommand): SceneCard {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const now = new Date().toISOString()
    let sceneId: string
    db.transaction(() => {
      if (command.type === 'card.update') {
        const card = this.requireCard(db, command.sceneId)
        if (command.patch.status === 'approved' && card.status !== 'draft') {
          throw new AppError(
            'CONFLICT',
            `Only a draft scene card can be approved (currently ${card.status})`
          )
        }
        const columns: Record<string, unknown> = {}
        if (command.patch.floorPlan !== undefined) columns['floor_plan'] = command.patch.floorPlan
        if (command.patch.floorPlanLayout !== undefined) {
          const encoded = command.patch.floorPlanLayout
            ? JSON.stringify(command.patch.floorPlanLayout)
            : null
          columns['floor_plan_json'] = encoded
          if (encoded !== card.floor_plan_json) {
            db.prepare('UPDATE scene_setups SET stale = 1, updated_at = ? WHERE card_id = ?').run(
              now,
              card.id
            )
          }
        }
        if (command.patch.lineOfAction !== undefined)
          columns['line_of_action'] = command.patch.lineOfAction
        if (command.patch.fixedNotes !== undefined)
          columns['fixed_notes'] = command.patch.fixedNotes
        if (command.patch.stateAxisLabel !== undefined)
          columns['state_axis_label'] = command.patch.stateAxisLabel
        if (command.patch.status !== undefined) columns['status'] = command.patch.status
        const entries = Object.entries(columns)
        if (entries.length)
          db.prepare(
            `UPDATE scene_cards SET ${entries.map(([key]) => `${key} = ?`).join(', ')}, updated_at = ? WHERE id = ?`
          ).run(...entries.map(([, value]) => value), now, card.id)
        sceneId = command.sceneId
      } else if (command.type === 'setup.add') {
        const card = this.requireCard(db, command.sceneId)
        const last = db
          .prepare(
            'SELECT order_key FROM scene_setups WHERE card_id = ? ORDER BY order_key DESC LIMIT 1'
          )
          .get<{ order_key: string }>(card.id)
        db.prepare(
          `INSERT INTO scene_setups (id, card_id, code, name, kind, framing, eyeline, crop_rect,
           still_prompt, still_status, stale, order_key, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'none', 0, ?, ?, ?)`
        ).run(
          randomUUID(),
          card.id,
          command.setup.code,
          command.setup.name,
          command.setup.kind,
          command.setup.framing,
          command.setup.eyeline,
          command.setup.cropRect ? JSON.stringify(command.setup.cropRect) : null,
          command.setup.stillPrompt,
          command.setup.orderKey ?? keyBetween(last?.order_key ?? null, null),
          now,
          now
        )
        sceneId = command.sceneId
      } else {
        const setupOrLedger =
          command.type === 'ledger.update'
            ? db
                .prepare(
                  `SELECT c.scene_id FROM scene_ledger_rows l JOIN scene_cards c ON c.id = l.card_id WHERE l.id = ?`
                )
                .get<{ scene_id: string }>(command.ledgerRowId)
            : db
                .prepare(
                  `SELECT c.scene_id FROM scene_setups s JOIN scene_cards c ON c.id = s.card_id WHERE s.id = ?`
                )
                .get<{ scene_id: string }>(command.setupId)
        if (!setupOrLedger) throw new AppError('NOT_FOUND', 'Scene-card row was not found')
        sceneId = setupOrLedger.scene_id
        if (command.type === 'setup.remove') {
          db.prepare('DELETE FROM scene_setups WHERE id = ?').run(command.setupId)
        } else {
          const mapped: Record<string, unknown> = {}
          if (command.type === 'setup.update') {
            const patch = command.patch
            if (patch.name !== undefined) mapped['name'] = patch.name
            if (patch.framing !== undefined) mapped['framing'] = patch.framing
            if (patch.eyeline !== undefined) mapped['eyeline'] = patch.eyeline
            if (patch.cropRect !== undefined)
              mapped['crop_rect'] = patch.cropRect ? JSON.stringify(patch.cropRect) : null
            if (patch.stillPrompt !== undefined) mapped['still_prompt'] = patch.stillPrompt
            if (patch.orderKey !== undefined) mapped['order_key'] = patch.orderKey
            const entries = Object.entries(mapped)
            if (entries.length)
              db.prepare(
                `UPDATE scene_setups SET ${entries.map(([key]) => `${key} = ?`).join(', ')}, updated_at = ? WHERE id = ?`
              ).run(...entries.map(([, value]) => value), now, command.setupId)
          } else {
            const patch = command.patch
            if (patch.blocking !== undefined) mapped['blocking'] = JSON.stringify(patch.blocking)
            if (patch.stateAxis !== undefined) mapped['state_axis'] = patch.stateAxis
            if (patch.deltaPrompt !== undefined) mapped['delta_prompt'] = patch.deltaPrompt
            if (patch.setupId !== undefined) mapped['setup_id'] = patch.setupId
            const entries = Object.entries(mapped)
            if (entries.length)
              db.prepare(
                `UPDATE scene_ledger_rows SET ${entries.map(([key]) => `${key} = ?`).join(', ')}, updated_at = ? WHERE id = ?`
              ).run(...entries.map(([, value]) => value), now, command.ledgerRowId)
          }
        }
      }
    })
    return this.getCard(projectId, sceneId!)!
  }

  generateSetupStill(
    projectId: string,
    setupId: string,
    feedback?: string,
    opts?: { extraProvenance?: Record<string, unknown> }
  ): GenerationJob {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const context = this.requireSetupContext(db, projectId, setupId)
    if (context.card.status !== 'approved')
      throw new AppError('CONFLICT', 'Approve the scene card before generating setup stills')
    if (context.setup.still_job_id) {
      const state = db
        .prepare('SELECT state FROM generation_jobs WHERE id = ?')
        .get<{ state: string }>(context.setup.still_job_id)?.state
      if (state && activeJobStates.has(state)) {
        throw new AppError('CONFLICT', 'An image job for this scene setup is already running')
      }
    }
    const master = context.setups.find((setup) => setup.kind === 'master')
    if (!master) throw new AppError('CONFLICT', 'The scene card has no master setup')
    if (context.setup.kind !== 'master' && !master.approved_revision_id) {
      throw new AppError(
        'INVALID_INPUT',
        'Approve the master setup before generating another setup'
      )
    }
    if (context.setup.kind === 'crop')
      throw new AppError(
        'INVALID_INPUT',
        'Crop setups are derived deterministically from the approved master'
      )
    const snapshot = this.options.session.getSnapshot(projectId)
    const selectedFamily =
      context.scene.imageFamilyId ??
      snapshot.project.defaultSettings.imageModelFamilyId ??
      undefined
    if (!selectedFamily)
      throw new AppError('INVALID_INPUT', 'No image model is selected for this storyboard')
    const family = this.options.catalog.listFamilies().find(({ id }) => id === selectedFamily)
    if (!family) throw new AppError('INVALID_INPUT', 'The selected image model no longer exists')
    if (!family.enabled)
      throw new AppError('INVALID_INPUT', `Image model "${family.displayName}" is disabled`)
    const refs = this.setupReferences(
      projectId,
      context.scene.sceneId,
      context.setup.kind,
      master.approved_revision_id
    )
    const endpoint = this.options.catalog.resolveEndpointForRequest(selectedFamily, 'image', {
      hasFirstFrame: false,
      hasLastFrame: false,
      referenceImageCount: refs.length,
      hasReferenceVideo: false,
      hasSourceAudio: false
    })
    const mapping = this.options.catalog.getEndpointMapping(endpoint.endpointId)
    if (!mapping.controls.some(({ control }) => control === 'prompt'))
      throw new AppError('CONFLICT', 'Image endpoint has no prompt mapping')
    const referenceControl = mapping.controls.find(({ control }) => control === 'referenceImages')
    const usedRefs = referenceControl
      ? referenceControl.schemaType === 'array'
        ? refs
        : refs.slice(0, 1)
      : []
    if (refs.length && !referenceControl)
      throw new AppError(
        'CONFLICT',
        'The selected image endpoint cannot accept the required scene references'
      )
    const builder = createProviderInput(
      mapping.controls,
      endpoint.endpointId,
      family.loraConfig ? loraExtraInputs(family.loraConfig) : undefined
    )
    const aspectApplied = snapshot.project.defaultSettings.aspectRatio
      ? builder.setControl('aspectRatio', snapshot.project.defaultSettings.aspectRatio)
      : false
    for (const ref of usedRefs) builder.pushUpload('referenceImages', ref.revisionId)
    const fixed = this.generationSafeguards()
    const labels = usedRefs.map((ref, index) => {
      if (index === 0 && context.setup.kind !== 'master')
        return `Image 1 shows the approved master of this scene. Preserve from Image 1: [wardrobe, lighting, set geometry, rendering style]. Render a different setup: ${context.setup.still_prompt}. Do not copy Image 1's camera angle/composition.`
      return `Image ${index + 1} shows ${ref.name}.`
    })
    const layout = context.card.floor_plan_json
      ? floorplanSchema.parse(JSON.parse(context.card.floor_plan_json))
      : null
    const effectivePrompt = [
      context.setup.still_prompt,
      context.card.floor_plan,
      floorplanPrompt(layout),
      context.card.line_of_action,
      context.card.fixed_notes,
      feedback?.trim(),
      labels.join(' '),
      fixed
    ]
      .filter(Boolean)
      .join('\n\n')
    builder.setControl('prompt', effectivePrompt)
    const job = this.options.generation.submit({
      projectId,
      ownerType: 'scene-setup',
      ownerId: setupId,
      mediaKind: 'image',
      familyId: selectedFamily,
      endpointId: endpoint.endpointId,
      capability: endpoint.capability,
      providerInput: builder.input,
      uploads: builder.uploads,
      provenance: {
        promptLayers: [],
        effectivePrompt,
        referenceRevisionIds: usedRefs.map((ref) => ref.revisionId),
        normalizedSettings: {
          ...opts?.extraProvenance,
          setupId,
          judgeBrief: `${context.setup.framing}\n${effectivePrompt}`,
          ...(aspectApplied ? { aspectRatio: snapshot.project.defaultSettings.aspectRatio } : {})
        }
      },
      displayName: `Scene setup ${context.setup.code} — ${context.setup.name}`,
      attachToSlot: false
    })
    db.prepare(
      `UPDATE scene_setups SET still_status = 'queued', still_job_id = ?, error = NULL, updated_at = ? WHERE id = ?`
    ).run(job.id, new Date().toISOString(), setupId)
    return job
  }

  async onGenerationCompletion(event: CompletionEvent): Promise<void> {
    try {
      if (event.state !== 'succeeded' || event.ownerType !== 'scene-setup' || !event.ownerId) return
      const { db } = this.options.session.getOpenProjectContext(event.projectId)
      const pending = db
        .prepare('SELECT still_job_id FROM scene_setups WHERE id = ?')
        .get<{ still_job_id: string | null }>(event.ownerId)
      if (pending?.still_job_id !== event.jobId) return
      if (!event.resultAssetId)
        throw new AppError('CONFLICT', `Setup job ${event.jobId} has no result asset`)
      const revisionId = db
        .prepare('SELECT active_revision_id FROM assets WHERE id = ? AND project_id = ?')
        .get<{ active_revision_id: string | null }>(
          event.resultAssetId,
          event.projectId
        )?.active_revision_id
      if (!revisionId)
        throw new AppError(
          'NOT_FOUND',
          `Result asset ${event.resultAssetId} has no active revision`
        )
      const now = new Date().toISOString()
      const changed = db.transaction(() => {
        const result = db
          .prepare(
            `UPDATE scene_setups SET still_asset_revision_id = ?, still_status = 'ready', still_job_id = NULL, error = NULL, updated_at = ? WHERE id = ? AND still_job_id = ?`
          )
          .run(revisionId, now, event.ownerId, event.jobId)
        if (!result.changes) return false
        db.prepare(
          `INSERT INTO scene_setup_attempts (id, setup_id, asset_revision_id, generation_job_id, note, created_at) VALUES (?, ?, ?, ?, NULL, ?)`
        ).run(randomUUID(), event.ownerId, revisionId, event.jobId, now)
        return true
      })
      if (!changed) return
      const owner = this.requireSetupContext(db, event.projectId, event.ownerId)
      this.options.emit({
        projectId: event.projectId,
        draftId: owner.scene.draftId,
        sceneId: owner.scene.sceneId,
        setupId: event.ownerId,
        phase: 'setup-still-updated'
      })
      const normalized = event.provenance['normalizedSettings'] as
        Record<string, unknown> | undefined
      const brief =
        typeof normalized?.['judgeBrief'] === 'string'
          ? normalized['judgeBrief']
          : owner.setup.still_prompt
      const refs = Array.isArray(event.provenance['referenceRevisionIds'])
        ? event.provenance['referenceRevisionIds'].filter(
            (id): id is string => typeof id === 'string'
          )
        : []
      const setupId = event.ownerId
      const judging = this.options.imageJudge
        .judgeImage(event.projectId, {
          candidateRevisionId: revisionId,
          brief,
          referenceRevisionIds: refs,
          rubricKind: 'setup-still'
        })
        .then((judgement) => {
          this.options.logger.info('Scene setup still judged', {
            setupId: event.ownerId,
            revisionId,
            verdict: judgement.verdict,
            score: judgement.score
          })
          this.options.onSetupStillJudged?.({
            projectId: event.projectId,
            setupId,
            revisionId,
            judgement,
            brief,
            referenceRevisionIds: refs,
            jobId: event.jobId,
            provenance: event.provenance
          })
        })
        .catch((error) =>
          this.options.logger.warn('Scene setup still judge failed', {
            setupId: event.ownerId,
            error: errorMessage(error)
          })
        )
      if (this.options.work) void this.options.work.track(event.projectId, judging)
    } catch (error) {
      this.options.logger.error('Scene setup completion failed', {
        projectId: event.projectId,
        setupId: event.ownerId,
        jobId: event.jobId,
        error: errorMessage(error)
      })
      try {
        if (event.ownerType !== 'scene-setup' || !event.ownerId) return
        const { db } = this.options.session.getOpenProjectContext(event.projectId)
        const changed = db
          .prepare(
            `UPDATE scene_setups SET still_status = 'failed', still_job_id = NULL, error = ?, updated_at = ?
           WHERE id = ? AND still_job_id = ?`
          )
          .run(errorMessage(error), new Date().toISOString(), event.ownerId, event.jobId).changes
        if (changed) {
          const owner = this.requireSetupContext(db, event.projectId, event.ownerId)
          this.options.emit({
            projectId: event.projectId,
            draftId: owner.scene.draftId,
            sceneId: owner.scene.sceneId,
            setupId: event.ownerId,
            phase: 'setup-still-updated'
          })
        }
      } catch (landingError) {
        this.options.logger.error('Failed to land scene setup completion error', {
          projectId: event.projectId,
          setupId: event.ownerId,
          jobId: event.jobId,
          error: errorMessage(landingError)
        })
      }
    }
  }

  onGenerationEvent(event: GenerationEvent): void {
    try {
      if (
        event.job.ownerType !== 'scene-setup' ||
        !event.job.ownerId ||
        !['failed', 'cancelled'].includes(event.job.state)
      )
        return
      const { db } = this.options.session.getOpenProjectContext(event.projectId)
      db.prepare(
        `UPDATE scene_setups SET still_status = 'failed', still_job_id = NULL, error = ?, updated_at = ? WHERE id = ? AND still_job_id = ?`
      ).run(
        event.job.errorMessage ?? `Generation ${event.job.state}`,
        new Date().toISOString(),
        event.job.ownerId,
        event.job.id
      )
    } catch (error) {
      this.options.logger.error('Scene setup generation event failed', {
        projectId: event.projectId,
        jobId: event.job.id,
        error: errorMessage(error)
      })
    }
  }

  async cropSetupStill(projectId: string, setupId: string, rect: CropRect): Promise<SceneSetup> {
    const parsed = cropRectSchema.safeParse(rect)
    if (!parsed.success)
      throw new AppError(
        'INVALID_INPUT',
        parsed.error.issues.map((issue) => issue.message).join('; ')
      )
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const context = this.requireSetupContext(db, projectId, setupId)
    if (context.setup.kind !== 'crop')
      throw new AppError('INVALID_INPUT', 'Only crop setups can use deterministic cropping')
    const master = context.setups.find((setup) => setup.kind === 'master')
    if (!master?.approved_revision_id)
      throw new AppError('INVALID_INPUT', 'Approve the master setup before cropping')
    const result = await this.options.media.cropImage(
      projectId,
      master.approved_revision_id,
      parsed.data,
      { kind: 'setup-crop', sourceRevisionId: master.approved_revision_id, rect: parsed.data }
    )
    const now = new Date().toISOString()
    db.transaction(() => {
      db.prepare(
        `INSERT INTO scene_setup_attempts (id, setup_id, asset_revision_id, generation_job_id, note, created_at) VALUES (?, ?, ?, NULL, 'crop of master', ?)`
      ).run(randomUUID(), setupId, result.revision.id, now)
      db.prepare(
        `UPDATE scene_setups SET crop_rect = ?, still_asset_revision_id = ?, still_status = 'ready', error = NULL, updated_at = ? WHERE id = ?`
      ).run(JSON.stringify(parsed.data), result.revision.id, now, setupId)
    })
    return this.requireSetupContext(db, projectId, setupId).setupMapped
  }

  approveSetupStill(projectId: string, setupId: string, revisionId: string): SceneSetup {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const context = this.requireSetupContext(db, projectId, setupId)
    const attempt = db
      .prepare('SELECT 1 FROM scene_setup_attempts WHERE setup_id = ? AND asset_revision_id = ?')
      .get(setupId, revisionId)
    if (!attempt)
      throw new AppError('INVALID_INPUT', 'The revision is not an attempt for this setup')
    const now = new Date().toISOString()
    db.transaction(() => {
      db.prepare(
        `UPDATE scene_setups SET approved_revision_id = ?, still_status = 'approved', stale = 0, updated_at = ? WHERE id = ?`
      ).run(revisionId, now, setupId)
      if (context.setup.kind === 'master')
        db.prepare(
          `UPDATE scene_setups SET stale = 1, updated_at = ? WHERE card_id = ? AND id != ? AND kind IN ('crop','generated') AND approved_revision_id IS NOT NULL`
        ).run(now, context.setup.card_id, setupId)
    })
    return this.requireSetupContext(db, projectId, setupId).setupMapped
  }

  stampCoverage(projectId: string, sceneId: string, setupId?: string): { stamped: number } {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    this.requireSceneContext(db, projectId, sceneId)
    const card = this.requireCard(db, sceneId)
    const rows = db
      .prepare(
        `SELECT l.*, s.approved_revision_id
       FROM scene_ledger_rows l JOIN scene_setups s ON s.id = l.setup_id
       WHERE l.card_id = ? AND s.approved_revision_id IS NOT NULL ${setupId ? 'AND s.id = ?' : ''}`
      )
      .all<LedgerRow & { approved_revision_id: string }>(
        ...(setupId ? [card.id, setupId] : [card.id])
      )
    db.transaction(() => {
      for (const row of rows) {
        const original = clipSnapshot(db, row.clip_id)
        // A legacy stamp has no trustworthy original image. Never invent one from its stamped state.
        if (row.original_video_prompt == null) {
          db.prepare(
            'UPDATE scene_ledger_rows SET original_video_prompt = ?, original_clip_json = ?, updated_at = ? WHERE id = ?'
          ).run(original.video_prompt, JSON.stringify(original), new Date().toISOString(), row.id)
        }
        this.sync.storyboardCommand(projectId, {
          type: 'clip.update',
          clipId: row.clip_id,
          patch: {
            imageAssetRevisionId: row.approved_revision_id,
            imageRole: 'first-frame',
            videoPromptDocument: textDocument(row.delta_prompt)
          }
        })
        db.prepare(
          'UPDATE storyboard_clips SET confirmed_image_revision_id = ?, updated_at = ? WHERE id = ?'
        ).run(row.approved_revision_id, new Date().toISOString(), row.clip_id)
        db.prepare(
          'UPDATE scene_ledger_rows SET stamped_clip_json = ?, updated_at = ? WHERE id = ?'
        ).run(JSON.stringify(clipSnapshot(db, row.clip_id)), new Date().toISOString(), row.id)
      }
    })
    return { stamped: rows.length }
  }

  removeCoverage(
    projectId: string,
    sceneId: string,
    restorePrompts: boolean
  ): { warnings: string[] } {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    this.requireSceneContext(db, projectId, sceneId)
    const card = this.requireCard(db, sceneId)
    const rows = restorePrompts
      ? db
          .prepare(
            'SELECT * FROM scene_ledger_rows WHERE card_id = ? AND original_video_prompt IS NOT NULL'
          )
          .all<LedgerRow>(card.id)
      : []
    const warnings = new Set<string>()
    db.transaction(() => {
      for (const row of rows) {
        const current = clipSnapshot(db, row.clip_id)
        const original = row.original_clip_json
          ? (JSON.parse(row.original_clip_json) as CoverageClipSnapshot)
          : null
        const stamped = row.stamped_clip_json
          ? (JSON.parse(row.stamped_clip_json) as CoverageClipSnapshot)
          : null
        const patch: {
          videoPromptDocument?: ReturnType<typeof textDocument>
          imageAssetRevisionId?: string | null
          imageRole?: ClipRow['image_role']
        } = {}
        if (original && stamped) {
          if (
            current.video_prompt === stamped.video_prompt &&
            current.video_prompt_document === stamped.video_prompt_document
          ) {
            patch.videoPromptDocument = original.video_prompt_document
              ? JSON.parse(original.video_prompt_document)
              : textDocument(original.video_prompt)
          }
          if (current.image_asset_revision_id === stamped.image_asset_revision_id)
            patch.imageAssetRevisionId = original.image_asset_revision_id
          if (current.image_role === stamped.image_role) patch.imageRole = original.image_role
          if (Object.keys(patch).length)
            this.sync.storyboardCommand(projectId, {
              type: 'clip.update',
              clipId: row.clip_id,
              patch
            })
          if (current.confirmed_image_revision_id === stamped.confirmed_image_revision_id) {
            db.prepare(
              'UPDATE storyboard_clips SET confirmed_image_revision_id = ? WHERE id = ?'
            ).run(original.confirmed_image_revision_id, row.clip_id)
          }
        } else {
          if (current.video_prompt === row.delta_prompt)
            this.sync.storyboardCommand(projectId, {
              type: 'clip.update',
              clipId: row.clip_id,
              patch: { videoPromptDocument: textDocument(row.original_video_prompt!) }
            })
          warnings.add(
            'Older coverage did not save the original image settings; current images and confirmations were preserved.'
          )
        }
      }
      db.prepare('DELETE FROM scene_cards WHERE id = ?').run(card.id)
    })
    return { warnings: [...warnings] }
  }

  private requireSceneContext(db: Database, projectId: string, sceneId: string): SceneContext {
    const row = db
      .prepare(
        `SELECT s.id AS scene_id, s.title, s.description, d.id AS draft_id, d.status AS draft_status,
              d.model_id, d.image_family_id
       FROM storyboard_scenes s JOIN storyboard_acts a ON a.id = s.act_id
       JOIN storyboard_drafts d ON d.id = a.draft_id
       WHERE s.id = ? AND d.project_id = ? AND d.status != 'archived'`
      )
      .get<{
        scene_id: string
        title: string
        description: string
        draft_id: string
        draft_status: string
        model_id: string
        image_family_id: string | null
      }>(sceneId, projectId)
    if (!row) throw new AppError('NOT_FOUND', `Active storyboard scene ${sceneId} was not found`)
    return {
      sceneId: row.scene_id,
      title: row.title,
      description: row.description,
      draftId: row.draft_id,
      draftStatus: row.draft_status,
      modelId: row.model_id,
      imageFamilyId: row.image_family_id
    }
  }

  private eligibleClips(db: Database, sceneId: string): EligibleClip[] {
    return db
      .prepare(
        `SELECT c.id, c.title, c.video_prompt, c.dialogue, c.duration_seconds, c.entity_tags
       FROM storyboard_clips c WHERE c.scene_id = ? AND c.title NOT LIKE 'Transition:%'
       AND NOT EXISTS (SELECT 1 FROM reference_bindings r WHERE r.owner_type = 'clip'
         AND r.owner_id = c.applied_slot_id AND r.role = 'last-frame')
       ORDER BY c.order_key, c.id`
      )
      .all<{
        id: string
        title: string
        video_prompt: string
        dialogue: string | null
        duration_seconds: number | null
        entity_tags: string
      }>(sceneId)
      .map((row) => ({
        id: row.id,
        title: row.title,
        videoPrompt: row.video_prompt,
        dialogue: row.dialogue,
        durationSeconds: row.duration_seconds,
        entityTags: this.parseJson(row.entity_tags, [], row.id)
      }))
  }

  private requireCard(db: Database, sceneId: string): CardRow {
    const card = db.prepare('SELECT * FROM scene_cards WHERE scene_id = ?').get<CardRow>(sceneId)
    if (!card) throw new AppError('NOT_FOUND', `Scene card for ${sceneId} was not found`)
    return card
  }

  private requireSetupContext(db: Database, projectId: string, setupId: string) {
    const setup = db.prepare('SELECT * FROM scene_setups WHERE id = ?').get<SetupRow>(setupId)
    if (!setup) throw new AppError('NOT_FOUND', `Scene setup ${setupId} was not found`)
    const card = db.prepare('SELECT * FROM scene_cards WHERE id = ?').get<CardRow>(setup.card_id)
    if (!card) throw new AppError('NOT_FOUND', 'Scene card was not found')
    const scene = this.requireSceneContext(db, projectId, card.scene_id)
    const setups = db.prepare('SELECT * FROM scene_setups WHERE card_id = ?').all<SetupRow>(card.id)
    return { setup, setupMapped: this.mapSetup(setup, []), card, scene, setups }
  }

  /** Approved scene ground truth, followed by the clip's tagged entity views. */
  continuityReferences(
    projectId: string,
    sceneId: string,
    entityTags: EligibleClip['entityTags']
  ): Array<{ revisionId: string; name: string }> {
    const card = this.getCard(projectId, sceneId)
    const master = card?.setups.find((setup) => setup.kind === 'master')
    return this.setupReferences(
      projectId,
      sceneId,
      'generated',
      master?.approvedRevisionId ?? null,
      entityTags
    )
  }

  private setupReferences(
    projectId: string,
    sceneId: string,
    kind: SceneSetup['kind'],
    approvedMaster: string | null,
    continuityTags?: EligibleClip['entityTags']
  ): Array<{ revisionId: string; name: string }> {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const tags = continuityTags ?? this.eligibleClips(db, sceneId).flatMap((clip) => clip.entityTags)
    const characterNames = new Set(
      tags.filter((tag) => tag.entityType === 'character').map((tag) => tag.name)
    )
    const locationTag = tags.find((tag) => tag.entityType === 'location')
    const locations = this.options.entities.list(projectId, 'location')
    const location = locationTag
      ? locations.find(
          ({ entity }) => entity.id === locationTag.entityId || entity.name === locationTag.name
        )
      : undefined
    const refs: Array<{ revisionId: string; name: string }> = []
    if (kind !== 'master' && approvedMaster)
      refs.push({ revisionId: approvedMaster, name: 'the approved master of this scene' })
    if (location) {
      const views =
        kind === 'master' || continuityTags !== undefined
          ? location.views.filter((view) => view.id === location.entity.defaultViewId)
          : location.views.filter((view) => view.id !== location.entity.defaultViewId)
      for (const view of views)
        if (view.activeRevisionId)
          refs.push({
            revisionId: view.activeRevisionId,
            name: `${location.entity.name} — ${view.label}`
          })
    }
    for (const character of this.entityRoster(projectId).filter(
      (item) =>
        continuityTags !== undefined
          ? (item.type === 'character' || item.type === 'prop') &&
            tags.some((tag) => tag.entityType === item.type &&
              (tag.entityId === item.id || tag.name === item.name))
          : item.type === 'character' && characterNames.has(item.name)
    )) {
      if (character.defaultRevisionId)
        refs.push({ revisionId: character.defaultRevisionId, name: character.name })
    }
    return [...new Map(refs.map((ref) => [ref.revisionId, ref])).values()]
  }

  private generationSafeguards(): string {
    return 'Use approved images as ground truth. Describe layout as explicit frame geometry, not intent. Preserve wardrobe, lighting, set geometry, and rendering style from the named references; do not copy their camera angle or composition unless this is the master itself. Allow each character’s canonical accent colors. Add no saturated color except one named emissive hero accent occupying at most about 5% of frame; walls, furniture, skin, hair, shadows, and ambient light must NOT inherit that accent. Express state changes as explicit edit lists and counts as arrangements with excluded alternatives.'
  }

  private assembleCard(db: Database, row: CardRow): SceneCard {
    const attempts = db
      .prepare(
        `SELECT a.* FROM scene_setup_attempts a JOIN scene_setups s ON s.id = a.setup_id WHERE s.card_id = ? ORDER BY a.created_at, a.id`
      )
      .all<AttemptRow>(row.id)
    const attemptsBySetup = new Map<string, SceneSetupAttempt[]>()
    for (const attempt of attempts)
      attemptsBySetup.set(attempt.setup_id, [
        ...(attemptsBySetup.get(attempt.setup_id) ?? []),
        this.mapAttempt(attempt)
      ])
    return {
      id: row.id,
      sceneId: row.scene_id,
      status: row.status,
      floorPlan: row.floor_plan,
      floorPlanLayout: row.floor_plan_json
        ? floorplanSchema.parse(JSON.parse(row.floor_plan_json))
        : null,
      lineOfAction: row.line_of_action,
      fixedNotes: row.fixed_notes,
      stateAxisLabel: row.state_axis_label,
      modelId: row.model_id,
      llmRawOutput: row.llm_raw_output,
      error: row.error,
      setups: db
        .prepare('SELECT * FROM scene_setups WHERE card_id = ? ORDER BY order_key, created_at, id')
        .all<SetupRow>(row.id)
        .map((setup) => this.mapSetup(setup, attemptsBySetup.get(setup.id) ?? [])),
      ledger: db
        .prepare('SELECT * FROM scene_ledger_rows WHERE card_id = ? ORDER BY created_at, id')
        .all<LedgerRow>(row.id)
        .map((ledger) => this.mapLedger(ledger)),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  private mapSetup(row: SetupRow, attempts: SceneSetupAttempt[]): SceneSetup {
    return {
      id: row.id,
      cardId: row.card_id,
      code: row.code,
      name: row.name,
      kind: row.kind,
      framing: row.framing,
      eyeline: row.eyeline,
      cropRect: row.crop_rect
        ? cropRectSchema.parse(this.parseJson(row.crop_rect, null, row.id))
        : null,
      stillPrompt: row.still_prompt,
      stillStatus: row.still_status,
      stillJobId: row.still_job_id,
      stillAssetRevisionId: row.still_asset_revision_id,
      approvedRevisionId: row.approved_revision_id,
      stale: Boolean(row.stale),
      error: row.error,
      orderKey: row.order_key,
      attempts,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  private mapLedger(row: LedgerRow): SceneLedgerRow {
    return {
      id: row.id,
      cardId: row.card_id,
      clipId: row.clip_id,
      setupId: row.setup_id,
      blocking: this.parseJson(row.blocking, {}, row.id),
      stateAxis: row.state_axis,
      deltaPrompt: row.delta_prompt,
      originalVideoPrompt: row.original_video_prompt,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  private mapAttempt(row: AttemptRow): SceneSetupAttempt {
    return {
      id: row.id,
      setupId: row.setup_id,
      assetRevisionId: row.asset_revision_id,
      generationJobId: row.generation_job_id,
      note: row.note,
      createdAt: row.created_at
    }
  }

  private parseJson<T>(value: string, fallback: T, rowId: string): T {
    try {
      return JSON.parse(value) as T
    } catch (error) {
      this.options.logger.warn('Falling back after corrupt persisted scene-card JSON', {
        rowId,
        error: errorMessage(error)
      })
      return fallback
    }
  }
}
