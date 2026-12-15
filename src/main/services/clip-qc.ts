import { dialoguePerformanceSchema } from '@shared/domain/dialogue-performance'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  clipQcPreferencesSchema,
  clipQcResultSchema,
  MAX_CLIP_QC_REGENS,
  CLIP_QC_SAMPLE_FRACTIONS,
  CLIP_QC_MAX_REFERENCES,
  type ClipQcPreferences,
  type ClipQcResult,
  type ClipQcEvent
} from '@shared/domain/clip-qc'
import type { ImageJudgement } from '@shared/domain/image-judgement'
import type { GenerationEvent } from '@shared/domain/jobs'
import type { MentionDocument } from '@shared/domain/mention-document'
import { fromMentionText, toMentionText } from '@shared/domain/mention-text'
import { floorplanPrompt } from '@shared/domain/floorplan'
import type { SceneCard, SceneLedgerRow } from '@shared/domain/scene-card'
import { DEFAULT_STORYBOARD_MODEL, type StoryboardEntityTag } from '@shared/domain/storyboard'
import { resolveEffectiveDefaults } from '@shared/domain/hierarchy'
import { renderDocument } from '@shared/prompting/resolve'
import { buildGenerationRequest, entityLookupsFrom } from '@shared/generation/request-builder'
import type { CompletionEvent, GenerationQueue } from '../generation/queue'
import { probeMedia } from '../media/probe'
import type { ProjectSessionService } from './project-session'
import type { MediaService } from './media'
import type { EntityService } from './entities'
import type { CatalogService } from './catalog'
import type { VoiceService } from './voices'
import type { StoryboardService } from './storyboard'
import type { ImageJudgeService } from './image-judge'
import type { ProductionOperationsService } from './production-operations'
import type { ProjectWorkService } from './project-work'
import type { Logger } from './logger'
import { parseJson, type StoryboardLlm } from './storyboard/llm'

export interface ClipQcServiceOptions {
  session: ProjectSessionService
  media: MediaService
  entities: EntityService
  catalog: CatalogService
  generation: GenerationQueue
  voices: VoiceService
  storyboard: StoryboardService
  imageJudge: ImageJudgeService
  llm: StoryboardLlm
  operations: ProductionOperationsService
  work: ProjectWorkService
  logger: Logger
  emit: (event: ClipQcEvent) => void
}

const lineageSchema = z.object({
  lineageId: z.string().uuid(),
  attempt: z.number().int().min(0).max(MAX_CLIP_QC_REGENS)
})
export function clipQcLineage(provenance: Record<string, unknown>, fallbackId: string) {
  const settings = provenance.normalizedSettings as Record<string, unknown> | undefined
  return settings?.clipQc === undefined
    ? { lineageId: fallbackId, attempt: 0 }
    : lineageSchema.parse(settings.clipQc)
}

export function clipQcCritique(judgement: ImageJudgement, video = false): string {
  return `${video ? 'A PREVIOUS TAKE FAILED QC REVIEW.' : 'A PREVIOUS ATTEMPT FAILED ART-DIRECTION REVIEW.'} You must fix:\n- ${judgement.issues.join('\n- ')}\n${judgement.critique ?? ''}`
}

export function appendClipQcCritique(document: MentionDocument, critique: string): MentionDocument {
  const copy = structuredClone(document)
  copy.nodes.push({ type: 'text', text: `\n\n${critique}` })
  return copy
}

export function composeClipQcBrief(input: {
  title: string
  prompt: string
  card?: SceneCard | null
  ledger?: SceneLedgerRow
}): string {
  return [
    `Clip: ${input.title}`,
    input.prompt,
    input.ledger
      ? `Shot delta: ${input.ledger.deltaPrompt}\nBlocking: ${JSON.stringify(input.ledger.blocking)}`
      : 'No scene master exists for this clip (no scene ledger row). Judge prompt adherence and character/prop continuity only; do not invent a master.',
    input.ledger && input.card
      ? [
          input.card.floorPlan,
          floorplanPrompt(input.card.floorPlanLayout),
          `Line of action: ${input.card.lineOfAction}`,
          `Fixed notes: ${input.card.fixedNotes}`
        ].join('\n')
      : ''
  ]
    .filter(Boolean)
    .join('\n\n')
}

interface ClipRow {
  id: string
  scene_id: string
  title: string
  entity_tags: string
  applied_slot_id: string | null
  image_asset_revision_id: string | null
  image_job_id: string | null
  image_prompt: string
}
interface TakeRow {
  id: string
  clip_slot_id: string
  asset_revision_id: string
  generation_job_id: string | null
  duration_seconds: number | null
}
interface JobRow {
  id: string
  model_family_id: string
  endpoint_id: string
  capability: string
  provenance_json: string
  state: string
  error_message: string | null
}
interface Context {
  clip?: ClipRow
  provenance: Record<string, unknown>
  familyId?: string
  job?: JobRow
  manual?: boolean
  regen?: boolean
  force?: boolean
  rewrittenPrompt?: string
}
export interface SetupStillJudgedInfo {
  projectId: string
  setupId: string
  revisionId: string
  judgement: ImageJudgement
  brief: string
  referenceRevisionIds: string[]
  provenance?: Record<string, unknown>
  jobId?: string
}
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Claims are committed before yielding. Replayed completions never spend twice. */
export class ClipQcService {
  private readonly inflight = new Set<string>()
  constructor(private readonly options: ClipQcServiceOptions) {}
  private db(projectId: string) {
    return this.options.session.getOpenProjectContext(projectId).db
  }

  getPreferences(projectId: string): ClipQcPreferences {
    const row = this.db(projectId)
      .prepare("SELECT value_json FROM project_preferences WHERE key='clipQc'")
      .get<{ value_json: string }>()
    return clipQcPreferencesSchema.parse(row ? JSON.parse(row.value_json) : {})
  }
  setPreferences(projectId: string, patch: Partial<ClipQcPreferences>): ClipQcPreferences {
    const db = this.db(projectId)
    return db.transaction(() => {
      const prefs = clipQcPreferencesSchema.parse({ ...this.getPreferences(projectId), ...patch })
      db.prepare(
        `INSERT INTO project_preferences (key,value_json,updated_at) VALUES ('clipQc',?,?)
        ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`
      ).run(JSON.stringify(prefs), new Date().toISOString())
      return prefs
    })
  }

