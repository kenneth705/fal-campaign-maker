import type { ProjectWorkService } from './project-work'
import { randomUUID } from 'node:crypto'
import {
  aggregateFrameScores,
  cosineSimilarity,
  embeddingFromBytes,
  embeddingToBytes,
  IDENTITY_MODEL_VERSION,
  takeIdentityScoreSchema,
  type IdentityQcEvent,
  type TakeIdentityScore,
  type TakeIdentityStatus
} from '@shared/domain/identity-qc'
import {
  documentMentions,
  mentionDocumentSchema,
  type MentionDocument
} from '@shared/domain/mention-document'
import type { Database } from '../db/driver'
import type { CompletionEvent } from '../generation/queue'
import { detectFaces, embedFace, configureIdentityModels } from '../identity/onnx'
import { decodeImageRaw, extractRawFrame } from '../media/frames'
import { probeMedia } from '../media/probe'
import type { Logger } from './logger'
import type { MediaService } from './media'
import type { ProjectSessionService } from './project-session'

export interface IdentityQcServiceOptions {
  work?: ProjectWorkService
  session: ProjectSessionService
  media: MediaService
  logger: Logger
  emit: (event: IdentityQcEvent) => void
  modelsDir: string
}

interface ScoreRow {
  take_id: string
  entity_id: string
  status: TakeIdentityStatus
  score: number | null
  mean_score: number | null
  frame_scores_json: string
  model_version: string
  updated_at: string
}

interface TakeRow {
  id: string
  clip_slot_id: string
  asset_revision_id: string
  duration_seconds: number | null
  prompt_document: string
}

interface ViewRow {
  id: string
  entity_id: string
  active_revision_id: string
}

interface EmbeddingRow {
  status: 'ok' | 'no_face_detected' | 'failed'
  embedding: Uint8Array | null
}

const SAMPLE_POSITIONS = [0.1, 0.3, 0.5, 0.7, 0.9] as const

export class IdentityQcService {
  private readonly inflight = new Set<string>()

  private track<T>(projectId: string, promise: Promise<T>): Promise<T> {
    return this.options.work?.track(projectId, promise) ?? promise
  }

  constructor(private readonly options: IdentityQcServiceOptions) {
    configureIdentityModels(options.modelsDir)
  }

  listScoresForSlot(projectId: string, clipSlotId: string): TakeIdentityScore[] {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    return db
      .prepare(
        `SELECT s.* FROM take_identity_scores s
         JOIN clip_takes t ON t.id = s.take_id
         WHERE t.clip_slot_id = ?
         ORDER BY t.order_key, t.id, s.entity_id`
      )
      .all<ScoreRow>(clipSlotId)
      .map(mapScoreRow)
  }

  scoreSlotTakes(
    projectId: string,
    clipSlotId: string,
    rescore = false
  ): { queuedTakeIds: string[] } {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const rows = db
      .prepare(
        `SELECT t.id FROM clip_takes t
         WHERE t.clip_slot_id = ?
           AND (? = 1 OR NOT EXISTS (
             SELECT 1 FROM take_identity_scores s
             WHERE s.take_id = t.id AND s.model_version = ?
           ))
         ORDER BY t.order_key, t.id`
      )
      .all<{ id: string }>(clipSlotId, rescore ? 1 : 0, IDENTITY_MODEL_VERSION)
    const queuedTakeIds = rows.map(({ id }) => id).filter((id) => !this.inflight.has(id))
    if (queuedTakeIds.length > 0) {
      void this.track(projectId, this.scoreSequentially(projectId, queuedTakeIds, rescore)).catch(
        (error) => {
          this.options.logger.error('Identity QC slot scoring escaped its error handler', {
            projectId,
            clipSlotId,
            error: errorMessage(error)
          })
        }
      )
    }
    return { queuedTakeIds }
  }

  async scoreTake(projectId: string, takeId: string): Promise<void> {
    await this.scoreTakeInternal(projectId, takeId, false)
  }

