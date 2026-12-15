import type { ProjectWorkService } from './project-work'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import {
  checkRedubDuration,
  redubJobId,
  redubVoiceKey,
  type AudioRedubEngine,
  type AudioRedubEvent,
  type AudioRedubSegment,
  type AudioRedubState
} from '@shared/domain/audio-redub'
import { AppError } from '@shared/ipc/envelope'
import type { Database } from '../db/driver'
import type { FalQueueAdapter } from '../generation/adapter'
import { probeMedia } from '../media/probe'
import type { Logger } from './logger'
import type { MediaService } from './media'
import type { ProjectSessionService } from './project-session'

/**
 * Per-character dialogue redub: cut each tagged segment from its dialogue
 * stem, voice-convert it (resemble chatterboxhd against a sample, or the
 * ElevenLabs voice-changer against a stock voice), verify the duration
 * survived (lip flap), and ingest the result as a fresh asset. Inline +
 * step-persisted like AudioDisassemblyService — NOT the generation queue:
 * these endpoints' inputs have no normalized controls, so they are called
 * directly through the adapter.
 */

const RESEMBLE_ENDPOINT = 'resemble-ai/chatterboxhd/speech-to-speech'
const ELEVENLABS_ENDPOINT = 'fal-ai/elevenlabs/voice-changer'
const STEP_TIMEOUT_MS = 5 * 60_000

const redubOutputSchema = z.looseObject({
  audio: z.looseObject({ url: z.string().optional() }).optional(),
  audio_file: z.looseObject({ url: z.string().optional() }).optional()
})

export interface AudioRedubServiceOptions {
  work?: ProjectWorkService
  session: ProjectSessionService
  media: MediaService
  adapter: FalQueueAdapter
  logger: Logger
  emit: (event: AudioRedubEvent) => void
  probe?: typeof probeMedia
}

export interface AudioRedubStartInput {
  characterId: string
  engine: AudioRedubEngine
  voiceRevisionId?: string
  elVoice?: string
  segmentIds: string[]
  /** Re-run finished (segment, voice) pairs from scratch: fresh conversions. */
  redo?: boolean
}

interface RedubRow {
  id: string
  project_id: string
  segment_id: string
  character_id: string | null
  engine: AudioRedubEngine
  voice_revision_id: string | null
  el_voice: string | null
  voice_key: string
  attempt: number
  state: AudioRedubState
  asset_id: string | null
  output_duration_seconds: number | null
  error_message: string | null
  placed_at: string | null
  created_at: string
  updated_at: string
}

interface SegmentSourceRow {
  segment_id: string
  start_seconds: number
  end_seconds: number
  text: string
  character_id: string | null
  stem_revision_id: string | null
}

interface VoiceIdentity {
  engine: AudioRedubEngine
  voiceRevisionId: string | null
  elVoice: string | null
  voiceKey: string
}

export class AudioRedubService {
  /** One redub batch per project at a time — the batch itself is sequential. */
  private readonly inflight = new Set<string>()
  private readonly probe: typeof probeMedia

  private track<T>(projectId: string, promise: Promise<T>): Promise<T> {
    return this.options.work?.track(projectId, promise) ?? promise
  }

  constructor(private readonly options: AudioRedubServiceOptions) {
    this.probe = options.probe ?? probeMedia
  }