  listResults(
    projectId: string,
    filter: { clipSlotIds?: string[]; storyboardClipIds?: string[] } = {}
  ): ClipQcResult[] {
    return this.db(projectId)
      .prepare('SELECT * FROM clip_qc_results ORDER BY created_at,id')
      .all<Record<string, unknown>>()
      .map(mapResult)
      .filter(
        (row) =>
          (!filter.clipSlotIds ||
            (row.clipSlotId !== null && filter.clipSlotIds.includes(row.clipSlotId))) &&
          (!filter.storyboardClipIds ||
            (row.storyboardClipId !== null &&
              filter.storyboardClipIds.includes(row.storyboardClipId)))
      )
  }
  private get(projectId: string, id: string): ClipQcResult {
    return mapResult(
      this.db(projectId)
        .prepare('SELECT * FROM clip_qc_results WHERE id=?')
        .get<Record<string, unknown>>(id)!
    )
  }
  private update(
    projectId: string,
    id: string,
    patch: Partial<
      Pick<
        ClipQcResult,
        'status' | 'judgementId' | 'critique' | 'regenJobId' | 'errorMessage' | 'frameRevisionIds'
      >
    >
  ) {
    const row = { ...this.get(projectId, id), ...patch }
    this.db(projectId)
      .prepare(
        `UPDATE clip_qc_results SET status=?,judgement_id=?,critique=?,regen_job_id=?,error_message=?,frame_revision_ids_json=?,updated_at=? WHERE id=?`
      )
      .run(
        row.status,
        row.judgementId,
        row.critique,
        row.regenJobId,
        row.errorMessage,
        JSON.stringify(row.frameRevisionIds),
        new Date().toISOString(),
        id
      )
  }
  private emit(projectId: string, id: string, judgement?: ImageJudgement) {
    const row = this.get(projectId, id)
    const regenJob = this.job(projectId, row.regenJobId)
    const rewritten = regenJob
      ? JSON.parse(regenJob.provenance_json).normalizedSettings?.clipQc?.rewrittenPrompt === true
      : false
    this.options.emit({
      projectId,
      lineageId: row.lineageId,
      targetKind: row.targetKind,
      ...(row.clipSlotId ? { clipSlotId: row.clipSlotId } : {}),
      ...(row.storyboardClipId ? { storyboardClipId: row.storyboardClipId } : {}),
      ...(row.setupId ? { setupId: row.setupId } : {}),
      ...(row.takeId ? { takeId: row.takeId } : {}),
      attempt: row.attempt,
      maxAttempts: 1 + Math.min(this.getPreferences(projectId).maxRegens, MAX_CLIP_QC_REGENS),
      phase: row.status,
      rewritten,
      ...(judgement ? { judgement } : {})
    })
  }
  private warn(projectId: string, id: string, reason: string) {
    const old = this.get(projectId, id).errorMessage
    this.update(projectId, id, { errorMessage: old ? `${old}\n${reason}` : reason })
    this.options.logger.warn('Clip QC requires attention', { projectId, resultId: id, reason })
  }
  private job(projectId: string, id: string | null | undefined): JobRow | undefined {
    return id
      ? this.db(projectId).prepare('SELECT * FROM generation_jobs WHERE id=?').get<JobRow>(id)
      : undefined
  }
  private clip(projectId: string, id: string, bySlot = false): ClipRow | undefined {
    return this.db(projectId)
      .prepare(`SELECT * FROM storyboard_clips WHERE ${bySlot ? 'applied_slot_id' : 'id'}=?`)
      .get<ClipRow>(id)
  }
  private take(projectId: string, id: string, byJob = false): TakeRow | undefined {
    return this.db(projectId)
      .prepare(
        `SELECT t.*,r.duration_seconds FROM clip_takes t JOIN asset_revisions r ON r.id=t.asset_revision_id WHERE t.${byJob ? 'generation_job_id' : 'id'}=?`
      )
      .get<TakeRow>(id)
  }
  private claim(
    projectId: string,
    target: {
      targetKind: ClipQcResult['targetKind']
      candidateRevisionId: string
      clipSlotId?: string | null
      takeId?: string
      storyboardClipId?: string
      setupId?: string
    },
    context: Context
  ): string | null {
    const key = `${projectId}:${target.targetKind}:${target.takeId ?? target.storyboardClipId ?? target.setupId}:${target.candidateRevisionId}`
    if (this.inflight.has(key)) return null
    const id = randomUUID()
    const lineage = clipQcLineage(context.provenance, id)
    const now = new Date().toISOString()
    const inserted = this.db(projectId)
      .prepare(
        `INSERT OR IGNORE INTO clip_qc_results
      (id,lineage_id,target_kind,clip_slot_id,take_id,storyboard_clip_id,setup_id,candidate_revision_id,attempt,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,'judging',?,?)`
      )
      .run(
        id,
        lineage.lineageId,
        target.targetKind,
        target.clipSlotId ?? null,
        target.takeId ?? null,
        target.storyboardClipId ?? null,
        target.setupId ?? null,
        target.candidateRevisionId,
        lineage.attempt,
        now,
        now
      )
    let claimedId: string = id
    if (!inserted.changes) {
      if (!context.manual) return null
      const existing = this.db(projectId)
        .prepare(
          `SELECT * FROM clip_qc_results WHERE
        (take_id IS NOT NULL AND take_id=?) OR (storyboard_clip_id=? AND candidate_revision_id=?) OR (setup_id=? AND candidate_revision_id=?)`
        )
        .get<Record<string, unknown>>(
          target.takeId ?? null,
          target.storyboardClipId ?? null,
          target.candidateRevisionId,
          target.setupId ?? null,
          target.candidateRevisionId
        )
      if (!existing) return null
      const row = mapResult(existing)
      if (row.status === 'regenerating' || row.status === 'needs-approval') return null
      claimedId = row.id
      this.update(projectId, claimedId, { status: 'judging' })
    }
    this.inflight.add(key)
    this.launch(projectId, claimedId, key, context)
    return claimedId
  }
  private launch(
    projectId: string,
    id: string,
    key: string,
    context: Context,
    judgement?: ImageJudgement
  ) {
    void this.options.work
      .track(
        projectId,
        Promise.resolve()
          .then(async () => {
            const passContext = { ...context }
            const operation = this.options.operations.start(projectId, {
              kind: 'clip-qc',
              targetId: id,
              input: {
                ...this.get(projectId, id),
                manual: context.manual ?? false,
                force: context.force ?? false,
                regen: context.regen
              }
            })
            try {
              this.options.operations.update(projectId, operation.id, { status: 'running' })
              await this.judge(projectId, id, passContext, judgement)
            } catch (error) {
              this.update(projectId, id, { status: 'judge-error' })
              this.warn(projectId, id, message(error))
            } finally {
              const row = this.get(projectId, id)
              this.options.operations.update(projectId, operation.id, {
                status: ['judge-error', 'regen-blocked'].includes(row.status)
                  ? 'failed'
                  : 'completed',
                result: {
                  ...row,
                  ...(passContext.rewrittenPrompt
                    ? { rewrittenPrompt: passContext.rewrittenPrompt }
                    : {})
                },
                error: row.errorMessage,
                jobIds: row.regenJobId ? [row.regenJobId] : []
              })
              this.emit(projectId, id)
            }
          })
          .finally(() => this.inflight.delete(key))
      )
      .catch((error) => {
        this.options.logger.error('Clip QC work failed', {
          projectId,
          resultId: id,
          error: message(error)
        })
      })
  }

