import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, rename, rm, statfs } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import { type Entry, openPromise, type ZipFile } from 'yauzl'
import type { ProjectSummary } from '@shared/domain/project'
import { AppError } from '@shared/ipc/envelope'
import { getSchemaVersion, runMigrations } from '../db/migrations'
import { openDatabase, type Database } from '../db/driver'
import { projectMigrations } from '../db/project'
import type { PathAuthorizer } from '../ipc/path-authorization'
import type { Logger } from '../services/logger'
import { slugify } from '../services/slug'
import type { WorkspacePaths } from '../services/workspace'

const checksumSchema = z.string().regex(/^[a-f0-9]{64}$/)
const manifestSchema = z.object({
  format: z.literal('fal-movie-maker'),
  schemaVersion: z.number().int().nonnegative(),
  appVersion: z.string().min(1).max(200),
  projectId: z.string().uuid(),
  projectName: z.string().min(1).max(200),
  createdAt: z.iso.datetime(),
  assetCount: z.number().int().nonnegative(),
  checksums: z.record(z.string(), checksumSchema)
})

interface ImportedMeta {
  id: string
  name: string
  slug: string
  created_at: string
}

export interface PackageImportDependencies {
  workspace: WorkspacePaths
  db: Database
  pathAuthorizer: PathAuthorizer
  logger: Logger
  uuid?: () => string
  statfs?: StatfsFunction
}

export type StatfsResult = {
  bavail: number | bigint
  bsize: number | bigint
}

export type StatfsFunction = (path: string) => Promise<StatfsResult>

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function unsafePackage(details?: unknown): AppError {
  return new AppError('INVALID_INPUT', 'unsafe package', details)
}

export async function precheckDiskSpace(
  workspaceRoot: string,
  uncompressedBytes: number,
  statfsFn: StatfsFunction = statfs
): Promise<void> {
  const filesystem = await statfsFn(workspaceRoot)
  const available = Number(filesystem.bavail) * Number(filesystem.bsize)
  const required = Math.ceil(uncompressedBytes * 1.1)
  if (!Number.isFinite(available) || available < required) {
    throw new AppError('IO_ERROR', 'not enough disk space', { available, required })
  }
}

export function validateEntryPath(fileName: string): void {
  if (
    !fileName ||
    fileName.includes('\0') ||
    isAbsolute(fileName) ||
    fileName.startsWith('/') ||
    fileName.startsWith('\\') ||
    /^[a-zA-Z]:/.test(fileName)
  ) {
    throw unsafePackage({ path: fileName })
  }
  const segments = fileName.split(/[\\/]/)
  if (segments.some((segment) => segment === '..' || segment === '.')) {
    throw unsafePackage({ path: fileName })
  }
}

export function isSymlink(entry: Entry): boolean {
  const mode = entry.externalFileAttributes >>> 16
  return (mode & 0o170000) === 0o120000
}

function allowedEntry(fileName: string): boolean {
  const path = fileName.replaceAll('\\', '/')
  if (path === 'manifest.json' || path === 'checksums.json') return true
  if (path === 'project/project.sqlite' || path === 'catalog/model-snapshots.json') return true
  return (
    /^project\/(media|thumbnails|waveforms|proxies|renders)\//.test(path) ||
    path === 'project/media/' ||
    path === 'project/thumbnails/' ||
    path === 'project/waveforms/' ||
    path === 'project/proxies/' ||
    path === 'project/renders/' ||
    /^licenses\/.+/.test(path)
  )
}

export async function readEntryBuffer(zip: ZipFile, entry: Entry, limit = 20_000_000): Promise<Buffer> {
  if (entry.uncompressedSize > limit) throw unsafePackage({ path: entry.fileName, limit })
  const stream = await zip.openReadStreamPromise(entry)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > limit) {
      stream.destroy()
      throw unsafePackage({ path: entry.fileName, limit })
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

export function parseJson<T>(buffer: Buffer, label: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(buffer.toString('utf8')))
  } catch (error) {
    throw unsafePackage({ file: label, cause: errorMessage(error) })
  }
}

function sameChecksums(left: Record<string, string>, right: Record<string, string>): boolean {
  const leftEntries = Object.entries(left).sort(([a], [b]) => a.localeCompare(b))
  const rightEntries = Object.entries(right).sort(([a], [b]) => a.localeCompare(b))
  return JSON.stringify(leftEntries) === JSON.stringify(rightEntries)
}

function projectIdExists(db: Database, projectId: string): boolean {
  return Boolean(
    db.prepare('SELECT 1 AS present FROM project_index WHERE project_id = ?').get(projectId) ??
    db.prepare('SELECT 1 AS present FROM trash_entries WHERE project_id = ?').get(projectId)
  )
}

