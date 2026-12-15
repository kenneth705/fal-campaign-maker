import type { ProjectWorkService } from './project-work'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import {
  buildSegments,
  matchSegmentsToScript,
  scribeWordSchema,
  type AudioDialogueSegment,
  type AudioDisassembly,
  type AudioDisassemblyEvent,
  type AudioDisassemblyClipEvidence,
  type AudioDisassemblyState,
  type AudioDisassemblyStep
} from '@shared/domain/audio-disassembly'
import { spokenLines } from '@shared/domain/dialogue-text'
import { storyboardEntityTagSchema } from '@shared/domain/storyboard'
import { AppError } from '@shared/ipc/envelope'
import type { Database } from '../db/driver'
import type { FalQueueAdapter } from '../generation/adapter'
import type { Logger } from './logger'
import type { MediaService } from './media'
import type { ProjectSessionService } from './project-session'
import { plainText } from './voiceover'

const SAM_ENDPOINT = 'fal-ai/sam-audio/separate'
const SCRIBE_ENDPOINT = 'fal-ai/elevenlabs/speech-to-text/scribe-v2'
const STEP_TIMEOUT_MS = 5 * 60_000

export interface AudioDisassemblyServiceOptions {
  work?: ProjectWorkService
  session: ProjectSessionService
  media: MediaService
  adapter: FalQueueAdapter
  logger: Logger
  emit: (event: AudioDisassemblyEvent) => void
}

interface DisassemblyRow {
  id: string
  project_id: string
  clip_slot_id: string | null
  source_revision_id: string
  state: AudioDisassemblyState
  step: AudioDisassemblyStep
  extracted_audio_url: string | null
  dialogue_stem_url: string | null
  speech_residual_url: string | null
  music_stem_url: string | null
  sfx_residual_url: string | null
  dialogue_asset_id: string | null
  music_asset_id: string | null
  sfx_asset_id: string | null
  transcript_json: string | null
  error_message: string | null
  placed_at: string | null
  created_at: string
  updated_at: string
}

interface SegmentRow {
  id: string
  disassembly_id: string
  idx: number
  start_seconds: number
  end_seconds: number
  speaker_key: string
  text: string
  character_id: string | null
}

const samOutputSchema = z.looseObject({
  target: z.looseObject({ url: z.string().optional() }).optional(),
  audio: z.looseObject({ url: z.string().optional() }).optional(),
  residual: z.looseObject({ url: z.string().optional() }).optional()
})

type StemKind = 'dialogue' | 'music' | 'sfx'

export class AudioDisassemblyService {
  private readonly inflight = new Set<string>()

  private track<T>(projectId: string, promise: Promise<T>): Promise<T> {
    return this.options.work?.track(projectId, promise) ?? promise
  }

  constructor(private readonly options: AudioDisassemblyServiceOptions) {}

  start(
    projectId: string,
    input: { revisionId: string; clipSlotId?: string | null; rerun?: boolean }
  ): { disassemblyId: string; state: AudioDisassemblyState } {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const existing = db
      .prepare('SELECT * FROM audio_disassemblies WHERE source_revision_id = ?')
      .get<DisassemblyRow>(input.revisionId)
    if (existing?.state === 'running' && this.inflight.has(existing.id)) {
      throw new AppError('CONFLICT', 'Disassembly already running for this take')
    }
    if (existing?.state === 'succeeded' && !input.rerun) {
      return { disassemblyId: existing.id, state: 'succeeded' }
    }

    let row: DisassemblyRow
    if (input.rerun && existing) {
      // A rerun regenerates everything: fresh row, fresh SAM passes, fresh stem
      // assets (new jobIds). The old stems stay in the media library.
      row = db.transaction(() => {
        db.prepare('DELETE FROM audio_disassemblies WHERE id = ?').run(existing.id)
        return this.insertRow(db, projectId, input.revisionId, input.clipSlotId)
      })
    } else if (existing) {
      db.prepare(
        `UPDATE audio_disassemblies
         SET state = 'running', error_message = NULL, clip_slot_id = COALESCE(?, clip_slot_id),
             updated_at = ? WHERE id = ?`
      ).run(input.clipSlotId ?? null, new Date().toISOString(), existing.id)
      row = db
        .prepare('SELECT * FROM audio_disassemblies WHERE id = ?')
        .get<DisassemblyRow>(existing.id)!
    } else {
      row = this.insertRow(db, projectId, input.revisionId, input.clipSlotId)
    }

    this.inflight.add(row.id)
    void this.track(projectId, this.run(projectId, row.id)).catch((error) => {
      this.options.logger.error('Audio disassembly background task escaped its error handler', {
        projectId,
        disassemblyId: row.id,
        error: error instanceof Error ? error.message : String(error)
      })
    })
    return { disassemblyId: row.id, state: 'running' }
  }

