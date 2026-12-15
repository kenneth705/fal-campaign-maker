import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, renameSync, rmSync, type PathLike } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DEFAULT_VIDEO_FAMILY_KEY } from '@shared/catalog/seed-list'
import { restampProjectId } from './project-session'
import type { ProjectSummary, TrashEntry } from '@shared/domain/project'
import { AppError } from '@shared/ipc/envelope'
import { openDatabase, type Database } from '../db/driver'
import { projectMigrations } from '../db/project'
import { runMigrations } from '../db/migrations'
import type { PathAuthorizer } from '../ipc/path-authorization'
import type { SettingsRepository } from '../repositories/settings'
import type { Logger } from './logger'
import { slugify } from './slug'
import type { WorkspacePaths } from './workspace'

interface ProjectIndexRow {
  project_id: string
  name: string
  slug: string
  path: string
  last_opened_at: string | null
  created_at: string
  act_count: number
  scene_count: number
  clip_count: number
  duration_seconds: number
  thumbnail_path: string | null
  archived_at: string | null
}

interface TrashRow {
  project_id: string
  original_path: string
  trashed_at: string
  name: string
  slug: string
}

export interface CoverCandidate {
  revisionId: string
  kind: 'image' | 'video'
  label: string
  createdAt: string
}

interface ProjectMetaRow {
  id: string
  name: string
  slug: string
  created_at: string
}

interface WalCheckpointResult {
  busy: number
  log: number
  checkpointed: number
}

export interface ProjectServiceOptions {
  workspace: WorkspacePaths
  db: Database
  settings: SettingsRepository
  logger: Logger
  pathAuthorizer: PathAuthorizer
  now?: () => Date
  uuid?: () => string
}

const projectSubdirectories = [
  join('media', 'images'),
  join('media', 'video'),
  join('media', 'audio'),
  join('media', 'references'),
  join('media', 'voices'),
  'thumbnails',
  'waveforms',
  'proxies',
  'renders',
  'imports',
  'temp'
]

function toSummary(row: ProjectIndexRow): ProjectSummary {
  return {
    id: row.project_id,
    name: row.name,
    slug: row.slug,
    path: row.path,
    createdAt: row.created_at,
    lastOpenedAt: row.last_opened_at,
    actCount: row.act_count,
    sceneCount: row.scene_count,
    clipCount: row.clip_count,
    durationSeconds: row.duration_seconds,
    thumbnailPath: row.thumbnail_path,
    archivedAt: row.archived_at
  }
}

