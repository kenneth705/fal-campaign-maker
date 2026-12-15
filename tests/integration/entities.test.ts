import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { configureFfmpeg, runFfmpeg } from '@main/media/ffmpeg'
import { SettingsRepository } from '@main/repositories/settings'
import { EntityService } from '@main/services/entities'
import { createLogger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import { AppError } from '@shared/ipc/envelope'
import { keyBetween } from '@shared/util/order-key'

let fixtureRoot: string
let firstImage: string
let secondImage: string
let clipVideo: string

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = mkdtempSync(join(tmpdir(), 'falmm-entity-fixtures-'))
  firstImage = join(fixtureRoot, 'first.png')
  secondImage = join(fixtureRoot, 'second.png')
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=blue:size=64x48',
    '-frames:v',
    '1',
    '-threads',
    '1',
    firstImage
  ])
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=red:size=64x48',
    '-frames:v',
    '1',
    '-threads',
    '1',
    secondImage
  ])
  clipVideo = join(fixtureRoot, 'clip.mp4')
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=green:size=64x48:rate=10:duration=0.4',
    '-pix_fmt',
    'yuv420p',
    '-threads',
    '1',
    clipVideo
  ])
})

afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }))

describe('reference entities backend', () => {
  let root: string
  let globalDb: Database
  let projectDb: Database
  let session: ProjectSessionService
  let media: MediaService
  let entities: EntityService
  let projectId: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-entities-test-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    const pathAuthorizer = new PathAuthorizer()
    pathAuthorizer.addRoot(fixtureRoot)
    const logger = createLogger({ dir: workspace.logsDir, name: 'entities-test' })
    const projects = new ProjectService({
      workspace,
      db: globalDb,
      settings: new SettingsRepository(globalDb),
      logger,
      pathAuthorizer
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Entities').id
    projects.open(projectId)
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
    media = new MediaService({ session, pathAuthorizer, logger })
    entities = new EntityService({ session, media, logger })
  })

  afterEach(() => {
    session.close()
    globalDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('creates, lists, and round-trips a prop with its default view', () => {
    const created = entities.create(
      projectId,
      'prop',
      'Brass Key',
      'A salt-worn brass key with a split bow.'
    )

    expect(created.entity).toMatchObject({
      projectId,
      type: 'prop',
      name: 'Brass Key',
      description: 'A salt-worn brass key with a split bow.'
    })
    expect(created.views).toEqual([
      expect.objectContaining({ entityId: created.entity.id, label: 'Main' })
    ])
    expect(created.entity.defaultViewId).toBe(created.views[0]?.id)
    expect(entities.list(projectId, 'prop')).toEqual([created])
    expect(entities.list(projectId, 'character')).toEqual([])
    expect(entities.list(projectId, 'location')).toEqual([])
  })

  it('manages ordered character views, revision lineage, guarded deletion, and retained media', async () => {
    const created = entities.create(projectId, 'character', '  Rowan  ', 'Lead')
    expect(created.entity).toMatchObject({ name: 'Rowan', type: 'character', description: 'Lead' })
    expect(created.views).toHaveLength(1)
    expect(created.views[0]?.label).toBe('Front')
    expect(created.entity.defaultViewId).toBe(created.views[0]?.id)

    const front = created.views[0]!
    const added = entities.addView(projectId, created.entity.id, 'Side')
    entities.renameView(projectId, added.id, 'Profile')
    entities.moveView(projectId, added.id, keyBetween(null, front.orderKey))
    let listed = entities.list(projectId, 'character')
    expect(listed).toHaveLength(1)
    expect(listed[0]?.views.map(({ label }) => label)).toEqual(['Profile', 'Front'])

    const upload1 = await entities.uploadViewImage(projectId, added.id, firstImage)
    expect(upload1.revision.version).toBe(1)
    expect(upload1.view.activeRevisionId).toBe(upload1.revision.id)
    const assetId = upload1.revision.assetId
    expect(media.listAssets(projectId)[0]?.asset).toMatchObject({
      id: assetId,
      displayName: 'Rowan — Profile',
      origin: 'imported',
      kind: 'image'
    })

    const upload2 = await entities.uploadViewImage(projectId, added.id, secondImage)
    expect(upload2.revision).toMatchObject({ assetId, version: 2 })
    expect(upload2.view.activeRevisionId).toBe(upload2.revision.id)
    expect(media.listAssets(projectId)[0]?.revisions.map(({ version }) => version)).toEqual([2, 1])

    entities.setViewActiveRevision(projectId, added.id, upload1.revision.id)
    listed = entities.list(projectId, 'character')
    expect(listed[0]?.views[0]?.activeRevisionId).toBe(upload1.revision.id)

    entities.deleteView(projectId, front.id)
    listed = entities.list(projectId, 'character')
    expect(listed[0]?.entity.defaultViewId).toBe(added.id)
    expect(listed[0]?.views.map(({ id }) => id)).toEqual([added.id])

    const bindingId = crypto.randomUUID()
    projectDb
      .prepare(
        `INSERT INTO reference_bindings
           (id, owner_type, owner_id, role, asset_revision_id, source_entity_type,
            source_entity_id, source_view_id, order_key)
         VALUES (?, 'clip_slot', ?, 'character', ?, 'character', ?, ?, 'a0')`
      )
      .run(bindingId, crypto.randomUUID(), upload1.revision.id, created.entity.id, added.id)

    expect(() => entities.deleteView(projectId, added.id)).toThrowError(
      expect.objectContaining<Partial<AppError>>({ code: 'CONFLICT' })
    )
    expect(() => entities.delete(projectId, created.entity.id)).toThrowError(
      expect.objectContaining<Partial<AppError>>({ code: 'CONFLICT' })
    )

    projectDb.prepare('DELETE FROM reference_bindings WHERE id = ?').run(bindingId)
    entities.delete(projectId, created.entity.id)
    expect(entities.list(projectId, 'character')).toEqual([])
    expect(projectDb.prepare('SELECT COUNT(*) AS count FROM entity_views').get()).toEqual({
      count: 0
    })
    expect(projectDb.prepare('SELECT COUNT(*) AS count FROM assets').get()).toEqual({ count: 1 })
    expect(projectDb.prepare('SELECT COUNT(*) AS count FROM asset_revisions').get()).toEqual({
      count: 2
    })
  })

  it('adopts an existing media image into a view as a take, and refuses non-images', async () => {
    const location = entities.create(projectId, 'location', 'Observatory')
    const main = location.views[0]!
    const [imported] = await media.importFiles(projectId, [firstImage])
    const libraryRevisionId = imported!.asset!.activeRevisionId

    // Empty view: the adopted image becomes the view's OWN asset (a copy), so
    // the library entry it came from is untouched.
    const adopted = await entities.adoptViewImageFromMedia(projectId, main.id, libraryRevisionId)
    expect(adopted.view.activeRevisionId).toBe(adopted.revision.id)
    expect(adopted.revision.version).toBe(1)
    expect(adopted.revision.assetId).not.toBe(imported!.asset!.id)
    expect(media.listAssets(projectId)).toHaveLength(2)
    expect(
      media.listAssets(projectId).find((a) => a.asset.id === adopted.revision.assetId)?.asset
    ).toMatchObject({ displayName: 'Observatory — Main', kind: 'image' })

    // Occupied view: the next pick lands as version 2 on the view's lineage,
    // which is what makes setViewActiveRevision able to switch back.
    const [second] = await media.importFiles(projectId, [secondImage])
    const again = await entities.adoptViewImageFromMedia(
      projectId,
      main.id,
      second!.asset!.activeRevisionId
    )
    expect(again.revision).toMatchObject({ assetId: adopted.revision.assetId, version: 2 })
    expect(again.view.activeRevisionId).toBe(again.revision.id)
    entities.setViewActiveRevision(projectId, main.id, adopted.revision.id)
    expect(entities.list(projectId, 'location')[0]?.views[0]?.activeRevisionId).toBe(
      adopted.revision.id
    )

    const [video] = await media.importFiles(projectId, [clipVideo])
    await expect(
      entities.adoptViewImageFromMedia(projectId, main.id, video!.asset!.activeRevisionId)
    ).rejects.toThrowError(expect.objectContaining<Partial<AppError>>({ code: 'INVALID_INPUT' }))
    await expect(
      entities.adoptViewImageFromMedia(projectId, main.id, crypto.randomUUID())
    ).rejects.toThrowError(expect.objectContaining<Partial<AppError>>({ code: 'NOT_FOUND' }))
  })

  it('copies a take without activating it and preserves a manual selection during file I/O', async () => {
    const character = entities.create(projectId, 'character', 'Eleanor')
    const view = character.views[0]!
    const first = await entities.uploadViewImage(projectId, view.id, firstImage)
    const second = await entities.uploadViewImage(projectId, view.id, secondImage)
    const [imported] = await media.importFiles(projectId, [secondImage])
    const copying = entities.adoptViewImageFromMedia(
      projectId,
      view.id,
      imported!.asset!.activeRevisionId,
      { activate: false }
    )
    entities.setViewActiveRevision(projectId, view.id, first.revision.id)
    const copied = await copying
    expect(copied.revision).toMatchObject({ assetId: second.revision.assetId, version: 3 })
    expect(copied.view.activeRevisionId).toBe(first.revision.id)
    expect(entities.list(projectId, 'character')[0]!.views[0]!.activeRevisionId).toBe(
      first.revision.id
    )
    entities.setViewActiveRevision(projectId, view.id, copied.revision.id)
    expect(entities.list(projectId, 'character')[0]!.views[0]!.activeRevisionId).toBe(
      copied.revision.id
    )
  })

  it('creates a location with Main as its default and permits deleting its final unreferenced view', () => {
    const location = entities.create(projectId, 'location', 'Observatory')
    expect(location.entity.type).toBe('location')
    expect(location.views.map(({ label }) => label)).toEqual(['Main'])
    expect(location.entity.defaultViewId).toBe(location.views[0]?.id)
    expect(entities.list(projectId, 'character')).toEqual([])

    entities.deleteView(projectId, location.views[0]!.id)
    expect(entities.list(projectId, 'location')).toEqual([
      expect.objectContaining({
        entity: expect.objectContaining({ defaultViewId: null }),
        views: []
      })
    ])
  })
})
