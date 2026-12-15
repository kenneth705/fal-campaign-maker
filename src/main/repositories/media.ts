import type { Asset, AssetRevision, AssetWithRevisions } from '@shared/domain/media'
import { AppError } from '@shared/ipc/envelope'
import type { Database } from '../db/driver'

export interface AssetRow {
  id: string
  project_id: string
  kind: Asset['kind']
  display_name: string
  origin: Asset['origin']
  active_revision_id: string | null
  created_at: string
  updated_at: string
}

export interface AssetRevisionRow {
  id: string
  asset_id: string
  version: number
  relative_path: string
  mime_type: string
  checksum: string
  byte_size: number
  width: number | null
  height: number | null
  duration_seconds: number | null
  fps: number | null
  has_audio: number | null
  thumbnail_relative_path: string | null
  provenance: string | null
  created_at: string
}

export function toAsset(row: AssetRow): Asset {
  if (!row.active_revision_id) {
    throw new AppError('CONFLICT', `Asset ${row.id} has no active revision`)
  }
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    displayName: row.display_name,
    origin: row.origin,
    activeRevisionId: row.active_revision_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

export function toRevision(row: AssetRevisionRow): AssetRevision {
  return {
    id: row.id,
    assetId: row.asset_id,
    version: row.version,
    relativePath: row.relative_path,
    mimeType: row.mime_type,
    checksum: row.checksum,
    byteSize: row.byte_size,
    ...(row.width === null ? {} : { width: row.width }),
    ...(row.height === null ? {} : { height: row.height }),
    ...(row.duration_seconds === null ? {} : { durationSeconds: row.duration_seconds }),
    ...(row.fps === null ? {} : { fps: row.fps }),
    ...(row.has_audio === null ? {} : { hasAudio: Boolean(row.has_audio) }),
    ...(row.thumbnail_relative_path === null
      ? {}
      : { thumbnailRelativePath: row.thumbnail_relative_path }),
    ...(parseProvenance(row.provenance) ?? {}),
    createdAt: row.created_at
  }
}

function parseProvenance(raw: string | null): { provenance: Record<string, unknown> } | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? { provenance: parsed } : null
  } catch {
    return null
  }
}

export class MediaRepository {
  constructor(private readonly db: Database) {}

  getAsset(assetId: string): Asset | undefined {
    const row = this.db.prepare('SELECT * FROM assets WHERE id = ?').get<AssetRow>(assetId)
    return row ? toAsset(row) : undefined
  }

  getRevision(revisionId: string): AssetRevision | undefined {
    const row = this.db
      .prepare('SELECT * FROM asset_revisions WHERE id = ?')
      .get<AssetRevisionRow>(revisionId)
    return row ? toRevision(row) : undefined
  }

  list(projectId: string): AssetWithRevisions[] {
    const assets = this.db
      .prepare('SELECT * FROM assets WHERE project_id = ? ORDER BY created_at DESC, id DESC')
      .all<AssetRow>(projectId)
    const revisionStatement = this.db.prepare(
      'SELECT * FROM asset_revisions WHERE asset_id = ? ORDER BY version DESC'
    )
    return assets.map((row) => {
      const asset = toAsset(row)
      const revisions = revisionStatement.all<AssetRevisionRow>(asset.id).map(toRevision)
      const activeRevision = revisions.find(({ id }) => id === asset.activeRevisionId)
      if (!activeRevision) {
        throw new AppError('CONFLICT', `Asset ${asset.id} has a missing active revision`)
      }
      return { asset, revisions, activeRevision }
    })
  }
}