  async detectFacesWithEmbeddings(
    projectId: string,
    revisionId: string
  ): Promise<
    Array<{
      box: { x: number; y: number; width: number; height: number }
      embedding: Float32Array
    }>
  > {
    return this.embedRevisionFaces(projectId, revisionId)
  }

  onGenerationCompletion(event: CompletionEvent): void {
    if (event.state !== 'succeeded' || event.ownerType !== 'clip') return
    const { db } = this.options.session.getOpenProjectContext(event.projectId)
    const take = db
      .prepare('SELECT id FROM clip_takes WHERE generation_job_id = ?')
      .get<{ id: string }>(event.jobId)
    if (!take) return
    void this.track(event.projectId, this.scoreTake(event.projectId, take.id)).catch((error) => {
      this.options.logger.error('Identity QC completion scoring escaped its error handler', {
        projectId: event.projectId,
        takeId: take.id,
        jobId: event.jobId,
        error: errorMessage(error)
      })
    })
  }

  private async scoreSequentially(
    projectId: string,
    takeIds: string[],
    rescore: boolean
  ): Promise<void> {
    for (const takeId of takeIds) await this.scoreTakeInternal(projectId, takeId, rescore)
  }

  private async scoreTakeInternal(
    projectId: string,
    takeId: string,
    rescore: boolean
  ): Promise<void> {
    if (this.inflight.has(takeId)) return
    this.inflight.add(takeId)
    let clipSlotId: string | undefined
    let entityIds: string[] = []
    const completed = new Set<string>()
    try {
      const { db } = this.options.session.getOpenProjectContext(projectId)
      const take = this.getTake(db, takeId)
      if (!take) throw new Error(`Identity QC take ${takeId} was not found`)
      clipSlotId = take.clip_slot_id
      entityIds = mentionedCharacterIds(take.prompt_document)
      if (entityIds.length === 0) {
        this.options.logger.debug('Identity QC skipped take with no mentioned characters', {
          projectId,
          clipSlotId,
          takeId
        })
        return
      }
      if (!rescore && this.hasCurrentScoresForAll(db, takeId, entityIds)) return

      const videoPath = this.options.media.getRevisionFile(
        projectId,
        take.asset_revision_id
      ).absolutePath
      const references = new Map<string, Float32Array[]>()
      for (const entityId of entityIds) {
        const embeddings = await this.referenceEmbeddings(projectId, db, entityId)
        references.set(entityId, embeddings)
        if (embeddings.length === 0) {
          this.upsertScore(db, takeId, entityId, 'no_face_reference', [], null, null, null)
          completed.add(entityId)
        }
      }

      const scorableEntityIds = entityIds.filter((entityId) => !completed.has(entityId))
      if (scorableEntityIds.length > 0) {
        const duration = take.duration_seconds ?? (await probeMedia(videoPath)).durationSeconds
        if (duration === undefined || !Number.isFinite(duration) || duration <= 0) {
          throw new Error(`Could not determine a positive duration for take ${takeId}`)
        }
        const frameScores = new Map(
          scorableEntityIds.map((entityId) => [entityId, [] as Array<number | null>])
        )
        for (const position of SAMPLE_POSITIONS) {
          const frame = await extractRawFrame(videoPath, duration * position, 640)
          const faces = await detectFaces(frame)
          const faceEmbeddings = await Promise.all(
            faces.map((face) => embedFace(frame, face.landmarks))
          )
          for (const entityId of scorableEntityIds) {
            const refs = references.get(entityId)!
            let best: number | null = null
            for (const faceEmbedding of faceEmbeddings) {
              for (const reference of refs) {
                const similarity = cosineSimilarity(faceEmbedding, reference)
                if (best === null || similarity > best) best = similarity
              }
            }
            frameScores.get(entityId)!.push(best)
          }
        }
        for (const entityId of scorableEntityIds) {
          const scores = frameScores.get(entityId)!
          const aggregate = aggregateFrameScores(scores)
          const status = aggregate.score === null ? 'no_face_detected' : 'scored'
          this.upsertScore(
            db,
            takeId,
            entityId,
            status,
            scores,
            aggregate.score,
            aggregate.meanScore,
            null
          )
          completed.add(entityId)
        }
      }
    } catch (error) {
      const message = errorMessage(error).slice(0, 2_000)
      try {
        const { db } = this.options.session.getOpenProjectContext(projectId)
        for (const entityId of entityIds) {
          if (!completed.has(entityId)) {
            this.upsertScore(db, takeId, entityId, 'failed', [], null, null, message)
          }
        }
        this.options.logger.error('Identity QC take scoring failed', {
          projectId,
          takeId,
          error: message
        })
      } catch (contextError) {
        this.options.logger.warn('Identity QC scoring stopped after project closed', {
          projectId,
          takeId,
          error: message,
          contextError: errorMessage(contextError)
        })
      }
    } finally {
      this.inflight.delete(takeId)
      if (clipSlotId) {
        try {
          const scores = this.listScoresForSlot(projectId, clipSlotId).filter(
            (score) => score.takeId === takeId
          )
          this.options.emit({ projectId, clipSlotId, takeId, scores })
        } catch (error) {
          this.options.logger.warn('Identity QC event could not be emitted', {
            projectId,
            takeId,
            error: errorMessage(error)
          })
        }
      }
    }
  }

