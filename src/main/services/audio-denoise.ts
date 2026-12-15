import type { ProjectWorkService } from './project-work'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import {
  checkDenoiseDuration,
  type AudioDenoiseEvent,
  type AudioDenoiseRun,
  type AudioDenoiseState
} from '@shared/domain/audio-denoise'
import { AppError } from '@shared/ipc/envelope'
import type { FalQueueAdapter } from '../generation/adapter'
import { probeMedia } from '../media/probe'
import type { Logger } from './logger'
import type { MediaService } from './media'
import type { ProjectSessionService } from './project-session'

const DENOISE_ENDPOINT = 'fal-ai/deepfilternet3'
const STEP_TIMEOUT_MS = 5 * 60_000

const denoiseOutputSchema = z.looseObject({
  audio: z.looseObject({ url: z.string().optional() }).optional(),
  audio_file: z.looseObject({ url: z.string().optional() }).optional()
})

export interface AudioDenoiseServiceOptions {
  work?: ProjectWorkService
  session: ProjectSessionService
  media: MediaService
  adapter: FalQueueAdapter
  logger: Logger
  emit: (event: AudioDenoiseEvent) => void
  probe?: typeof probeMedia
}

export interface AudioDenoiseStartInput {
  editorDocumentId: string
  timelineClipId: string
  revisionId: string
  sourceInSeconds: number
  sourceOutSeconds: number
}

interface DenoiseRow {
  id: string
  project_id: string
  editor_document_id: string
  timeline_clip_id: string
  source_revision_id: string
  source_in_seconds: number
  source_out_seconds: number
  state: AudioDenoiseState
  result_asset_id: string | null
  result_revision_id?: string | null
  output_duration_seconds: number | null
  error_message: string | null
  placed_at: string | null
  created_at: string
  updated_at: string
}

export class AudioDenoiseService {
  private readonly inflight = new Set<string>()
  private readonly probe: typeof probeMedia

  private track<T>(projectId: string, promise: Promise<T>): Promise<T> {
    return this.options.work?.track(projectId, promise) ?? promise
  }

  constructor(private readonly options: AudioDenoiseServiceOptions) {
    this.probe = options.probe ?? probeMedia
  }

  start(projectId: string, input: AudioDenoiseStartInput): { runId: string } {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    if (this.inflight.has(projectId)) {
      throw new AppError('CONFLICT', 'Audio cleanup is already running for this project')
    }
    if (input.sourceOutSeconds <= input.sourceInSeconds) {
      throw new AppError(
        'INVALID_INPUT',
        'Audio cleanup sourceOutSeconds must be after sourceInSeconds'
      )
    }
    this.options.media.getRevisionFile(projectId, input.revisionId)

    const runId = randomUUID()
    const timestamp = new Date().toISOString()
    db.prepare(
      `INSERT INTO audio_denoise_runs
         (id, project_id, editor_document_id, timeline_clip_id, source_revision_id,
          source_in_seconds, source_out_seconds, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`
    ).run(
      runId,
      projectId,
      input.editorDocumentId,
      input.timelineClipId,
      input.revisionId,
      input.sourceInSeconds,
      input.sourceOutSeconds,
      timestamp,
      timestamp
    )
    this.inflight.add(projectId)
    this.emitRun(projectId, runId, 'running')
    void this.track(projectId, this.run(projectId, runId)).catch((error) => {
      this.options.logger.error('Audio denoise background task escaped its error handler', {
        projectId,
        runId,
        error: errorMessage(error)
      })
    })
    return { runId }
  }

  list(projectId: string): AudioDenoiseRun[] {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    return db
      .prepare(
        `SELECT r.*, a.active_revision_id AS result_revision_id
         FROM audio_denoise_runs r
         LEFT JOIN assets a ON a.id = r.result_asset_id
         WHERE r.project_id = ?
         ORDER BY r.created_at, r.id`
      )
      .all<DenoiseRow>(projectId)
      .map(mapRun)
  }

  markPlaced(projectId: string, runId: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const timestamp = new Date().toISOString()
    db.prepare(
      `UPDATE audio_denoise_runs SET placed_at = ?, updated_at = ?
       WHERE project_id = ? AND id = ? AND state = 'succeeded'`
    ).run(timestamp, timestamp, projectId, runId)
  }

  recoverProject(projectId: string): void {
    if (this.inflight.has(projectId)) return
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const stranded = db
      .prepare(
        `SELECT id FROM audio_denoise_runs
         WHERE project_id = ? AND state = 'running'`
      )
      .all<{ id: string }>(projectId)
    if (stranded.length === 0) return
    const timestamp = new Date().toISOString()
    db.prepare(
      `UPDATE audio_denoise_runs SET state = 'failed',
         error_message = 'Audio cleanup interrupted by app restart', updated_at = ?
       WHERE project_id = ? AND state = 'running'`
    ).run(timestamp, projectId)
    for (const row of stranded) this.emitRun(projectId, row.id, 'failed')
  }

