import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createProviderInput } from '@shared/generation/provider-input'
import type { SubmitGenerationRequest } from '@shared/domain/jobs'
import {
  MAX_VOICE_SAMPLE_TEXT_CHARS,
  defaultVoiceSampleText,
  type VoiceProfile,
  type VoiceRevision,
  type VoiceWithRevisions
} from '@shared/domain/voices'
import { AppError, type IpcErrorCode } from '@shared/ipc/envelope'
import type { Capability } from '@shared/catalog/seed-list'
import { voicePresetsFor } from '@shared/catalog/voice-presets'
import type { Database } from '../db/driver'
import type { CompletionEvent } from '../generation/queue'
import { probeMedia } from '../media/probe'
import { MediaRepository } from '../repositories/media'
import type { CatalogService } from './catalog'
import type { Logger } from './logger'
import type { MediaService } from './media'
import type { ProjectSessionService } from './project-session'

interface VoiceRow {
  id: string
  project_id: string
  name: string
  description: string
  active_revision_id: string | null
  created_at: string
  updated_at: string
}

interface VoiceRevisionRow {
  id: string
  voice_id: string
  version: number
  source: VoiceRevision['source']
  source_audio_revision_ids: string
  model_family_id: string | null
  provider_voice_id: string | null
  design_prompt: string | null
  preview_asset_id: string | null
  created_at: string
}

export interface VoiceGenerationResult {
  projectId: string
  voiceId: string
  jobId: string
  capability: string
  familyId: string
  sourceAudioRevisionIds: string[]
  previewAssetId: string
  providerOutputMetadata: Record<string, unknown>
  normalizedSettings: Record<string, unknown>
}

export interface VoiceServiceOptions {
  session: ProjectSessionService
  media: MediaService
  catalog: CatalogService
  logger: Logger
  uuid?: () => string
  now?: () => Date
  probe?: typeof probeMedia
}

const MIN_VOICE_SAMPLE_DURATION_SECONDS = 0.05

function parseStringArray(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
}

function providerVoiceId(value: unknown, seen = new Set<unknown>()): string | null {
  if (!value || typeof value !== 'object' || seen.has(value)) return null
  seen.add(value)
  const record = value as Record<string, unknown>
  for (const key of ['voice_id', 'custom_voice_id']) {
    if (typeof record[key] === 'string' && record[key].trim()) return record[key].trim()
  }
  for (const nested of Object.values(record)) {
    const found = providerVoiceId(nested, seen)
    if (found) return found
  }
  return null
}

export class VoiceService {
  private readonly uuid: () => string
  private readonly now: () => Date
  private readonly probe: typeof probeMedia

  constructor(private readonly options: VoiceServiceOptions) {
    this.uuid = options.uuid ?? randomUUID
    this.now = options.now ?? (() => new Date())
    this.probe = options.probe ?? probeMedia
  }

  list(projectId: string): VoiceWithRevisions[] {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const rows = db
      .prepare('SELECT * FROM voice_profiles WHERE project_id = ? ORDER BY created_at, id')
      .all<VoiceRow>(projectId)
    const assignments = db
      .prepare(
        `SELECT va.voice_id, va.character_id FROM voice_assignments va
         JOIN voice_profiles vp ON vp.id = va.voice_id
         WHERE vp.project_id = ? ORDER BY va.created_at, va.character_id`
      )
      .all<{ voice_id: string; character_id: string }>(projectId)
    const revisions = db
      .prepare(
        `SELECT vr.* FROM voice_revisions vr JOIN voice_profiles vp ON vp.id = vr.voice_id
         WHERE vp.project_id = ? ORDER BY vr.version DESC, vr.id`
      )
      .all<VoiceRevisionRow>(projectId)
    const assignedByVoice = new Map<string, string[]>()
    for (const row of assignments) {
      const ids = assignedByVoice.get(row.voice_id) ?? []
      ids.push(row.character_id)
      assignedByVoice.set(row.voice_id, ids)
    }
    const revisionsByVoice = new Map<string, VoiceRevision[]>()
    for (const row of revisions) {
      const items = revisionsByVoice.get(row.voice_id) ?? []
      items.push(this.toRevision(row))
      revisionsByVoice.set(row.voice_id, items)
    }
    return rows.map((row) => ({
      voice: this.toVoice(row, assignedByVoice.get(row.id) ?? []),
      revisions: revisionsByVoice.get(row.id) ?? []
    }))
  }

  create(projectId: string, name: string, description = ''): VoiceWithRevisions {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const voiceId = this.uuid()
    const timestamp = this.now().toISOString()
    db.transaction(() => {
      db.prepare(
        `INSERT INTO voice_profiles
           (id, project_id, name, description, active_revision_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?)`
      ).run(
        voiceId,
        projectId,
        this.required(name, 'Voice name'),
        description.trim(),
        timestamp,
        timestamp
      )
      this.touchProject(db, projectId, timestamp)
    })
    this.options.logger.debug('Voice profile created', { projectId, voiceId })
    return this.requireVoiceWithRevisions(db, projectId, voiceId)
  }