  get(
    projectId: string,
    input: { revisionId?: string; segmentId?: string }
  ): {
    disassembly: AudioDisassembly | null
    segments: AudioDialogueSegment[]
    stemRevisionIds: { dialogue: string | null; music: string | null; sfx: string | null }
    clipEvidence: AudioDisassemblyClipEvidence | null
  } {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = input.revisionId
      ? db
          .prepare(
            'SELECT * FROM audio_disassemblies WHERE project_id = ? AND source_revision_id = ?'
          )
          .get<DisassemblyRow>(projectId, input.revisionId)
      : db
          .prepare(
            `SELECT d.* FROM audio_disassemblies d
             JOIN audio_dialogue_segments s ON s.disassembly_id = d.id
             WHERE d.project_id = ? AND s.id = ?`
          )
          .get<DisassemblyRow>(projectId, input.segmentId)
    if (!row)
      return {
        disassembly: null,
        segments: [],
        stemRevisionIds: { dialogue: null, music: null, sfx: null },
        clipEvidence: null
      }
    const segments = db
      .prepare('SELECT * FROM audio_dialogue_segments WHERE disassembly_id = ? ORDER BY idx')
      .all<SegmentRow>(row.id)
      .map(toSegment)
    const revisions = db
      .prepare(
        `SELECT dialogue.active_revision_id AS dialogue,
                music.active_revision_id AS music,
                sfx.active_revision_id AS sfx
         FROM audio_disassemblies d
         LEFT JOIN assets dialogue ON dialogue.id = d.dialogue_asset_id
         LEFT JOIN assets music ON music.id = d.music_asset_id
         LEFT JOIN assets sfx ON sfx.id = d.sfx_asset_id
         WHERE d.id = ?`
      )
      .get<{ dialogue: string | null; music: string | null; sfx: string | null }>(row.id)!
    return {
      disassembly: toDisassembly(row),
      segments,
      stemRevisionIds: revisions,
      clipEvidence: this.clipEvidence(db, row.clip_slot_id)
    }
  }

  /** The script-side truth behind a disassembled clip: what the screenplay says
   *  is spoken, who thinks the inner voice, and which entities the clip is
   *  tagged with. The match step already reads dialogue+prose to guess speakers
   *  (see `match`); this exposes the SAME evidence to the review panel so a
   *  human can check the guess instead of taking it on faith. */
  private clipEvidence(
    db: Database,
    clipSlotId: string | null
  ): AudioDisassemblyClipEvidence | null {
    if (!clipSlotId) return null
    const clip = db
      .prepare(
        `SELECT c.dialogue, c.monologue, c.entity_tags
         FROM clip_slots s
         LEFT JOIN storyboard_clips c ON c.applied_slot_id = s.id AND EXISTS (
           SELECT 1 FROM storyboard_scenes ss
           JOIN storyboard_acts sa ON sa.id = ss.act_id
           JOIN storyboard_drafts d ON d.id = sa.draft_id
           WHERE ss.id = c.scene_id AND d.status != 'archived'
         )
         WHERE s.id = ?`
      )
      .get<{ dialogue: string | null; monologue: string | null; entity_tags: string | null }>(
        clipSlotId
      )
    if (!clip) return null
    let entityTags: AudioDisassemblyClipEvidence['entityTags'] = []
    if (clip.entity_tags) {
      const parsed = z
        .array(storyboardEntityTagSchema)
        .safeParse(JSON.parse(clip.entity_tags) as unknown)
      if (parsed.success) entityTags = parsed.data
    }
    return { dialogue: clip.dialogue, monologue: clip.monologue, entityTags }
  }

