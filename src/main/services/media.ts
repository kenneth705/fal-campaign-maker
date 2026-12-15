import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Asset, AssetRevision, AssetUsage, AssetWithRevisions } from '@shared/domain/media'
import { AppError, normalizeError, type IpcErrorShape } from '@shared/ipc/envelope'
import type { PathAuthorizer } from '../ipc/path-authorization'
import { ingestFile, type IngestDependencies } from '../media/ingest'
import { runFfmpeg } from '../media/ffmpeg'
import { MediaRepository, type AssetRevisionRow } from '../repositories/media'
import type { Logger } from './logger'
import type { ProjectSessionService } from './project-session'

export interface MediaServiceOptions {
  session: ProjectSessionService
  pathAuthorizer: PathAuthorizer
  logger: Logger
  ingestDependencies?: IngestDependencies
  runFfmpeg?: typeof runFfmpeg
  uuid?: () => string
}

export interface ImportResult {
  ok: boolean
  asset?: Asset
  error?: IpcErrorShape
}

interface UsageRow {
  id: string
  label: string
}

const FILMSTRIP_TILE_WIDTH = 86
const FILMSTRIP_TILE_HEIGHT = 48

export interface FilmstripMeta {
  tileCount: number
  tileDurationSeconds: number
  tileWidth: number
  tileHeight: number
}

export class MediaService {
  private readonly runFfmpeg: typeof runFfmpeg
  private readonly uuid: () => string

  constructor(private readonly options: MediaServiceOptions) {
    this.runFfmpeg = options.runFfmpeg ?? runFfmpeg
    this.uuid = options.uuid ?? randomUUID
  }

  async importFiles(projectId: string, paths: string[]): Promise<ImportResult[]> {
    const context = this.options.session.getOpenProjectContext(projectId)
    const results: ImportResult[] = []
    for (const sourcePath of paths) {
      try {
        if (!isAbsolute(sourcePath)) {
          throw new AppError('INVALID_INPUT', 'Media import path must be absolute', { sourcePath })
        }
        const authorizedPath = this.options.pathAuthorizer.assertAuthorized(sourcePath)
        if (!existsSync(authorizedPath)) {
          throw new AppError('INVALID_INPUT', 'Media import file does not exist', { sourcePath })
        }
        const sourceStat = await stat(authorizedPath)
        if (!sourceStat.isFile()) {
          throw new AppError('INVALID_INPUT', 'Media import path must point to a file', {
            sourcePath
          })
        }
        const { asset } = await ingestFile(this.options.ingestDependencies ?? {}, {
          projectId,
          projectDb: context.db,
          projectPath: context.projectPath,
          sourcePath: authorizedPath,
          origin: 'imported'
        })
        results.push({ ok: true, asset })
      } catch (error) {
        results.push({ ok: false, error: normalizeError(error) })
      }
    }
    return results
  }

  async ingestGenerated(
    projectId: string,
    sourcePath: string,
    displayName: string,
    provenance: Record<string, unknown>
  ): Promise<{ asset: Asset; revision: AssetRevision }> {
    const context = this.options.session.getOpenProjectContext(projectId)
    const jobId = typeof provenance['jobId'] === 'string' ? provenance['jobId'] : undefined
    if (jobId) {
      const existing = this.findGeneratedRevisionByJobId(projectId, jobId)
      if (existing) {
        return {
          asset: new MediaRepository(context.db).getAsset(existing.assetId) as Asset,
          revision: existing
        }
      }
    }
    return ingestFile(this.options.ingestDependencies ?? {}, {
      projectId,
      projectDb: context.db,
      projectPath: context.projectPath,
      sourcePath,
      origin: 'generated',
      displayName,
      provenance
    })
  }

  /** Shared with preparation callers so reuse is checked before paid generation. */
  findGeneratedRevisionByJobId(projectId: string, jobId: string): AssetRevision | null {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = db
      .prepare(
        `SELECT r.id FROM asset_revisions r
      JOIN assets a ON a.id = r.asset_id
      WHERE a.project_id = ? AND json_extract(r.provenance, '$.jobId') = ? LIMIT 1`
      )
      .get<{ id: string }>(projectId, jobId)
    return row ? (new MediaRepository(db).getRevision(row.id) ?? null) : null
  }