  rename(projectId: string, voiceId: string, name: string): void {
    this.updateVoice(projectId, voiceId, 'name = ?', this.required(name, 'Voice name'))
  }

  setDescription(projectId: string, voiceId: string, description: string): void {
    this.updateVoice(projectId, voiceId, 'description = ?', description.trim())
  }

  delete(projectId: string, voiceId: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    this.requireVoice(db, projectId, voiceId)
    const blockers: Array<{ kind: string; id: string; label: string }> = []
    for (const row of db
      .prepare(
        `SELECT DISTINCT cs.id, cs.name FROM clip_slots cs
         JOIN voice_revisions vr ON vr.preview_asset_id = cs.replacement_audio_asset_id
         WHERE vr.voice_id = ? ORDER BY cs.id`
      )
      .all<{ id: string; name: string }>(voiceId)) {
      blockers.push({ kind: 'clip_slot', id: row.id, label: `Clip slot "${row.name}"` })
    }
    // Dialogue services arrive in WP4.3, but its schema is already queryable and
    // must participate in this guard before those writers are introduced.
    for (const row of db
      .prepare(
        `SELECT dl.id, ds.name FROM dialogue_lines dl
         JOIN dialogue_scripts ds ON ds.id = dl.script_id
         JOIN voice_revisions vr ON vr.id = dl.voice_revision_id
         WHERE vr.voice_id = ? ORDER BY dl.id`
      )
      .all<{ id: string; name: string }>(voiceId)) {
      blockers.push({ kind: 'dialogue_line', id: row.id, label: `Dialogue script "${row.name}"` })
    }
    if (blockers.length) throw new AppError('CONFLICT', 'Voice is still referenced', { blockers })

    const timestamp = this.now().toISOString()
    db.transaction(() => {
      // Break the profile/revision FK cycle. Preview assets intentionally survive.
      db.prepare('UPDATE voice_profiles SET active_revision_id = NULL WHERE id = ?').run(voiceId)
      db.prepare('DELETE FROM voice_profiles WHERE id = ? AND project_id = ?').run(
        voiceId,
        projectId
      )
      this.touchProject(db, projectId, timestamp)
    })
  }

  assignCharacter(projectId: string, voiceId: string, characterId: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    this.requireVoice(db, projectId, voiceId)
    this.requireCharacter(db, projectId, characterId)
    const timestamp = this.now().toISOString()
    db.transaction(() => {
      db.prepare(
        'INSERT OR IGNORE INTO voice_assignments (voice_id, character_id, created_at) VALUES (?, ?, ?)'
      ).run(voiceId, characterId, timestamp)
      this.touchVoiceAndProject(db, projectId, voiceId, timestamp)
    })
  }

  unassignCharacter(projectId: string, voiceId: string, characterId: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    this.requireVoice(db, projectId, voiceId)
    this.requireCharacter(db, projectId, characterId)
    const timestamp = this.now().toISOString()
    db.transaction(() => {
      db.prepare('DELETE FROM voice_assignments WHERE voice_id = ? AND character_id = ?').run(
        voiceId,
        characterId
      )
      this.touchVoiceAndProject(db, projectId, voiceId, timestamp)
    })
  }

  async addImportedRevision(
    projectId: string,
    voiceId: string,
    sourcePath: string
  ): Promise<VoiceRevision> {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    this.requireVoice(db, projectId, voiceId)
    const result = (await this.options.media.importFiles(projectId, [sourcePath]))[0]
    if (!result?.ok || !result.asset) {
      const error = result?.error
      throw new AppError(
        error?.code ?? 'IO_ERROR',
        error?.message ?? 'Voice audio import failed',
        error?.details
      )
    }
    if (result.asset.kind !== 'audio') {
      throw new AppError('INVALID_INPUT', 'Voice source must be audio media')
    }
    return this.addLocalRevision(
      db,
      projectId,
      voiceId,
      'imported',
      result.asset.activeRevisionId,
      result.asset.id
    )
  }

