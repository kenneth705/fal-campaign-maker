import { createHash, randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  characterSheetResultSchema,
  type CharacterSheetEvent,
  type MissingCharacterSheets,
  type CharacterSheetResult,
  type SheetStylePreset,
  type SheetType
} from '@shared/domain/character-sheet'
import { DEFAULT_STORYBOARD_MODEL } from '@shared/domain/storyboard'
import { cosineSimilarity, COSINE_MATCH_THRESHOLD } from '@shared/domain/identity-qc'
import { AppError } from '@shared/ipc/envelope'
import { z } from 'zod'
import type { FalQueueAdapter } from '../generation/adapter'
import {
  buildSheetPrompt,
  countWords,
  ideogramStyleForPreset,
  mapBibleStyleToPreset
} from './character-sheet-prompts'
import type { EntityService } from './entities'
import type { IdentityQcService } from './identity-qc'
import type { ImageJudgeService } from './image-judge'
import type { JudgedGenerationRunner } from './judged-generation-runner'
import type { Logger } from './logger'
import type { MediaService } from './media'
import type { OnboardingService } from './onboarding/service'
import type { ProjectSessionService } from './project-session'
import { parseJson, StoryboardLlm } from './storyboard/llm'

const IDEOGRAM_ENDPOINT = 'fal-ai/ideogram/character'
const NANO_BANANA_EDIT_ENDPOINT = 'fal-ai/nano-banana-pro/edit'
const TIMEOUT_MS = 300_000
const POLL_INTERVAL_MS = 1_500
const APPROVED_PORTRAIT_PRIORITY =
  'The supplied portrait is the approved visual source of truth. Preserve its visible face, hair, age, proportions, and wardrobe when the written description conflicts. Use the written description for details not visible in the portrait. Do not copy its background into the sheet.'

export const CHARACTER_SHEET_EXTRACTION_SYSTEM_PROMPT = `Condense a character description into two prompt slots. Return only JSON matching {"identity":"...","wardrobe":"..."}. IDENTITY must cover these eight attributes in this exact order: apparent sex or gender presentation, age band, build, skin tone, hair colour, hair length and texture, face shape, and one distinguishing feature with its side, position, and size. Put gender presentation first and do not infer it from the name. WARDROBE must list garments from top to bottom, each with a colour and material, then footwear and accessories, plus their condition. Write each slot as one clause. Use concrete visual language only. The combined identity and wardrobe must be no more than 140 words.`

const sheetReviewSlotsSchema = z.object({
  layout: z.string(),
  identity: z.string(),
  wardrobe: z.string(),
  views: z.string(),
  style: z.string(),
  light: z.string(),
  negative: z.string()
})

function sheetJudgeBrief(
  description: string,
  portrait: boolean,
  slots?: z.infer<typeof sheetReviewSlotsSchema>
): string {
  if (portrait)
    return [
      'The supplied approved portrait is the sole visual authority for face, hair, apparent age, proportions, and visible wardrobe. Compare the candidate directly against those pixels. Do not infer an appearance from a written character biography or invent portrait details that are not visible. Do not copy the portrait background.',
      slots
        ? `Exact production layout and presentation contract:\n${[slots.layout, slots.views, slots.style, slots.light].join('. ')}`
        : 'Judge character consistency and sheet presentation; the original panel layout contract is unavailable.'
    ].join('\n\n')
  return [
    description,
    ...(slots
      ? [
          `Exact production layout and appearance contract:\n${[slots.layout, slots.identity, slots.wardrobe, slots.views, slots.style, slots.light].filter(Boolean).join('. ')}`
        ]
      : [])
  ].join('\n\n')
}

const extractedPromptSlotsSchema = z
  .object({
    identity: z.string().trim().min(1),
    wardrobe: z.string().trim().min(1)
  })
  .refine(({ identity, wardrobe }) => countWords(`${identity} ${wardrobe}`) <= 140, {
    message: 'identity and wardrobe must total no more than 140 words'
  })

type ExtractedPromptSlots = z.infer<typeof extractedPromptSlotsSchema>

interface CharacterSheetPromptLlm {
  submitJsonWithRetry<T>(
    modelId: string,
    systemPrompt: string,
    userPrompt: string,
    parse: (raw: string) => { success: true; data: T } | { success: false; error: string },
    opts?: {
      temperature?: number
      maxTokens?: number
      timeoutMs?: number
      attempts?: number
      onSubmitted?: (requestId: string) => void
    }
  ): Promise<{ data: T }>
}

const wait = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds))