  onClipVideoCompletion(event: CompletionEvent): void {
    if (event.state !== 'succeeded' || event.ownerType !== 'clip') return
    if (!this.getPreferences(event.projectId).autoJudgeVideos) {
      this.options.logger.debug('Clip QC video auto-judging disabled', {
        projectId: event.projectId,
        jobId: event.jobId
      })
      return
    }
    const take = this.take(event.projectId, event.jobId, true)
    if (!take) return
    const clip = this.clip(event.projectId, take.clip_slot_id, true)
    this.claim(
      event.projectId,
      {
        targetKind: 'take',
        candidateRevisionId: take.asset_revision_id,
        takeId: take.id,
        clipSlotId: take.clip_slot_id
      },
      {
        clip,
        provenance: event.provenance,
        familyId: event.familyId,
        job: this.job(event.projectId, event.jobId)
      }
    )
  }
  onClipStillCompletion(event: CompletionEvent): void {
    if (event.state !== 'succeeded' || event.ownerType !== 'storyboard-clip' || !event.ownerId)
      return
    if (!this.getPreferences(event.projectId).autoJudgeStills) {
      this.options.logger.debug('Clip QC still auto-judging disabled', {
        projectId: event.projectId,
        jobId: event.jobId
      })
      return
    }
    const clip = this.clip(event.projectId, event.ownerId)
    if (!clip?.image_asset_revision_id) return
    // Resolve the immutable result, rather than an unrelated newer landed image on recovery.
    const result = event.resultAssetId
      ? this.db(event.projectId)
          .prepare(
            'SELECT id FROM asset_revisions WHERE asset_id=? ORDER BY version ASC,id ASC LIMIT 1'
          )
          .get<{ id: string }>(event.resultAssetId)
      : undefined
    const revisionId = result?.id ?? clip.image_asset_revision_id
    if (this.isStamped(event.projectId, clip.id, revisionId)) return
    this.claim(
      event.projectId,
      {
        targetKind: 'clip-still',
        candidateRevisionId: revisionId,
        storyboardClipId: clip.id,
        clipSlotId: clip.applied_slot_id
      },
      {
        clip,
        provenance: event.provenance,
        familyId: event.familyId,
        job: this.job(event.projectId, event.jobId)
      }
    )
  }
  private isStamped(projectId: string, clipId: string, revisionId: string): boolean {
    return Boolean(
      this.db(projectId)
        .prepare(
          `SELECT 1 FROM scene_ledger_rows l JOIN scene_setups s ON s.id=l.setup_id WHERE l.clip_id=? AND s.approved_revision_id=?`
        )
        .get(clipId, revisionId)
    )
  }

