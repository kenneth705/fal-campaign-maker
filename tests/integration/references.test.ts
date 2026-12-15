import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { SettingsRepository } from '@main/repositories/settings'
import { createLogger } from '@main/services/logger'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import type { ProjectCommand, ProjectSnapshot } from '@shared/domain/hierarchy'
import type { ReferenceBinding } from '@shared/domain/references'
import { AppError } from '@shared/ipc/envelope'

function uuid(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`
}

function expectAppError(action: () => unknown, code: AppError['code']): void {
  try {
    action()
    expect.fail(`Expected ${code}`)
  } catch (error) {
    expect(error).toBeInstanceOf(AppError)
    expect((error as AppError).code).toBe(code)
  }
}

describe('ProjectSessionService reference and prompt-document commands', () => {
  let tempRoot: string
  let globalDb: Database
  let projects: ProjectService
  let session: ProjectSessionService
  let projectId: string
  let assetRevisionId: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'falmm-references-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: tempRoot })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    const logger = createLogger({ dir: workspace.logsDir, name: 'references-test' })
    projects = new ProjectService({
      workspace,
      db: globalDb,
      settings: new SettingsRepository(globalDb),
      logger,
      pathAuthorizer: new PathAuthorizer()
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('References').id
    session.open(projectId)

    const projectDb = session.getOpenProjectContext(projectId).db
    const timestamp = new Date().toISOString()
    const assetId = uuid(900)
    assetRevisionId = uuid(901)
    projectDb
      .prepare(
        `INSERT INTO assets
           (id, project_id, kind, display_name, origin, active_revision_id, created_at, updated_at)
         VALUES (?, ?, 'image', 'Reference', 'generated', NULL, ?, ?)`
      )
      .run(assetId, projectId, timestamp, timestamp)
    projectDb
      .prepare(
        `INSERT INTO asset_revisions
           (id, asset_id, version, relative_path, mime_type, checksum, byte_size, created_at)
         VALUES (?, ?, 1, 'media/images/reference.png', 'image/png', 'checksum', 1, ?)`
      )
      .run(assetRevisionId, assetId, timestamp)

    execute({ type: 'act.create', actId: uuid(1), name: 'Act' })
    execute({ type: 'scene.create', sceneId: uuid(2), actId: uuid(1), name: 'Scene' })
    execute({ type: 'slot.create', slotId: uuid(3), sceneId: uuid(2), name: 'Clip one' })
    execute({ type: 'slot.create', slotId: uuid(4), sceneId: uuid(2), name: 'Clip two' })
  })

  afterEach(() => {
    session.close()
    globalDb.close()
    rmSync(tempRoot, { recursive: true, force: true })
  })

  function execute(command: ProjectCommand): ProjectSnapshot {
    return session.execute(projectId, command)
  }

  function addReference(
    bindingId: string,
    ownerType: 'project' | 'act' | 'scene' | 'clip',
    ownerId: string,
    role: ReferenceBinding['role'] = 'general',
    orderKey?: string
  ): ProjectSnapshot {
    return execute({
      type: 'ref.add',
      bindingId,
      ownerType,
      ownerId,
      role,
      assetRevisionId,
      ...(orderKey === undefined ? {} : { orderKey })
    })
  }

  it('adds and snapshots bindings at project, act, scene, and clip levels', () => {
    addReference(uuid(100), 'project', projectId)
    addReference(uuid(101), 'act', uuid(1), 'style')
    addReference(uuid(102), 'scene', uuid(2), 'location')
    const snapshot = addReference(uuid(103), 'clip', uuid(3), 'character')

    expect(snapshot.referenceBindings).toHaveLength(4)
    expect(snapshot.referenceBindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: uuid(100), ownerType: 'project', ownerId: projectId }),
        expect.objectContaining({ id: uuid(101), ownerType: 'act', ownerId: uuid(1) }),
        expect.objectContaining({ id: uuid(102), ownerType: 'scene', ownerId: uuid(2) }),
        expect.objectContaining({ id: uuid(103), ownerType: 'clip', ownerId: uuid(3) })
      ])
    )
  })

  it('enforces role restrictions and one first/last frame per clip independently', () => {
    expectAppError(() => addReference(uuid(110), 'scene', uuid(2), 'first-frame'), 'INVALID_INPUT')

    addReference(uuid(111), 'clip', uuid(3), 'first-frame')
    expectAppError(() => addReference(uuid(112), 'clip', uuid(3), 'first-frame'), 'CONFLICT')
    const snapshot = addReference(uuid(113), 'clip', uuid(4), 'first-frame')
    expect(snapshot.referenceBindings.filter(({ role }) => role === 'first-frame')).toHaveLength(2)
  })

  it('validates media kind per role and keeps source-video/audio-sample singular per clip', () => {
    // The fixture asset is an image — video/audio roles must reject it.
    expectAppError(() => addReference(uuid(150), 'clip', uuid(3), 'source-video'), 'INVALID_INPUT')
    expectAppError(() => addReference(uuid(151), 'clip', uuid(3), 'audio-sample'), 'INVALID_INPUT')

    const projectDb = session.getOpenProjectContext(projectId).db
    const timestamp = new Date().toISOString()
    const videoAssetId = uuid(910)
    const videoRevisionId = uuid(911)
    projectDb
      .prepare(
        `INSERT INTO assets
           (id, project_id, kind, display_name, origin, active_revision_id, created_at, updated_at)
         VALUES (?, ?, 'video', 'Source video', 'imported', NULL, ?, ?)`
      )
      .run(videoAssetId, projectId, timestamp, timestamp)
    projectDb
      .prepare(
        `INSERT INTO asset_revisions
           (id, asset_id, version, relative_path, mime_type, checksum, byte_size, created_at)
         VALUES (?, ?, 1, 'media/videos/source.mp4', 'video/mp4', 'checksum-v', 1, ?)`
      )
      .run(videoRevisionId, videoAssetId, timestamp)

    // Video roles are clip-only, at most one per clip, and video-kind only.
    expectAppError(
      () =>
        execute({
          type: 'ref.add',
          bindingId: uuid(152),
          ownerType: 'scene',
          ownerId: uuid(2),
          role: 'source-video',
          assetRevisionId: videoRevisionId
        }),
      'INVALID_INPUT'
    )
    execute({
      type: 'ref.add',
      bindingId: uuid(153),
      ownerType: 'clip',
      ownerId: uuid(3),
      role: 'source-video',
      assetRevisionId: videoRevisionId
    })
    expectAppError(
      () =>
        execute({
          type: 'ref.add',
          bindingId: uuid(154),
          ownerType: 'clip',
          ownerId: uuid(3),
          role: 'source-video',
          assetRevisionId: videoRevisionId
        }),
      'CONFLICT'
    )
    // And image roles reject video assets.
    expectAppError(
      () =>
        execute({
          type: 'ref.add',
          bindingId: uuid(155),
          ownerType: 'clip',
          ownerId: uuid(3),
          role: 'general',
          assetRevisionId: videoRevisionId
        }),
      'INVALID_INPUT'
    )
  })

  it('removes and restores a binding verbatim', () => {
    const sourceEntityId = uuid(700)
    const sourceViewId = uuid(701)
    const added = execute({
      type: 'ref.add',
      bindingId: uuid(120),
      ownerType: 'clip',
      ownerId: uuid(3),
      role: 'last-frame',
      assetRevisionId,
      sourceEntityType: 'character',
      sourceEntityId,
      sourceViewId,
      orderKey: 'CustomKey'
    }).referenceBindings.find(({ id }) => id === uuid(120))
    if (!added) throw new Error('Binding fixture was not added')

    expect(
      execute({ type: 'ref.remove', bindingId: added.id }).referenceBindings
    ).not.toContainEqual(added)
    const restored = execute({ type: 'ref.restore', snapshot: added })
    expect(restored.referenceBindings.find(({ id }) => id === added.id)).toEqual(added)
    expectAppError(() => execute({ type: 'ref.restore', snapshot: added }), 'CONFLICT')
  })

  it('moves bindings and returns owner bindings in order-key then id order', () => {
    addReference(uuid(130), 'scene', uuid(2), 'style', 'b')
    addReference(uuid(131), 'scene', uuid(2), 'general', 'c')
    const snapshot = execute({ type: 'ref.move', bindingId: uuid(131), orderKey: 'a' })
    expect(
      snapshot.referenceBindings
        .filter(({ ownerType, ownerId }) => ownerType === 'scene' && ownerId === uuid(2))
        .map(({ id }) => id)
    ).toEqual([uuid(131), uuid(130)])
  })

  it('round-trips full mention documents while keeping derived prompt text', () => {
    const document = {
      version: 1 as const,
      nodes: [
        { type: 'text' as const, text: 'Follow ' },
        { type: 'mention' as const, entityType: 'character' as const, entityId: uuid(700) },
        { type: 'text' as const, text: ' into the fog.' }
      ]
    }
    const snapshot = execute({
      type: 'layer.setPromptDocument',
      ownerType: 'scene',
      ownerId: uuid(2),
      document
    })

    expect(snapshot.scenes[0]?.promptDocument).toEqual(document)
    expect(snapshot.scenes[0]?.promptText).toBe(`Follow @${uuid(700)} into the fog.`)
  })

  it('uses an empty document when stored prompt JSON is corrupt and still loads the snapshot', () => {
    session
      .getOpenProjectContext(projectId)
      .db.prepare('UPDATE clip_slots SET prompt_document = ? WHERE id = ?')
      .run('{garbage', uuid(3))

    const snapshot = session.getSnapshot(projectId)
    expect(snapshot.clipSlots.find(({ id }) => id === uuid(3))).toMatchObject({
      promptDocument: { version: 1, nodes: [] },
      promptText: ''
    })
  })

  it('rejects unknown asset revisions and missing bindings', () => {
    expectAppError(
      () =>
        execute({
          type: 'ref.add',
          bindingId: uuid(140),
          ownerType: 'project',
          ownerId: projectId,
          role: 'general',
          assetRevisionId: uuid(999)
        }),
      'NOT_FOUND'
    )
    expectAppError(() => execute({ type: 'ref.remove', bindingId: uuid(998) }), 'NOT_FOUND')
    expectAppError(
      () => execute({ type: 'ref.move', bindingId: uuid(998), orderKey: 'a' }),
      'NOT_FOUND'
    )
  })
})