export interface CharacterSheetServiceOptions {
  session: ProjectSessionService
  entities: EntityService
  media: MediaService
  adapter: FalQueueAdapter
  judgedRunner: JudgedGenerationRunner
  identityQc: IdentityQcService
  imageJudge?: Pick<ImageJudgeService, 'judgeImage'>
  onboarding?: Pick<OnboardingService, 'getActiveFilmBible' | 'updateCharacterSheetBuild'> &
    Partial<Pick<OnboardingService, 'getApprovedPortrait'>>
  logger: Logger
  emit: (event: CharacterSheetEvent) => void
  operations?: {
    start(
      projectId: string,
      input: { kind: string; targetId: string; input: Record<string, unknown> }
    ): { id: string }
    update(
      projectId: string,
      id: string,
      patch: {
        status?:
          'queued' | 'running' | 'ready' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
        result?: Record<string, unknown>
        error?: string | null
        jobIds?: string[]
      }
    ): void
  }
  llm?: CharacterSheetPromptLlm
}

export interface BuildSheetInput {
  entityId: string
  sheetType?: SheetType
  stylePreset?: SheetStylePreset
  portraitRevisionId?: string
  mode?: 'portrait' | 'description'
}

interface SheetProviderRequest {
  phase: 'image-generation' | 'prompt-extraction'
  endpointId: string
  requestId: string
  attemptIndex: number
  acceptedAt: string
  providerInput?: Record<string, unknown>
  rawOutput?: unknown
  completedAt?: string
}

export class CharacterSheetService {
  private readonly buildFinishes = new Map<string, Promise<void>>()
  private readonly activeBuilds = new Set<string>()
  private readonly operationIds = new Map<string, string>()
  private readonly operationResults = new Map<string, Record<string, unknown>>()
  private readonly providerRequests = new Map<string, SheetProviderRequest[]>()
  private readonly projectBuildTails = new Map<string, Promise<void>>()
  private readonly promptExtractionCache = new Map<
    string,
    ExtractedPromptSlots & { promptFallback: boolean }
  >()
  private readonly llm: CharacterSheetPromptLlm

  constructor(private readonly options: CharacterSheetServiceOptions) {
    this.llm = options.llm ?? new StoryboardLlm(options)
  }

  listMissingSheets(projectId: string): MissingCharacterSheets {
    const candidates: MissingCharacterSheets['candidates'] = []
    const skipped: MissingCharacterSheets['skipped'] = []
    for (const { entity, views } of this.options.entities.list(projectId, 'character')) {
      const sheet = views.find(({ label }) => label.toLowerCase() === 'character sheet')
      if (sheet?.activeRevisionId) continue

      const reasons: MissingCharacterSheets['skipped'][number]['reasons'] = []
      if (!entity.description.trim()) reasons.push('no-description')
      const portrait = views.find(({ id }) => id === entity.defaultViewId)
      const approved = this.options.onboarding?.getApprovedPortrait?.(projectId, entity.id)
      if (!(approved !== undefined ? approved : portrait?.activeRevisionId))
        reasons.push('no-portrait')
      if (reasons.length > 0) skipped.push({ entityId: entity.id, name: entity.name, reasons })
      else candidates.push({ entityId: entity.id, name: entity.name })
    }
    return { candidates, skipped }
  }