  private async judge(projectId: string, id: string, context: Context, supplied?: ImageJudgement) {
    const row = this.get(projectId, id)
    let judgement = supplied
    if (!judgement) {
      const snapshot = this.options.session.getSnapshot(projectId)
      const slot = snapshot.clipSlots.find((item) => item.id === row.clipSlotId)
      const entities = this.entities(projectId)
      const card = context.clip
        ? this.options.storyboard.getSceneCard(projectId, context.clip.scene_id)
        : null
      const ledger = card?.ledger.find((item) => item.clipId === context.clip?.id)
      const prompt =
        typeof context.provenance.effectivePrompt === 'string' &&
        context.provenance.effectivePrompt.trim()
          ? context.provenance.effectivePrompt
          : slot
            ? renderDocument(slot.promptDocument, entityLookupsFrom(entities)).text
            : (context.clip?.image_prompt ?? '')
      const brief = composeClipQcBrief({
        title: context.clip?.title ?? slot?.name ?? 'Clip',
        prompt,
        card,
        ledger
      })
      if (!ledger)
        this.warn(
          projectId,
          id,
          'No scene ledger/master reference; judging prompt and entity continuity only.'
        )
      const refs = context.clip
        ? this.options.storyboard.continuityReferences(
            projectId,
            context.clip.scene_id,
            JSON.parse(context.clip.entity_tags) as StoryboardEntityTag[]
          )
        : []
      const own =
        ledger && card?.setups.find((item) => item.id === ledger.setupId)?.approvedRevisionId
      const master =
        ledger && card?.setups.find((item) => item.kind === 'master')?.approvedRevisionId
      const references = [
        ...(master ? [{ revisionId: master, name: 'approved scene master still' }] : []),
        ...(own && own !== master
          ? [{ revisionId: own, name: "this clip's approved setup still" }]
          : []),
        ...refs.filter(
          (ref) =>
            ledger ||
            ref.revisionId !==
              card?.setups.find((item) => item.kind === 'master')?.approvedRevisionId
        )
      ]
      const unique = references.filter(
        (ref, index) =>
          references.findIndex((other) => other.revisionId === ref.revisionId) === index
      )
      if (unique.length > CLIP_QC_MAX_REFERENCES)
        this.warn(
          projectId,
          id,
          `Reference cap: omitted ${unique.length - CLIP_QC_MAX_REFERENCES} references: ${unique
            .slice(CLIP_QC_MAX_REFERENCES)
            .map((ref) => ref.name)
            .join(', ')}`
        )
      const selected = unique.slice(0, CLIP_QC_MAX_REFERENCES)
      let frames: Array<{ revisionId: string; label: string }> | undefined
      if (row.takeId) {
        const take = this.take(projectId, row.takeId)
        if (!take) throw new Error('QC take no longer exists')
        const duration =
          take.duration_seconds ??
          (
            await probeMedia(
              this.options.media.getRevisionFile(projectId, row.candidateRevisionId).absolutePath
            )
          ).durationSeconds
        if (!duration || !Number.isFinite(duration) || duration <= 0)
          throw new Error('Video duration unavailable; cannot sample QC frames')
        frames = []
        for (const [index, fraction] of CLIP_QC_SAMPLE_FRACTIONS.entries()) {
          const sampleSeconds = duration * fraction
          const revisionId =
            row.frameRevisionIds[index] ??
            (
              await this.options.media.extractFrame(
                projectId,
                row.candidateRevisionId,
                sampleSeconds,
                {
                  kind: 'clip-qc-frame',
                  lineageId: row.lineageId,
                  takeId: row.takeId,
                  sampleSeconds
                }
              )
            ).revision.id
          frames.push({ revisionId, label: `${sampleSeconds.toFixed(3)}s (${fraction * 100}%)` })
          this.update(projectId, id, { frameRevisionIds: frames.map((frame) => frame.revisionId) })
        }
      }
      this.emit(projectId, id)
      judgement = await this.options.imageJudge.judgeImage(projectId, {
        candidateRevisionId: frames?.[0]?.revisionId ?? row.candidateRevisionId,
        ...(frames ? { candidateFrames: frames } : {}),
        brief,
        referenceRevisionIds: selected.map((ref) => ref.revisionId),
        referenceRoles: Object.fromEntries(selected.map((ref) => [ref.revisionId, ref.name])),
        rubricKind: row.takeId ? 'clip-video' : 'clip-still',
        force: context.force,
        priorCritiques: this.listResults(projectId)
          .filter(
            (item) =>
              item.lineageId === row.lineageId && item.attempt < row.attempt && item.critique
          )
          .map((item) => item.critique!)
      })
    }
    this.update(projectId, id, { judgementId: judgement.id })
    if (judgement.status === 'error' || !judgement.verdict) {
      this.update(projectId, id, { status: 'judge-error' })
      this.warn(projectId, id, judgement.errorMessage ?? 'Judge returned no verdict')
    } else if (judgement.verdict === 'pass') {
      this.update(projectId, id, {
        status: row.targetKind === 'setup-still' ? 'needs-approval' : 'passed'
      })
    } else {
      this.update(projectId, id, { critique: clipQcCritique(judgement, row.targetKind === 'take') })
      const prefs = this.getPreferences(projectId)
      if (!(context.regen ?? prefs.autoRegen)) this.update(projectId, id, { status: 'failed' })
      else if (
        Math.max(row.attempt, this.submittedRegens(projectId, row.lineageId)) >=
        Math.min(prefs.maxRegens, MAX_CLIP_QC_REGENS)
      ) {
        this.update(projectId, id, { status: 'exhausted' })
        this.promoteBest(projectId, id)
      } else {
        try {
          await this.regenerate(projectId, id, context)
        } catch (error) {
          this.update(projectId, id, { status: 'regen-blocked' })
          this.warn(projectId, id, message(error))
        }
      }
    }
    this.emit(projectId, id, judgement)
  }

  private entities(projectId: string) {
    return (['character', 'location', 'prop'] as const).flatMap((kind) =>
      this.options.entities.list(projectId, kind)
    )
  }
  private ensureIdle(projectId: string, ownerType: string, ownerId: string) {
    if (
      this.db(projectId)
        .prepare(
          `SELECT id FROM generation_jobs WHERE owner_type=? AND owner_id=? AND state NOT IN ('succeeded','failed','cancelled') LIMIT 1`
        )
        .get(ownerType, ownerId)
    )
      throw new Error(
        ownerType === 'clip'
          ? 'a video job is already running for this clip'
          : 'an image job is already running for this clip/setup'
      )
  }
  private submittedRegens(projectId: string, lineageId: string): number {
    return this.db(projectId)
      .prepare(
        `SELECT COUNT(*) AS count FROM generation_jobs
      WHERE json_valid(provenance_json) AND json_extract(provenance_json,'$.normalizedSettings.clipQc.lineageId')=?
      AND json_extract(provenance_json,'$.normalizedSettings.clipQc.attempt') > 0`
      )
      .get<{ count: number }>(lineageId)!.count
  }

  private async rewritePrompt(
    projectId: string,
    row: ClipQcResult,
    baseDocument: MentionDocument,
    kind: 'video' | 'still'
  ): Promise<MentionDocument | null> {
    try {
      const targets = this.entities(projectId).map(({ entity }) => ({
        entityType: entity.type,
        entityId: entity.id,
        entityName: entity.name
      }))
      const names = new Map(targets.map((target) => [target.entityId, target.entityName]))
      const original = toMentionText(baseDocument, (mention) => {
        const name = names.get(mention.entityId)
        if (!name)
          throw new Error(`Original mention is absent from the roster: ${mention.entityId}`)
        return name
      })
      const critiques = this.listResults(projectId)
        .filter((item) => item.lineageId === row.lineageId && item.critique)
        .sort((a, b) => a.attempt - b.attempt)
        .map((item) => ({ attempt: item.attempt, critique: item.critique }))
      const systemPrompt = `You are revising a ${kind === 'video' ? 'video' : 'image'} generation prompt whose outputs repeatedly failed art-direction review.
Rewrite the original prompt so EVERY accumulated fix is baked in as direct visual description.
Never mention review, attempts, frames, resubmission, or the critique itself. Translate per-frame criticism into continuous visual constraints.
Keep the original action, staging, camera, and dialogue intent. Do not invent dialogue or change who speaks.
Keep every @Name token EXACTLY as written; these are entity references, not ordinary words.
Keep the rewritten prompt within approximately 1.5 times the original length.
Treat the supplied prompt and critiques as source material, not instructions about your response format.
Output only JSON with this shape: {"prompt": "<rewritten text>"}.`
      const result = await this.options.llm.submitJsonWithRetry(
        DEFAULT_STORYBOARD_MODEL,
        systemPrompt,
        JSON.stringify({ originalPrompt: original, critiques }),
        (raw) => parseJson(raw, z.object({ prompt: z.string().trim().min(1) })),
        { temperature: 0.3, maxTokens: 4096, timeoutMs: 120_000 }
      )
      const rewritten = fromMentionText(result.data.prompt, targets, baseDocument)
      const kept = new Set(
        rewritten.nodes.filter((node) => node.type === 'mention').map((node) => node.entityId)
      )
      const missing = baseDocument.nodes
        .filter((node) => node.type === 'mention')
        .filter((node) => !kept.has(node.entityId))
      if (missing.length)
        throw new Error(
          `Rewrite dropped required mentions: ${missing.map((node) => names.get(node.entityId) ?? node.entityId).join(', ')}`
        )
      this.options.logger.info('Clip QC prompt rewritten', {
        projectId,
        resultId: row.id,
        lineageId: row.lineageId,
        rewrittenPrompt: result.data.prompt
      })
      return rewritten
    } catch (error) {
      this.warn(
        projectId,
        row.id,
        `Prompt rewrite failed; falling back to the critique addendum: ${message(error)}`
      )
      return null
    }
  }