  start(
    projectId: string,
    input: AudioRedubStartInput
  ): { state: AudioRedubState; total: number; alreadyDone: number } {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    if (this.inflight.has(projectId)) {
      throw new AppError('CONFLICT', 'A redub batch is already running for this project')
    }
    const voice = this.resolveVoice(db, projectId, input)
    const sources = this.segmentSources(db, projectId, input.segmentIds)
    const missing = input.segmentIds.filter(
      (id) => !sources.some((source) => source.segment_id === id)
    )
    if (missing.length > 0) {
      throw new AppError('NOT_FOUND', `Dialogue segment ${missing[0]} was not found`)
    }
    const noStem = sources.filter((source) => !source.stem_revision_id)
    if (noStem.length > 0) {
      throw new AppError(
        'INVALID_INPUT',
        'A segment has no dialogue stem in the library — re-run Disassemble for its clip'
      )
    }

    // Mint/reset rows inside one transaction. Finished (segment, voice) pairs
    // stay as-is so a normal re-run only works the stragglers; a redo resets
    // them to running with a bumped attempt so the conversion mints a fresh
    // asset instead of deduping into the old one.
    const timestamp = new Date().toISOString()
    let alreadyDone = 0
    const pending: string[] = []
    db.transaction(() => {
      for (const source of sources) {
        const existing = db
          .prepare(
            'SELECT * FROM audio_redub_segments WHERE segment_id = ? AND engine = ? AND voice_key = ?'
          )
          .get<RedubRow>(source.segment_id, voice.engine, voice.voiceKey)
        if (existing?.state === 'succeeded' && existing.asset_id && !input.redo) {
          alreadyDone += 1
          continue
        }
        if (existing) {
          const attempt =
            existing.state === 'succeeded' && existing.asset_id && input.redo
              ? existing.attempt + 1
              : existing.attempt
          db.prepare(
            `UPDATE audio_redub_segments
             SET state = 'running', error_message = NULL, character_id = ?, attempt = ?,
                 updated_at = ?
             WHERE id = ?`
          ).run(input.characterId, attempt, timestamp, existing.id)
          pending.push(source.segment_id)
          continue
        }
        db.prepare(
          `INSERT INTO audio_redub_segments
             (id, project_id, segment_id, character_id, engine, voice_revision_id, el_voice,
              voice_key, attempt, state, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'running', ?, ?)`
        ).run(
          randomUUID(),
          projectId,
          source.segment_id,
          input.characterId,
          voice.engine,
          voice.voiceRevisionId,
          voice.elVoice,
          voice.voiceKey,
          timestamp,
          timestamp
        )
        pending.push(source.segment_id)
      }
    })

    if (pending.length === 0) {
      return { state: 'succeeded', total: sources.length, alreadyDone }
    }
    this.inflight.add(projectId)
    void this.track(projectId, this.run(projectId, input.characterId, voice, pending)).catch(
      (error) => {
        this.options.logger.error('Audio redub background task escaped its error handler', {
          projectId,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    )
    return { state: 'running', total: sources.length, alreadyDone }
  }

  list(
    projectId: string,
    input: { characterId?: string; voiceRevisionId?: string } = {}
  ): AudioRedubSegment[] {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const clauses = ['r.project_id = ?']
    const params: unknown[] = [projectId]
    if (input.characterId) {
      clauses.push('r.character_id = ?')
      params.push(input.characterId)
    }
    if (input.voiceRevisionId) {
      clauses.push('r.voice_revision_id = ?')
      params.push(input.voiceRevisionId)
    }
    return db
      .prepare(
        `SELECT r.*, s.start_seconds, s.end_seconds, a.active_revision_id AS result_revision_id
         FROM audio_redub_segments r
         JOIN audio_dialogue_segments s ON s.id = r.segment_id
         LEFT JOIN assets a ON a.id = r.asset_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY r.created_at, r.id`
      )
      .all<
        RedubRow & { start_seconds: number; end_seconds: number; result_revision_id: string | null }
      >(...params)
      .map((row) => ({
        id: row.id,
        projectId: row.project_id,
        segmentId: row.segment_id,
        characterId: row.character_id,
        engine: row.engine,
        voiceRevisionId: row.voice_revision_id,
        elVoice: row.el_voice,
        voiceKey: row.voice_key,
        attempt: row.attempt,
        state: row.state,
        assetId: row.asset_id,
        resultRevisionId: row.result_revision_id,
        outputDurationSeconds: row.output_duration_seconds,
        errorMessage: row.error_message,
        placedAt: row.placed_at,
        segmentStartSeconds: row.start_seconds,
        segmentEndSeconds: row.end_seconds,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }))
  }

  /**
   * Every asset revision ever minted as a redub result (any engine, voice, or
   * attempt) — identified by the ':redub:' jobId this service stamps into
   * provenance. Placement may only replace clips playing one of these, and
   * superseded takes disappear from the rows, so the rows alone are not enough.
   */
  listKnownResultRevisionIds(projectId: string): string[] {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    return db
      .prepare(
        `SELECT r.id FROM asset_revisions r
         JOIN assets a ON a.id = r.asset_id
         WHERE a.project_id = ? AND json_extract(r.provenance, '$.jobId') LIKE '%:redub:%'`
      )
      .all<{ id: string }>(projectId)
      .map((row) => row.id)
  }

  markPlaced(projectId: string, redubIds: string[]): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const timestamp = new Date().toISOString()
    const placeholders = redubIds.map(() => '?').join(', ')
    db.prepare(
      `UPDATE audio_redub_segments SET placed_at = ?, updated_at = ?
       WHERE project_id = ? AND id IN (${placeholders})`
    ).run(timestamp, timestamp, projectId, ...redubIds)
  }

  /**
   * Clear placed_at so the next landing sweep re-places these rows' assets —
   * the explicit "put them back" path for redub clips the user deleted.
   * (placed_at exists so ROUTINE sweeps never resurrect deleted clips; this
   * is the deliberate exception, always user-initiated.)
   */
  resetPlacement(projectId: string, redubIds: string[]): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const timestamp = new Date().toISOString()
    const placeholders = redubIds.map(() => '?').join(', ')
    db.prepare(
      `UPDATE audio_redub_segments SET placed_at = NULL, updated_at = ?
       WHERE project_id = ? AND id IN (${placeholders})`
    ).run(timestamp, projectId, ...redubIds)
  }

  recoverProject(projectId: string): void {
    if (this.inflight.has(projectId)) return
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const timestamp = new Date().toISOString()
    db.prepare(
      `UPDATE audio_redub_segments SET state = 'failed',
         error_message = 'Redub interrupted by app restart', updated_at = ?
       WHERE project_id = ? AND state = 'running'`
    ).run(timestamp, projectId)
  }

  private resolveVoice(
    db: Database,
    projectId: string,
    input: AudioRedubStartInput
  ): VoiceIdentity {
    if (input.engine === 'resemble') {
      if (!input.voiceRevisionId) {
        throw new AppError('INVALID_INPUT', 'Pick a voice sample for the Resemble engine')
      }
      const sample = db
        .prepare(
          `SELECT r.id FROM asset_revisions r
           JOIN assets a ON a.id = r.asset_id
           WHERE r.id = ? AND a.project_id = ?`
        )
        .get<{ id: string }>(input.voiceRevisionId, projectId)
      if (!sample) {
        throw new AppError(
          'NOT_FOUND',
          `Voice sample revision ${input.voiceRevisionId} was not found`
        )
      }
      return {
        engine: 'resemble',
        voiceRevisionId: input.voiceRevisionId,
        elVoice: null,
        voiceKey: redubVoiceKey('resemble', input)
      }
    }
    const elVoice = input.elVoice?.trim()
    if (!elVoice) {
      throw new AppError('INVALID_INPUT', 'Pick a stock voice for the ElevenLabs engine')
    }
    return {
      engine: 'elevenlabs',
      voiceRevisionId: null,
      elVoice,
      voiceKey: redubVoiceKey('elevenlabs', { elVoice })
    }
  }

  private segmentSources(
    db: Database,
    projectId: string,
    segmentIds: string[]
  ): SegmentSourceRow[] {
    const placeholders = segmentIds.map(() => '?').join(', ')
    return db
      .prepare(
        `SELECT s.id AS segment_id, s.start_seconds, s.end_seconds, s.text, s.character_id,
                stem.active_revision_id AS stem_revision_id
         FROM audio_dialogue_segments s
         JOIN audio_disassemblies d ON d.id = s.disassembly_id
         LEFT JOIN assets stem ON stem.id = d.dialogue_asset_id
         WHERE d.project_id = ? AND s.id IN (${placeholders})`
      )
      .all<SegmentSourceRow>(projectId, ...segmentIds)
  }

  private async run(
    projectId: string,
    characterId: string,
    voice: VoiceIdentity,
    segmentIds: string[]
  ): Promise<void> {
    let done = 0
    let failed = 0
    try {
      const { db } = this.options.session.getOpenProjectContext(projectId)
      const characterName =
        db
          .prepare('SELECT name FROM entities WHERE id = ? AND project_id = ?')
          .get<{ name: string }>(characterId, projectId)?.name ?? 'Character'
      // Resemble: the sample rides every request — upload it once per batch.
      // Only the first 10 seconds are read by the endpoint. EL needs no upload.
      let targetVoiceUrl: string | null = null
      if (voice.engine === 'resemble') {
        const sampleFile = this.options.media.getRevisionFile(projectId, voice.voiceRevisionId!)
        targetVoiceUrl = await this.options.adapter.uploadFile(sampleFile.absolutePath)
      }

      for (const segmentId of segmentIds) {
        try {
          await this.redubSegment(projectId, {
            segmentId,
            characterId,
            characterName,
            voice,
            targetVoiceUrl
          })
        } catch (error) {
          failed += 1
          const message = errorMessage(error).slice(0, 2_000)
          this.failRow(projectId, segmentId, voice, message)
          this.options.logger.error('Redub segment failed', {
            projectId,
            segmentId,
            error: message
          })
        }
        done += 1
        this.options.emit({
          projectId,
          characterId,
          engine: voice.engine,
          voiceKey: voice.voiceKey,
          phase: 'segment',
          done,
          total: segmentIds.length,
          failed
        })
      }
      this.options.emit({
        projectId,
        characterId,
        engine: voice.engine,
        voiceKey: voice.voiceKey,
        phase: failed === segmentIds.length ? 'failed' : 'succeeded',
        done,
        total: segmentIds.length,
        failed,
        ...(failed > 0 ? { message: `${failed} of ${segmentIds.length} lines failed` } : {})
      })
    } catch (error) {
      // Batch-level failure (sample upload, project closed): fail the pending rows.
      const message = errorMessage(error).slice(0, 2_000)
      try {
        for (const segmentId of segmentIds.slice(done)) {
          this.failRow(projectId, segmentId, voice, message)
        }
        this.options.emit({
          projectId,
          characterId,
          engine: voice.engine,
          voiceKey: voice.voiceKey,
          phase: 'failed',
          done,
          total: segmentIds.length,
          failed: segmentIds.length - done + failed,
          message
        })
      } catch (contextError) {
        this.options.logger.warn('Audio redub stopped after project closed', {
          projectId,
          error: message,
          contextError: errorMessage(contextError)
        })
      }
    } finally {
      this.inflight.delete(projectId)
    }
  }

  private async redubSegment(
    projectId: string,
    input: {
      segmentId: string
      characterId: string
      characterName: string
      voice: VoiceIdentity
      targetVoiceUrl: string | null
    }
  ): Promise<void> {
    const { db, projectPath } = this.options.session.getOpenProjectContext(projectId)
    const source = this.segmentSources(db, projectId, [input.segmentId])[0]
    if (!source?.stem_revision_id) {
      throw new AppError('NOT_FOUND', 'Dialogue stem for the segment was not found')
    }
    const row = db
      .prepare(
        'SELECT * FROM audio_redub_segments WHERE segment_id = ? AND engine = ? AND voice_key = ?'
      )
      .get<RedubRow>(input.segmentId, input.voice.engine, input.voice.voiceKey)
    const attempt = row?.attempt ?? 1
    const spanSeconds = source.end_seconds - source.start_seconds

    // Cut → upload → convert → download → verify → ingest, nothing persisted
    // in between: each unit is seconds of audio, so a failure just redoes it.
    const cutPath = await this.options.media.extractAudioSpanToTempWav(
      projectId,
      source.stem_revision_id,
      source.start_seconds,
      source.end_seconds
    )
    // EL returns mp3 (its pcm formats are headerless); resemble returns wav.
    const resultPath = join(
      projectPath,
      'temp',
      `${randomUUID()}.${input.voice.engine === 'elevenlabs' ? 'mp3' : 'wav'}`
    )
    try {
      const sourceUrl = await this.options.adapter.uploadFile(cutPath)
      const endpoint = input.voice.engine === 'elevenlabs' ? ELEVENLABS_ENDPOINT : RESEMBLE_ENDPOINT
      const request: Record<string, unknown> =
        input.voice.engine === 'elevenlabs'
          ? {
              audio_url: sourceUrl,
              voice: input.voice.elVoice,
              output_format: 'mp3_44100_192'
            }
          : {
              source_audio_url: sourceUrl,
              target_voice_audio_url: input.targetVoiceUrl,
              high_quality_audio: true
            }
      const raw = await this.runToCompletion(endpoint, request)
      const parsed = redubOutputSchema.safeParse(raw)
      const url = parsed.success
        ? (parsed.data.audio?.url ?? parsed.data.audio_file?.url)
        : undefined
      if (!url) throw new AppError('INVALID_OUTPUT', 'Voice conversion returned no audio URL')
      await this.options.adapter.download(url, resultPath)

      const probe = await this.probe(resultPath)
      const { ok, driftSeconds, toleranceSeconds } = checkRedubDuration(
        spanSeconds,
        probe.durationSeconds,
        input.voice.engine
      )
      if (!ok) {
        throw new AppError(
          'INVALID_OUTPUT',
          `Redub drifted ${Math.round(driftSeconds * 1000)}ms from the ${spanSeconds.toFixed(
            2
          )}s line (tolerance ${Math.round(toleranceSeconds * 1000)}ms) — not placing it (lip sync would break)`
        )
      }

      const label = source.text.trim().slice(0, 40) || 'line'
      const ingested = await this.options.media.ingestGenerated(
        projectId,
        resultPath,
        `${input.characterName} redub — “${label}”`,
        {
          jobId: redubJobId(input.segmentId, input.voice.voiceKey, attempt),
          segmentId: input.segmentId,
          characterId: input.characterId,
          engine: input.voice.engine,
          ...(input.voice.voiceRevisionId ? { voiceRevisionId: input.voice.voiceRevisionId } : {}),
          ...(input.voice.elVoice ? { elVoice: input.voice.elVoice } : {}),
          attempt,
          endpointId: input.voice.engine === 'elevenlabs' ? ELEVENLABS_ENDPOINT : RESEMBLE_ENDPOINT,
          sourceSpan: { start: source.start_seconds, end: source.end_seconds }
        }
      )
      // placed_at resets on EVERY fresh conversion: this row now describes a
      // NEW take that has never been on the timeline. Redo is an explicit user
      // action ("convert again and use it"), so the landing sweep placing the
      // fresh take — even where the user had deleted the old one — is the
      // requested outcome, not a resurrection. Routine sweeps still never
      // re-place untouched rows.
      db.prepare(
        `UPDATE audio_redub_segments
         SET state = 'succeeded', asset_id = ?, output_duration_seconds = ?,
             error_message = NULL, placed_at = NULL, updated_at = ?
         WHERE segment_id = ? AND engine = ? AND voice_key = ?`
      ).run(
        ingested.asset.id,
        probe.durationSeconds ?? spanSeconds,
        new Date().toISOString(),
        input.segmentId,
        input.voice.engine,
        input.voice.voiceKey
      )
    } finally {
      await rm(cutPath, { force: true })
      await rm(resultPath, { force: true })
    }
  }

  private failRow(
    projectId: string,
    segmentId: string,
    voice: VoiceIdentity,
    message: string
  ): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    db.prepare(
      `UPDATE audio_redub_segments
       SET state = 'failed', error_message = ?, updated_at = ?
       WHERE segment_id = ? AND engine = ? AND voice_key = ? AND state = 'running'`
    ).run(message, new Date().toISOString(), segmentId, voice.engine, voice.voiceKey)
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