  /**
   * Copy project audio into a voice-owned asset lineage. A voice revision must
   * never point at a stem's lineage: the source file goes back through normal
   * import so later media edits cannot mutate the voice sample underneath it.
   */
  async addRevisionFromProjectMedia(
    projectId: string,
    voiceId: string,
    input: { revisionId: string; spanStart?: number; spanEnd?: number }
  ): Promise<VoiceRevision> {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    this.requireVoice(db, projectId, voiceId)
    const repository = new MediaRepository(db)
    const source = repository.getRevision(input.revisionId)
    const asset = source ? repository.getAsset(source.assetId) : undefined
    if (!source || !asset || asset.projectId !== projectId) {
      throw new AppError('NOT_FOUND', `Media revision ${input.revisionId} was not found`)
    }
    if (asset.kind !== 'audio') {
      throw new AppError('INVALID_INPUT', 'Voice source must be audio media', {
        kind: asset.kind
      })
    }

    const hasStart = input.spanStart !== undefined
    const hasEnd = input.spanEnd !== undefined
    if (hasStart !== hasEnd) {
      throw new AppError('INVALID_INPUT', 'Audio span requires both spanStart and spanEnd')
    }
    if (
      hasStart &&
      (!Number.isFinite(input.spanStart) ||
        !Number.isFinite(input.spanEnd) ||
        input.spanStart! < 0 ||
        input.spanStart! >= input.spanEnd!)
    ) {
      throw new AppError('INVALID_INPUT', 'Audio span must satisfy 0 <= spanStart < spanEnd')
    }

    let tempPath: string | undefined
    try {
      const sourcePath = hasStart
        ? (tempPath = await this.options.media.extractAudioSpanToTempWav(
            projectId,
            input.revisionId,
            input.spanStart!,
            input.spanEnd!
          ))
        : this.options.media.getRevisionFile(projectId, input.revisionId).absolutePath
      const duration = await this.probeVoiceSampleDuration(sourcePath)
      if (duration < MIN_VOICE_SAMPLE_DURATION_SECONDS) {
        throw new AppError(
          'INVALID_INPUT',
          `Voice sample duration is ${duration} seconds; it must be at least ${MIN_VOICE_SAMPLE_DURATION_SECONDS} seconds`,
          { durationSeconds: duration }
        )
      }

      const result = (await this.options.media.importFiles(projectId, [sourcePath]))[0]
      if (!result?.ok || !result.asset) {
        const error = result?.error
        throw new AppError(
          error?.code ?? 'IO_ERROR',
          error?.message ?? 'Voice audio import failed',
          error?.details
        )
      }
      if (result.asset.kind !== 'audio') {
        throw new AppError('INVALID_INPUT', 'Voice source must be audio media')
      }
      // Ingest normally probes duration. Persist the pre-import measurement if
      // a platform probe omitted it, preserving one authoritative media field.
      db.prepare(
        'UPDATE asset_revisions SET duration_seconds = ? WHERE id = ? AND duration_seconds IS NULL'
      ).run(duration, result.asset.activeRevisionId)
      return this.addLocalRevision(
        db,
        projectId,
        voiceId,
        'imported',
        result.asset.activeRevisionId,
        result.asset.id
      )
    } finally {
      if (tempPath) await rm(tempPath, { force: true })
    }
  }

  async addRecordedRevision(
    projectId: string,
    voiceId: string,
    data: Buffer,
    mimeType: string
  ): Promise<VoiceRevision> {
    const { db, projectPath } = this.options.session.getOpenProjectContext(projectId)
    this.requireVoice(db, projectId, voiceId)
    if (!data.length) throw new AppError('INVALID_INPUT', 'Recorded voice audio is empty')
    const extension = mimeType.toLowerCase().includes('webm') ? 'webm' : 'wav'
    const tempPath = join(projectPath, 'temp', `${this.uuid()}.${extension}`)
    await mkdir(join(projectPath, 'temp'), { recursive: true })
    await writeFile(tempPath, data)
    try {
      const result = (await this.options.media.importFiles(projectId, [tempPath]))[0]
      if (!result?.ok || !result.asset) {
        const error = result?.error
        throw new AppError(
          error?.code ?? 'IO_ERROR',
          error?.message ?? 'Recorded voice ingest failed',
          error?.details
        )
      }
      if (result.asset.kind !== 'audio') {
        throw new AppError('INVALID_INPUT', 'Recorded voice data must contain audio media')
      }
      return db.transaction(() => {
        db.prepare('UPDATE assets SET origin = ? WHERE id = ?').run('recorded', result.asset!.id)
        return this.addLocalRevision(
          db,
          projectId,
          voiceId,
          'recorded',
          result.asset!.activeRevisionId,
          result.asset!.id
        )
      })
    } finally {
      await rm(tempPath, { force: true })
    }
  }

  setActiveRevision(projectId: string, voiceId: string, revisionId: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    this.requireVoice(db, projectId, voiceId)
    const revision = db
      .prepare('SELECT 1 FROM voice_revisions WHERE id = ? AND voice_id = ?')
      .get(revisionId, voiceId)
    if (!revision) throw new AppError('NOT_FOUND', `Voice revision ${revisionId} was not found`)
    const timestamp = this.now().toISOString()
    db.transaction(() => {
      db.prepare(
        'UPDATE voice_profiles SET active_revision_id = ?, updated_at = ? WHERE id = ?'
      ).run(revisionId, timestamp, voiceId)
      this.touchProject(db, projectId, timestamp)
    })
  }