  list(projectId: string): AudioDisassembly[] {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    return db
      .prepare(
        'SELECT * FROM audio_disassemblies WHERE project_id = ? ORDER BY created_at DESC, id DESC'
      )
      .all<DisassemblyRow>(projectId)
      .map(toDisassembly)
  }

  /** Project-wide segment→character map for timeline tinting (one query). */
  listSegmentTags(projectId: string): Array<{ id: string; characterId: string | null }> {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    return db
      .prepare(
        `SELECT s.id AS id, s.character_id AS character_id
         FROM audio_dialogue_segments s
         JOIN audio_disassemblies d ON d.id = s.disassembly_id
         WHERE d.project_id = ?`
      )
      .all<{ id: string; character_id: string | null }>(projectId)
      .map((row) => ({ id: row.id, characterId: row.character_id }))
  }

  markPlaced(projectId: string, disassemblyId: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const timestamp = new Date().toISOString()
    const result = db
      .prepare(
        'UPDATE audio_disassemblies SET placed_at = ?, updated_at = ? WHERE id = ? AND project_id = ?'
      )
      .run(timestamp, timestamp, disassemblyId, projectId)
    if (result.changes === 0) {
      throw new AppError('NOT_FOUND', `Audio disassembly ${disassemblyId} was not found`)
    }
  }

  recoverProject(projectId: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const rows = db
      .prepare("SELECT * FROM audio_disassemblies WHERE project_id = ? AND state = 'running'")
      .all<DisassemblyRow>(projectId)
      .filter(({ id }) => !this.inflight.has(id))
    if (rows.length === 0) return
    const message = 'Disassembly interrupted by app restart'
    const timestamp = new Date().toISOString()
    const placeholders = rows.map(() => '?').join(', ')
    db.prepare(
      `UPDATE audio_disassemblies SET state = 'failed', error_message = ?, updated_at = ?
       WHERE id IN (${placeholders})`
    ).run(message, timestamp, ...rows.map(({ id }) => id))
    for (const row of rows) this.emit(row, 'failed', undefined, message)
  }

  private insertRow(
    db: Database,
    projectId: string,
    revisionId: string,
    clipSlotId?: string | null
  ): DisassemblyRow {
    const id = randomUUID()
    const timestamp = new Date().toISOString()
    db.prepare(
      `INSERT INTO audio_disassemblies
         (id, project_id, clip_slot_id, source_revision_id, state, step, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'running', 'extract', ?, ?)`
    ).run(id, projectId, clipSlotId ?? null, revisionId, timestamp, timestamp)
    return db.prepare('SELECT * FROM audio_disassemblies WHERE id = ?').get<DisassemblyRow>(id)!
  }