function remapProjectId(db: Database, oldId: string, newId: string): void {
  db.transaction(() => {
    // Every current project_id foreign key declares ON UPDATE CASCADE. Updating
    // the root row therefore remaps all project-bearing tables atomically.
    db.prepare('UPDATE project_meta SET id = ? WHERE id = ?').run(newId, oldId)

    // Keep this defensive pass for future project tables that carry a plain
    // project_id column without a foreign key. Identifiers come from SQLite's
    // own catalog and are quoted before interpolation.
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all<{ name: string }>()
    for (const { name } of tables) {
      const identifier = `"${name.replaceAll('"', '""')}"`
      const hasProjectId = db
        .prepare(`PRAGMA table_info(${identifier})`)
        .all<{ name: string }>()
        .some((column) => column.name === 'project_id')
      if (hasProjectId) {
        db.prepare(`UPDATE ${identifier} SET project_id = ? WHERE project_id = ?`).run(newId, oldId)
      }
    }
  })
}

function summaryFrom(input: {
  id: string
  name: string
  slug: string
  path: string
  createdAt: string
  actCount: number
  sceneCount: number
  clipCount: number
}): ProjectSummary {
  return {
    ...input,
    lastOpenedAt: null,
    durationSeconds: 0,
    thumbnailPath: null,
    // A freshly imported package always lands in the active grid.
    archivedAt: null
  }
}