  async reviewSheet(
    projectId: string,
    input: { entityId: string; revisionId: string; verdict: 'judge' | 'approve' }
  ): Promise<{
    revisionId: string
    approved: boolean
    score: number | null
    issues: string[]
  }> {
    if (!this.options.operations)
      throw new AppError('INTERNAL', 'Durable review storage is unavailable')
    const character = this.options.entities
      .list(projectId, 'character')
      .find(({ entity }) => entity.id === input.entityId)
    const view = character?.views.find(({ label }) => label.toLowerCase() === 'character sheet')
    if (!character || !view) throw new AppError('NOT_FOUND', 'Character sheet was not found')
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const lineage = db
      .prepare(
        `SELECT current.asset_id AS current_asset, candidate.asset_id AS candidate_asset
      FROM asset_revisions current, asset_revisions candidate WHERE current.id = ? AND candidate.id = ?`
      )
      .get<{ current_asset: string; candidate_asset: string }>(
        view.activeRevisionId,
        input.revisionId
      )
    const pendingDescription = db
      .prepare(
        `SELECT id FROM production_operations WHERE project_id=? AND kind='character-sheet'
      AND target_id=? AND json_extract(input_json,'$.mode')='description'
      AND json_extract(result_json,'$.revisionId')=? AND json_extract(result_json,'$.viewId')=?`
      )
      .get(projectId, input.entityId, input.revisionId, view.id)
    if ((!lineage || lineage.current_asset !== lineage.candidate_asset) && !pendingDescription)
      throw new AppError(
        'INVALID_INPUT',
        'The selected revision does not belong to this character sheet'
      )
    const operation = this.options.operations.start(projectId, {
      kind: 'character-sheet-review',
      targetId: input.entityId,
      input: { ...input }
    })
    try {
      let score: number | null = null
      let issues: string[] = []
      if (input.verdict === 'judge') {
        if (!this.options.imageJudge) throw new AppError('INTERNAL', 'Image review is unavailable')
        this.options.operations.update(projectId, operation.id, { status: 'running' })
        const approvedPortrait = this.options.onboarding?.getApprovedPortrait?.(
          projectId,
          input.entityId
        )
        // View adoption copies the pixels into a new revision. Recover the exact
        // generation contract from that revision or its byte-identical source.
        const source = db
          .prepare(
            `SELECT source.provenance FROM asset_revisions source
          JOIN asset_revisions candidate ON source.checksum = candidate.checksum
          WHERE candidate.id = ? AND json_extract(source.provenance, '$.kind') = 'character-sheet'
          ORDER BY (source.id = candidate.id) DESC, source.created_at DESC LIMIT 1`
          )
          .get<{ provenance: string }>(input.revisionId)
        const metadata = source ? (JSON.parse(source.provenance) as Record<string, unknown>) : {}
        const slots = sheetReviewSlotsSchema.safeParse(metadata['slots'])
        const portrait =
          pendingDescription || metadata['mode'] === 'description'
            ? null
            : approvedPortrait !== undefined
              ? approvedPortrait
              : character.views.find(({ id }) => id === character.entity.defaultViewId)
                  ?.activeRevisionId
        const result = await this.options.imageJudge.judgeImage(projectId, {
          candidateRevisionId: input.revisionId,
          rubricKind: 'character-turnaround',
          brief: sheetJudgeBrief(
            typeof metadata['description'] === 'string'
              ? metadata['description']
              : character.entity.description,
            !!portrait,
            slots.success ? slots.data : undefined
          ),
          referenceRevisionIds: portrait ? [portrait] : [],
          referenceRoles: portrait ? { [portrait]: 'approved portrait' } : {}
        })
        if (result.errorMessage) throw new AppError('INTERNAL', result.errorMessage)
        score = result.score
        issues = result.issues
      } else {
        if (pendingDescription) {
          db.prepare(
            'UPDATE entity_views SET active_revision_id=?, updated_at=? WHERE id=? AND entity_id=?'
          ).run(input.revisionId, new Date().toISOString(), view.id, input.entityId)
        } else this.options.entities.setViewActiveRevision(projectId, view.id, input.revisionId)
      }
      const result = {
        revisionId: input.revisionId,
        approved: input.verdict === 'approve',
        score,
        issues
      }
      this.options.operations.update(projectId, operation.id, { status: 'completed', result })
      this.options.emit({ projectId, entityId: input.entityId, viewId: view.id })
      return result
    } catch (error) {
      this.options.operations.update(projectId, operation.id, {
        status: 'failed',
        error: errorMessage(error)
      })
      throw error
    }
  }

  isBuildActive(projectId: string, entityId: string): boolean {
    return this.activeBuilds.has(`${projectId}:${entityId}`)
  }

  async drainProject(projectId: string): Promise<void> {
    await Promise.all(
      [...this.buildFinishes]
        .filter(([key]) => key.startsWith(`${projectId}:`))
        .map(([, promise]) => promise)
    )
  }