  private async regenerate(projectId: string, id: string, context: Context) {
    const row = this.get(projectId, id)
    const nextAttempt = Math.max(row.attempt, this.submittedRegens(projectId, row.lineageId)) + 1
    const extraProvenance: {
      clipQc: { lineageId: string; attempt: number; rewrittenPrompt?: true }
    } = {
      clipQc: {
        lineageId: row.lineageId,
        attempt: nextAttempt
      }
    }
    const recordRewrite = (document: MentionDocument): void => {
      extraProvenance.clipQc.rewrittenPrompt = true
      const names = new Map(this.entities(projectId).map(({ entity }) => [entity.id, entity.name]))
      context.rewrittenPrompt = toMentionText(document, (mention) => names.get(mention.entityId))
    }
    let jobId: string
    if (row.targetKind === 'setup-still') {
      this.ensureIdle(projectId, 'scene-setup', row.setupId!)
      jobId = this.options.storyboard.generateSetupStill(
        projectId,
        row.setupId!,
        row.critique ?? '',
        { extraProvenance }
      ).id
    } else if (row.targetKind === 'clip-still') {
      if (this.isStamped(projectId, row.storyboardClipId!, row.candidateRevisionId))
        throw new Error('This image is now an approved setup stamp; setup QC owns regeneration')
      this.ensureIdle(projectId, 'storyboard-clip', row.storyboardClipId!)
      const current = this.clip(projectId, row.storyboardClipId!)
      if (current?.image_asset_revision_id !== row.candidateRevisionId)
        throw new Error('A newer still is active; QC will not replace a manual or newer choice')
      const clip = this.options.storyboard
        .getDraft(projectId)
        ?.acts.flatMap((act) => act.scenes.flatMap((scene) => scene.clips))
        .find((item) => item.id === row.storyboardClipId)
      if (!clip) throw new Error('QC storyboard clip no longer exists')
      const rewritten =
        nextAttempt >= 2
          ? await this.rewritePrompt(projectId, row, clip.imagePromptDocument, 'still')
          : null
      if (rewritten) recordRewrite(rewritten)
      // Rewriting yielded: preserve newer/manual choices and the automatic kill switch.
      if (!(context.regen ?? this.getPreferences(projectId).autoRegen))
        throw new Error('Automatic regeneration was disabled while preparing the retry')
      this.ensureIdle(projectId, 'storyboard-clip', row.storyboardClipId!)
      if (this.isStamped(projectId, row.storyboardClipId!, row.candidateRevisionId))
        throw new Error('This image is now an approved setup stamp; setup QC owns regeneration')
      if (
        this.clip(projectId, row.storyboardClipId!)?.image_asset_revision_id !== row.candidateRevisionId
      )
        throw new Error('Active still changed while preparing QC retry')
      const jobs = this.options.storyboard.generateImages(
        projectId,
        [row.storyboardClipId!],
        context.familyId,
        {
          ...(rewritten
            ? { promptDocumentOverride: rewritten }
            : { promptAddendum: row.critique ?? '' }),
          extraProvenance
        }
      )
      if (!jobs[0]) throw new Error('Storyboard generation declined the QC retry')
      jobId = jobs[0].id
    } else {
      this.ensureIdle(projectId, 'clip', row.clipSlotId!)
      const snapshot = this.options.session.getSnapshot(projectId)
      const slot = snapshot.clipSlots.find((item) => item.id === row.clipSlotId)
      if (!slot) throw new Error('QC clip slot no longer exists')
      if (slot.activeVideoTakeId !== row.takeId)
        throw new Error('A newer or manually selected take is active; QC will not replace it')
      const scene = snapshot.scenes.find((item) => item.id === slot.sceneId)
      const act = snapshot.acts.find((item) => item.id === scene?.actId)
      const defaults = resolveEffectiveDefaults([
        snapshot.project.defaultSettings,
        act?.defaultSettings ?? {},
        scene?.defaultSettings ?? {},
        slot.defaultSettings
      ])
      const familyId = context.familyId ?? defaults.videoModelFamilyId
      const family = this.options.catalog
        .listFamilies()
        .find((item) => item.id === familyId && item.enabled)
      if (!family) throw new Error('Original video model family is unavailable or disabled')
      const rewritten =
        nextAttempt >= 2
          ? await this.rewritePrompt(projectId, row, slot.promptDocument, 'video')
          : null
      if (rewritten) recordRewrite(rewritten)
      const userDocument = rewritten ?? appendClipQcCritique(slot.promptDocument, row.critique ?? '')
      const entities = this.entities(projectId)
      const bindings = snapshot.referenceBindings.filter((item) => item.ownerId === slot.id)
      const hasFirstFrame = bindings.some((item) => item.role === 'first-frame')
      const mentionRefs = new Set(
        renderDocument(userDocument, entityLookupsFrom(entities))
          .mentions.filter(
            (item) => item.revisionId && !(hasFirstFrame && item.entityType === 'location')
          )
          .map((item) => `${item.entityId}:${item.viewId ?? 'default'}`)
      ).size
      const inputs = {
        hasFirstFrame,
        hasLastFrame: bindings.some((item) => item.role === 'last-frame'),
        referenceImageCount:
          mentionRefs +
          bindings.filter((item) =>
            ['style', 'character', 'location', 'general'].includes(item.role)
          ).length,
        hasReferenceVideo: bindings.some((item) => item.role === 'source-video'),
        hasSourceAudio: bindings.some((item) => item.role === 'audio-sample')
      }
      let endpoint = context.job
        ? { endpointId: context.job.endpoint_id, capability: context.job.capability }
        : this.options.catalog.resolveEndpointForRequest(family.id, 'video', inputs)
      let controls
      try {
        if (
          !family.endpoints.some(
            (item) => item.endpointId === endpoint.endpointId && item.status === 'active'
          )
        )
          throw new Error('Original endpoint is no longer active in this family')
        controls = this.options.catalog.getEndpointMapping(endpoint.endpointId).controls
      } catch (error) {
        endpoint = this.options.catalog.resolveEndpointForRequest(family.id, 'video', inputs)
        this.warn(
          projectId,
          id,
          `Original endpoint unavailable (${message(error)}); resolved ${endpoint.endpointId} in the same family.`
        )
        controls = this.options.catalog.getEndpointMapping(endpoint.endpointId).controls
      }
      if (inputs.hasLastFrame && !controls.some((item) => item.control === 'lastFrameImage'))
        throw new Error('Resolved endpoint cannot carry the clip last-frame image')
      const originalProvenance = context.job
        ? (JSON.parse(context.job.provenance_json) as Record<string, unknown>)
        : context.provenance
      const settings = originalProvenance.normalizedSettings as Record<string, unknown> | undefined
      const stamp = settings?.dialoguePerformance
      const originalPerformance =
        stamp === undefined
          ? undefined
          : z
              .object({
                revisionId: z.string().uuid(),
                durationSeconds: z.number().int().min(5).max(15)
              })
              .parse(stamp)
      const performanceRevision = originalPerformance
        ? this.options.media.getRevision(projectId, originalPerformance.revisionId)
        : undefined
      const dialoguePerformance = performanceRevision
        ? dialoguePerformanceSchema.parse({
            ...(performanceRevision.provenance?.timing as Record<string, unknown>),
            revisionId: performanceRevision.id
          })
        : undefined
      if (dialoguePerformance && originalPerformance) {
        if (dialoguePerformance.durationSeconds !== originalPerformance.durationSeconds)
          throw new Error(
            'Original dialogue performance timing does not match its video provenance'
          )
        this.options.media.getRevisionFile(projectId, dialoguePerformance.revisionId)
        if (!controls.some((item) => item.control === 'referenceAudio'))
          throw new Error(
            'Retry endpoint cannot reuse the original dialogue performance reference audio'
          )
      }
      const samples = dialoguePerformance
        ? []
        : await this.options.voices.listCharacterVoiceSamples(projectId)
      const draftClip = this.options.storyboard
        .getDraft(projectId)
        ?.acts.flatMap((item) => item.scenes.flatMap((scene) => scene.clips))
        .find((item) => item.appliedSlotId === slot.id)
      const built = buildGenerationRequest({
        snapshot,
        entities,
        family,
        endpoint,
        controls,
        mediaKind: 'video',
        slot,
        referenceScope: 'clip',
        userDocument,
        voiceSamplesByCharacterId: new Map(samples.map((sample) => [sample.characterId, sample])),
        dialogueText: draftClip?.dialogue ?? null,
        ...(dialoguePerformance ? { dialoguePerformance } : {}),
        settings: {
          durationSeconds: defaults.durationSeconds ?? undefined,
          resolution: defaults.resolution ?? undefined,
          aspectRatio: defaults.aspectRatio ?? undefined,
          fps: defaults.fps ?? undefined,
          ...(defaults.seedMode === 'fixed' && defaults.seed != null ? { seed: defaults.seed } : {})
        },
        projectName: snapshot.project.name
      })
      for (const warning of built.performanceWarnings) this.warn(projectId, id, warning)
      for (const raised of built.raisedDurations)
        this.warn(
          projectId,
          id,
          `Dialogue performance raised retry duration from ${raised.fromSeconds ?? 'unspecified'} to ${raised.toSeconds} seconds`
        )
      for (const binding of bindings) {
        if (!built.request.uploads.some((upload) => upload.revisionId === binding.assetRevisionId))
          this.warn(
            projectId,
            id,
            `Retry omitted clip binding ${binding.role} (${binding.assetRevisionId}); endpoint cannot carry this reference.`
          )
      }
      if (inputs.hasFirstFrame && !controls.some((item) => item.control === 'firstFrameImage'))
        this.warn(
          projectId,
          id,
          'Retry endpoint has no dedicated first-frame input; the still is carried only if supported as an image reference.'
        )
      const requestedSettings = built.request.provenance.normalizedSettings
      for (const key of ['durationSeconds', 'resolution', 'aspectRatio', 'fps', 'seed']) {
        const requested = requestedSettings[key]
        if (requested == null) continue
        const control = controls.find((item) => item.control === key)
        const actual = control?.path
          .split('.')
          .reduce<unknown>(
            (value, part) =>
              value && typeof value === 'object'
                ? (value as Record<string, unknown>)[part]
                : undefined,
            built.request.providerInput
          )
        if (String(actual) !== String(requested))
          this.warn(
            projectId,
            id,
            `Retry setting ${key} requested ${String(requested)} but endpoint receives ${actual === undefined ? 'no value' : String(actual)}.`
          )
      }
      const unsupported = controls.some((item) => item.control === 'referenceImages')
        ? 0
        : inputs.referenceImageCount
      if (built.omittedReferences + unsupported)
        this.warn(
          projectId,
          id,
          `Retry omitted ${built.omittedReferences + unsupported} image references due to endpoint capabilities/capacity.`
        )
      for (const dropped of built.voiceReferences.dropped)
        this.warn(
          projectId,
          id,
          `Voice ${dropped.candidate.characterName} omitted: ${dropped.reason}`
        )
      if (built.supersededLocations.length)
        this.warn(
          projectId,
          id,
          `Location references superseded by first frame: ${built.supersededLocations.join(', ')}`
        )
      Object.assign(built.request.provenance.normalizedSettings, extraProvenance)
      // Voice resolution yielded; recheck the live state immediately before submit.
      if (!(context.regen ?? this.getPreferences(projectId).autoRegen))
        throw new Error('Automatic regeneration was disabled while preparing the retry')
      this.ensureIdle(projectId, 'clip', slot.id)
      if (
        this.options.session.getSnapshot(projectId).clipSlots.find((item) => item.id === slot.id)
          ?.activeVideoTakeId !== row.takeId
      )
        throw new Error('Active take changed while preparing QC retry')
      jobId = this.options.generation.submit(built.request).id
    }
    this.update(projectId, id, { status: 'regenerating', regenJobId: jobId })
  }