  getVoiceSampleRevision(
    projectId: string,
    characterId: string
  ): { voiceId: string; revisionId: string; audioRevisionId: string } | null {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    this.requireCharacter(db, projectId, characterId)
    const row = db
      .prepare(
        `SELECT vp.id AS voice_id, vr.id AS revision_id, vr.source_audio_revision_ids
         FROM voice_assignments va
         JOIN voice_profiles vp ON vp.id = va.voice_id
         JOIN voice_revisions vr ON vr.id = vp.active_revision_id
         WHERE va.character_id = ? AND vp.project_id = ?
         ORDER BY va.created_at, va.voice_id LIMIT 1`
      )
      .get<{ voice_id: string; revision_id: string; source_audio_revision_ids: string }>(
        characterId,
        projectId
      )
    if (!row) return null
    const audioRevisionId = parseStringArray(row.source_audio_revision_ids)[0]
    return audioRevisionId
      ? { voiceId: row.voice_id, revisionId: row.revision_id, audioRevisionId }
      : null
  }

  /**
   * Audible sample for ONE voice, regardless of character assignment — a
   * narrator voice is typically assigned to nobody. Prefers the active
   * revision's preview (the only audio a designed or cloned voice has) and
   * falls back to its source audio, matching listCharacterVoiceSamples.
   */
  getVoiceSampleForVoice(
    projectId: string,
    voiceId: string
  ): { revisionId: string; durationSeconds: number | null } | null {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    this.requireVoice(db, projectId, voiceId)
    const row = db
      .prepare(
        `SELECT vr.preview_asset_id, vr.source_audio_revision_ids
         FROM voice_profiles vp JOIN voice_revisions vr ON vr.id = vp.active_revision_id
         WHERE vp.id = ? AND vp.project_id = ?`
      )
      .get<{ preview_asset_id: string | null; source_audio_revision_ids: string }>(
        voiceId,
        projectId
      )
    if (!row) return null
    const fromPreview = row.preview_asset_id
      ? db
          .prepare(
            `SELECT r.id, r.duration_seconds FROM asset_revisions r
             JOIN assets a ON a.id = r.asset_id
             WHERE a.id = ? AND a.project_id = ? AND a.kind = 'audio'
             ORDER BY r.version DESC LIMIT 1`
          )
          .get<{ id: string; duration_seconds: number | null }>(row.preview_asset_id, projectId)
      : undefined
    const fallbackId = parseStringArray(row.source_audio_revision_ids)[0]
    const resolved =
      fromPreview ??
      (fallbackId
        ? db
            .prepare(
              `SELECT r.id, r.duration_seconds FROM asset_revisions r
               JOIN assets a ON a.id = r.asset_id
               WHERE r.id = ? AND a.project_id = ? AND a.kind = 'audio'`
            )
            .get<{ id: string; duration_seconds: number | null }>(fallbackId, projectId)
        : undefined)
    return resolved ? { revisionId: resolved.id, durationSeconds: resolved.duration_seconds } : null
  }