  async buildSheet(projectId: string, input: BuildSheetInput): Promise<CharacterSheetResult> {
    const key = `${projectId}:${input.entityId}`
    if (this.activeBuilds.has(key))
      throw new AppError('CONFLICT', 'A character sheet build is already queued or running')
    const character = this.options.entities
      .list(projectId, 'character')
      .find(({ entity }) => entity.id === input.entityId)
    if (!character) throw new AppError('NOT_FOUND', 'Character was not found')
    const mode = input.mode ?? 'portrait'
    if (mode === 'description' && !this.options.operations)
      throw new AppError('INTERNAL', 'Description-first sheets require durable review storage')
    if (!character.entity.description.trim())
      throw new AppError('INVALID_INPUT', 'Character description cannot be empty')
    const approved = this.options.onboarding?.getApprovedPortrait?.(projectId, input.entityId)
    const portraitRevisionId =
      mode === 'description'
        ? undefined
        : (input.portraitRevisionId ??
          (approved !== undefined
            ? approved
            : character.views.find(({ id }) => id === character.entity.defaultViewId)
                ?.activeRevisionId))
    if (mode === 'portrait' && !portraitRevisionId)
      throw new AppError(
        'INVALID_INPUT',
        'Approve a portrait for this character before building a sheet'
      )
    if (
      mode === 'portrait' &&
      approved !== undefined &&
      input.portraitRevisionId &&
      input.portraitRevisionId !== approved
    ) {
      throw new AppError(
        'CONFLICT',
        'The selected portrait is not the approved onboarding portrait'
      )
    }
    const frozenInput = {
      ...input,
      mode,
      portraitRevisionId: portraitRevisionId ?? undefined,
      description: character.entity.description
    }
    const operation = this.options.operations?.start(projectId, {
      kind: 'character-sheet',
      targetId: input.entityId,
      input: frozenInput
    })
    if (operation) this.operationIds.set(key, operation.id)
    this.activeBuilds.add(key)
    let finish!: () => void
    this.buildFinishes.set(
      key,
      new Promise<void>((resolve) => {
        finish = resolve
      })
    )
    const status = { revisionId: null, score: null, outcome: null, attempts: 0, error: null }
    this.options.onboarding?.updateCharacterSheetBuild(projectId, input.entityId, {
      ...status,
      status: 'queued'
    })
    try {
      const result = await this.enqueueProjectBuild(projectId, async () => {
        if (operation)
          this.options.operations?.update(projectId, operation.id, { status: 'running' })
        this.options.onboarding?.updateCharacterSheetBuild(projectId, input.entityId, {
          ...status,
          status: 'building'
        })
        return this.buildSheetNow(projectId, frozenInput)
      })
      if (operation)
        this.updateBuildOperation(projectId, input.entityId, {
          status: 'completed',
          result: { ...result }
        })
      this.options.onboarding?.updateCharacterSheetBuild(projectId, input.entityId, {
        status: 'succeeded',
        revisionId: result.revisionId,
        score: result.judgementScore,
        outcome: result.judgeOutcome,
        attempts: result.attemptCount,
        error: null,
        result
      })
      return result
    } catch (error) {
      if (operation)
        this.options.operations?.update(projectId, operation.id, {
          status: 'failed',
          error: errorMessage(error)
        })
      this.options.onboarding?.updateCharacterSheetBuild(projectId, input.entityId, {
        ...status,
        status: 'failed',
        error: errorMessage(error)
      })
      throw error
    } finally {
      finish()
      this.buildFinishes.delete(key)
      this.activeBuilds.delete(key)
      this.operationIds.delete(key)
      this.operationResults.delete(key)
      this.providerRequests.delete(key)
    }
  }

  /** A promise tail per project is a small FIFO: failures are swallowed only on
   *  the tail, while each caller still receives its own rejection. */
  private async enqueueProjectBuild<T>(projectId: string, task: () => Promise<T>): Promise<T> {
    const prior = this.projectBuildTails.get(projectId) ?? Promise.resolve()
    const run = prior.then(task, task)
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    this.projectBuildTails.set(projectId, tail)
    try {
      return await run
    } finally {
      if (this.projectBuildTails.get(projectId) === tail) this.projectBuildTails.delete(projectId)
    }
  }