  private async run(projectId: string, runId: string): Promise<void> {
    try {
      await this.process(projectId, runId)
      this.emitRun(projectId, runId, 'succeeded')
    } catch (error) {
      const message = errorMessage(error).slice(0, 2_000)
      try {
        const { db } = this.options.session.getOpenProjectContext(projectId)
        db.prepare(
          `UPDATE audio_denoise_runs
           SET state = 'failed', error_message = ?, updated_at = ?
           WHERE project_id = ? AND id = ? AND state = 'running'`
        ).run(message, new Date().toISOString(), projectId, runId)
        this.emitRun(projectId, runId, 'failed')
        this.options.logger.error('Audio denoise failed', { projectId, runId, error: message })
      } catch (contextError) {
        this.options.logger.warn('Audio denoise stopped after project closed', {
          projectId,
          runId,
          error: message,
          contextError: errorMessage(contextError)
        })
      }
    } finally {
      this.inflight.delete(projectId)
    }
  }

  private async process(projectId: string, runId: string): Promise<void> {
    const { db, projectPath } = this.options.session.getOpenProjectContext(projectId)
    const row = db
      .prepare('SELECT * FROM audio_denoise_runs WHERE project_id = ? AND id = ?')
      .get<DenoiseRow>(projectId, runId)
    if (!row) throw new AppError('NOT_FOUND', `Audio cleanup run ${runId} was not found`)

    const source = db
      .prepare(
        `SELECT a.display_name FROM asset_revisions r
         JOIN assets a ON a.id = r.asset_id
         WHERE r.id = ? AND a.project_id = ?`
      )
      .get<{ display_name: string }>(row.source_revision_id, projectId)
    if (!source)
      throw new AppError('NOT_FOUND', `Media revision ${row.source_revision_id} was not found`)

    const spanSeconds = row.source_out_seconds - row.source_in_seconds
    const cutPath = await this.options.media.extractAudioSpanToTempWav(
      projectId,
      row.source_revision_id,
      row.source_in_seconds,
      row.source_out_seconds
    )
    const resultPath = join(projectPath, 'temp', `${randomUUID()}.wav`)
    try {
      const sourceUrl = await this.options.adapter.uploadFile(cutPath)
      const raw = await this.runToCompletion(DENOISE_ENDPOINT, { audio_url: sourceUrl })
      const parsed = denoiseOutputSchema.safeParse(raw)
      const url = parsed.success
        ? (parsed.data.audio?.url ?? parsed.data.audio_file?.url)
        : undefined
      if (!url) throw new AppError('INVALID_OUTPUT', 'Audio denoiser returned no audio URL')
      await this.options.adapter.download(url, resultPath)

      const probe = await this.probe(resultPath)
      const duration = probe.durationSeconds
      const { ok, driftSeconds, toleranceSeconds } = checkDenoiseDuration(spanSeconds, duration)
      if (!ok || duration === undefined) {
        const drift = Number.isFinite(driftSeconds)
          ? `${Math.round(driftSeconds * 1000)}ms`
          : 'an unknown amount'
        throw new AppError(
          'INVALID_OUTPUT',
          `Denoised audio drifted ${drift} from the ${spanSeconds.toFixed(2)}s source span (tolerance ${Math.round(toleranceSeconds * 1000)}ms) — not placing it`
        )
      }

      const ingested = await this.options.media.ingestGenerated(
        projectId,
        resultPath,
        `Denoised — ${source.display_name || row.timeline_clip_id}`,
        {
          operation: 'denoise',
          sourceRevisionId: row.source_revision_id,
          sourceInSeconds: row.source_in_seconds,
          sourceOutSeconds: row.source_out_seconds,
          endpoint: DENOISE_ENDPOINT
        }
      )
      db.prepare(
        `UPDATE audio_denoise_runs
         SET state = 'succeeded', result_asset_id = ?, output_duration_seconds = ?,
             error_message = NULL, updated_at = ?
         WHERE project_id = ? AND id = ? AND state = 'running'`
      ).run(ingested.asset.id, duration, new Date().toISOString(), projectId, runId)
    } finally {
      await rm(cutPath, { force: true })
      await rm(resultPath, { force: true })
    }
  }

  private emitRun(projectId: string, runId: string, phase: AudioDenoiseState): void {
    const run = this.list(projectId).find((candidate) => candidate.id === runId)
    if (!run) throw new AppError('NOT_FOUND', `Audio cleanup run ${runId} was not found`)
    this.options.emit({ projectId, run, phase })
  }

  private async runToCompletion(
    endpointId: string,
    input: Record<string, unknown>
  ): Promise<unknown> {
    const { requestId } = await this.options.adapter.submit(endpointId, input)
    const deadline = Date.now() + STEP_TIMEOUT_MS
    while (true) {
      if (Date.now() >= deadline) throw new AppError('CONFLICT', `${endpointId} timed out`)
      const status = await this.options.adapter.status(endpointId, requestId)
      if (status.phase === 'completed') break
      await new Promise((resolve) => setTimeout(resolve, 1200))
    }
    const result = await this.options.adapter.result(endpointId, requestId)
    const root = result && typeof result === 'object' ? (result as Record<string, unknown>) : {}
    return root['data'] && typeof root['data'] === 'object' ? root['data'] : result
  }
}

function mapRun(row: DenoiseRow): AudioDenoiseRun {
  return {
    id: row.id,
    projectId: row.project_id,
    editorDocumentId: row.editor_document_id,
    timelineClipId: row.timeline_clip_id,
    sourceRevisionId: row.source_revision_id,
    sourceInSeconds: row.source_in_seconds,
    sourceOutSeconds: row.source_out_seconds,
    state: row.state,
    resultAssetId: row.result_asset_id,
    resultRevisionId: row.result_revision_id ?? null,
    outputDurationSeconds: row.output_duration_seconds,
    errorMessage: row.error_message,
    placedAt: row.placed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