  private async run(projectId: string, disassemblyId: string): Promise<void> {
    let retriedExpiredUrl = false
    try {
      while (true) {
        const { db } = this.options.session.getOpenProjectContext(projectId)
        const row = db
          .prepare('SELECT * FROM audio_disassemblies WHERE id = ?')
          .get<DisassemblyRow>(disassemblyId)
        if (!row)
          throw new AppError('NOT_FOUND', `Audio disassembly ${disassemblyId} was not found`)
        try {
          if (row.step === 'extract') await this.extract(row)
          else if (row.step === 'separate-speech') await this.separate(row, 'speech')
          else if (row.step === 'separate-music') await this.separate(row, 'music')
          else if (row.step === 'ingest') await this.ingest(row)
          else if (row.step === 'transcribe') await this.transcribe(row)
          else if (row.step === 'match') await this.match(row)
          else {
            this.finish(row)
            return
          }
        } catch (error) {
          if (!retriedExpiredUrl && isExpiredUrlError(error)) {
            retriedExpiredUrl = true
            this.rewindExpiredUrl(row)
            continue
          }
          throw error
        }
      }
    } catch (error) {
      const message = errorMessage(error).slice(0, 2_000)
      try {
        const { db } = this.options.session.getOpenProjectContext(projectId)
        const row = db
          .prepare('SELECT * FROM audio_disassemblies WHERE id = ?')
          .get<DisassemblyRow>(disassemblyId)
        if (row) {
          db.prepare(
            `UPDATE audio_disassemblies SET state = 'failed', error_message = ?, updated_at = ?
             WHERE id = ?`
          ).run(message, new Date().toISOString(), disassemblyId)
          this.emit(row, 'failed', undefined, message)
        }
      } catch (contextError) {
        this.options.logger.warn('Audio disassembly stopped after project closed', {
          projectId,
          disassemblyId,
          error: message,
          contextError: errorMessage(contextError)
        })
      }
    } finally {
      this.inflight.delete(disassemblyId)
    }
  }

  private async extract(row: DisassemblyRow): Promise<void> {
    if (row.extracted_audio_url) {
      this.advance(row, 'separate-speech')
      return
    }
    const tempPath = await this.options.media.extractAudioToTempWav(
      row.project_id,
      row.source_revision_id
    )
    try {
      const url = await this.options.adapter.uploadFile(tempPath)
      this.advance(row, 'separate-speech', { extracted_audio_url: url })
    } finally {
      await rm(tempPath, { force: true })
    }
  }

  private async separate(row: DisassemblyRow, prompt: 'speech' | 'music'): Promise<void> {
    if (prompt === 'speech' && row.dialogue_stem_url && row.speech_residual_url) {
      this.advance(row, 'separate-music')
      return
    }
    if (prompt === 'music' && row.music_stem_url && row.sfx_residual_url) {
      this.advance(row, 'ingest')
      return
    }
    const audioUrl = prompt === 'speech' ? row.extracted_audio_url : row.speech_residual_url
    if (!audioUrl) {
      throw new AppError(
        'INVALID_OUTPUT',
        `Disassembly is missing the ${prompt} separation input URL`
      )
    }
    const raw = await this.runToCompletion(SAM_ENDPOINT, {
      audio_url: audioUrl,
      prompt,
      acceleration: 'quality',
      output_format: 'wav',
      // SAM has real run-to-run variance (live-verified: one run isolated a
      // single line of three). Candidates + reranking buy consistency.
      reranking_candidates: 3
    })
    const parsed = samOutputSchema.safeParse(raw)
    if (!parsed.success) {
      throw new AppError('INVALID_OUTPUT', 'SAM Audio returned no target or residual URL')
    }
    const target = parsed.data.target?.url ?? parsed.data.audio?.url
    if (!target) throw new AppError('INVALID_OUTPUT', 'SAM Audio returned no target URL')
    const residual = parsed.data.residual?.url
    if (!residual) throw new AppError('INVALID_OUTPUT', 'SAM Audio returned no residual URL')
    if (prompt === 'speech') {
      this.advance(row, 'separate-music', {
        dialogue_stem_url: target,
        speech_residual_url: residual
      })
    } else {
      this.advance(row, 'ingest', { music_stem_url: target, sfx_residual_url: residual })
    }
  }