  private async buildSheetNow(
    projectId: string,
    input: BuildSheetInput & { description?: string }
  ): Promise<CharacterSheetResult> {
    const character = this.options.entities
      .list(projectId, 'character')
      .find(({ entity }) => entity.id === input.entityId)
    if (!character) throw new AppError('NOT_FOUND', `Character ${input.entityId} was not found`)
    const { entity, views } = character
    const description = input.description ?? entity.description
    const mode = input.mode ?? 'portrait'
    if (!description.trim()) {
      throw new AppError('INVALID_INPUT', 'Character description cannot be empty')
    }

    const portraitRevisionId =
      mode === 'description'
        ? undefined
        : (input.portraitRevisionId ??
          views.find(({ id }) => id === entity.defaultViewId)?.activeRevisionId ??
          undefined)
    if (mode === 'portrait' && !portraitRevisionId) {
      throw new AppError(
        'INVALID_INPUT',
        'Approve a portrait for this character before building a sheet'
      )
    }

    const sheetType = input.sheetType ?? 'production'
    let stylePreset = input.stylePreset
    if (!stylePreset) {
      const bible = this.options.onboarding?.getActiveFilmBible(projectId)
      stylePreset = bible
        ? mapBibleStyleToPreset(bible.visualStyle, bible.styleKeywords)
        : 'photoreal-unretouched'
    }
    const extracted = await this.extractPromptSlots(projectId, entity.id, description)
    const promptParts = buildSheetPrompt({
      identity: extracted.identity,
      wardrobe: extracted.wardrobe,
      sheetType,
      stylePreset,
      portraitAnchored: !!portraitRevisionId
    })
    if (promptParts.cutIdentity) {
      this.options.logger.warn('Character sheet identity was truncated to the prompt word cap', {
        projectId,
        entityId: entity.id,
        wordLimit: 280,
        cut: promptParts.cutIdentity
      })
    }

    const uploadedPortraitUrl = portraitRevisionId
      ? await this.options.adapter.uploadFile(
          this.options.media.getRevisionFile(projectId, portraitRevisionId).absolutePath
        )
      : undefined
    const { projectPath } = this.options.session.getOpenProjectContext(projectId)
    // Re-runnable on purpose: a build renders for minutes, and the natural
    // reaction to a bad sheet is deleting its view — the id captured at start
    // can vanish mid-run. Landing paths re-resolve instead of dying NOT_FOUND
    // (field-hit 2026-09-02, "Entity view … was not found" toast).
    const ensureSheetView = (): string => {
      const { db: liveDb } = this.options.session.getOpenProjectContext(projectId)
      const existingView = liveDb
        .prepare(
          `SELECT id FROM entity_views
           WHERE entity_id = ? AND lower(label) = lower('Character sheet')
           LIMIT 1`
        )
        .get<{ id: string }>(entity.id)
      return (
        existingView?.id ??
        this.options.entities.addView(projectId, entity.id, 'Character sheet').id
      )
    }
    let viewId = ensureSheetView()
    const priorSheetView = views.find((view) => view.id === viewId)
    const viewGone = (error: unknown): boolean =>
      error instanceof AppError &&
      error.code === 'NOT_FOUND' &&
      error.message.startsWith('Entity view ')
    const adoptToSheetView = async (revisionId: string) => {
      try {
        return await this.options.entities.adoptViewImageFromMedia(projectId, viewId, revisionId)
      } catch (error) {
        if (!viewGone(error)) throw error
        this.options.logger.warn('Character sheet view deleted mid-build — recreated', {
          projectId,
          entityId: entity.id,
          deletedViewId: viewId
        })
        viewId = ensureSheetView()
        return await this.options.entities.adoptViewImageFromMedia(projectId, viewId, revisionId)
      }
    }
    const attemptProvenance = new Map<string, { endpoint: string; seed: number }>()
    const judged = await this.options.judgedRunner.runJudged({
      projectId,
      rubricKind: 'character-turnaround',
      maxAttempts: 3,
      judgeEnabled: true,
      brief: sheetJudgeBrief(description, !!portraitRevisionId, promptParts.slots),
      referenceRevisionIds: portraitRevisionId ? [portraitRevisionId] : [],
      referenceRoles: portraitRevisionId ? { [portraitRevisionId]: 'approved portrait' } : {},
      generateAttempt: async (attemptIndex, retryAddendum) => {
        const seed = Math.floor(Math.random() * 2_147_483_647)
        const endpoint =
          mode === 'description'
            ? 'fal-ai/nano-banana-pro'
            : attemptIndex === 0
              ? IDEOGRAM_ENDPOINT
              : NANO_BANANA_EDIT_ENDPOINT
        const prompt = retryAddendum
          ? `${promptParts.prompt}\n\nRETRY CRITIQUE:\n${retryAddendum}`
          : promptParts.prompt
        const endpointInput: Record<string, unknown> =
          endpoint === IDEOGRAM_ENDPOINT
            ? {
                prompt,
                negative_prompt: promptParts.negative,
                reference_image_urls: [uploadedPortraitUrl],
                expand_prompt: false,
                rendering_speed: 'QUALITY',
                style: ideogramStyleForPreset(stylePreset),
                image_size: promptParts.imageSize,
                seed
              }
            : {
                prompt,
                ...(uploadedPortraitUrl ? { image_urls: [uploadedPortraitUrl] } : {}),
                system_prompt: `${uploadedPortraitUrl ? `${APPROVED_PORTRAIT_PRIORITY}\n\n` : ''}Avoid: ${promptParts.negative}`,
                aspect_ratio: sheetType === 'turnaround-expressions' ? '3:4' : '16:9',
                resolution: '4K',
                output_format: 'png',
                num_images: 1,
                seed
              }
        const result = await this.submitAndWait(endpoint, endpointInput, {
          projectId,
          entityId: entity.id,
          attemptIndex
        })
        const imageUrl = result.images[0]?.url
        if (!imageUrl) {
          throw new AppError(
            'IO_ERROR',
            `Character-sheet result from ${endpoint} contained no image URL`
          )
        }
        const tempPath = join(projectPath, 'temp', `${randomUUID()}.png`)
        let revision: Awaited<ReturnType<MediaService['ingestGenerated']>>['revision']
        try {
          await mkdir(join(projectPath, 'temp'), { recursive: true })
          await this.options.adapter.download(imageUrl, tempPath)
          ;({ revision } = await this.options.media.ingestGenerated(
            projectId,
            tempPath,
            `${entity.name} — Character sheet`,
            {
              kind: 'character-sheet',
              mode,
              identityAnchored: !!portraitRevisionId,
              requiresHumanReview: true,
              description,
              portraitRevisionId: portraitRevisionId ?? null,
              endpoint,
              seed,
              sheetType,
              stylePreset,
              slots: promptParts.slots,
              promptFallback: extracted.promptFallback
            }
          ))
        } finally {
          void rm(tempPath, { force: true }).catch((error) => {
            this.options.logger.warn('Character sheet temp file cleanup failed', {
              projectId,
              entityId: entity.id,
              tempPath,
              error: errorMessage(error)
            })
          })
        }
        const { revision: landed } = await adoptToSheetView(revision.id)
        if (mode === 'description') {
          const { db } = this.options.session.getOpenProjectContext(projectId)
          db.prepare('UPDATE asset_revisions SET provenance=? WHERE id=?').run(
            JSON.stringify({
              kind: 'character-sheet',
              mode,
              identityAnchored: false,
              requiresHumanReview: true,
              description,
              endpoint,
              seed,
              sheetType,
              stylePreset,
              slots: promptParts.slots,
              sourceGeneratedRevisionId: revision.id,
              promptFallback: extracted.promptFallback
            }),
            landed.id
          )
          db.prepare(
            'UPDATE entity_views SET active_revision_id=?, updated_at=? WHERE id=? AND active_revision_id=?'
          ).run(
            priorSheetView?.id === viewId ? priorSheetView.activeRevisionId : null,
            new Date().toISOString(),
            viewId,
            landed.id
          )
        }
        attemptProvenance.set(landed.id, { endpoint, seed })
        return {
          jobId: `character-sheet:${entity.id}:${attemptIndex}`,
          revisionId: landed.id
        }
      },
      onAttempt: (attempt) => {
        const operationId = this.operationIds.get(`${projectId}:${entity.id}`)
        if (operationId)
          this.updateBuildOperation(projectId, entity.id, {
            status: 'running',
            result: {
              latestRevisionId: attempt.revisionId,
              attempts: attemptProvenance.size,
              score: attempt.judgement?.score ?? null
            }
          })
        this.options.onboarding?.updateCharacterSheetBuild(projectId, entity.id, {
          status: 'building',
          revisionId: attempt.revisionId,
          score: attempt.judgement?.score ?? null,
          outcome: null,
          attempts: attemptProvenance.size,
          error: null
        })
      }
    })
    // Promotion can hit a view deleted (or recreated with a fresh lineage)
    // after the winning attempt landed — NOT_FOUND and lineage-CONFLICT both
    // mean "the winner is no longer on the current view": re-adopt it there.
    let deliveredRevisionId = judged.finalRevisionId
    if (mode === 'portrait')
      try {
        this.options.entities.setViewActiveRevision(projectId, viewId, judged.finalRevisionId)
      } catch (error) {
        if (!viewGone(error) && !(error instanceof AppError && error.code === 'CONFLICT')) {
          throw error
        }
        this.options.logger.warn(
          'Character sheet view changed under the winning attempt — re-adopting it',
          { projectId, entityId: entity.id, viewId, error: errorMessage(error) }
        )
        viewId = ensureSheetView()
        const { revision: readopted } = await this.options.entities.adoptViewImageFromMedia(
          projectId,
          viewId,
          judged.finalRevisionId
        )
        deliveredRevisionId = readopted.id
        const winningProvenance = attemptProvenance.get(judged.finalRevisionId)
        if (winningProvenance) attemptProvenance.set(readopted.id, winningProvenance)
      }
    const finalAttempt = judged.attempts.find(
      ({ revisionId }) => revisionId === judged.finalRevisionId
    )
    const judgementScore = finalAttempt?.judgement?.score ?? null
    const deliveredProvenance = attemptProvenance.get(judged.finalRevisionId)
    if (!deliveredProvenance) {
      throw new AppError('IO_ERROR', 'Character sheet attempt provenance was not recorded')
    }

    let identityCheck: CharacterSheetResult['identityCheck'] = null
    if (portraitRevisionId)
      try {
        const portraitFaces = await this.options.identityQc.detectFacesWithEmbeddings(
          projectId,
          portraitRevisionId
        )
        const sheetFaces = await this.options.identityQc.detectFacesWithEmbeddings(
          projectId,
          judged.finalRevisionId
        )
        const portraitFace = largestFace(portraitFaces)
        if (!portraitFace || sheetFaces.length === 0) {
          this.options.logger.warn('Character sheet identity check could not find required faces', {
            projectId,
            entityId: entity.id,
            portraitFacesDetected: portraitFaces.length,
            sheetFacesDetected: sheetFaces.length
          })
        } else {
          const similarities = sheetFaces.map(({ embedding }) =>
            cosineSimilarity(portraitFace.embedding, embedding)
          )
          const minCosine = Math.min(...similarities)
          const meanCosine =
            similarities.reduce((sum, similarity) => sum + similarity, 0) / similarities.length
          identityCheck = {
            facesDetected: sheetFaces.length,
            minCosine,
            meanCosine
          }
          if (minCosine < COSINE_MATCH_THRESHOLD) {
            this.options.logger.warn('Character sheet identity similarity fell below threshold', {
              projectId,
              entityId: entity.id,
              revisionId: judged.finalRevisionId,
              minCosine,
              threshold: COSINE_MATCH_THRESHOLD
            })
          }
          // Advisory only: profile and back panels often evade the detector, so a
          // short count warns without rejecting or changing the judged result.
          const expectedFaces = sheetType === 'production' ? 5 : sheetType === 'turnaround' ? 4 : 10
          if (sheetFaces.length < expectedFaces) {
            this.options.logger.warn('Character sheet face count fell below expected panel count', {
              projectId,
              entityId: entity.id,
              revisionId: judged.finalRevisionId,
              facesDetected: sheetFaces.length,
              expectedFaces
            })
          }
        }
      } catch (error) {
        this.options.logger.warn('Character sheet advisory identity check failed', {
          projectId,
          entityId: entity.id,
          revisionId: judged.finalRevisionId,
          error: errorMessage(error)
        })
      }

    if (mode === 'description') {
      const { db } = this.options.session.getOpenProjectContext(projectId)
      db.prepare(
        'UPDATE entity_views SET active_revision_id=?, updated_at=? WHERE id=? AND active_revision_id=?'
      ).run(
        priorSheetView?.id === viewId ? priorSheetView.activeRevisionId : null,
        new Date().toISOString(),
        viewId,
        deliveredRevisionId
      )
    }

    try {
      this.options.emit({ projectId, entityId: entity.id, viewId })
    } catch (error) {
      this.options.logger.warn('Character sheet event could not be emitted', {
        projectId,
        entityId: entity.id,
        viewId,
        error: errorMessage(error)
      })
    }

    return characterSheetResultSchema.parse({
      viewId,
      mode,
      identityAnchored: !!portraitRevisionId,
      requiresHumanReview: true,
      revisionId: deliveredRevisionId,
      seed: deliveredProvenance.seed,
      endpoint: deliveredProvenance.endpoint,
      judgementScore,
      judgeOutcome: judged.outcome,
      attemptCount: judged.attempts.length,
      identityCheck,
      promptFallback: extracted.promptFallback
    })
  }