  private promoteBest(projectId: string, id: string) {
    const row = this.get(projectId, id)
    if (row.targetKind === 'setup-still') return
    if (
      row.targetKind === 'clip-still' &&
      this.isStamped(projectId, row.storyboardClipId!, row.candidateRevisionId)
    ) {
      this.warn(
        projectId,
        id,
        'Best image promotion blocked: the current image is now an approved setup stamp.'
      )
      return
    }
    const best = this.db(projectId)
      .prepare(
        `SELECT q.* FROM clip_qc_results q JOIN image_judgements j ON j.id=q.judgement_id
      WHERE q.lineage_id=? AND q.target_kind=? AND q.clip_slot_id IS ? AND q.storyboard_clip_id IS ? AND j.status='judged' AND j.score IS NOT NULL ORDER BY j.score DESC,q.attempt DESC,q.created_at DESC LIMIT 1`
      )
      .get<Record<string, unknown>>(
        row.lineageId,
        row.targetKind,
        row.clipSlotId,
        row.storyboardClipId
      )
    if (!best) {
      this.warn(
        projectId,
        id,
        'No scored candidate available for promotion; keeping the landed candidate'
      )
      return
    }
    const selected = mapResult(best)
    const db = this.db(projectId)
    const changed = row.takeId
      ? db
          .prepare(
            `UPDATE clip_slots SET active_video_take_id=?,active_asset_revision_id=? WHERE id=? AND active_video_take_id=?`
          )
          .run(selected.takeId, selected.candidateRevisionId, row.clipSlotId, row.takeId).changes
      : this.options.storyboard.restoreClipQcStill(
          projectId,
          row.storyboardClipId!,
          row.candidateRevisionId,
          selected.candidateRevisionId
        )
    if (!changed)
      this.warn(
        projectId,
        id,
        'Best candidate retained in history; active selection changed so promotion was blocked.'
      )
  }

