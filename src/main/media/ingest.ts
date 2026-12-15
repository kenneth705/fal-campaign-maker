import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { basename, extname, join, posix } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { Asset, AssetOrigin, AssetRevision, MediaKind } from '@shared/domain/media'
import { AppError } from '@shared/ipc/envelope'
import type { Database } from '../db/driver'
import { MediaRepository } from '../repositories/media'
import { probeMedia, type MediaProbe } from './probe'
import { createThumbnail } from './thumbnails'

export interface IngestDependencies {
  probeMedia?: (path: string) => Promise<MediaProbe>
  createThumbnail?: typeof createThumbnail
  uuid?: () => string
  now?: () => Date
}

export interface IngestOptions {
  projectId: string
  projectDb: Database
  projectPath: string
  sourcePath: string
  origin: AssetOrigin
  displayName?: string
  provenance?: Record<string, unknown>
}

export interface AddRevisionOptions extends Omit<IngestOptions, 'origin' | 'displayName'> {
  assetId: string
}

interface CopiedFile {
  checksum: string
  byteSize: number
}

function mediaDirectory(kind: MediaKind): string {
  return kind === 'image' ? 'images' : kind
}

function extensionFor(sourcePath: string, probe: MediaProbe): string {
  const extension = extname(sourcePath).toLowerCase()
  if (/^\.[a-z0-9]{1,10}$/.test(extension)) return extension
  const fallback: Record<string, string> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'audio/wav': '.wav',
    'audio/mpeg': '.mp3',
    'audio/ogg': '.ogg',
    'audio/flac': '.flac',
    'video/webm': '.webm',
    'video/quicktime': '.mov'
  }
  return fallback[probe.mimeType] ?? (probe.kind === 'video' ? '.mp4' : '.m4a')
}

async function copyAndChecksum(source: string, destination: string): Promise<CopiedFile> {
  const sourceStat = await stat(source)
  if (!sourceStat.isFile()) throw new AppError('INVALID_INPUT', 'Media source must be a file')
  const hash = createHash('sha256')
  const input = createReadStream(source)
  input.on('data', (chunk: string | Buffer) => hash.update(chunk))
  await pipeline(input, createWriteStream(destination, { flags: 'wx' }))
  const destinationStat = await stat(destination)
  if (destinationStat.size !== sourceStat.size) {
    throw new AppError('IO_ERROR', 'Media copy size verification failed', {
      expected: sourceStat.size,
      actual: destinationStat.size
    })
  }
  return { checksum: hash.digest('hex'), byteSize: destinationStat.size }
}