  private async extractPromptSlots(
    projectId: string,
    entityId: string,
    description: string
  ): Promise<ExtractedPromptSlots & { promptFallback: boolean }> {
    const descriptionHash = createHash('sha256').update(description).digest('hex')
    const cacheKey = `${entityId}:${descriptionHash}`
    const cached = this.promptExtractionCache.get(cacheKey)
    if (cached) return cached

    let extracted: ExtractedPromptSlots & { promptFallback: boolean }
    let extractionAttempt = 0
    let extractionRequestId: string | undefined
    let evidenceFailed = false
    try {
      const response = await this.llm.submitJsonWithRetry(
        DEFAULT_STORYBOARD_MODEL,
        CHARACTER_SHEET_EXTRACTION_SYSTEM_PROMPT,
        `Character description:\n${description}`,
        (raw) => {
          if (extractionRequestId) {
            try {
              this.recordProviderOutput(projectId, entityId, extractionRequestId, raw)
            } catch (error) {
              evidenceFailed = true
              throw error
            }
          }
          return parseJson(raw, extractedPromptSlotsSchema)
        },
        {
          temperature: 0.2,
          maxTokens: 500,
          timeoutMs: 120_000,
          onSubmitted: (requestId) => {
            extractionRequestId = requestId
            try {
              this.recordProviderRequest(projectId, entityId, {
                phase: 'prompt-extraction',
                endpointId: 'openrouter/router',
                requestId,
                attemptIndex: extractionAttempt++,
                acceptedAt: new Date().toISOString()
              })
            } catch (error) {
              evidenceFailed = true
              throw error
            }
          }
        }
      )
      extracted = { ...response.data, promptFallback: false }
    } catch (error) {
      if (evidenceFailed) throw error
      this.options.logger.warn('Character sheet prompt extraction failed; using raw description', {
        entityId,
        descriptionHash,
        promptFallback: true,
        error: errorMessage(error)
      })
      extracted = { identity: description.trim(), wardrobe: '', promptFallback: true }
    }
    this.promptExtractionCache.set(cacheKey, extracted)
    return extracted
  }

