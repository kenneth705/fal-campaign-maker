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
import type { ProjectCommand } from '@shared/domain/hierarchy'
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

describe('generation defaults and active revisions', () => {
  let root: string
  let globalDb: Database
  let projectDb: Database
  let projects: ProjectService
  let session: ProjectSessionService
  let projectId: string
  const actId = uuid(1)
  const sceneId = uuid(2)
  const slotId = uuid(3)

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-defaults-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    const logger = createLogger({ dir: workspace.logsDir, name: 'defaults-test' })
    projects = new ProjectService({
      workspace,
      db: globalDb,
      settings: new SettingsRepository(globalDb),
      logger,
      pathAuthorizer: new PathAuthorizer()
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Defaults').id
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
    session.execute(projectId, { type: 'act.create', actId, name: 'Act' })
    session.execute(projectId, { type: 'scene.create', sceneId, actId, name: 'Scene' })
    session.execute(projectId, { type: 'slot.create', slotId, sceneId, name: 'Slot' })
  })

  afterEach(() => {
    session.close()
    globalDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  const execute = (command: ProjectCommand) => session.execute(projectId, command)

  it('round-trips defaults at all four layers and exposes them in snapshots', () => {
    execute({
      type: 'layer.setDefaults',
      ownerType: 'project',
      ownerId: projectId,
      defaults: { durationSeconds: 5, resolution: '1080p', seedMode: 'random' }
    })
    execute({
      type: 'layer.setDefaults',
      ownerType: 'act',
      ownerId: actId,
      defaults: { durationSeconds: null, fps: 24 }
    })
    execute({
      type: 'layer.setDefaults',
      ownerType: 'scene',
      ownerId: sceneId,
      defaults: { aspectRatio: '16:9' }
    })
    const snapshot = execute({
      type: 'layer.setDefaults',
      ownerType: 'slot',
      ownerId: slotId,
      defaults: { seedMode: 'fixed', seed: 12 }
    })

    expect(snapshot.project.defaultSettings).toEqual({
      durationSeconds: 5,
      resolution: '1080p',
      seedMode: 'random'
    })
    expect(snapshot.acts[0]?.defaultSettings).toEqual({ durationSeconds: null, fps: 24 })
    expect(snapshot.scenes[0]?.defaultSettings).toEqual({ aspectRatio: '16:9' })
    expect(snapshot.clipSlots[0]?.defaultSettings).toEqual({ seedMode: 'fixed', seed: 12 })

    session.close()
    expect(session.open(projectId)).toEqual(snapshot)
  })

  it('degrades corrupt defaults JSON to empty objects at every layer', () => {
    projectDb.prepare("UPDATE project_meta SET default_settings = 'broken'").run()
    projectDb.prepare("UPDATE acts SET default_settings = '[]'").run()
    projectDb.prepare('UPDATE scenes SET default_settings = \'{"unknown":true}\'').run()
    projectDb.prepare("UPDATE clip_slots SET settings_override = 'null'").run()

    const snapshot = session.getSnapshot(projectId)
    expect(snapshot.project.defaultSettings).toEqual({})
    expect(snapshot.acts[0]?.defaultSettings).toEqual({})
    expect(snapshot.scenes[0]?.defaultSettings).toEqual({})
    expect(snapshot.clipSlots[0]?.defaultSettings).toEqual({})
  })

  it('sets the active revision and matching take, and rejects an unknown revision', () => {
    const assetId = uuid(10)
    const revisionId = uuid(11)
    const takeId = uuid(12)
    const timestamp = new Date().toISOString()
    projectDb
      .prepare(
        `INSERT INTO assets
           (id, project_id, kind, display_name, origin, active_revision_id, created_at, updated_at)
         VALUES (?, ?, 'video', 'Take asset', 'generated', NULL, ?, ?)`
      )
      .run(assetId, projectId, timestamp, timestamp)
    projectDb
      .prepare(
        `INSERT INTO asset_revisions
           (id, asset_id, version, relative_path, mime_type, checksum, byte_size, created_at)
         VALUES (?, ?, 1, 'media/video/take.mp4', 'video/mp4', 'checksum', 1, ?)`
      )
      .run(revisionId, assetId, timestamp)
    projectDb
      .prepare(
        `INSERT INTO clip_takes
           (id, clip_slot_id, asset_revision_id, generation_job_id, order_key, created_at)
         VALUES (?, ?, ?, NULL, 'a', ?)`
      )
      .run(takeId, slotId, revisionId, timestamp)

    const snapshot = execute({ type: 'slot.setActiveRevision', slotId, revisionId })
    expect(snapshot.clipSlots[0]).toMatchObject({
      activeAssetRevisionId: revisionId,
      activeVideoTakeId: takeId
    })
    expectAppError(
      () =>
        execute({
          type: 'slot.setActiveRevision',
          slotId,
          revisionId: uuid(999)
        }),
      'NOT_FOUND'
    )
  })
})