/** Validates and stages the complete archive before moving any project into place. */
export async function importPackage(
  deps: PackageImportDependencies,
  zipPath: string
): Promise<ProjectSummary> {
  const supportedVersion = projectMigrations.at(-1)?.version ?? 0
  const stagingRoot = join(deps.workspace.root, `.falmm-import-${(deps.uuid ?? randomUUID)()}`)
  let zip: ZipFile | undefined
  let projectDb: Database | undefined
  let destination: string | undefined
  let moved = false

  try {
    try {
      zip = await openPromise(zipPath, {
        autoClose: false,
        lazyEntries: true,
        decodeStrings: true,
        validateEntrySizes: true,
        strictFileNames: false
      })
    } catch (error) {
      throw unsafePackage({ cause: errorMessage(error) })
    }

    const entries = new Map<string, Entry>()
    let uncompressedBytes = 0
    try {
      for await (const entry of zip.eachEntry()) {
        validateEntryPath(entry.fileName)
        if (isSymlink(entry) || !allowedEntry(entry.fileName) || entries.has(entry.fileName)) {
          throw unsafePackage({ path: entry.fileName })
        }
        entries.set(entry.fileName, entry)
        uncompressedBytes += entry.uncompressedSize
        if (!Number.isSafeInteger(uncompressedBytes))
          throw unsafePackage({ reason: 'archive too large' })
      }
    } catch (error) {
      if (error instanceof AppError) throw error
      throw unsafePackage({ cause: errorMessage(error) })
    }

    const manifestEntry = entries.get('manifest.json')
    const checksumsEntry = entries.get('checksums.json')
    if (!manifestEntry || !checksumsEntry || !entries.has('project/project.sqlite')) {
      throw unsafePackage({ reason: 'required package files are missing' })
    }
    const manifest = parseJson(
      await readEntryBuffer(zip, manifestEntry),
      'manifest.json',
      manifestSchema
    )
    if (manifest.schemaVersion > supportedVersion) {
      throw new AppError('CONFLICT', 'created by a newer version', {
        schemaVersion: manifest.schemaVersion,
        supportedVersion
      })
    }
    const checksums = parseJson(
      await readEntryBuffer(zip, checksumsEntry),
      'checksums.json',
      z.record(z.string(), checksumSchema)
    )
    if (!sameChecksums(manifest.checksums, checksums)) {
      throw unsafePackage({ reason: 'checksum manifests disagree' })
    }

    const payloadEntries = [...entries.values()].filter(
      (entry) =>
        !entry.fileName.endsWith('/') &&
        entry.fileName !== 'manifest.json' &&
        entry.fileName !== 'checksums.json'
    )
    const payloadNames = new Set(payloadEntries.map((entry) => entry.fileName))
    if (
      Object.keys(checksums).some((path) => !payloadNames.has(path)) ||
      payloadEntries.some((entry) => !Object.hasOwn(checksums, entry.fileName))
    ) {
      throw unsafePackage({ reason: 'package payload is not fully checksummed' })
    }

    await precheckDiskSpace(deps.workspace.root, uncompressedBytes, deps.statfs ?? statfs)
    await mkdir(stagingRoot, { recursive: false })

    for (const entry of payloadEntries) {
      const normalized = entry.fileName.replaceAll('\\', '/')
      const outputPath = join(stagingRoot, ...normalized.split('/'))
      await mkdir(join(outputPath, '..'), { recursive: true })
      const hash = createHash('sha256')
      const input = await zip.openReadStreamPromise(entry)
      const hashingStream = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          hash.update(chunk)
          callback(null, chunk)
        }
      })
      await pipeline(input, hashingStream, createWriteStream(outputPath, { flags: 'wx' }))
      const actual = hash.digest('hex')
      if (actual !== checksums[entry.fileName]) {
        throw new AppError('IO_ERROR', 'Package checksum mismatch', {
          path: entry.fileName,
          expected: checksums[entry.fileName],
          actual
        })
      }
    }

    const stagedProject = join(stagingRoot, 'project')
    const databasePath = join(stagedProject, 'project.sqlite')
    projectDb = openDatabase(databasePath)
    const integrity = projectDb.pragma<Array<{ integrity_check: string }>>('integrity_check')
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
      throw new AppError('IO_ERROR', 'Project database integrity check failed', { integrity })
    }
    const databaseVersion = getSchemaVersion(projectDb)
    if (databaseVersion > supportedVersion) {
      throw new AppError('CONFLICT', 'created by a newer version', {
        schemaVersion: databaseVersion,
        supportedVersion
      })
    }
    if (databaseVersion !== manifest.schemaVersion) {
      throw unsafePackage({
        reason: 'manifest schema version does not match project database',
        manifestVersion: manifest.schemaVersion,
        databaseVersion
      })
    }
    runMigrations(projectDb, projectMigrations, { backupDir: stagingRoot })
    const meta = projectDb
      .prepare('SELECT id, name, slug, created_at FROM project_meta')
      .get<ImportedMeta>()
    if (!meta || meta.id !== manifest.projectId || meta.name !== manifest.projectName) {
      throw unsafePackage({ reason: 'manifest project identity does not match project database' })
    }
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(meta.slug)) {
      throw unsafePackage({ reason: 'project slug is unsafe' })
    }
    const stagedAssetCount =
      projectDb.prepare('SELECT COUNT(*) AS count FROM assets').get<{ count: number }>()?.count ?? 0
    if (stagedAssetCount !== manifest.assetCount) {
      throw unsafePackage({
        reason: 'manifest asset count does not match project database',
        manifestAssetCount: manifest.assetCount,
        databaseAssetCount: stagedAssetCount
      })
    }

    let id = meta.id
    let name = meta.name
    let slug = meta.slug
    const originalDestination = join(deps.workspace.root, `${slug}--${id}`)
    const folderCollision = existsSync(originalDestination)
    if (projectIdExists(deps.db, id) || folderCollision) {
      id = (deps.uuid ?? randomUUID)()
      name = `${name} (imported)`
      slug = slugify(name)
      destination = join(deps.workspace.root, `${slug}--${id}`)
      while (projectIdExists(deps.db, id) || existsSync(destination)) {
        id = (deps.uuid ?? randomUUID)()
        destination = join(deps.workspace.root, `${slug}--${id}`)
      }
      remapProjectId(projectDb, meta.id, id)
    } else {
      destination = originalDestination
    }

    projectDb.transaction(() => {
      projectDb
        ?.prepare(
          'UPDATE project_meta SET name = ?, slug = ?, schema_version = ?, updated_at = ? WHERE id = ?'
        )
        .run(name, slug, supportedVersion, new Date().toISOString(), id)
    })
    const foreignKeyErrors = projectDb.pragma<Array<Record<string, unknown>>>('foreign_key_check')
    if (foreignKeyErrors.length > 0) {
      throw new AppError('IO_ERROR', 'Project database foreign-key check failed', {
        foreignKeyErrors
      })
    }
    const actCount =
      projectDb.prepare('SELECT COUNT(*) AS count FROM acts').get<{ count: number }>()?.count ?? 0
    const sceneCount =
      projectDb.prepare('SELECT COUNT(*) AS count FROM scenes').get<{ count: number }>()?.count ?? 0
    const clipCount =
      projectDb.prepare('SELECT COUNT(*) AS count FROM clip_slots').get<{ count: number }>()
        ?.count ?? 0
    projectDb.pragma('wal_checkpoint(TRUNCATE)')
    projectDb.close()
    projectDb = undefined

    for (const relativePath of [
      'media/images',
      'media/video',
      'media/audio',
      'media/references',
      'media/voices',
      'thumbnails',
      'waveforms',
      'proxies',
      'renders',
      'imports',
      'temp'
    ]) {
      await mkdir(join(stagedProject, relativePath), { recursive: true })
    }

    await rename(stagedProject, destination)
    moved = true
    const summary = summaryFrom({
      id,
      name,
      slug,
      path: destination,
      createdAt: meta.created_at,
      actCount,
      sceneCount,
      clipCount
    })
    try {
      deps.db.transaction(() => {
        deps.db
          .prepare(
            `INSERT INTO project_index
             (project_id, name, slug, path, created_at, act_count, scene_count, clip_count)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(id, name, slug, destination, meta.created_at, actCount, sceneCount, clipCount)
      })
    } catch (error) {
      await rm(destination, { recursive: true, force: true })
      moved = false
      throw error
    }
    deps.pathAuthorizer.addRoot(destination)
    deps.logger.info('Project package imported', {
      sourcePath: zipPath,
      projectId: id,
      path: destination,
      remapped: id !== manifest.projectId
    })
    return summary
  } catch (error) {
    projectDb?.close()
    if (moved && destination)
      await rm(destination, { recursive: true, force: true }).catch(() => undefined)
    if (error instanceof AppError) throw error
    throw new AppError('IO_ERROR', 'Failed to import project package', {
      path: zipPath,
      cause: errorMessage(error)
    })
  } finally {
    zip?.close()
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined)
  }
}