  /**
   * Every character with an audible voice sample, for attaching as reference
   * audio during video generation.
   *
   * Prefers the active revision's PREVIEW asset — for a designed or cloned
   * voice that is the only audio that exists (`source_audio_revision_ids` is
   * empty), which is why `getVoiceSampleRevision` (source-audio only, used by
   * dialogue TTS) is not reused here.
   */
  async listCharacterVoiceSamples(projectId: string): Promise<
    Array<{
      characterId: string
      voiceId: string
      voiceName: string
      revisionId: string
      durationSeconds: number | null
    }>
  > {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const rows = db
      .prepare(
        `SELECT va.character_id, vp.id AS voice_id, vp.name AS voice_name,
                vr.preview_asset_id, vr.source_audio_revision_ids
         FROM voice_assignments va
         JOIN voice_profiles vp ON vp.id = va.voice_id
         JOIN voice_revisions vr ON vr.id = vp.active_revision_id
         WHERE vp.project_id = ?
         ORDER BY va.character_id, va.created_at, va.voice_id`
      )
      .all<{
        character_id: string
        voice_id: string
        voice_name: string
        preview_asset_id: string | null
        source_audio_revision_ids: string
      }>(projectId)

    const activeRevision = db.prepare(
      `SELECT r.id, r.duration_seconds FROM assets a
       JOIN asset_revisions r ON r.id = a.active_revision_id
       WHERE a.id = ? AND a.project_id = ? AND a.kind = 'audio'`
    )
    const byId = db.prepare(
      `SELECT r.id, r.duration_seconds FROM asset_revisions r
       JOIN assets a ON a.id = r.asset_id
       WHERE r.id = ? AND a.project_id = ? AND a.kind = 'audio'`
    )

    const out: Array<{
      characterId: string
      voiceId: string
      voiceName: string
      revisionId: string
      durationSeconds: number | null
    }> = []
    const claimed = new Set<string>()
    for (const row of rows) {
      // One voice per character: the first assignment wins, matching
      // getVoiceSampleRevision's ORDER BY created_at tie-break.
      if (claimed.has(row.character_id)) continue
      const resolved =
        (row.preview_asset_id
          ? activeRevision.get<{ id: string; duration_seconds: number | null }>(
              row.preview_asset_id,
              projectId
            )
          : undefined) ??
        (() => {
          const fallback = parseStringArray(row.source_audio_revision_ids)[0]
          return fallback
            ? byId.get<{ id: string; duration_seconds: number | null }>(fallback, projectId)
            : undefined
        })()
      if (!resolved) continue
      let durationSeconds = resolved.duration_seconds
      if (durationSeconds === null) {
        try {
          const file = this.options.media.getRevisionFile(projectId, resolved.id)
          const probed = await this.probe(file.absolutePath)
          if (probed.durationSeconds === undefined) {
            throw new Error('Media probe returned no duration')
          }
          durationSeconds = probed.durationSeconds
          db.prepare(
            'UPDATE asset_revisions SET duration_seconds = ? WHERE id = ? AND duration_seconds IS NULL'
          ).run(durationSeconds, resolved.id)
        } catch (error) {
          this.options.logger.warn('Failed to probe voice sample duration', {
            projectId,
            revisionId: resolved.id,
            error: error instanceof Error ? error.message : String(error)
          })
        }
      }
      claimed.add(row.character_id)
      out.push({
        characterId: row.character_id,
        voiceId: row.voice_id,
        voiceName: row.voice_name,
        revisionId: resolved.id,
        durationSeconds
      })
    }
    return out
  }

  prepareCloneJob(
    projectId: string,
    voiceId: string,
    familyId: string,
    sourceAudioRevisionId: string,
    sampleText?: string
  ): SubmitGenerationRequest {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const voice = this.requireVoice(db, projectId, voiceId)
    const source = db
      .prepare(
        `SELECT r.id FROM asset_revisions r JOIN assets a ON a.id = r.asset_id
         WHERE r.id = ? AND a.project_id = ? AND a.kind = 'audio'`
      )
      .get<{ id: string }>(sourceAudioRevisionId, projectId)
    if (!source)
      throw new AppError('NOT_FOUND', `Audio revision ${sourceAudioRevisionId} was not found`)
    const endpoint = this.resolveCapability(familyId, 'voice-clone')
    const mapping = this.options.catalog.getEndpointMapping(endpoint.endpointId)
    const uploadControl = mapping.controls.find(
      ({ control }) => control === 'sourceAudio' || control === 'voiceSample'
    )
    if (!uploadControl)
      throw new AppError('CONFLICT', 'Voice clone endpoint has no audio input mapping')
    // Clone previews are optional at the provider (Minimax ships its own
    // "Hello, this is a preview…" default), but the preview IS the reference
    // clip this app attaches to video, so it says the same line a designed
    // voice does.
    const sampleControl =
      mapping.controls.find(({ control }) => control === 'text') ??
      mapping.controls.find(({ control }) => control === 'previewText')
    const text = sampleText?.trim() ?? defaultVoiceSampleText(voice.name)
    if (text.length > MAX_VOICE_SAMPLE_TEXT_CHARS) {
      throw new AppError(
        'INVALID_INPUT',
        `Voice sample text is limited to ${MAX_VOICE_SAMPLE_TEXT_CHARS} characters`
      )
    }
    const builder = createProviderInput(mapping.controls, endpoint.endpointId)
    if (sampleControl && text) builder.setControl(sampleControl.control, text)
    builder.pushUpload(uploadControl.control, sourceAudioRevisionId)
    return {
      projectId,
      ownerType: 'voice',
      ownerId: voiceId,
      mediaKind: 'audio',
      familyId,
      endpointId: endpoint.endpointId,
      capability: 'voice-clone',
      providerInput: builder.input,
      uploads: builder.uploads,
      provenance: {
        promptLayers: [],
        effectivePrompt: text,
        referenceRevisionIds: [sourceAudioRevisionId],
        normalizedSettings: { sampleText: text }
      },
      displayName: `${voice.name} — cloned voice preview`,
      attachToSlot: false
    }
  }

