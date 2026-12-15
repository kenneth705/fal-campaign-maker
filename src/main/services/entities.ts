import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { AssetRevision } from '@shared/domain/media'
import type {
  EntityView,
  EntityViewMetadata,
  EntityWithViews,
  ReferenceEntity,
  ReferenceEntityType
} from '@shared/domain/entities'
import { AppError, type IpcErrorCode } from '@shared/ipc/envelope'
import { initialKeys, keyBetween } from '@shared/util/order-key'
import type { Database } from '../db/driver'
import { addRevision } from '../media/ingest'
import { MediaRepository } from '../repositories/media'
import type { Logger } from './logger'
import type { MediaService } from './media'
import type { ProjectSessionService } from './project-session'

interface EntityRow {
  id: string
  project_id: string
  type: ReferenceEntityType
  name: string
  description: string
  color: string | null
  default_view_id: string | null
  created_at: string
  updated_at: string
}

interface ViewRow {
  id: string
  entity_id: string
  label: string
  metadata: string | null
  active_revision_id: string | null
  order_key: string
  created_at: string
  updated_at: string
}

interface BindingRow {
  id: string
  owner_type: string
  owner_id: string
  role: string
}

export interface EntityServiceOptions {
  session: ProjectSessionService
  media: MediaService
  logger: Logger
}