function toTrashEntry(row: TrashRow): TrashEntry {
  return {
    projectId: row.project_id,
    name: row.name,
    slug: row.slug,
    trashedAt: row.trashed_at
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class ProjectService {
  private readonly now: () => Date
  private readonly uuid: () => string

  constructor(private readonly options: ProjectServiceOptions) {
    this.now = options.now ?? (() => new Date())
    this.uuid = options.uuid ?? randomUUID
  }

  /**
   * Seed defaultSettings for a new project. The catalog lives in the global db,
   * so the family id is looked up by key rather than hardcoded — a workspace
   * seeded before this family existed simply starts with no pick, exactly as
   * before, instead of pointing at a row that isn't there.
   */
  private newProjectDefaultSettings(): string {
    const row = this.options.db
      .prepare('SELECT id FROM model_families WHERE key = ?')
      .get<{ id: string }>(DEFAULT_VIDEO_FAMILY_KEY)
    if (!row) {
      this.options.logger.warn('Default video family missing from catalog; project starts unset', {
        familyKey: DEFAULT_VIDEO_FAMILY_KEY
      })
      return '{}'
    }
    return JSON.stringify({ videoModelFamilyId: row.id })
  }

  list(): ProjectSummary[] {
    return this.options.db
      .prepare(
        `SELECT * FROM project_index
         ORDER BY last_opened_at IS NULL, last_opened_at DESC, created_at DESC`
      )
      .all<ProjectIndexRow>()
      .map(toSummary)
  }

  create(name: string): ProjectSummary {
    const displayName = this.validateName(name)
    const id = this.uuid()
    const slug = slugify(displayName)
    const projectPath = join(this.options.workspace.root, `${slug}--${id}`)
    const timestamp = this.now().toISOString()
    let projectDb: Database | undefined
    let directoryCreated = false

    if (existsSync(projectPath)) {
      throw new AppError('CONFLICT', `Project destination already exists at ${projectPath}`, {
        projectId: id,
        path: projectPath
      })
    }

    try {
      mkdirSync(projectPath)
      directoryCreated = true
      for (const relativePath of projectSubdirectories) {
        mkdirSync(join(projectPath, relativePath), { recursive: true })
      }

      projectDb = openDatabase(join(projectPath, 'project.sqlite'))
      const migration = runMigrations(projectDb, projectMigrations)
      projectDb
        .prepare(
          `INSERT INTO project_meta (
             id, name, slug, schema_version, prompt_document, default_settings,
             assembly_timeline_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          displayName,
          slug,
          migration.toVersion,
          '{"version":1,"nodes":[]}',
          this.newProjectDefaultSettings(),
          this.uuid(),
          timestamp,
          timestamp
        )
      projectDb.close()
      projectDb = undefined

      this.options.db.transaction(() => {
        this.insertIndex({ id, name: displayName, slug, path: projectPath, createdAt: timestamp })
      })
    } catch (error) {
      projectDb?.close()
      if (directoryCreated) rmSync(projectPath, { recursive: true, force: true })
      if (error instanceof AppError) throw error
      throw new AppError('IO_ERROR', `Failed to create project at ${projectPath}`, {
        path: projectPath,
        cause: errorMessage(error)
      })
    }

    this.options.pathAuthorizer.addRoot(projectPath)
    this.options.logger.info('Project created', { projectId: id, path: projectPath })
    return toSummary(this.requireIndex(id))
  }

  /** Recomputes the project-card counts from the project database. Until this
   *  existed only the .falmm import path ever wrote them, so every card built
   *  in-app read "0 acts · 0 scenes · 0 clips" forever. */
  refreshCounts(projectId: string, projectDb: Database): void {
    const count = (table: string): number =>
      projectDb.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get<{ count: number }>()?.count ??
      0
    const durationSeconds =
      projectDb
        .prepare(
          `SELECT COALESCE(SUM(json_extract(settings_override, '$.durationSeconds')), 0) AS total
           FROM clip_slots`
        )
        .get<{ total: number }>()?.total ?? 0
    this.options.db
      .prepare(
        `UPDATE project_index
         SET act_count = ?, scene_count = ?, clip_count = ?, duration_seconds = ?
         WHERE project_id = ?`
      )
      .run(count('acts'), count('scenes'), count('clip_slots'), durationSeconds, projectId)
  }

  open(projectId: string): ProjectSummary {
    const indexed = this.requireIndex(projectId)
    if (!existsSync(indexed.path)) {
      throw new AppError(
        'IO_ERROR',
        `Project directory is missing at ${indexed.path}. Restore or relink it before opening.`,
        { projectId, path: indexed.path }
      )
    }
    this.assertProjectDatabaseExists(projectId, indexed.path)

    let projectDb: Database | undefined
    try {
      projectDb = openDatabase(join(indexed.path, 'project.sqlite'))
      runMigrations(projectDb, projectMigrations)
      this.refreshCounts(projectId, projectDb)
      projectDb.close()
      projectDb = undefined
    } catch (error) {
      projectDb?.close()
      if (error instanceof AppError) throw error
      throw new AppError('IO_ERROR', `Failed to open project database at ${indexed.path}`, {
        projectId,
        path: indexed.path,
        cause: errorMessage(error)
      })
    }

    const timestamp = this.now().toISOString()
    this.options.db.transaction(() => {
      this.options.db
        .prepare('UPDATE project_index SET last_opened_at = ? WHERE project_id = ?')
        .run(timestamp, projectId)
    })
    this.options.pathAuthorizer.addRoot(indexed.path)
    this.options.logger.info('Project opened', { projectId, path: indexed.path })
    return toSummary(this.requireIndex(projectId))
  }

  rename(projectId: string, name: string): ProjectSummary {
    const displayName = this.validateName(name)
    const indexed = this.requireIndex(projectId)
    this.assertDirectoryExists(projectId, indexed.path)
    this.assertProjectDatabaseExists(projectId, indexed.path)
    const databasePath = join(indexed.path, 'project.sqlite')
    let projectDb: Database | undefined

    try {
      projectDb = openDatabase(databasePath)
      runMigrations(projectDb, projectMigrations)
      const timestamp = this.now().toISOString()
      projectDb.transaction(() => {
        projectDb
          ?.prepare('UPDATE project_meta SET name = ?, updated_at = ? WHERE id = ?')
          .run(displayName, timestamp, projectId)
      })
      projectDb.close()
      projectDb = undefined
      this.options.db.transaction(() => {
        this.options.db
          .prepare('UPDATE project_index SET name = ? WHERE project_id = ?')
          .run(displayName, projectId)
      })
    } catch (error) {
      projectDb?.close()
      if (error instanceof AppError) throw error
      throw new AppError('IO_ERROR', `Failed to rename project database at ${databasePath}`, {
        projectId,
        path: databasePath,
        cause: errorMessage(error)
      })
    }

    this.options.logger.info('Project renamed', { projectId, path: indexed.path })
    return toSummary(this.requireIndex(projectId))
  }

  duplicate(projectId: string): ProjectSummary {
    const source = this.requireIndex(projectId)
    this.assertDirectoryExists(projectId, source.path)
    this.assertProjectDatabaseExists(projectId, source.path)
    const id = this.uuid()
    const name = `${source.name} Copy`
    const slug = slugify(name)
    const destination = join(this.options.workspace.root, `${slug}--${id}`)
    const timestamp = this.now().toISOString()
    let sourceDb: Database | undefined
    let destinationDb: Database | undefined

    if (existsSync(destination)) {
      throw new AppError('CONFLICT', `Project destination already exists at ${destination}`, {
        projectId: id,
        path: destination
      })
    }

    try {
      sourceDb = openDatabase(join(source.path, 'project.sqlite'))
      runMigrations(sourceDb, projectMigrations)
      let checkpoint = (sourceDb.pragma('wal_checkpoint(TRUNCATE)') as WalCheckpointResult[])[0]!
      if (checkpoint.busy === 1 || checkpoint.log > checkpoint.checkpointed) {
        checkpoint = (sourceDb.pragma('wal_checkpoint(TRUNCATE)') as WalCheckpointResult[])[0]!
      }
      if (checkpoint.busy === 1 || checkpoint.log > checkpoint.checkpointed) {
        throw new AppError('IO_ERROR', 'Failed to checkpoint project database before duplication', {
          projectId,
          ...checkpoint
        })
      }
      sourceDb.close()
      sourceDb = undefined

      cpSync(source.path, destination, {
        recursive: true,
        errorOnExist: true,
        filter: (path: PathLike) => {
          const name = basename(path.toString())
          return name !== 'project.sqlite-wal' && name !== 'project.sqlite-shm'
        }
      })

      destinationDb = openDatabase(join(destination, 'project.sqlite'))
      runMigrations(destinationDb, projectMigrations)
      destinationDb.transaction(() => {
        destinationDb
          ?.prepare(
            `UPDATE project_meta
             SET id = ?, name = ?, slug = ?, created_at = ?, updated_at = ?`
          )
          .run(id, name, slug, timestamp, timestamp)
        // Table rows follow project_meta.id through ON UPDATE CASCADE, but the
        // editor document carries the project id INSIDE its JSON, where no
        // cascade reaches. Left stale, the copy's editor points every media
        // lookup, playback URL and export at the ORIGINAL project — which is
        // not the open session, so the preview goes black and the media browser
        // never loads.
        for (const row of destinationDb
          ?.prepare('SELECT id, body FROM editor_documents WHERE body IS NOT NULL')
          .all<{ id: string; body: string }>() ?? []) {
          destinationDb
            ?.prepare('UPDATE editor_documents SET body = ? WHERE id = ?')
            .run(restampProjectId(row.body, id), row.id)
        }
      })
      destinationDb.close()
      destinationDb = undefined

      this.options.db.transaction(() => {
        this.insertIndex({ id, name, slug, path: destination, createdAt: timestamp })
      })
    } catch (error) {
      sourceDb?.close()
      destinationDb?.close()
      rmSync(destination, { recursive: true, force: true })
      if (error instanceof AppError) throw error
      throw new AppError('IO_ERROR', `Failed to duplicate project to ${destination}`, {
        projectId,
        sourcePath: source.path,
        destinationPath: destination,
        cause: errorMessage(error)
      })
    }

    this.options.pathAuthorizer.addRoot(destination)
    this.options.logger.info('Project duplicated', {
      sourceProjectId: projectId,
      projectId: id,
      sourcePath: source.path,
      path: destination
    })
    return toSummary(this.requireIndex(id))
  }

  moveToTrash(projectId: string): void {
    // The IPC handler closes an open project session first to avoid a dependency cycle here.
    const indexed = this.requireIndex(projectId)
    this.assertDirectoryExists(projectId, indexed.path)
    const trashPath = join(this.options.workspace.trashDir, projectId)
    if (existsSync(trashPath)) {
      throw new AppError('CONFLICT', `Trash destination already exists at ${trashPath}`, {
        projectId,
        path: trashPath
      })
    }

    try {
      this.moveDirectory(indexed.path, trashPath)
    } catch (error) {
      if (error instanceof AppError) throw error
      throw new AppError('IO_ERROR', `Failed to move project to trash at ${trashPath}`, {
        projectId,
        sourcePath: indexed.path,
        destinationPath: trashPath,
        cause: errorMessage(error)
      })
    }

    // Move first so the project never remains indexed after its directory is gone.
    // A crash here can leave an unindexed directory in .trash for startup reconciliation.
    const trashedAt = this.now().toISOString()
    this.options.db.transaction(() => {
      this.options.db
        .prepare(
          `INSERT INTO trash_entries (project_id, original_path, trashed_at, name, slug)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(projectId, indexed.path, trashedAt, indexed.name, indexed.slug)
      this.options.db.prepare('DELETE FROM project_index WHERE project_id = ?').run(projectId)
    })
    this.options.logger.info('Project moved to trash', {
      projectId,
      sourcePath: indexed.path,
      path: trashPath
    })
  }

  /**
   * Cover images are read on the Projects grid, where NO project session is
   * open — so none of this may go through ProjectSessionService (which would
   * also be a dependency cycle: the session resolves its path from here).
   * Instead each call opens the project's own database briefly. WAL allows a
   * second reader while the app has the project open, and these reads are rare.
   */
  private openProjectDb(projectId: string): { db: Database; projectPath: string } {
    const projectPath = this.getPath(projectId)
    this.assertDirectoryExists(projectId, projectPath)
    this.assertProjectDatabaseExists(projectId, projectPath)
    return { db: openDatabase(join(projectPath, 'project.sqlite')), projectPath }
  }

  /**
   * Everything in the project worth putting on the card: generated and imported
   * stills, plus video poster frames (already written at ingest, so a shot from
   * a take costs nothing extra).
   */
  listCoverCandidates(projectId: string): CoverCandidate[] {
    const { db } = this.openProjectDb(projectId)
    try {
      return db
        .prepare(
          `SELECT r.id AS revision_id, a.kind, a.display_name, r.created_at
           FROM asset_revisions r
           JOIN assets a ON a.id = r.asset_id
           WHERE a.project_id = ?
             AND (a.kind = 'image' OR (a.kind = 'video' AND r.thumbnail_relative_path IS NOT NULL))
           ORDER BY r.created_at DESC
           LIMIT 500`
        )
        .all<{ revision_id: string; kind: string; display_name: string; created_at: string }>(
          projectId
        )
        .map((row) => ({
          revisionId: row.revision_id,
          kind: row.kind === 'video' ? ('video' as const) : ('image' as const),
          label: row.display_name,
          createdAt: row.created_at
        }))
    } finally {
      db.close()
    }
  }

  /** Absolute path of a candidate's displayable image (video → its poster). */
  resolveCoverCandidateFile(projectId: string, revisionId: string): string {
    const { db, projectPath } = this.openProjectDb(projectId)
    let relativePath: string | null
    try {
      const row = db
        .prepare(
          `SELECT a.kind, r.relative_path, r.thumbnail_relative_path
           FROM asset_revisions r
           JOIN assets a ON a.id = r.asset_id
           WHERE r.id = ? AND a.project_id = ?`
        )
        .get<{ kind: string; relative_path: string; thumbnail_relative_path: string | null }>(
          revisionId,
          projectId
        )
      if (!row) throw new AppError('NOT_FOUND', `Media revision ${revisionId} was not found`)
      relativePath = row.kind === 'video' ? row.thumbnail_relative_path : row.relative_path
      if (!relativePath) {
        throw new AppError('NOT_FOUND', `Revision ${revisionId} has no displayable image`)
      }
    } finally {
      db.close()
    }
    return this.containedPath(projectId, projectPath, relativePath)
  }

  /** Absolute path of the project's current cover, or null when it has none. */
  resolveCoverFile(projectId: string): string | null {
    const indexed = this.requireIndex(projectId)
    if (!indexed.thumbnail_path) return null
    const absolutePath = this.containedPath(projectId, indexed.path, indexed.thumbnail_path)
    return existsSync(absolutePath) ? absolutePath : null
  }

  setThumbnailFromRevision(projectId: string, revisionId: string): ProjectSummary {
    return this.writeCover(projectId, this.resolveCoverCandidateFile(projectId, revisionId))
  }

  setThumbnailFromFile(projectId: string, sourcePath: string): ProjectSummary {
    if (!existsSync(sourcePath)) {
      throw new AppError('NOT_FOUND', `No file at ${sourcePath}`, { path: sourcePath })
    }
    return this.writeCover(projectId, sourcePath)
  }

  clearThumbnail(projectId: string): ProjectSummary {
    const indexed = this.requireIndex(projectId)
    if (indexed.thumbnail_path) {
      rmSync(this.containedPath(projectId, indexed.path, indexed.thumbnail_path), { force: true })
    }
    this.options.db
      .prepare('UPDATE project_index SET thumbnail_path = NULL WHERE project_id = ?')
      .run(projectId)
    return toSummary(this.requireIndex(projectId))
  }

  /**
   * The cover is COPIED into the project rather than referenced, so it survives
   * the source take being deleted or replaced, and rides along with duplicate,
   * export and trash. The filename carries a fresh uuid because the renderer
   * caches by URL — reusing one name would show the old image after a change.
   */
  private writeCover(projectId: string, sourcePath: string): ProjectSummary {
    const indexed = this.requireIndex(projectId)
    const extension = sourcePath.split('.').at(-1)?.toLowerCase()
    const suffix = extension && /^[a-z0-9]{1,5}$/.test(extension) ? extension : 'png'
    const relativePath = join('thumbnails', `cover-${this.uuid()}.${suffix}`)
    const destination = this.containedPath(projectId, indexed.path, relativePath)

    mkdirSync(dirname(destination), { recursive: true })
    try {
      cpSync(sourcePath, destination)
    } catch (error) {
      throw new AppError('IO_ERROR', `Failed to write project thumbnail`, {
        projectId,
        sourcePath,
        destinationPath: destination,
        cause: errorMessage(error)
      })
    }

    // Replace only after the new file is on disk, so a failure leaves the old
    // cover intact rather than blanking the card.
    const previous = indexed.thumbnail_path
    this.options.db
      .prepare('UPDATE project_index SET thumbnail_path = ? WHERE project_id = ?')
      .run(relativePath, projectId)
    if (previous && previous !== relativePath) {
      rmSync(this.containedPath(projectId, indexed.path, previous), { force: true })
    }
    this.options.logger.info('Project thumbnail set', { projectId, path: relativePath })
    return toSummary(this.requireIndex(projectId))
  }

  /** Refuses anything that escapes the project directory (`..`, absolute). */
  private containedPath(projectId: string, projectPath: string, relativePath: string): string {
    const absolutePath = resolve(projectPath, relativePath)
    const back = relative(projectPath, absolutePath)
    if (back === '..' || back.startsWith(`..${sep}`) || isAbsolute(back)) {
      throw new AppError('UNAUTHORIZED_PATH', 'Path is outside the project', {
        projectId,
        path: relativePath
      })
    }
    return absolutePath
  }

  archive(projectId: string): ProjectSummary {
    return this.setArchived(projectId, this.now().toISOString())
  }

  unarchive(projectId: string): ProjectSummary {
    return this.setArchived(projectId, null)
  }

  /**
   * Archiving touches the index row and nothing else — no directory move, no
   * copy — so it cannot half-succeed the way trash can, and unarchiving is a
   * plain undo rather than a restore that has to find a free path.
   */
  private setArchived(projectId: string, archivedAt: string | null): ProjectSummary {
    this.requireIndex(projectId)
    this.options.db
      .prepare('UPDATE project_index SET archived_at = ? WHERE project_id = ?')
      .run(archivedAt, projectId)
    this.options.logger.info(archivedAt ? 'Project archived' : 'Project unarchived', { projectId })
    return toSummary(this.requireIndex(projectId))
  }

  listTrash(): TrashEntry[] {
    return this.options.db
      .prepare('SELECT * FROM trash_entries ORDER BY trashed_at DESC')
      .all<TrashRow>()
      .map(toTrashEntry)
  }

  restore(projectId: string): ProjectSummary {
    const entry = this.requireTrash(projectId)
    const trashPath = join(this.options.workspace.trashDir, projectId)
    this.assertDirectoryExists(projectId, trashPath)
    this.assertProjectDatabaseExists(projectId, trashPath)
    const destination = this.availableRestorePath(entry.original_path)
    let meta: ProjectMetaRow
    let projectDb: Database | undefined

    try {
      projectDb = openDatabase(join(trashPath, 'project.sqlite'))
      runMigrations(projectDb, projectMigrations)
      const row = projectDb
        .prepare('SELECT id, name, slug, created_at FROM project_meta')
        .get<ProjectMetaRow>()
      projectDb.close()
      projectDb = undefined
      if (!row) {
        throw new AppError('IO_ERROR', `Project metadata is missing from ${trashPath}`, {
          projectId,
          path: trashPath
        })
      }
      if (row.id !== projectId) {
        throw new AppError(
          'IO_ERROR',
          `Project identity ${row.id} in ${trashPath} does not match trash entry ${projectId}`,
          { projectId, databaseProjectId: row.id, path: trashPath }
        )
      }
      meta = row
      this.moveDirectory(trashPath, destination)
    } catch (error) {
      projectDb?.close()
      if (error instanceof AppError) throw error
      throw new AppError('IO_ERROR', `Failed to restore project to ${destination}`, {
        projectId,
        sourcePath: trashPath,
        destinationPath: destination,
        cause: errorMessage(error)
      })
    }

    this.options.db.transaction(() => {
      this.insertIndex({
        id: projectId,
        name: entry.name,
        slug: entry.slug,
        path: destination,
        createdAt: meta.created_at
      })
      this.options.db.prepare('DELETE FROM trash_entries WHERE project_id = ?').run(projectId)
    })
    this.options.pathAuthorizer.addRoot(destination)
    this.options.logger.info('Project restored', {
      projectId,
      sourcePath: trashPath,
      path: destination
    })
    return toSummary(this.requireIndex(projectId))
  }

  permanentlyDelete(projectId: string): void {
    this.requireTrash(projectId)
    const trashPath = join(this.options.workspace.trashDir, projectId)

    try {
      rmSync(trashPath, { recursive: true, force: true })
    } catch (error) {
      throw new AppError('IO_ERROR', `Failed to permanently delete ${trashPath}`, {
        projectId,
        path: trashPath,
        cause: errorMessage(error)
      })
    }

    this.options.db.transaction(() => {
      this.options.db.prepare('DELETE FROM trash_entries WHERE project_id = ?').run(projectId)
    })
    this.options.logger.info('Project permanently deleted', { projectId, path: trashPath })
  }

  getPath(projectId: string): string {
    return this.requireIndex(projectId).path
  }

  private validateName(name: string): string {
    const displayName = name.trim()
    if (!displayName) throw new AppError('INVALID_INPUT', 'Project name must not be empty')
    if (displayName.length > 200) {
      throw new AppError('INVALID_INPUT', 'Project name must be 200 characters or fewer')
    }
    return displayName
  }

  private requireIndex(projectId: string): ProjectIndexRow {
    const row = this.options.db
      .prepare('SELECT * FROM project_index WHERE project_id = ?')
      .get<ProjectIndexRow>(projectId)
    if (!row) throw new AppError('NOT_FOUND', `Project ${projectId} is not in the project index`)
    return row
  }

  private requireTrash(projectId: string): TrashRow {
    const row = this.options.db
      .prepare('SELECT * FROM trash_entries WHERE project_id = ?')
      .get<TrashRow>(projectId)
    if (!row) throw new AppError('NOT_FOUND', `Project ${projectId} is not in trash`)
    return row
  }

  private assertDirectoryExists(projectId: string, path: string): void {
    if (!existsSync(path)) {
      throw new AppError('IO_ERROR', `Project directory is missing at ${path}`, {
        projectId,
        path
      })
    }
  }

  private assertProjectDatabaseExists(projectId: string, projectPath: string): void {
    const databasePath = join(projectPath, 'project.sqlite')
    if (!existsSync(databasePath)) {
      throw new AppError('IO_ERROR', `Project database is missing at ${databasePath}`, {
        projectId,
        path: databasePath
      })
    }
  }

  private insertIndex(input: {
    id: string
    name: string
    slug: string
    path: string
    createdAt: string
  }): void {
    this.options.db
      .prepare(
        `INSERT INTO project_index (project_id, name, slug, path, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(input.id, input.name, input.slug, input.path, input.createdAt)
  }

  private moveDirectory(source: string, destination: string): void {
    mkdirSync(dirname(destination), { recursive: true })
    try {
      renameSync(source, destination)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EXDEV')) throw error
      cpSync(source, destination, { recursive: true, errorOnExist: true })
      rmSync(source, { recursive: true })
    }
  }

  private availableRestorePath(originalPath: string): string {
    if (!existsSync(originalPath)) return originalPath
    let suffix = 1
    while (existsSync(`${originalPath}-restored-${suffix}`)) suffix += 1
    return `${originalPath}-restored-${suffix}`
  }
}