  prepareDesignJob(
    projectId: string,
    voiceId: string,
    familyId: string,
    designPrompt: string,
    sampleText?: string
  ): SubmitGenerationRequest {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const voice = this.requireVoice(db, projectId, voiceId)
    const prompt = this.required(designPrompt, 'Voice design prompt')
    const endpoint = this.resolveCapability(familyId, 'voice-design')
    const mapping = this.options.catalog.getEndpointMapping(endpoint.endpointId)
    const promptControl = mapping.controls.find(({ control }) => control === 'prompt')
    if (!promptControl)
      throw new AppError('CONFLICT', 'Voice design endpoint has no prompt mapping')
    // The spoken sample line: Minimax calls it preview_text (REQUIRED), Qwen
    // calls it text (also required). Designing without it is a 422 at fal, so
    // the endpoint asking for one and the caller not supplying one is an error,
    // never a silent omission (spec §12).
    const sampleControl =
      mapping.controls.find(({ control }) => control === 'previewText') ??
      mapping.controls.find(({ control }) => control === 'text')
    const text = sampleText?.trim() ?? defaultVoiceSampleText(voice.name)
    if (sampleControl?.required && !text) {
      throw new AppError(
        'INVALID_INPUT',
        `${endpoint.endpointId} requires sample text for the voice preview`
      )
    }
    if (text.length > MAX_VOICE_SAMPLE_TEXT_CHARS) {
      throw new AppError(
        'INVALID_INPUT',
        `Voice sample text is limited to ${MAX_VOICE_SAMPLE_TEXT_CHARS} characters`
      )
    }
    const builder = createProviderInput(mapping.controls, endpoint.endpointId)
    builder.setControl('prompt', prompt)
    if (sampleControl) builder.setControl(sampleControl.control, text)
    return {
      projectId,
      ownerType: 'voice',
      ownerId: voiceId,
      mediaKind: 'audio',
      familyId,
      endpointId: endpoint.endpointId,
      capability: 'voice-design',
      providerInput: builder.input,
      uploads: builder.uploads,
      provenance: {
        promptLayers: [],
        effectivePrompt: prompt,
        referenceRevisionIds: [],
        normalizedSettings: { designPrompt: prompt, sampleText: text }
      },
      displayName: `${voice.name} — designed voice preview`,
      attachToSlot: false
    }
  }

  preparePresetJob(
    projectId: string,
    voiceId: string,
    familyId: string,
    presetVoice: string,
    sampleText?: string
  ): SubmitGenerationRequest {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const voice = this.requireVoice(db, projectId, voiceId)
    const endpoint = this.resolveCapability(familyId, 'text-to-speech')
    const mapping = this.options.catalog.getEndpointMapping(endpoint.endpointId)
    const preset = mapping.controls.find(({ control }) => control === 'voicePreset')
    const textControl =
      mapping.controls.find(({ control }) => control === 'text') ??
      mapping.controls.find(({ control }) => control === 'prompt')
    const allowed = preset?.enumValues?.length
      ? preset.enumValues
      : voicePresetsFor(endpoint.endpointId)
    if (!preset || !textControl || !allowed.includes(presetVoice))
      throw new AppError('INVALID_INPUT', 'Choose an available stock voice for this speech model')
    const text = sampleText?.trim() || defaultVoiceSampleText(voice.name)
    if (text.length > MAX_VOICE_SAMPLE_TEXT_CHARS)
      throw new AppError(
        'INVALID_INPUT',
        `Voice sample text is limited to ${MAX_VOICE_SAMPLE_TEXT_CHARS} characters`
      )
    const builder = createProviderInput(mapping.controls, endpoint.endpointId)
    builder.setControl(textControl.control, text)
    builder.setControl('voicePreset', presetVoice)
    return {
      projectId,
      ownerType: 'voice',
      ownerId: voiceId,
      mediaKind: 'audio',
      familyId,
      endpointId: endpoint.endpointId,
      capability: 'text-to-speech',
      providerInput: builder.input,
      uploads: builder.uploads,
      provenance: {
        promptLayers: [],
        effectivePrompt: text,
        referenceRevisionIds: [],
        normalizedSettings: { presetVoice, sampleText: text }
      },
      displayName: `${voice.name} — ${presetVoice} stock voice sample`,
      attachToSlot: false
    }
  }