  private async submitAndWait(
    endpointId: string,
    input: Record<string, unknown>,
    context: { projectId: string; entityId: string; attemptIndex: number }
  ): Promise<{
    images: Array<{ url: string }>
    seed?: number
  }> {
    const { requestId } = await this.options.adapter.submit(endpointId, input)
    this.recordProviderRequest(context.projectId, context.entityId, {
      phase: 'image-generation',
      endpointId,
      requestId,
      attemptIndex: context.attemptIndex,
      acceptedAt: new Date().toISOString(),
      providerInput: input
    })
    const deadline = Date.now() + TIMEOUT_MS
    while (true) {
      if (Date.now() >= deadline) {
        try {
          await this.options.adapter.cancel(endpointId, requestId)
        } catch (error) {
          this.options.logger.warn('Character sheet cancellation failed', {
            requestId,
            error: errorMessage(error)
          })
        }
        throw new AppError('IO_ERROR', 'Character sheet request timed out after 300 seconds')
      }
      const status = await this.options.adapter.status(endpointId, requestId)
      if (status.phase === 'completed') break
      await wait(POLL_INTERVAL_MS)
    }
    const result = await this.options.adapter.result(endpointId, requestId)
    this.recordProviderOutput(context.projectId, context.entityId, requestId, result)
    const root = result && typeof result === 'object' ? (result as Record<string, unknown>) : {}
    const data =
      root['data'] && typeof root['data'] === 'object'
        ? (root['data'] as Record<string, unknown>)
        : root
    const images = Array.isArray(data['images'])
      ? data['images'].flatMap((image) => {
          if (!image || typeof image !== 'object') return []
          const url = (image as Record<string, unknown>)['url']
          return typeof url === 'string' && url ? [{ url }] : []
        })
      : []
    if (images.length === 0 && data['image'] && typeof data['image'] === 'object') {
      const url = (data['image'] as Record<string, unknown>)['url']
      if (typeof url === 'string' && url) images.push({ url })
    }
    return {
      images,
      ...(typeof data['seed'] === 'number' ? { seed: data['seed'] } : {})
    }
  }