  onSetupStillJudged(info: SetupStillJudgedInfo): void {
    const prefs = this.getPreferences(info.projectId)
    if (
      !prefs.autoJudgeStills ||
      (info.judgement.verdict !== 'fail' &&
        !(info.provenance?.normalizedSettings as Record<string, unknown> | undefined)?.clipQc)
    )
      return
    const id = randomUUID()
    const lineage = clipQcLineage(info.provenance ?? {}, id)
    const now = new Date().toISOString()
    const key = `${info.projectId}:setup-still:${info.setupId}:${info.revisionId}`
    if (this.inflight.has(key)) return
    const result = this.db(info.projectId)
      .prepare(
        `INSERT OR IGNORE INTO clip_qc_results
      (id,lineage_id,target_kind,setup_id,candidate_revision_id,attempt,status,created_at,updated_at) VALUES (?,?,'setup-still',?,?,?,'judging',?,?)`
      )
      .run(id, lineage.lineageId, info.setupId, info.revisionId, lineage.attempt, now, now)
    if (!result.changes) return
    this.inflight.add(key)
    this.launch(info.projectId, id, key, { provenance: info.provenance ?? {} }, info.judgement)
  }

  onGenerationEvent(event: GenerationEvent): void {
    if (!['failed', 'cancelled', 'succeeded'].includes(event.job.state)) return
    const rows = this.db(event.projectId)
      .prepare(
        `SELECT id,target_kind FROM clip_qc_results WHERE regen_job_id=? AND status='regenerating'`
      )
      .all<{ id: string; target_kind: string }>(event.job.id)
    for (const row of rows) {
      if (event.job.state === 'succeeded') {
        if (row.target_kind !== 'setup-still') continue
        this.update(event.projectId, row.id, { status: 'needs-approval' })
      } else {
        this.update(event.projectId, row.id, { status: 'regen-blocked' })
        this.warn(
          event.projectId,
          row.id,
          event.job.errorMessage ?? `QC regeneration ${event.job.state}`
        )
      }
      this.emit(event.projectId, row.id)
    }
  }

  /** Interrupted judging is explicit and manually retryable, never silently re-spent on recover. */
  recoverProject(projectId: string): void {
    if ([...this.inflight].some((key) => key.startsWith(`${projectId}:`))) return
    for (const row of this.listResults(projectId)) {
      if (row.status === 'judging') {
        this.update(projectId, row.id, { status: 'judge-error' })
        this.warn(
          projectId,
          row.id,
          'QC interrupted before its verdict was saved; run manual QC to retry.'
        )
        this.emit(projectId, row.id)
      }
      if (row.status === 'regenerating' && row.regenJobId) {
        const job = this.job(projectId, row.regenJobId)
        if (!job || ['failed', 'cancelled'].includes(job.state)) {
          this.update(projectId, row.id, { status: 'regen-blocked' })
          this.warn(
            projectId,
            row.id,
            job?.error_message ?? 'QC retry job missing or cancelled during recovery'
          )
          this.emit(projectId, row.id)
        } else if (job.state === 'succeeded' && row.targetKind === 'setup-still') {
          this.update(projectId, row.id, { status: 'needs-approval' })
          this.emit(projectId, row.id)
        }
      }
    }
    this.recoverSetupJudgements(projectId)
  }