  onVoiceResult(result: VoiceGenerationResult): void {
    const { db } = this.options.session.getOpenProjectContext(result.projectId)
    this.requireVoice(db, result.projectId, result.voiceId)
    if (
      result.capability !== 'voice-clone' &&
      result.capability !== 'voice-design' &&
      !(
        result.capability === 'text-to-speech' &&
        typeof result.normalizedSettings['presetVoice'] === 'string'
      )
    ) {
      throw new AppError(
        'INVALID_INPUT',
        `Unsupported voice result capability ${result.capability}`
      )
    }
    const existing = db
      .prepare(
        `SELECT vr.* FROM voice_revisions vr
         WHERE vr.voice_id = ? AND json_extract(vr.provenance, '$.jobId') = ?`
      )
      .get<VoiceRevisionRow>(result.voiceId, result.jobId)
    if (existing) {
      this.setActiveRevision(result.projectId, result.voiceId, existing.id)
      return
    }
    const extractedProviderVoiceId =
      result.capability === 'text-to-speech'
        ? String(result.normalizedSettings['presetVoice'])
        : providerVoiceId(result.providerOutputMetadata)
    if (!extractedProviderVoiceId) {
      this.options.logger.info('Voice generation result did not include a provider voice id', {
        jobId: result.jobId,
        capability: result.capability
      })
    }
    const designPrompt =
      typeof result.normalizedSettings['designPrompt'] === 'string'
        ? result.normalizedSettings['designPrompt']
        : null
    this.insertRevision(db, result.projectId, result.voiceId, {
      source:
        result.capability === 'text-to-speech'
          ? 'preset'
          : result.capability === 'voice-clone'
            ? 'cloned'
            : 'designed',
      sourceAudioRevisionIds:
        result.capability === 'voice-clone' ? result.sourceAudioRevisionIds : [],
      modelFamilyId: result.familyId,
      providerVoiceId: extractedProviderVoiceId,
      designPrompt,
      previewAssetId: result.previewAssetId,
      provenance: { jobId: result.jobId }
    })
  }

  onGenerationCompletion(event: CompletionEvent): void {
    if (event.state !== 'ingesting-result' || !event.ownerId || !event.resultAssetId) return
    const normalizedSettings = event.provenance['normalizedSettings']
    const referenceRevisionIds = event.provenance['referenceRevisionIds']
    this.onVoiceResult({
      projectId: event.projectId,
      voiceId: event.ownerId,
      jobId: event.jobId,
      capability: event.capability,
      familyId: event.familyId,
      sourceAudioRevisionIds: Array.isArray(referenceRevisionIds)
        ? referenceRevisionIds.filter(
            (revisionId): revisionId is string => typeof revisionId === 'string'
          )
        : [],
      previewAssetId: event.resultAssetId,
      providerOutputMetadata: event.providerOutputMetadata,
      normalizedSettings:
        normalizedSettings &&
        typeof normalizedSettings === 'object' &&
        !Array.isArray(normalizedSettings)
          ? (normalizedSettings as Record<string, unknown>)
          : {}
    })
  }

  private addLocalRevision(
    db: Database,
    projectId: string,
    voiceId: string,
    source: 'imported' | 'recorded',
    sourceAudioRevisionId: string,
    previewAssetId: string
  ): VoiceRevision {
    return this.insertRevision(db, projectId, voiceId, {
      source,
      sourceAudioRevisionIds: [sourceAudioRevisionId],
      modelFamilyId: null,
      providerVoiceId: null,
      designPrompt: null,
      previewAssetId,
      provenance: null
    })
  }

  private async probeVoiceSampleDuration(sourcePath: string): Promise<number> {
    try {
      const duration = (await this.probe(sourcePath)).durationSeconds
      if (duration === undefined || !Number.isFinite(duration) || duration < 0) {
        throw new AppError('INVALID_INPUT', 'Voice sample has no valid audio duration', {
          durationSeconds: duration ?? null
        })
      }
      return duration
    } catch (error) {
      if (error instanceof AppError) throw error
      throw new AppError(
        'INVALID_INPUT',
        `Voice sample duration could not be read: ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  private insertRevision(
    db: Database,
    projectId: string,
    voiceId: string,
    input: {
      source: VoiceRevision['source']
      sourceAudioRevisionIds: string[]
      modelFamilyId: string | null
      providerVoiceId: string | null
      designPrompt: string | null
      previewAssetId: string | null
      provenance: Record<string, unknown> | null
    }
  ): VoiceRevision {
    this.requireVoice(db, projectId, voiceId)
    const id = this.uuid()
    const timestamp = this.now().toISOString()
    db.transaction(() => {
      const version =
        (db
          .prepare('SELECT MAX(version) AS version FROM voice_revisions WHERE voice_id = ?')
          .get<{ version: number | null }>(voiceId)?.version ?? 0) + 1
      db.prepare(
        `INSERT INTO voice_revisions
           (id, voice_id, version, source, source_audio_revision_ids, model_family_id,
            provider_voice_id, design_prompt, provenance, preview_asset_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        voiceId,
        version,
        input.source,
        JSON.stringify(input.sourceAudioRevisionIds),
        input.modelFamilyId,
        input.providerVoiceId,
        input.designPrompt,
        input.provenance ? JSON.stringify(input.provenance) : null,
        input.previewAssetId,
        timestamp
      )
      db.prepare(
        'UPDATE voice_profiles SET active_revision_id = ?, updated_at = ? WHERE id = ?'
      ).run(id, timestamp, voiceId)
      this.touchProject(db, projectId, timestamp)
    })
    return this.requireRevision(db, voiceId, id)
  }