  getRevision(projectId: string, revisionId: string): AssetRevision {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const repository = new MediaRepository(db)
    const revision = repository.getRevision(revisionId)
    if (!revision || repository.getAsset(revision.assetId)?.projectId !== projectId)
      throw new AppError('NOT_FOUND', `Media revision ${revisionId} was not found`)
    return revision
  }

  listAssets(projectId: string): AssetWithRevisions[] {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    return new MediaRepository(db).list(projectId)
  }

  resolvePlaybackUrl(projectId: string, revisionId: string): string {
    this.options.session.getOpenProjectContext(projectId)
    return `falmm-media://media/${projectId}/${revisionId}`
  }

  /** Whether a media revision has an audio stream (probed at ingest; false when unknown). */
  revisionHasAudio(projectId: string, revisionId: string): boolean {
    try {
      const { db } = this.options.session.getOpenProjectContext(projectId)
      const row = db
        .prepare(
          `SELECT r.has_audio AS hasAudio FROM asset_revisions r
           JOIN assets a ON a.id = r.asset_id
           WHERE r.id = ? AND a.project_id = ?`
        )
        .get<{ hasAudio: number | null }>(revisionId, projectId)
      return row?.hasAudio === 1
    } catch {
      return false
    }
  }

  getRevisionFile(
    projectId: string,
    revisionId: string
  ): { absolutePath: string; mimeType: string; byteSize: number } {
    const { db, projectPath } = this.options.session.getOpenProjectContext(projectId)
    const row = db
      .prepare(
        `SELECT r.* FROM asset_revisions r
         JOIN assets a ON a.id = r.asset_id
         WHERE r.id = ? AND a.project_id = ?`
      )
      .get<AssetRevisionRow>(revisionId, projectId)
    if (!row) throw new AppError('NOT_FOUND', `Media revision ${revisionId} was not found`)
    const absolutePath = resolve(projectPath, row.relative_path)
    const relativeToProject = relative(projectPath, absolutePath)
    if (
      relativeToProject === '..' ||
      relativeToProject.startsWith(`..${sep}`) ||
      isAbsolute(relativeToProject)
    ) {
      throw new AppError('UNAUTHORIZED_PATH', 'Media path escapes the project directory')
    }
    this.options.pathAuthorizer.assertAuthorized(absolutePath)
    if (!existsSync(absolutePath)) {
      throw new AppError('NOT_FOUND', `Media file for revision ${revisionId} is missing`)
    }
    return { absolutePath, mimeType: row.mime_type, byteSize: row.byte_size }
  }

  /** Thumbnail file for a revision (grid previews). NOT_FOUND when the revision has none. */
  getThumbnailFile(
    projectId: string,
    revisionId: string
  ): { absolutePath: string; mimeType: string; byteSize: number } {
    const { db, projectPath } = this.options.session.getOpenProjectContext(projectId)
    const row = db
      .prepare(
        `SELECT r.thumbnail_relative_path AS thumb FROM asset_revisions r
         JOIN assets a ON a.id = r.asset_id
         WHERE r.id = ? AND a.project_id = ?`
      )
      .get<{ thumb: string | null }>(revisionId, projectId)
    if (!row?.thumb) throw new AppError('NOT_FOUND', `No thumbnail for revision ${revisionId}`)
    const absolutePath = resolve(projectPath, row.thumb)
    const relativeToProject = relative(projectPath, absolutePath)
    if (
      relativeToProject === '..' ||
      relativeToProject.startsWith(`..${sep}`) ||
      isAbsolute(relativeToProject)
    ) {
      throw new AppError('UNAUTHORIZED_PATH', 'Thumbnail path escapes the project directory')
    }
    this.options.pathAuthorizer.assertAuthorized(absolutePath)
    if (!existsSync(absolutePath)) {
      throw new AppError('NOT_FOUND', `Thumbnail file for revision ${revisionId} is missing`)
    }
    return { absolutePath, mimeType: 'image/png', byteSize: statSync(absolutePath).size }
  }