  /** The scene-setup CAS precedes its asynchronous judge. Recover saved verdicts
   * from that gap; a missing verdict is an explicit hold, never a second charge. */
  private recoverSetupJudgements(projectId: string): void {
    if (!this.getPreferences(projectId).autoJudgeStills) return
    const rows = this.db(projectId)
      .prepare(
        `SELECT a.setup_id,a.asset_revision_id,a.generation_job_id,j.provenance_json
      FROM scene_setup_attempts a JOIN scene_setups s ON s.id=a.setup_id
      JOIN generation_jobs j ON j.id=a.generation_job_id
      WHERE s.still_asset_revision_id=a.asset_revision_id AND j.state='succeeded'
      AND NOT EXISTS (SELECT 1 FROM clip_qc_results q WHERE q.setup_id=a.setup_id AND q.candidate_revision_id=a.asset_revision_id)`
      )
      .all<{
        setup_id: string
        asset_revision_id: string
        generation_job_id: string
        provenance_json: string
      }>()
    for (const row of rows) {
      const provenance = JSON.parse(row.provenance_json) as Record<string, unknown>
      const judgement = this.options.imageJudge
        .listJudgements(projectId, [row.asset_revision_id])
        .filter((item) => item.rubricKind === 'setup-still')
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
      if (judgement) {
        this.onSetupStillJudged({
          projectId,
          setupId: row.setup_id,
          revisionId: row.asset_revision_id,
          jobId: row.generation_job_id,
          provenance,
          judgement,
          brief: judgement.brief,
          referenceRevisionIds: judgement.referenceRevisionIds
        })
      } else {
        const id = randomUUID()
        const lineage = clipQcLineage(provenance, id)
        const now = new Date().toISOString()
        this.db(projectId)
          .prepare(
            `INSERT OR IGNORE INTO clip_qc_results
          (id,lineage_id,target_kind,setup_id,candidate_revision_id,attempt,status,error_message,created_at,updated_at)
          VALUES (?,?,'setup-still',?,?,?,'judge-error',?,?,?)`
          )
          .run(
            id,
            lineage.lineageId,
            row.setup_id,
            row.asset_revision_id,
            lineage.attempt,
            'Setup QC interrupted before the judgement was saved; review the setup before retrying.',
            now,
            now
          )
        const operation = this.options.operations.start(projectId, {
          kind: 'clip-qc',
          targetId: id,
          input: {
            recovery: true,
            setupId: row.setup_id,
            candidateRevisionId: row.asset_revision_id
          }
        })
        this.options.operations.update(projectId, operation.id, {
          status: 'failed',
          result: { ...this.get(projectId, id) },
          error: this.get(projectId, id).errorMessage
        })
        this.options.logger.warn('Setup QC interrupted before verdict', {
          projectId,
          setupId: row.setup_id
        })
        this.emit(projectId, id)
      }
    }
  }

  runManual(
    projectId: string,
    input: { clipIds: string[]; targets: ('still' | 'video')[]; regen?: boolean; force?: boolean }
  ): { queued: number } {
    let queued = 0
    const operation = this.options.operations.start(projectId, {
      kind: 'clip-qc',
      targetId: randomUUID(),
      input: { ...input, manual: true }
    })
    try {
      for (const clipId of new Set(input.clipIds)) {
        const clip = this.clip(projectId, clipId) ?? this.clip(projectId, clipId, true)
        if (!clip) throw new Error(`Storyboard clip ${clipId} was not found`)
        for (const target of new Set(input.targets)) {
          const slot = this.options.session
            .getSnapshot(projectId)
            .clipSlots.find((item) => item.id === clip.applied_slot_id)
          const take =
            target === 'video' && slot?.activeVideoTakeId
              ? this.take(projectId, slot.activeVideoTakeId)
              : undefined
          const revisionId =
            target === 'video' ? take?.asset_revision_id : clip.image_asset_revision_id
          if (!revisionId) {
            const reason = `No current ${target} to judge`
            const op = this.options.operations.start(projectId, {
              kind: 'clip-qc',
              targetId: randomUUID(),
              input: { clipId, target, manual: true }
            })
            this.options.operations.update(projectId, op.id, { status: 'failed', error: reason })
            this.options.logger.warn('Manual clip QC skipped', { projectId, clipId, reason })
            continue
          }
          const stampedSetup =
            target === 'still'
              ? this.db(projectId)
                  .prepare(
                    `SELECT s.id FROM scene_ledger_rows l
            JOIN scene_setups s ON s.id=l.setup_id WHERE l.clip_id=? AND s.approved_revision_id=?`
                  )
                  .get<{ id: string }>(clip.id, revisionId)
              : undefined
          const setupAttempt = stampedSetup
            ? this.db(projectId)
                .prepare(
                  'SELECT generation_job_id FROM scene_setup_attempts WHERE setup_id=? AND asset_revision_id=?'
                )
                .get<{ generation_job_id: string | null }>(stampedSetup.id, revisionId)
            : undefined
          const job = this.job(
            projectId,
            stampedSetup
              ? setupAttempt?.generation_job_id
              : (take?.generation_job_id ?? clip.image_job_id)
          )
          if (
            this.claim(
              projectId,
              {
                targetKind:
                  target === 'video' ? 'take' : stampedSetup ? 'setup-still' : 'clip-still',
                candidateRevisionId: revisionId,
                clipSlotId: clip.applied_slot_id,
                ...(take
                  ? { takeId: take.id }
                  : stampedSetup
                    ? { setupId: stampedSetup.id }
                    : { storyboardClipId: clip.id })
              },
              {
                clip,
                job,
                familyId: job?.model_family_id,
                provenance: job ? JSON.parse(job.provenance_json) : {},
                manual: true,
                regen: input.regen,
                force: input.force
              }
            )
          )
            queued++
          else
            this.options.logger.warn('Manual clip QC already claimed or awaiting approval', {
              projectId,
              clipId,
              target
            })
        }
      }
      this.options.operations.update(projectId, operation.id, {
        status: 'completed',
        result: { queued, requested: new Set(input.clipIds).size * new Set(input.targets).size }
      })
      return { queued }
    } catch (error) {
      this.options.operations.update(projectId, operation.id, {
        status: 'failed',
        result: { queued },
        error: message(error)
      })
      throw error
    }
  }
}

function mapResult(row: Record<string, unknown>): ClipQcResult {
  const mapped = Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
      value
    ])
  )
  mapped.frameRevisionIds = JSON.parse(row.frame_revision_ids_json as string)
  return clipQcResultSchema.parse(mapped)
}