  private resolveCapability(
    familyId: string,
    capability: Extract<Capability, 'voice-clone' | 'voice-design' | 'text-to-speech'>
  ): { endpointId: string } {
    const family = this.options.catalog.listFamilies().find(({ id }) => id === familyId)
    if (!family) throw new AppError('NOT_FOUND', `Model family ${familyId} was not found`)
    if (!family.enabled) throw new AppError('INVALID_INPUT', 'Voice model family is disabled')
    const endpoint = family.endpoints.find((item) => item.capability === capability)
    if (!endpoint || endpoint.status !== 'active') {
      throw new AppError('NOT_FOUND', `Model family has no active ${capability} endpoint`)
    }
    return { endpointId: endpoint.endpointId }
  }

  private updateVoice(projectId: string, voiceId: string, clause: string, value: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const timestamp = this.now().toISOString()
    db.transaction(() => {
      this.updateRequired(
        db
          .prepare(
            `UPDATE voice_profiles SET ${clause}, updated_at = ? WHERE id = ? AND project_id = ?`
          )
          .run(value, timestamp, voiceId, projectId).changes,
        'Voice',
        voiceId
      )
      this.touchProject(db, projectId, timestamp)
    })
  }

  private requireVoice(db: Database, projectId: string, voiceId: string): VoiceRow {
    const row = db
      .prepare('SELECT * FROM voice_profiles WHERE id = ? AND project_id = ?')
      .get<VoiceRow>(voiceId, projectId)
    if (!row) throw new AppError('NOT_FOUND', `Voice ${voiceId} was not found`)
    return row
  }

  private requireCharacter(db: Database, projectId: string, characterId: string): void {
    const found = db
      .prepare("SELECT 1 FROM entities WHERE id = ? AND project_id = ? AND type = 'character'")
      .get(characterId, projectId)
    if (!found) throw new AppError('NOT_FOUND', `Character ${characterId} was not found`)
  }

  private requireRevision(db: Database, voiceId: string, revisionId: string): VoiceRevision {
    const row = db
      .prepare('SELECT * FROM voice_revisions WHERE id = ? AND voice_id = ?')
      .get<VoiceRevisionRow>(revisionId, voiceId)
    if (!row) throw new AppError('NOT_FOUND', `Voice revision ${revisionId} was not found`)
    return this.toRevision(row)
  }

  private requireVoiceWithRevisions(
    db: Database,
    projectId: string,
    voiceId: string
  ): VoiceWithRevisions {
    const voice = this.requireVoice(db, projectId, voiceId)
    const assignedCharacterIds = db
      .prepare(
        'SELECT character_id FROM voice_assignments WHERE voice_id = ? ORDER BY created_at, character_id'
      )
      .all<{ character_id: string }>(voiceId)
      .map(({ character_id }) => character_id)
    const revisions = db
      .prepare('SELECT * FROM voice_revisions WHERE voice_id = ? ORDER BY version DESC, id')
      .all<VoiceRevisionRow>(voiceId)
      .map((row) => this.toRevision(row))
    return { voice: this.toVoice(voice, assignedCharacterIds), revisions }
  }

  private toVoice(row: VoiceRow, assignedCharacterIds: string[]): VoiceProfile {
    return {
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      description: row.description,
      assignedCharacterIds,
      activeRevisionId: row.active_revision_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  private toRevision(row: VoiceRevisionRow): VoiceRevision {
    return {
      id: row.id,
      voiceId: row.voice_id,
      version: row.version,
      source: row.source,
      sourceAudioRevisionIds: parseStringArray(row.source_audio_revision_ids),
      modelFamilyId: row.model_family_id,
      providerVoiceId: row.provider_voice_id,
      designPrompt: row.design_prompt,
      previewAssetId: row.preview_asset_id,
      createdAt: row.created_at
    }
  }

  private touchVoiceAndProject(
    db: Database,
    projectId: string,
    voiceId: string,
    timestamp: string
  ): void {
    db.prepare('UPDATE voice_profiles SET updated_at = ? WHERE id = ?').run(timestamp, voiceId)
    this.touchProject(db, projectId, timestamp)
  }

  private touchProject(db: Database, projectId: string, timestamp: string): void {
    db.prepare('UPDATE project_meta SET updated_at = ? WHERE id = ?').run(timestamp, projectId)
  }

  private required(value: string, label: string): string {
    const trimmed = value.trim()
    if (!trimmed) throw new AppError('INVALID_INPUT', `${label} cannot be empty`)
    return trimmed
  }

  private updateRequired(
    changes: number,
    kind: string,
    id: string,
    code: IpcErrorCode = 'NOT_FOUND'
  ): void {
    if (!changes) throw new AppError(code, `${kind} ${id} was not found`)
  }
}