  listReferences(projectId: string, assetId: string): AssetUsage[] {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const asset = new MediaRepository(db).getAsset(assetId)
    if (!asset || asset.projectId !== projectId) {
      throw new AppError('NOT_FOUND', `Asset ${assetId} was not found`)
    }
    const references: AssetUsage[] = []
    const addRows = (kind: string, prefix: string, rows: UsageRow[]): void => {
      for (const row of rows)
        references.push({ kind, id: row.id, label: `${prefix} "${row.label}"` })
    }
    const revisionIds = new Set(
      db
        .prepare('SELECT id FROM asset_revisions WHERE asset_id = ?')
        .all<{ id: string }>(assetId)
        .map(({ id }) => id)
    )

    addRows(
      'clip_slot',
      'Clip slot',
      db
        .prepare(
          `SELECT DISTINCT cs.id, cs.name AS label FROM clip_slots cs
           LEFT JOIN asset_revisions r ON r.id = cs.active_asset_revision_id
           WHERE r.asset_id = ? OR cs.replacement_audio_asset_id = ?`
        )
        .all<UsageRow>(assetId, assetId)
    )
    addRows(
      'reference_binding',
      'Reference binding',
      db
        .prepare(
          `SELECT rb.id, rb.role AS label FROM reference_bindings rb
           JOIN asset_revisions r ON r.id = rb.asset_revision_id WHERE r.asset_id = ?`
        )
        .all<UsageRow>(assetId)
    )
    addRows(
      'entity_view',
      'Entity view',
      db
        .prepare(
          `SELECT ev.id, ev.label FROM entity_views ev
           JOIN asset_revisions r ON r.id = ev.active_revision_id WHERE r.asset_id = ?`
        )
        .all<UsageRow>(assetId)
    )
    addRows(
      'clip_take',
      'Clip take',
      db
        .prepare(
          `SELECT ct.id, cs.name AS label FROM clip_takes ct
           JOIN asset_revisions r ON r.id = ct.asset_revision_id
           JOIN clip_slots cs ON cs.id = ct.clip_slot_id WHERE r.asset_id = ?`
        )
        .all<UsageRow>(assetId)
    )
    for (const row of db
      .prepare(
        `SELECT ap.id,
           CASE ap.target_kind
             WHEN 'scene' THEN 'scene "' || s.name || '"'
             WHEN 'clip' THEN 'clip "' || clip.name || '"'
             WHEN 'range' THEN 'range "' || range_start.name || '"–"' || range_end.name || '"'
             ELSE 'project'
           END AS label
         FROM audio_placements ap
         LEFT JOIN scenes s ON s.id = ap.scene_id
         LEFT JOIN clip_slots clip ON clip.id = ap.clip_slot_id
         LEFT JOIN clip_slots range_start ON range_start.id = ap.start_clip_slot_id
         LEFT JOIN clip_slots range_end ON range_end.id = ap.end_clip_slot_id
         WHERE ap.asset_id = ?`
      )
      .all<UsageRow>(assetId)) {
      references.push({
        kind: 'audio_placement',
        id: row.id,
        label: `Music placement (${row.label})`
      })
    }
    addRows(
      'assembly_binding',
      'Assembly binding',
      db
        .prepare(
          `SELECT DISTINCT ab.id, cs.name AS label FROM assembly_bindings ab
           JOIN clip_slots cs ON cs.id = ab.clip_slot_id
           LEFT JOIN asset_revisions active_r ON active_r.id = cs.active_asset_revision_id
           LEFT JOIN clip_takes ct ON ct.id = ab.pinned_take_id
           LEFT JOIN asset_revisions pinned_r ON pinned_r.id = ct.asset_revision_id
           WHERE active_r.asset_id = ? OR pinned_r.asset_id = ?`
        )
        .all<UsageRow>(assetId, assetId)
    )
    addRows(
      'storyboard_clip',
      'Storyboard clip',
      db
        .prepare(
          `SELECT DISTINCT sc.id, sc.title AS label FROM storyboard_clips sc
           LEFT JOIN asset_revisions ri ON ri.id = sc.image_asset_revision_id
           LEFT JOIN asset_revisions rc ON rc.id = sc.confirmed_image_revision_id
           WHERE ri.asset_id = ? OR rc.asset_id = ?`
        )
        .all<UsageRow>(assetId, assetId)
    )
    addRows(
      'voice_preview',
      'Voice preview for',
      db
        .prepare(
          `SELECT vr.id, vp.name AS label FROM voice_revisions vr
           JOIN voice_profiles vp ON vp.id = vr.voice_id WHERE vr.preview_asset_id = ?`
        )
        .all<UsageRow>(assetId)
    )

    // Stored as a JSON UUID array. Parse it here to avoid LIKE false positives.
    for (const row of db
      .prepare(
        `SELECT vr.id, vp.name AS label, vr.source_audio_revision_ids AS revision_ids
         FROM voice_revisions vr JOIN voice_profiles vp ON vp.id = vr.voice_id`
      )
      .all<UsageRow & { revision_ids: string }>()) {
      try {
        const ids = JSON.parse(row.revision_ids) as unknown
        if (Array.isArray(ids) && ids.some((id) => typeof id === 'string' && revisionIds.has(id))) {
          references.push({ kind: 'voice_revision', id: row.id, label: `Voice "${row.label}"` })
        }
      } catch {
        // Invalid legacy JSON cannot be a verified reference.
      }
    }
    for (const row of db
      .prepare(
        `SELECT id, name AS label, body FROM editor_documents
         WHERE kind = 'editor-model-v2' AND body IS NOT NULL`
      )
      .all<UsageRow & { body: string }>()) {
      try {
        const parsed = JSON.parse(row.body) as {
          timeline?: { clips?: Array<{ source?: { revisionId?: unknown } }> }
        }
        if (
          Array.isArray(parsed?.timeline?.clips) &&
          parsed.timeline.clips.some(
            (clip) =>
              typeof clip?.source?.revisionId === 'string' &&
              revisionIds.has(clip.source.revisionId)
          )
        ) {
          references.push({
            kind: 'editor_document',
            id: row.id,
            label: `Timeline "${row.label}"`
          })
        }
      } catch {
        // Invalid legacy JSON cannot be a verified reference.
      }
    }

    const unique = new Map(references.map((usage) => [`${usage.kind}:${usage.id}`, usage]))
    return [...unique.values()]
  }