  private async ingest(row: DisassemblyRow): Promise<void> {
    const { db, projectPath } = this.options.session.getOpenProjectContext(row.project_id)
    const source = db
      .prepare(
        `SELECT a.display_name FROM asset_revisions r
         JOIN assets a ON a.id = r.asset_id WHERE r.id = ? AND a.project_id = ?`
      )
      .get<{ display_name: string }>(row.source_revision_id, row.project_id)
    if (!source)
      throw new AppError('NOT_FOUND', `Media revision ${row.source_revision_id} was not found`)
    const stems: Array<{ kind: StemKind; url: string | null; assetId: string | null }> = [
      { kind: 'dialogue', url: row.dialogue_stem_url, assetId: row.dialogue_asset_id },
      { kind: 'music', url: row.music_stem_url, assetId: row.music_asset_id },
      { kind: 'sfx', url: row.sfx_residual_url, assetId: row.sfx_asset_id }
    ]
    for (const stem of stems) {
      if (stem.assetId) continue
      if (!stem.url)
        throw new AppError('INVALID_OUTPUT', `Disassembly is missing the ${stem.kind} stem URL`)
      const tempPath = join(projectPath, 'temp', `${randomUUID()}.wav`)
      try {
        await this.options.adapter.download(stem.url, tempPath)
        const ingested = await this.options.media.ingestGenerated(
          row.project_id,
          tempPath,
          `${source.display_name} — ${stem.kind} stem`,
          {
            jobId: `${row.id}:${stem.kind}`,
            disassemblyId: row.id,
            sourceRevisionId: row.source_revision_id,
            endpointId: SAM_ENDPOINT
          }
        )
        db.prepare(
          `UPDATE audio_disassemblies SET ${stem.kind}_asset_id = ?, updated_at = ? WHERE id = ?`
        ).run(ingested.asset.id, new Date().toISOString(), row.id)
      } finally {
        await rm(tempPath, { force: true })
      }
    }
    this.advance(row, 'transcribe')
  }

  private async transcribe(row: DisassemblyRow): Promise<void> {
    if (row.transcript_json) {
      this.advance(row, 'match')
      return
    }
    if (!row.dialogue_stem_url) {
      throw new AppError('INVALID_OUTPUT', 'Disassembly is missing the dialogue stem URL')
    }
    const raw = await this.runToCompletion(SCRIBE_ENDPOINT, {
      audio_url: row.dialogue_stem_url,
      diarize: true,
      tag_audio_events: false
    })
    const root = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const parsed = z.array(scribeWordSchema).safeParse(root['words'] ?? [])
    if (!parsed.success) throw new AppError('INVALID_OUTPUT', 'Scribe returned invalid words')
    this.advance(row, 'match', { transcript_json: JSON.stringify(raw) })
  }