function insertRevision(
  db: Database,
  revisionId: string,
  assetId: string,
  version: number,
  relativePath: string,
  thumbnailRelativePath: string | undefined,
  probe: MediaProbe,
  copied: CopiedFile,
  timestamp: string,
  provenance?: Record<string, unknown>
): void {
  db.prepare(
    `INSERT INTO asset_revisions (
       id, asset_id, version, relative_path, mime_type, checksum, byte_size,
       width, height, duration_seconds, fps, has_audio, thumbnail_relative_path,
       provenance, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    revisionId,
    assetId,
    version,
    relativePath,
    probe.mimeType,
    copied.checksum,
    copied.byteSize,
    probe.width ?? null,
    probe.height ?? null,
    probe.durationSeconds ?? null,
    probe.fps ?? null,
    probe.hasAudio === undefined ? null : Number(probe.hasAudio),
    thumbnailRelativePath ?? null,
    provenance ? JSON.stringify(provenance) : null,
    timestamp
  )
}

async function stageRevision(
  deps: Required<IngestDependencies>,
  opts: Pick<IngestOptions, 'projectPath' | 'sourcePath'>,
  assetId: string,
  revisionId: string,
  version: number,
  expectedKind?: MediaKind
): Promise<{
  probe: MediaProbe
  copied: CopiedFile
  relativePath: string
  finalPath: string
  thumbnailRelativePath?: string
  thumbnailPath?: string
  tempPath: string
}> {
  const probe = await deps.probeMedia(opts.sourcePath)
  if (expectedKind && probe.kind !== expectedKind) {
    throw new AppError('INVALID_INPUT', `Revision must be ${expectedKind} media`, {
      actualKind: probe.kind
    })
  }
  const tempPath = join(opts.projectPath, 'temp', `${deps.uuid()}.part`)
  const relativePath = posix.join(
    'media',
    mediaDirectory(probe.kind),
    `${assetId}-v${version}${extensionFor(opts.sourcePath, probe)}`
  )
  const finalPath = join(opts.projectPath, ...relativePath.split('/'))
  const thumbnailRelativePath = posix.join('thumbnails', `${revisionId}.png`)
  const thumbnailPath = join(opts.projectPath, 'thumbnails', `${revisionId}.png`)
  try {
    await mkdir(join(opts.projectPath, 'temp'), { recursive: true })
    const copied = await copyAndChecksum(opts.sourcePath, tempPath)
    await mkdir(join(opts.projectPath, 'media', mediaDirectory(probe.kind)), { recursive: true })
    await rename(tempPath, finalPath)

    if (probe.kind === 'audio') {
      return { probe, copied, relativePath, finalPath, tempPath }
    }
    await deps.createThumbnail({ source: finalPath, kind: probe.kind, outPath: thumbnailPath })
    return {
      probe,
      copied,
      relativePath,
      finalPath,
      thumbnailRelativePath,
      thumbnailPath,
      tempPath
    }
  } catch (error) {
    await Promise.allSettled(
      [tempPath, finalPath, thumbnailPath].map((path) => rm(path, { force: true }))
    )
    throw error
  }
}

function dependencies(deps: IngestDependencies): Required<IngestDependencies> {
  return {
    probeMedia: deps.probeMedia ?? probeMedia,
    createThumbnail: deps.createThumbnail ?? createThumbnail,
    uuid: deps.uuid ?? randomUUID,
    now: deps.now ?? (() => new Date())
  }
}

export async function ingestFile(
  dependencyOverrides: IngestDependencies,
  opts: IngestOptions
): Promise<{ asset: Asset; revision: AssetRevision }> {
  const deps = dependencies(dependencyOverrides)
  const assetId = deps.uuid()
  const revisionId = deps.uuid()
  let staged: Awaited<ReturnType<typeof stageRevision>> | undefined
  try {
    staged = await stageRevision(deps, opts, assetId, revisionId, 1)
    const timestamp = deps.now().toISOString()
    opts.projectDb.transaction(() => {
      opts.projectDb
        .prepare(
          `INSERT INTO assets
             (id, project_id, kind, display_name, origin, active_revision_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`
        )
        .run(
          assetId,
          opts.projectId,
          staged?.probe.kind,
          opts.displayName?.trim() || basename(opts.sourcePath),
          opts.origin,
          timestamp,
          timestamp
        )
      insertRevision(
        opts.projectDb,
        revisionId,
        assetId,
        1,
        staged?.relativePath ?? '',
        staged?.thumbnailRelativePath,
        staged?.probe as MediaProbe,
        staged?.copied as CopiedFile,
        timestamp,
        opts.provenance
      )
      opts.projectDb
        .prepare('UPDATE assets SET active_revision_id = ? WHERE id = ?')
        .run(revisionId, assetId)
    })
    const repository = new MediaRepository(opts.projectDb)
    return {
      asset: repository.getAsset(assetId) as Asset,
      revision: repository.getRevision(revisionId) as AssetRevision
    }
  } catch (error) {
    await Promise.allSettled(
      [staged?.tempPath, staged?.finalPath, staged?.thumbnailPath]
        .filter((path): path is string => Boolean(path))
        .map((path) => rm(path, { force: true }))
    )
    throw error
  }
}

export async function addRevision(
  dependencyOverrides: IngestDependencies,
  opts: AddRevisionOptions
): Promise<{ asset: Asset; revision: AssetRevision }> {
  const deps = dependencies(dependencyOverrides)
  const repository = new MediaRepository(opts.projectDb)
  const existing = repository.getAsset(opts.assetId)
  if (!existing || existing.projectId !== opts.projectId) {
    throw new AppError('NOT_FOUND', `Asset ${opts.assetId} was not found`)
  }
  const version =
    (opts.projectDb
      .prepare('SELECT MAX(version) AS version FROM asset_revisions WHERE asset_id = ?')
      .get<{ version: number | null }>(opts.assetId)?.version ?? 0) + 1
  const revisionId = deps.uuid()
  let staged: Awaited<ReturnType<typeof stageRevision>> | undefined
  try {
    staged = await stageRevision(deps, opts, opts.assetId, revisionId, version, existing.kind)
    const timestamp = deps.now().toISOString()
    opts.projectDb.transaction(() => {
      insertRevision(
        opts.projectDb,
        revisionId,
        opts.assetId,
        version,
        staged?.relativePath ?? '',
        staged?.thumbnailRelativePath,
        staged?.probe as MediaProbe,
        staged?.copied as CopiedFile,
        timestamp
      )
      opts.projectDb
        .prepare('UPDATE assets SET active_revision_id = ?, updated_at = ? WHERE id = ?')
        .run(revisionId, timestamp, opts.assetId)
    })
    return {
      asset: repository.getAsset(opts.assetId) as Asset,
      revision: repository.getRevision(revisionId) as AssetRevision
    }
  } catch (error) {
    await Promise.allSettled(
      [staged?.tempPath, staged?.finalPath, staged?.thumbnailPath]
        .filter((path): path is string => Boolean(path))
        .map((path) => rm(path, { force: true }))
    )
    throw error
  }
}