  /** Result patches must merge: onAttempt/finalization cannot erase the accepted
   * request ledger or raw responses saved before ingestion. */
  private updateBuildOperation(
    projectId: string,
    entityId: string,
    patch: Parameters<NonNullable<CharacterSheetServiceOptions['operations']>['update']>[2]
  ) {
    const key = `${projectId}:${entityId}`
    const id = this.operationIds.get(key)
    if (!id || !this.options.operations) return
    if (patch.result) {
      const result = { ...this.operationResults.get(key), ...patch.result }
      this.options.operations.update(projectId, id, { ...patch, result })
      this.operationResults.set(key, result)
    } else this.options.operations.update(projectId, id, patch)
  }

  private recordProviderRequest(
    projectId: string,
    entityId: string,
    request: SheetProviderRequest
  ) {
    const key = `${projectId}:${entityId}`
    if (!this.operationIds.has(key)) return
    const requests = [...(this.providerRequests.get(key) ?? []), request]
    this.providerRequests.set(key, requests)
    this.updateBuildOperation(projectId, entityId, {
      status: 'running',
      jobIds: [...new Set(requests.map((entry) => entry.requestId))],
      result: { providerRequests: requests }
    })
  }

  private recordProviderOutput(
    projectId: string,
    entityId: string,
    requestId: string,
    rawOutput: unknown
  ) {
    const key = `${projectId}:${entityId}`
    const requests = this.providerRequests.get(key)
    if (!requests) return
    const next = requests.map((entry) =>
      entry.requestId === requestId
        ? { ...entry, rawOutput, completedAt: new Date().toISOString() }
        : entry
    )
    this.providerRequests.set(key, next)
    this.updateBuildOperation(projectId, entityId, { result: { providerRequests: next } })
  }
}

function largestFace<T extends { box: { width: number; height: number } }>(
  faces: T[]
): T | undefined {
  return faces.reduce<T | undefined>((largest, candidate) => {
    if (!largest) return candidate
    return candidate.box.width * candidate.box.height > largest.box.width * largest.box.height
      ? candidate
      : largest
  }, undefined)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
