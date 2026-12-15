import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, opendir, rename, rm, stat } from 'node:fs/promises'
import { dirname, join, posix, relative, sep } from 'node:path'
import { Transform } from 'node:stream'
import { finished } from 'node:stream/promises'
import { ZipFile } from 'yazl'
import { AppError } from '@shared/ipc/envelope'
import { openDatabase, type Database } from '../db/driver'
import { projectMigrations } from '../db/project'
import type { Logger } from '../services/logger'
import type { ProjectService } from '../services/projects'

export interface PackageManifest {
  format: 'fal-movie-maker'
  schemaVersion: number
  appVersion: string
  projectId: string
  projectName: string
  createdAt: string
  assetCount: number
  checksums: Record<string, string>
}

export interface ExportPackageOptions {
  outputPath: string
  includeRenders: boolean
}

export interface PackageExportDependencies {
  projects: ProjectService
  licensesPath: string
  appVersion: string
  logger: Logger
  now?: () => Date
}

interface ProvenanceRow {
  provenance: string | null
}

interface Snapshot {
  endpointId: string
  endpointFingerprint: string
  schemaFingerprint: string
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function regularFiles(root: string): Promise<string[]> {
  const files: string[] = []
  let rootStat
  try {
    rootStat = await lstat(root)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return files
    throw error
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return files

  const walk = async (directory: string): Promise<void> => {
    const entries = []
    for await (const entry of await opendir(directory)) entries.push(entry)
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      const path = join(directory, entry.name)
      const info = await lstat(path)
      if (info.isSymbolicLink()) continue
      if (info.isDirectory()) await walk(path)
      else if (info.isFile()) files.push(path)
    }
  }
  await walk(root)
  return files
}

function archiveRelative(root: string, filePath: string): string {
  return relative(root, filePath).split(sep).join(posix.sep)
}

function modelSnapshots(db: Database): Snapshot[] {
  const rows = db.prepare('SELECT provenance FROM asset_revisions').all<ProvenanceRow>()
  const snapshots = new Map<string, Snapshot>()
  for (const row of rows) {
    if (!row.provenance) continue
    try {
      const provenance = JSON.parse(row.provenance) as Record<string, unknown>
      const endpointId = provenance['endpointId']
      const schemaFingerprint = provenance['endpointSchemaFingerprint']
      if (typeof endpointId !== 'string' || typeof schemaFingerprint !== 'string') continue
      const key = `${endpointId}\0${schemaFingerprint}`
      snapshots.set(key, {
        endpointId,
        endpointFingerprint: createHash('sha256').update(endpointId).digest('hex'),
        schemaFingerprint
      })
    } catch {
      // Malformed historical provenance remains in the project database, but
      // cannot contribute a trustworthy catalog snapshot.
    }
  }
  return [...snapshots.values()].sort(
    (left, right) =>
      left.endpointId.localeCompare(right.endpointId) ||
      left.schemaFingerprint.localeCompare(right.schemaFingerprint)
  )
}

/** Streams an allowlisted project package to a sibling temp file, then renames it atomically. */
export async function exportPackage(
  deps: PackageExportDependencies,
  projectId: string,
  opts: ExportPackageOptions
): Promise<string> {
  const project = deps.projects.open(projectId)
  const projectPath = deps.projects.getPath(projectId)
  const databasePath = join(projectPath, 'project.sqlite')
  const schemaVersion = projectMigrations.at(-1)?.version ?? 0
  const outputPath = opts.outputPath.endsWith('.falmm')
    ? opts.outputPath
    : `${opts.outputPath}.falmm`
  const tempPath = `${outputPath}.${process.pid}.${Date.now()}.part`
  let projectDb: Database | undefined

  try {
    // Checkpoint before the database file is handed to the archive stream so
    // all durable state is represented without shipping WAL/SHM files.
    projectDb = openDatabase(databasePath)
    projectDb.pragma('wal_checkpoint(TRUNCATE)')
    const assetCount =
      projectDb.prepare('SELECT COUNT(*) AS count FROM assets').get<{ count: number }>()?.count ?? 0
    const snapshots = modelSnapshots(projectDb)
    projectDb.close()
    projectDb = undefined

    const selectedFiles: Array<{ source: string; archivePath: string }> = [
      { source: databasePath, archivePath: 'project/project.sqlite' }
    ]
    const projectDirectories = ['media', 'thumbnails', 'waveforms', 'proxies']
    if (opts.includeRenders) projectDirectories.push('renders')
    for (const directory of projectDirectories) {
      const root = join(projectPath, directory)
      for (const source of await regularFiles(root)) {
        selectedFiles.push({
          source,
          archivePath: posix.join('project', directory, archiveRelative(root, source))
        })
      }
    }
    const licenseFiles = await regularFiles(deps.licensesPath)
    if (licenseFiles.length === 0) {
      throw new AppError('IO_ERROR', 'Required package licenses are missing', {
        path: deps.licensesPath
      })
    }
    for (const source of licenseFiles) {
      selectedFiles.push({
        source,
        archivePath: posix.join('licenses', archiveRelative(deps.licensesPath, source))
      })
    }

    await mkdir(dirname(outputPath), { recursive: true })
    const zip = new ZipFile()
    const destination = createWriteStream(tempPath, { flags: 'wx' })
    zip.outputStream.pipe(destination)
    zip.outputStream.once('error', (error) => destination.destroy(error))
    const checksums: Record<string, string> = {}
    const hashing: Promise<void>[] = []

    for (const file of selectedFiles) {
      const fileStat = await stat(file.source)
      const hash = createHash('sha256')
      const input = createReadStream(file.source)
      hashing.push(
        new Promise<void>((resolveHash, rejectHash) => {
          const hashingStream = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              hash.update(chunk)
              callback(null, chunk)
            },
            flush(callback) {
              checksums[file.archivePath] = hash.digest('hex')
              resolveHash()
              callback()
            }
          })
          input.once('error', rejectHash)
          hashingStream.once('error', rejectHash)
          input.pipe(hashingStream)
          zip.addReadStream(hashingStream, file.archivePath, {
            size: fileStat.size,
            mtime: fileStat.mtime
          })
        })
      )
    }

    const snapshotBuffer = Buffer.from(`${JSON.stringify(snapshots, null, 2)}\n`)
    checksums['catalog/model-snapshots.json'] = createHash('sha256')
      .update(snapshotBuffer)
      .digest('hex')
    zip.addBuffer(snapshotBuffer, 'catalog/model-snapshots.json')

    await Promise.all(hashing)
    const checksumsBuffer = Buffer.from(`${JSON.stringify(checksums, null, 2)}\n`)
    zip.addBuffer(checksumsBuffer, 'checksums.json')
    const manifest: PackageManifest = {
      format: 'fal-movie-maker',
      schemaVersion,
      appVersion: deps.appVersion,
      projectId,
      projectName: project.name,
      createdAt: (deps.now ?? (() => new Date()))().toISOString(),
      assetCount,
      checksums
    }
    // The manifest is deliberately the final ZIP entry: all streamed hashes
    // are known before it is serialized.
    zip.addBuffer(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`), 'manifest.json')
    zip.end()
    await finished(destination)
    await rename(tempPath, outputPath)
    deps.logger.info('Project package exported', { projectId, path: outputPath, assetCount })
    return outputPath
  } catch (error) {
    projectDb?.close()
    await rm(tempPath, { force: true }).catch(() => undefined)
    if (error instanceof AppError) throw error
    throw new AppError('IO_ERROR', 'Failed to export project package', {
      projectId,
      path: outputPath,
      cause: errorMessage(error)
    })
  }
}