  private async match(row: DisassemblyRow): Promise<void> {
    const { db } = this.options.session.getOpenProjectContext(row.project_id)
    if (!row.transcript_json)
      throw new AppError('INVALID_OUTPUT', 'Disassembly is missing transcript JSON')
    let transcript: unknown
    try {
      transcript = JSON.parse(row.transcript_json)
    } catch {
      throw new AppError('INVALID_OUTPUT', 'Disassembly transcript JSON is invalid')
    }
    const root =
      transcript && typeof transcript === 'object' ? (transcript as Record<string, unknown>) : {}
    const words = z.array(scribeWordSchema).safeParse(root['words'] ?? [])
    if (!words.success) throw new AppError('INVALID_OUTPUT', 'Scribe returned invalid words')
    let dialogue: string | null = null
    let prose = ''
    if (row.clip_slot_id) {
      const clip = db
        .prepare(
          `SELECT c.dialogue, c.video_prompt, s.prompt_document
           FROM clip_slots s
           LEFT JOIN storyboard_clips c ON c.applied_slot_id = s.id AND EXISTS (
             SELECT 1 FROM storyboard_scenes ss
             JOIN storyboard_acts sa ON sa.id = ss.act_id
             JOIN storyboard_drafts d ON d.id = sa.draft_id
             WHERE ss.id = c.scene_id AND d.status != 'archived'
           )
           WHERE s.id = ?`
        )
        .get<{ dialogue: string | null; video_prompt: string | null; prompt_document: string }>(
          row.clip_slot_id
        )
      if (clip) {
        dialogue = clip.dialogue
        prose = clip.video_prompt?.trim() || plainText(clip.prompt_document)
      }
    }
    const characters = db
      .prepare("SELECT id, name FROM entities WHERE project_id = ? AND type = 'character'")
      .all<{ id: string; name: string }>(row.project_id)
    const segments = buildSegments(words.data)
    const characterIds = matchSegmentsToScript(segments, spokenLines(dialogue, prose), characters)
    db.transaction(() => {
      db.prepare('DELETE FROM audio_dialogue_segments WHERE disassembly_id = ?').run(row.id)
      const insert = db.prepare(
        `INSERT INTO audio_dialogue_segments
           (id, disassembly_id, idx, start_seconds, end_seconds, speaker_key, text, character_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      for (const [index, segment] of segments.entries()) {
        insert.run(
          randomUUID(),
          row.id,
          index,
          segment.startSeconds,
          segment.endSeconds,
          segment.speakerKey,
          segment.text,
          characterIds[index] ?? null
        )
      }
      this.update(db, row.id, { step: 'done' })
    })
    this.emit(row, 'step', 'done')
  }

  private finish(row: DisassemblyRow): void {
    const { db } = this.options.session.getOpenProjectContext(row.project_id)
    this.update(db, row.id, { state: 'succeeded', step: 'done', error_message: null })
    this.emit(row, 'succeeded')
  }

  private advance(
    row: DisassemblyRow,
    step: AudioDisassemblyStep,
    fields: Record<string, unknown> = {}
  ): void {
    const { db } = this.options.session.getOpenProjectContext(row.project_id)
    this.update(db, row.id, { ...fields, step })
    this.emit(row, 'step', step)
  }

  private update(db: Database, id: string, fields: Record<string, unknown>): void {
    const entries = Object.entries({ ...fields, updated_at: new Date().toISOString() })
    db.prepare(
      `UPDATE audio_disassemblies SET ${entries.map(([key]) => `${key} = ?`).join(', ')} WHERE id = ?`
    ).run(...entries.map(([, value]) => value), id)
  }

  private emit(
    row: DisassemblyRow,
    phase: AudioDisassemblyEvent['phase'],
    step?: AudioDisassemblyStep,
    message?: string
  ): void {
    this.options.emit({
      projectId: row.project_id,
      disassemblyId: row.id,
      revisionId: row.source_revision_id,
      phase,
      ...(step ? { step } : {}),
      ...(message ? { message } : {})
    })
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

  private rewindExpiredUrl(row: DisassemblyRow): void {
    const { db } = this.options.session.getOpenProjectContext(row.project_id)
    if (row.step === 'separate-speech') {
      this.update(db, row.id, resetFrom('extract'))
    } else if (row.step === 'separate-music') {
      this.update(db, row.id, resetFrom('separate-speech'))
    } else {
      this.update(db, row.id, resetFrom('separate-speech'))
    }
  }
}

function resetFrom(step: 'extract' | 'separate-speech'): Record<string, unknown> {
  return {
    step,
    ...(step === 'extract' ? { extracted_audio_url: null } : {}),
    dialogue_stem_url: null,
    speech_residual_url: null,
    music_stem_url: null,
    sfx_residual_url: null,
    dialogue_asset_id: null,
    music_asset_id: null,
    sfx_asset_id: null,
    transcript_json: null,
    error_message: null
  }
}

function isExpiredUrlError(error: unknown): boolean {
  if (error instanceof AppError && error.code === 'IO_ERROR') return true
  return /\b(http|status|expired|download|fetch)\b/i.test(errorMessage(error))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function toDisassembly(row: DisassemblyRow): AudioDisassembly {
  return {
    id: row.id,
    projectId: row.project_id,
    clipSlotId: row.clip_slot_id,
    sourceRevisionId: row.source_revision_id,
    state: row.state,
    step: row.step,
    dialogueAssetId: row.dialogue_asset_id,
    musicAssetId: row.music_asset_id,
    sfxAssetId: row.sfx_asset_id,
    errorMessage: row.error_message,
    placedAt: row.placed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function toSegment(row: SegmentRow): AudioDialogueSegment {
  return {
    id: row.id,
    disassemblyId: row.disassembly_id,
    idx: row.idx,
    startSeconds: row.start_seconds,
    endSeconds: row.end_seconds,
    speakerKey: row.speaker_key,
    text: row.text,
    characterId: row.character_id
  }
}