  private getTake(db: Database, takeId: string): TakeRow | undefined {
    return db
      .prepare(
        `SELECT t.id, t.clip_slot_id, t.asset_revision_id, r.duration_seconds,
                s.prompt_document
         FROM clip_takes t
         JOIN clip_slots s ON s.id = t.clip_slot_id
         JOIN asset_revisions r ON r.id = t.asset_revision_id
         WHERE t.id = ?`
      )
      .get<TakeRow>(takeId)
  }

  private hasCurrentScoresForAll(db: Database, takeId: string, entityIds: string[]): boolean {
    const rows = db
      .prepare(
        `SELECT entity_id FROM take_identity_scores
         WHERE take_id = ? AND model_version = ?`
      )
      .all<{ entity_id: string }>(takeId, IDENTITY_MODEL_VERSION)
    const scored = new Set(rows.map(({ entity_id }) => entity_id))
    return entityIds.every((entityId) => scored.has(entityId))
  }

  private async referenceEmbeddings(
    projectId: string,
    db: Database,
    entityId: string
  ): Promise<Float32Array[]> {
    const views = db
      .prepare(
        `SELECT id, entity_id, active_revision_id FROM entity_views
         WHERE entity_id = ? AND active_revision_id IS NOT NULL
         ORDER BY order_key, id`
      )
      .all<ViewRow>(entityId)
    const embeddings: Float32Array[] = []
    for (const view of views) {
      let row = db
        .prepare(
          `SELECT status, embedding FROM entity_identity_embeddings
           WHERE view_id = ? AND asset_revision_id = ? AND model_version = ?`
        )
        .get<EmbeddingRow>(view.id, view.active_revision_id, IDENTITY_MODEL_VERSION)
      if (!row) {
        row = await this.buildReferenceEmbedding(projectId, db, view)
      }
      if (row.status === 'ok') {
        if (!row.embedding) {
          throw new Error(`Identity embedding ${view.id} is marked ok but has no embedding`)
        }
        embeddings.push(embeddingFromBytes(row.embedding))
      }
    }
    return embeddings
  }