  async permanentlyDeleteAsset(projectId: string, assetId: string): Promise<void> {
    const blockers = this.listReferences(projectId, assetId)
    if (blockers.length > 0) {
      throw new AppError('CONFLICT', 'Asset is still referenced', { blockers })
    }
    const { db, projectPath } = this.options.session.getOpenProjectContext(projectId)
    const repository = new MediaRepository(db)
    const asset = repository.getAsset(assetId)
    if (!asset) throw new AppError('NOT_FOUND', `Asset ${assetId} was not found`)
    const revisions = db
      .prepare('SELECT * FROM asset_revisions WHERE asset_id = ?')
      .all<AssetRevisionRow>(assetId)
    try {
      db.transaction(() => {
        const timestamp = new Date().toISOString()
        // Deliberate equivalent of ON DELETE SET NULL: job history must not make
        // its output immortal, and rebuilding this parent table would delete events.
        db.prepare(
          'UPDATE generation_jobs SET result_asset_id = NULL, updated_at = ? WHERE result_asset_id = ?'
        ).run(timestamp, assetId)
        db.prepare('UPDATE assets SET active_revision_id = NULL WHERE id = ?').run(assetId)
        db.prepare('DELETE FROM assets WHERE id = ?').run(assetId)
      })
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
      if (code.startsWith('SQLITE_CONSTRAINT')) {
        this.options.logger.warn('Asset deletion blocked by an unscanned database reference', {
          assetId,
          code,
          error: error instanceof Error ? error.message : String(error)
        })
        throw new AppError('CONFLICT', 'Asset is still referenced', {
          blockers: [
            {
              kind: 'database',
              id: assetId,
              label: 'Internal records still reference this media (no data was changed)'
            }
          ]
        })
      }
      throw error
    }

    const paths = revisions.flatMap((revision) => [
      join(projectPath, ...revision.relative_path.split('/')),
      ...(revision.thumbnail_relative_path
        ? [join(projectPath, ...revision.thumbnail_relative_path.split('/'))]
        : [])
    ])
    for (const directory of ['proxies', 'waveforms', 'filmstrips']) {
      try {
        const names = await readdir(join(projectPath, directory))
        for (const revision of revisions) {
          paths.push(
            ...names
              .filter((name) => name === revision.id || name.startsWith(`${revision.id}.`))
              .map((name) => join(projectPath, directory, name))
          )
        }
      } catch {
        // Missing derived-media directory is harmless.
      }
    }
    for (const path of paths) {
      try {
        await rm(path, { force: true, recursive: true })
      } catch (error) {
        this.options.logger.warn('Failed to remove deleted asset file', {
          assetId,
          path,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
  }

  async extractFrame(
    projectId: string,
    revisionId: string,
    seconds: number,
    provenance?: Record<string, unknown>
  ): Promise<{ asset: Asset; revision: AssetRevision }> {
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new AppError('INVALID_INPUT', 'Frame time must be a non-negative number')
    }
    const context = this.options.session.getOpenProjectContext(projectId)
    const source = this.getRevisionFile(projectId, revisionId)
    const repository = new MediaRepository(context.db)
    const sourceRevision = repository.getRevision(revisionId)
    const sourceAsset = sourceRevision ? repository.getAsset(sourceRevision.assetId) : undefined
    if (!sourceRevision || !sourceAsset || sourceAsset.kind !== 'video') {
      throw new AppError('INVALID_INPUT', 'Frames can only be extracted from video revisions')
    }
    const framePath = join(context.projectPath, 'temp', `${this.uuid()}.png`)
    try {
      await this.runFfmpeg([
        '-y',
        '-ss',
        seconds.toFixed(3),
        '-i',
        source.absolutePath,
        '-frames:v',
        '1',
        framePath
      ])
      return await ingestFile(this.options.ingestDependencies ?? {}, {
        projectId,
        projectDb: context.db,
        projectPath: context.projectPath,
        sourcePath: framePath,
        origin: 'generated',
        displayName: `${sourceAsset.displayName} frame @${seconds}s`,
        provenance
      })
    } finally {
      await rm(framePath, { force: true })
    }
  }

  /** ffmpeg `cropdetect` on an image revision (near-black borders); raw crop in pixels or null. */
  async detectBlackBorders(projectId: string, revisionId: string): Promise<{ w: number; h: number; x: number; y: number } | null> {
    const source = this.getRevisionFile(projectId, revisionId)
    // Near-black bars, then near-white ones (negated); the tighter crop wins.
    const detect = async (vf: string) => {
      const result = await this.runFfmpeg(['-hide_banner', '-i', source.absolutePath, '-vf', vf, '-frames:v', '1', '-f', 'null', '-'])
      const all = [...`${result.stderr}\n${result.stdout}`.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)]
      const m = all[all.length - 1]
      return m ? { w: Number(m[1]), h: Number(m[2]), x: Number(m[3]), y: Number(m[4]) } : null
    }
    const dark = await detect('cropdetect=limit=0.02:round=2:reset=0:skip=0')
    const light = await detect('negate,cropdetect=limit=0.02:round=2:reset=0:skip=0')
    if (!dark || !light) return dark ?? light
    return dark.w * dark.h <= light.w * light.h ? dark : light
  }

  async cropImage(
    projectId: string,
    revisionId: string,
    rect: { x: number; y: number; width: number; height: number },
    provenance?: Record<string, unknown>
  ): Promise<{ asset: Asset; revision: AssetRevision }> {
    const values = [rect.x, rect.y, rect.width, rect.height]
    if (
      values.some((value) => !Number.isFinite(value)) ||
      rect.x < 0 ||
      rect.y < 0 ||
      rect.width < 0.05 ||
      rect.height < 0.05 ||
      rect.x + rect.width > 1 ||
      rect.y + rect.height > 1
    ) {
      throw new AppError('INVALID_INPUT', 'Crop rectangle must be normalized within the image')
    }
    const context = this.options.session.getOpenProjectContext(projectId)
    const source = this.getRevisionFile(projectId, revisionId)
    const repository = new MediaRepository(context.db)
    const sourceRevision = repository.getRevision(revisionId)
    const sourceAsset = sourceRevision ? repository.getAsset(sourceRevision.assetId) : undefined
    if (!sourceRevision || !sourceAsset || sourceAsset.kind !== 'image') {
      throw new AppError('INVALID_INPUT', 'Only image revisions can be cropped')
    }
    const cropPath = join(context.projectPath, 'temp', `${this.uuid()}.png`)
    try {
      await this.runFfmpeg([
        '-y',
        '-i',
        source.absolutePath,
        '-vf',
        `crop=iw*${rect.width}:ih*${rect.height}:iw*${rect.x}:ih*${rect.y}`,
        '-frames:v',
        '1',
        cropPath
      ])
      return await ingestFile(this.options.ingestDependencies ?? {}, {
        projectId,
        projectDb: context.db,
        projectPath: context.projectPath,
        sourcePath: cropPath,
        origin: 'generated',
        displayName: `${sourceAsset.displayName} crop`,
        provenance
      })
    } finally {
      await rm(cropPath, { force: true })
    }
  }

  async extractLastFrame(
    projectId: string,
    revisionId: string,
    provenance?: Record<string, unknown>
  ): Promise<{ asset: Asset; revision: AssetRevision }> {
    const context = this.options.session.getOpenProjectContext(projectId)
    const source = this.getRevisionFile(projectId, revisionId)
    const repository = new MediaRepository(context.db)
    const sourceRevision = repository.getRevision(revisionId)
    const sourceAsset = sourceRevision ? repository.getAsset(sourceRevision.assetId) : undefined
    if (!sourceRevision || !sourceAsset || sourceAsset.kind !== 'video') {
      throw new AppError('INVALID_INPUT', 'Frames can only be extracted from video revisions')
    }
    const framePath = join(context.projectPath, 'temp', `${this.uuid()}.png`)
    try {
      try {
        // Seek near EOF, then decode THROUGH the end with -update overwriting
        // the image each frame — the final write is the true last frame. A
        // -frames:v 1 here would stop at the first frame after the seek point
        // (~0.2s early), which defeats a frame-exact transition.
        await this.runFfmpeg([
          '-y',
          '-sseof',
          '-0.2',
          '-i',
          source.absolutePath,
          '-update',
          '1',
          framePath
        ])
      } catch {
        throw new AppError('INVALID_INPUT', 'Could not extract the last frame of the clip video')
      }
      if (!existsSync(framePath)) {
        throw new AppError('INVALID_INPUT', 'Could not extract the last frame of the clip video')
      }
      return await ingestFile(this.options.ingestDependencies ?? {}, {
        projectId,
        projectDb: context.db,
        projectPath: context.projectPath,
        sourcePath: framePath,
        origin: 'generated',
        displayName: `${sourceAsset.displayName} last frame`,
        provenance
      })
    } finally {
      await rm(framePath, { force: true })
    }
  }

  /**
   * Filmstrip sprite for a video revision (RF-EDIT W3, editor clip visuals):
   * one horizontal JPEG of fixed 86×48 tiles (aspect-fill crop — FIXED geometry
   * so the renderer's background positioning never drifts across tiles), one
   * frame per `tileDurationSeconds` of source. Cached forever under
   * `filmstrips/<revisionId>.jpg` + `.json` (revisions are immutable); asset
   * deletion sweeps the directory.
   */
  async ensureFilmstrip(projectId: string, revisionId: string): Promise<FilmstripMeta> {
    const context = this.options.session.getOpenProjectContext(projectId)
    const repository = new MediaRepository(context.db)
    const revision = repository.getRevision(revisionId)
    const asset = revision ? repository.getAsset(revision.assetId) : undefined
    if (!revision || !asset || asset.projectId !== projectId) {
      throw new AppError('NOT_FOUND', `Revision ${revisionId} was not found`)
    }
    const duration = revision.durationSeconds
    if (asset.kind !== 'video' || duration === undefined || duration <= 0) {
      throw new AppError(
        'INVALID_INPUT',
        'Filmstrips can only be built for video revisions with a known duration'
      )
    }

    const directory = join(context.projectPath, 'filmstrips')
    const spritePath = join(directory, `${revisionId}.jpg`)
    const metaPath = join(directory, `${revisionId}.json`)
    if (existsSync(metaPath) && existsSync(spritePath)) {
      return JSON.parse(await readFile(metaPath, 'utf8')) as FilmstripMeta
    }

    const source = this.getRevisionFile(projectId, revisionId)
    const tileCount = Math.min(60, Math.max(1, Math.ceil(duration / 2)))
    const tileDurationSeconds = duration / tileCount
    await mkdir(directory, { recursive: true })
    await this.runFfmpeg([
      '-y',
      '-i',
      source.absolutePath,
      '-vf',
      `fps=${(tileCount / duration).toFixed(6)},scale=${FILMSTRIP_TILE_WIDTH}:${FILMSTRIP_TILE_HEIGHT}:force_original_aspect_ratio=increase,crop=${FILMSTRIP_TILE_WIDTH}:${FILMSTRIP_TILE_HEIGHT},tile=${tileCount}x1`,
      '-frames:v',
      '1',
      '-q:v',
      '5',
      spritePath
    ])
    const meta: FilmstripMeta = {
      tileCount,
      tileDurationSeconds,
      tileWidth: FILMSTRIP_TILE_WIDTH,
      tileHeight: FILMSTRIP_TILE_HEIGHT
    }
    await writeFile(metaPath, JSON.stringify(meta))
    return meta
  }

  /** Sprite file for the protocol handler (falmm-media://filmstrip/…). */
  getFilmstripFile(
    projectId: string,
    revisionId: string
  ): { absolutePath: string; mimeType: string; byteSize: number } {
    const { projectPath } = this.options.session.getOpenProjectContext(projectId)
    const absolutePath = join(projectPath, 'filmstrips', `${revisionId}.jpg`)
    this.options.pathAuthorizer.assertAuthorized(absolutePath)
    if (!existsSync(absolutePath)) {
      throw new AppError('NOT_FOUND', `No filmstrip for revision ${revisionId}`)
    }
    return { absolutePath, mimeType: 'image/jpeg', byteSize: statSync(absolutePath).size }
  }

  /**
   * Cut an exact span from an AUDIO revision (dialogue stem) to a temp wav.
   * apad + -t clamp the output to precisely the span duration — same
   * discipline as extractAudioToTempWav, so redubbed segments line up 1:1
   * with the dialogue clips that reference them.
   */
  async extractAudioSpanToTempWav(
    projectId: string,
    revisionId: string,
    startSeconds: number,
    endSeconds: number
  ): Promise<string> {
    const context = this.options.session.getOpenProjectContext(projectId)
    const source = this.getRevisionFile(projectId, revisionId)
    const duration = endSeconds - startSeconds
    if (!Number.isFinite(startSeconds) || startSeconds < 0 || !(duration > 0)) {
      throw new AppError('INVALID_INPUT', 'Audio span must be a positive window')
    }
    const outputPath = join(context.projectPath, 'temp', `${this.uuid()}.wav`)
    await this.runFfmpeg([
      '-y',
      '-ss',
      String(startSeconds),
      '-i',
      source.absolutePath,
      '-vn',
      '-acodec',
      'pcm_s16le',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-af',
      'apad',
      '-t',
      String(duration),
      outputPath
    ])
    return outputPath
  }

  async extractAudioToTempWav(projectId: string, revisionId: string): Promise<string> {
    const context = this.options.session.getOpenProjectContext(projectId)
    const source = this.getRevisionFile(projectId, revisionId)
    const repository = new MediaRepository(context.db)
    const sourceRevision = repository.getRevision(revisionId)
    const sourceAsset = sourceRevision ? repository.getAsset(sourceRevision.assetId) : undefined
    if (
      !sourceRevision ||
      !sourceAsset ||
      sourceAsset.kind !== 'video' ||
      !sourceRevision.hasAudio
    ) {
      throw new AppError(
        'INVALID_INPUT',
        'Audio can only be extracted from video revisions with audio'
      )
    }
    const outputPath = join(context.projectPath, 'temp', `${this.uuid()}.wav`)
    // Generated takes routinely carry an audio stream a few frames SHORTER than
    // the video stream; pad with silence and cut to the probed take duration so
    // downstream stems line up 1:1 with the video clip on the timeline.
    const duration = sourceRevision.durationSeconds
    await this.runFfmpeg([
      '-y',
      '-i',
      source.absolutePath,
      '-vn',
      '-acodec',
      'pcm_s16le',
      '-ar',
      '44100',
      '-ac',
      '2',
      ...(duration !== undefined && duration > 0 ? ['-af', 'apad', '-t', String(duration)] : []),
      outputPath
    ])
    return outputPath
  }

  renameAsset(projectId: string, assetId: string, displayName: string): void {
    const name = displayName.trim()
    if (!name) throw new AppError('INVALID_INPUT', 'Asset name cannot be empty')
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const timestamp = new Date().toISOString()
    const result = db
      .prepare('UPDATE assets SET display_name = ?, updated_at = ? WHERE id = ? AND project_id = ?')
      .run(name, timestamp, assetId, projectId)
    if (result.changes === 0) throw new AppError('NOT_FOUND', `Asset ${assetId} was not found`)
  }
}