function toEntity(row: EntityRow): ReferenceEntity {
  return {
    id: row.id,
    projectId: row.project_id,
    type: row.type,
    name: row.name,
    description: row.description,
    color: row.color,
    defaultViewId: row.default_view_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function toView(row: ViewRow): EntityView {
  const metadata: EntityViewMetadata = {}
  if (row.metadata) {
    try {
      const parsed = JSON.parse(row.metadata) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const source = parsed as Record<string, unknown>
        for (const key of ['angle', 'pose', 'expression', 'costume', 'notes'] as const) {
          if (typeof source[key] === 'string') metadata[key] = source[key]
        }
      }
    } catch {
      // Treat malformed legacy metadata as empty rather than breaking the library.
    }
  }
  return {
    id: row.id,
    entityId: row.entity_id,
    label: row.label,
    metadata,
    activeRevisionId: row.active_revision_id,
    orderKey: row.order_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

export class EntityService {
  constructor(private readonly options: EntityServiceOptions) {}

  list(projectId: string, type: ReferenceEntityType): EntityWithViews[] {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const entities = db
      .prepare('SELECT * FROM entities WHERE project_id = ? AND type = ? ORDER BY created_at, id')
      .all<EntityRow>(projectId, type)
    const views = db
      .prepare(
        `SELECT ev.* FROM entity_views ev
         JOIN entities e ON e.id = ev.entity_id
         WHERE e.project_id = ? AND e.type = ?
         ORDER BY ev.order_key, ev.id`
      )
      .all<ViewRow>(projectId, type)
    const viewsByEntity = new Map<string, EntityView[]>()
    for (const row of views) {
      const view = toView(row)
      const siblings = viewsByEntity.get(view.entityId) ?? []
      siblings.push(view)
      viewsByEntity.set(view.entityId, siblings)
    }
    return entities.map((row) => ({ entity: toEntity(row), views: viewsByEntity.get(row.id) ?? [] }))
  }

  create(
    projectId: string,
    type: ReferenceEntityType,
    name: string,
    description = ''
  ): EntityWithViews {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const entityId = randomUUID()
    const viewId = randomUUID()
    const timestamp = new Date().toISOString()
    const validName = this.validRequired(name, 'Entity name')
    const label = type === 'character' ? 'Front' : 'Main'
    db.transaction(() => {
      db.prepare(
        `INSERT INTO entities
           (id, project_id, type, name, description, default_view_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`
      ).run(entityId, projectId, type, validName, description.trim(), timestamp, timestamp)
      db.prepare(
        `INSERT INTO entity_views
           (id, entity_id, label, metadata, active_revision_id, order_key, created_at, updated_at)
         VALUES (?, ?, ?, '{}', NULL, ?, ?, ?)`
      ).run(viewId, entityId, label, initialKeys(1)[0], timestamp, timestamp)
      db.prepare('UPDATE entities SET default_view_id = ? WHERE id = ?').run(viewId, entityId)
      this.touchProject(db, projectId, timestamp)
    })
    this.options.logger.debug('Reference entity created', { projectId, entityId, type })
    return this.getEntityWithViews(db, projectId, entityId)
  }

  rename(projectId: string, entityId: string, name: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const timestamp = new Date().toISOString()
    db.transaction(() => {
      this.updateRequired(
        db
          .prepare(
            'UPDATE entities SET name = ?, updated_at = ? WHERE id = ? AND project_id = ?'
          )
          .run(this.validRequired(name, 'Entity name'), timestamp, entityId, projectId).changes,
        'Entity',
        entityId
      )
      this.touchProject(db, projectId, timestamp)
    })
  }

  setColor(projectId: string, entityId: string, color: string | null): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const timestamp = new Date().toISOString()
    db.transaction(() => {
      this.updateRequired(
        db
          .prepare('UPDATE entities SET color = ?, updated_at = ? WHERE id = ? AND project_id = ?')
          .run(color, timestamp, entityId, projectId).changes,
        'Entity',
        entityId
      )
      this.touchProject(db, projectId, timestamp)
    })
  }

  setDescription(projectId: string, entityId: string, description: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const timestamp = new Date().toISOString()
    db.transaction(() => {
      this.updateRequired(
        db
          .prepare(
            `UPDATE entities SET description = ?, updated_at = ?
             WHERE id = ? AND project_id = ?`
          )
          .run(description.trim(), timestamp, entityId, projectId).changes,
        'Entity',
        entityId
      )
      this.touchProject(db, projectId, timestamp)
    })
  }

  delete(projectId: string, entityId: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    this.requireEntity(db, projectId, entityId)
    const blockers = db
      .prepare(
        `SELECT id, owner_type, owner_id, role FROM reference_bindings
         WHERE source_entity_id = ? ORDER BY order_key, id`
      )
      .all<BindingRow>(entityId)
      .map(this.toBlocker)
    // Prompt mention bindings become queryable in WP2.4 and join this guard there.
    if (blockers.length) {
      throw new AppError('CONFLICT', 'Entity is still referenced', { blockers })
    }
    const timestamp = new Date().toISOString()
    db.transaction(() => {
      // Break the entity/view FK cycle; the entity delete then cascades view rows only.
      db.prepare('UPDATE entities SET default_view_id = NULL WHERE id = ?').run(entityId)
      db.prepare('DELETE FROM entities WHERE id = ? AND project_id = ?').run(entityId, projectId)
      this.touchProject(db, projectId, timestamp)
    })
  }

  addView(
    projectId: string,
    entityId: string,
    label: string,
    metadata: EntityViewMetadata = {}
  ): EntityView {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    this.requireEntity(db, projectId, entityId)
    const lastKey = db
      .prepare('SELECT order_key FROM entity_views WHERE entity_id = ? ORDER BY order_key DESC, id DESC')
      .get<{ order_key: string }>(entityId)?.order_key
    const viewId = randomUUID()
    const timestamp = new Date().toISOString()
    db.transaction(() => {
      db.prepare(
        `INSERT INTO entity_views
           (id, entity_id, label, metadata, active_revision_id, order_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`
      ).run(
        viewId,
        entityId,
        this.validRequired(label, 'View label'),
        JSON.stringify(this.validMetadata(metadata)),
        keyBetween(lastKey ?? null, null),
        timestamp,
        timestamp
      )
      this.touchEntityAndProject(db, projectId, entityId, timestamp)
    })
    return this.requireView(db, projectId, viewId).view
  }

  renameView(projectId: string, viewId: string, label: string): void {
    this.updateView(projectId, viewId, 'label = ?', this.validRequired(label, 'View label'))
  }

  setViewMetadata(projectId: string, viewId: string, metadata: EntityViewMetadata): void {
    this.updateView(projectId, viewId, 'metadata = ?', JSON.stringify(this.validMetadata(metadata)))
  }

  moveView(projectId: string, viewId: string, orderKey: string): void {
    if (!orderKey) throw new AppError('INVALID_INPUT', 'View order key cannot be empty')
    this.updateView(projectId, viewId, 'order_key = ?', orderKey)
  }

  setDefaultView(projectId: string, entityId: string, viewId: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const { view } = this.requireView(db, projectId, viewId)
    if (view.entityId !== entityId) {
      throw new AppError('INVALID_INPUT', 'Default view must belong to the entity')
    }
    const timestamp = new Date().toISOString()
    db.transaction(() => {
      this.updateRequired(
        db
          .prepare(
            `UPDATE entities SET default_view_id = ?, updated_at = ?
             WHERE id = ? AND project_id = ?`
          )
          .run(viewId, timestamp, entityId, projectId).changes,
        'Entity',
        entityId
      )
      this.touchProject(db, projectId, timestamp)
    })
  }

  deleteView(projectId: string, viewId: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const { view, entity } = this.requireView(db, projectId, viewId)
    const blockers = db
      .prepare(
        `SELECT id, owner_type, owner_id, role FROM reference_bindings
         WHERE source_view_id = ? ORDER BY order_key, id`
      )
      .all<BindingRow>(viewId)
      .map(this.toBlocker)
    if (blockers.length) {
      throw new AppError('CONFLICT', 'Entity view is still referenced', { blockers })
    }
    const timestamp = new Date().toISOString()
    db.transaction(() => {
      if (entity.defaultViewId === viewId) {
        const next = db
          .prepare(
            `SELECT id FROM entity_views WHERE entity_id = ? AND id <> ?
             ORDER BY order_key, id LIMIT 1`
          )
          .get<{ id: string }>(entity.id, viewId)
        db.prepare('UPDATE entities SET default_view_id = ? WHERE id = ?').run(next?.id ?? null, entity.id)
      }
      db.prepare('DELETE FROM entity_views WHERE id = ?').run(view.id)
      this.touchEntityAndProject(db, projectId, entity.id, timestamp)
    })
  }

  async uploadViewImage(
    projectId: string,
    viewId: string,
    sourcePath: string,
    options: { activate?: boolean } = {}
  ): Promise<{ view: EntityView; revision: AssetRevision }> {
    if (!isAbsolute(sourcePath)) {
      throw new AppError('INVALID_INPUT', 'Entity view image path must be absolute', { sourcePath })
    }
    const context = this.options.session.getOpenProjectContext(projectId)
    const current = this.requireView(context.db, projectId, viewId)
    const displayName = `${current.entity.name} — ${current.view.label}`
    let revision: AssetRevision
    if (!current.view.activeRevisionId) {
      const [result] = await this.options.media.importFiles(projectId, [sourcePath])
      if (!result?.ok || !result.asset) {
        const error = result?.error
        throw new AppError(
          (error?.code ?? 'IO_ERROR') as IpcErrorCode,
          error?.message ?? 'Image import failed',
          error?.details
        )
      }
      if (result.asset.kind !== 'image') {
        await this.options.media.permanentlyDeleteAsset(projectId, result.asset.id)
        throw new AppError('INVALID_INPUT', 'Entity view uploads must be images')
      }
      this.options.media.renameAsset(projectId, result.asset.id, displayName)
      const repository = new MediaRepository(context.db)
      revision = repository.getRevision(result.asset.activeRevisionId) as AssetRevision
    } else {
      const lineage = context.db
        .prepare(
          `SELECT r.asset_id FROM asset_revisions r
           JOIN assets a ON a.id = r.asset_id
           WHERE r.id = ? AND a.project_id = ?`
        )
        .get<{ asset_id: string }>(current.view.activeRevisionId, projectId)
      if (!lineage) throw new AppError('CONFLICT', 'View active revision is missing')
      const added = await addRevision({}, {
        projectId,
        projectDb: context.db,
        projectPath: context.projectPath,
        sourcePath,
        assetId: lineage.asset_id
      })
      revision = added.revision
    }
    // A reviewed production copy can defer activation until its caller has
    // revalidated the current view and portrait after asynchronous file I/O.
    if (options.activate === false)
      return { view: this.requireView(context.db, projectId, viewId).view, revision }
    const timestamp = new Date().toISOString()
    context.db.transaction(() => {
      this.updateRequired(
        context.db
          .prepare('UPDATE entity_views SET active_revision_id = ?, updated_at = ? WHERE id = ?')
          .run(revision.id, timestamp, viewId).changes,
        'Entity view',
        viewId
      )
      this.touchEntityAndProject(context.db, projectId, current.entity.id, timestamp)
    })
    return { view: this.requireView(context.db, projectId, viewId).view, revision }
  }

  // "From media" on a view: adopt an image that is already in the project's
  // media library. Resolving the revision to its file and reusing
  // uploadViewImage keeps ONE lineage rule — a view owns its own asset, so the
  // adopted image lands as a new revision (a take) on that asset instead of
  // repointing the view at a foreign lineage, which setViewActiveRevision
  // rightly refuses. An empty view therefore gets its own copy of the image,
  // exactly as Upload does.
  async adoptViewImageFromMedia(
    projectId: string,
    viewId: string,
    revisionId: string,
    options: { activate?: boolean } = {}
  ): Promise<{ view: EntityView; revision: AssetRevision }> {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const repository = new MediaRepository(db)
    const source = repository.getRevision(revisionId)
    const asset = source ? repository.getAsset(source.assetId) : undefined
    if (!source || !asset || asset.projectId !== projectId) {
      throw new AppError('NOT_FOUND', `Media revision ${revisionId} was not found`)
    }
    if (asset.kind !== 'image') {
      throw new AppError('INVALID_INPUT', 'Entity view images must be image media', {
        kind: asset.kind
      })
    }
    const file = this.options.media.getRevisionFile(projectId, revisionId)
    return this.uploadViewImage(projectId, viewId, file.absolutePath, options)
  }

  setViewActiveRevision(projectId: string, viewId: string, revisionId: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const current = this.requireView(db, projectId, viewId)
    const requested = db
      .prepare(
        `SELECT r.asset_id FROM asset_revisions r
         JOIN assets a ON a.id = r.asset_id
         WHERE r.id = ? AND a.project_id = ?`
      )
      .get<{ asset_id: string }>(revisionId, projectId)
    if (!requested) throw new AppError('NOT_FOUND', `Media revision ${revisionId} was not found`)
    if (!current.view.activeRevisionId) {
      throw new AppError('CONFLICT', 'Entity view has no asset lineage')
    }
    const active = db
      .prepare('SELECT asset_id FROM asset_revisions WHERE id = ?')
      .get<{ asset_id: string }>(current.view.activeRevisionId)
    if (!active || active.asset_id !== requested.asset_id) {
      throw new AppError('CONFLICT', 'Revision does not belong to the view asset lineage')
    }
    this.updateView(projectId, viewId, 'active_revision_id = ?', revisionId)
  }

  private getEntityWithViews(db: Database, projectId: string, entityId: string): EntityWithViews {
    const entity = this.requireEntity(db, projectId, entityId)
    const views = db
      .prepare('SELECT * FROM entity_views WHERE entity_id = ? ORDER BY order_key, id')
      .all<ViewRow>(entityId)
      .map(toView)
    return { entity, views }
  }

  private requireEntity(db: Database, projectId: string, entityId: string): ReferenceEntity {
    const row = db
      .prepare('SELECT * FROM entities WHERE id = ? AND project_id = ?')
      .get<EntityRow>(entityId, projectId)
    if (!row) throw new AppError('NOT_FOUND', `Entity ${entityId} was not found`)
    return toEntity(row)
  }

  private requireView(
    db: Database,
    projectId: string,
    viewId: string
  ): { view: EntityView; entity: ReferenceEntity } {
    const row = db
      .prepare(
        `SELECT ev.* FROM entity_views ev JOIN entities e ON e.id = ev.entity_id
         WHERE ev.id = ? AND e.project_id = ?`
      )
      .get<ViewRow>(viewId, projectId)
    if (!row) throw new AppError('NOT_FOUND', `Entity view ${viewId} was not found`)
    return { view: toView(row), entity: this.requireEntity(db, projectId, row.entity_id) }
  }

  private updateView(projectId: string, viewId: string, assignment: string, value: unknown): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const { entity } = this.requireView(db, projectId, viewId)
    const timestamp = new Date().toISOString()
    db.transaction(() => {
      db.prepare(`UPDATE entity_views SET ${assignment}, updated_at = ? WHERE id = ?`).run(
        value,
        timestamp,
        viewId
      )
      this.touchEntityAndProject(db, projectId, entity.id, timestamp)
    })
  }

  private touchEntityAndProject(
    db: Database,
    projectId: string,
    entityId: string,
    timestamp: string
  ): void {
    db.prepare('UPDATE entities SET updated_at = ? WHERE id = ? AND project_id = ?').run(
      timestamp,
      entityId,
      projectId
    )
    this.touchProject(db, projectId, timestamp)
  }

  private touchProject(db: Database, projectId: string, timestamp: string): void {
    db.prepare('UPDATE project_meta SET updated_at = ? WHERE id = ?').run(timestamp, projectId)
  }

  private validRequired(value: string, label: string): string {
    const trimmed = value.trim()
    if (!trimmed) throw new AppError('INVALID_INPUT', `${label} cannot be empty`)
    return trimmed
  }

  private validMetadata(metadata: EntityViewMetadata): EntityViewMetadata {
    const valid: EntityViewMetadata = {}
    for (const key of ['angle', 'pose', 'expression', 'costume', 'notes'] as const) {
      const value = metadata[key]
      if (value !== undefined) {
        if (typeof value !== 'string') {
          throw new AppError('INVALID_INPUT', `View metadata ${key} must be a string`)
        }
        valid[key] = value
      }
    }
    return valid
  }

  private updateRequired(changes: number, label: string, id: string): void {
    if (changes === 0) throw new AppError('NOT_FOUND', `${label} ${id} was not found`)
  }

  private readonly toBlocker = (row: BindingRow): Record<string, string> => ({
    id: row.id,
    ownerType: row.owner_type,
    ownerId: row.owner_id,
    role: row.role
  })
}