  private async buildReferenceEmbedding(
    projectId: string,
    db: Database,
    view: ViewRow
  ): Promise<EmbeddingRow> {
    const timestamp = new Date().toISOString()
    try {
      const faces = await this.embedRevisionFaces(projectId, view.active_revision_id)
      const face = faces.reduce<(typeof faces)[number] | undefined>((largest, candidate) => {
        if (!largest) return candidate
        return candidate.box.width * candidate.box.height > largest.box.width * largest.box.height
          ? candidate
          : largest
      }, undefined)
      if (!face) {
        db.prepare(
          `INSERT OR IGNORE INTO entity_identity_embeddings
             (id, entity_id, view_id, asset_revision_id, model_version, status, created_at)
           VALUES (?, ?, ?, ?, ?, 'no_face_detected', ?)`
        ).run(
          randomUUID(),
          view.entity_id,
          view.id,
          view.active_revision_id,
          IDENTITY_MODEL_VERSION,
          timestamp
        )
        return { status: 'no_face_detected', embedding: null }
      }
      const embedding = embeddingToBytes(face.embedding)
      db.prepare(
        `INSERT OR IGNORE INTO entity_identity_embeddings
           (id, entity_id, view_id, asset_revision_id, model_version, status,
            embedding, face_box_json, created_at)
         VALUES (?, ?, ?, ?, ?, 'ok', ?, ?, ?)`
      ).run(
        randomUUID(),
        view.entity_id,
        view.id,
        view.active_revision_id,
        IDENTITY_MODEL_VERSION,
        embedding,
        JSON.stringify(face.box),
        timestamp
      )
      return { status: 'ok', embedding }
    } catch (error) {
      const message = errorMessage(error).slice(0, 2_000)
      db.prepare(
        `INSERT OR IGNORE INTO entity_identity_embeddings
           (id, entity_id, view_id, asset_revision_id, model_version, status,
            error_message, created_at)
         VALUES (?, ?, ?, ?, ?, 'failed', ?, ?)`
      ).run(
        randomUUID(),
        view.entity_id,
        view.id,
        view.active_revision_id,
        IDENTITY_MODEL_VERSION,
        message,
        timestamp
      )
      this.options.logger.error('Identity QC reference embedding failed', {
        projectId,
        entityId: view.entity_id,
        viewId: view.id,
        error: message
      })
      return { status: 'failed', embedding: null }
    }
  }

  private async embedRevisionFaces(
    projectId: string,
    revisionId: string
  ): Promise<
    Array<{
      box: { x: number; y: number; width: number; height: number }
      embedding: Float32Array
    }>
  > {
    const imagePath = this.options.media.getRevisionFile(projectId, revisionId).absolutePath
    const frame = await decodeImageRaw(imagePath, 640)
    const faces = await detectFaces(frame)
    return Promise.all(
      faces.map(async (face) => ({
        box: face.box,
        embedding: await embedFace(frame, face.landmarks)
      }))
    )
  }

  private upsertScore(
    db: Database,
    takeId: string,
    entityId: string,
    status: TakeIdentityStatus,
    frameScores: Array<number | null>,
    score: number | null,
    meanScore: number | null,
    errorMessage: string | null
  ): void {
    const timestamp = new Date().toISOString()
    db.prepare(
      `INSERT INTO take_identity_scores
         (id, take_id, entity_id, status, score, mean_score, frame_scores_json,
          model_version, error_message, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(take_id, entity_id) DO UPDATE SET
         status = excluded.status,
         score = excluded.score,
         mean_score = excluded.mean_score,
         frame_scores_json = excluded.frame_scores_json,
         model_version = excluded.model_version,
         error_message = excluded.error_message,
         updated_at = excluded.updated_at`
    ).run(
      randomUUID(),
      takeId,
      entityId,
      status,
      score,
      meanScore,
      JSON.stringify(frameScores),
      IDENTITY_MODEL_VERSION,
      errorMessage,
      timestamp,
      timestamp
    )
  }
}

function mentionedCharacterIds(serialized: string): string[] {
  const document = mentionDocumentSchema.parse(JSON.parse(serialized)) as MentionDocument
  return [
    ...new Set(
      documentMentions(document)
        .filter(({ entityType }) => entityType === 'character')
        .map(({ entityId }) => entityId)
    )
  ]
}

function mapScoreRow(row: ScoreRow): TakeIdentityScore {
  return takeIdentityScoreSchema.parse({
    takeId: row.take_id,
    entityId: row.entity_id,
    status: row.status,
    score: row.score,
    meanScore: row.mean_score,
    frameScores: JSON.parse(row.frame_scores_json),
    modelVersion: row.model_version,
    updatedAt: row.updated_at
  })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
