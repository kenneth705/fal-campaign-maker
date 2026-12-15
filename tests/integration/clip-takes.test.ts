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

function uuid(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`
}

describe('clip take persistence', () => {
  let root: string
  let globalDb: Database
  let projectDb: Database
  let session: ProjectSessionService
  let projectId: string
  const actId = uuid(1)
  const sceneId = uuid(2)
  const slotId = uuid(3)

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-clip-takes-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    const logger = createLogger({ dir: workspace.logsDir, name: 'clip-takes-test' })
    const projects = new ProjectService({
      workspace,
      db: globalDb,
      settings: new SettingsRepository(globalDb),
      logger,
      pathAuthorizer: new PathAuthorizer()
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Clip Takes').id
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

  it('lists ordered takes with active state and optional probed metadata', () => {
    const firstAssetId = uuid(10)
    const firstRevisionId = uuid(11)
    const firstTakeId = uuid(12)
    const secondAssetId = uuid(20)
    const secondRevisionId = uuid(21)
    const secondTakeId = uuid(22)
    const timestamp = new Date().toISOString()

    const insertAsset = projectDb.prepare(
      `INSERT INTO assets
         (id, project_id, kind, display_name, origin, active_revision_id, created_at, updated_at)
       VALUES (?, ?, 'video', ?, 'generated', NULL, ?, ?)`
    )
    insertAsset.run(firstAssetId, projectId, 'First take', timestamp, timestamp)
    insertAsset.run(secondAssetId, projectId, 'Second take', timestamp, timestamp)

    projectDb
      .prepare(
        `INSERT INTO asset_revisions
           (id, asset_id, version, relative_path, mime_type, checksum, byte_size,
            width, height, duration_seconds, fps, has_audio, created_at)
         VALUES (?, ?, 1, 'media/video/first.mp4', 'video/mp4', 'first', 1,
                 1920, 1080, 4.5, 24, 1, ?)`
      )
      .run(firstRevisionId, firstAssetId, timestamp)
    projectDb
      .prepare(
        `INSERT INTO asset_revisions
           (id, asset_id, version, relative_path, mime_type, checksum, byte_size, created_at)
         VALUES (?, ?, 1, 'media/video/second.mp4', 'video/mp4', 'second', 1, ?)`
      )
      .run(secondRevisionId, secondAssetId, timestamp)

    const insertTake = projectDb.prepare(
      `INSERT INTO clip_takes
         (id, clip_slot_id, asset_revision_id, generation_job_id, order_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    insertTake.run(secondTakeId, slotId, secondRevisionId, null, 'b', timestamp)
    insertTake.run(firstTakeId, slotId, firstRevisionId, null, 'a', timestamp)
    projectDb
      .prepare('UPDATE clip_slots SET active_video_take_id = ? WHERE id = ?')
      .run(secondTakeId, slotId)

    expect(session.listClipTakes(projectId, slotId)).toEqual([
      {
        id: firstTakeId,
        clipSlotId: slotId,
        assetRevisionId: firstRevisionId,
        generationJobId: null,
        orderKey: 'a',
        createdAt: timestamp,
        isActive: false,
        durationSeconds: 4.5,
        width: 1920,
        height: 1080,
        fps: 24,
        hasAudio: true
      },
      {
        id: secondTakeId,
        clipSlotId: slotId,
        assetRevisionId: secondRevisionId,
        generationJobId: null,
        orderKey: 'b',
        createdAt: timestamp,
        isActive: true
      }
    ])
  })

  it('returns an empty array for a clip slot outside the open project', () => {
    expect(session.listClipTakes(projectId, uuid(999))).toEqual([])
  })

  describe('attachVideoTake (user-uploaded footage)', () => {
    const videoAssetId = uuid(30)
    const videoRevisionId = uuid(31)
    const imageAssetId = uuid(40)
    const imageRevisionId = uuid(41)

    beforeEach(() => {
      const timestamp = new Date().toISOString()
      const insertAsset = projectDb.prepare(
        `INSERT INTO assets
           (id, project_id, kind, display_name, origin, active_revision_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'imported', ?, ?, ?)`
      )
      // active_revision_id starts NULL: the revision rows don't exist yet.
      insertAsset.run(videoAssetId, projectId, 'video', 'My footage', null, timestamp, timestamp)
      insertAsset.run(imageAssetId, projectId, 'image', 'A still', null, timestamp, timestamp)
      const insertRevision = projectDb.prepare(
        `INSERT INTO asset_revisions
           (id, asset_id, version, relative_path, mime_type, checksum, byte_size,
            width, height, duration_seconds, fps, has_audio, created_at)
         VALUES (?, ?, 1, ?, ?, ?, 1, 1280, 720, ?, 30, 1, ?)`
      )
      insertRevision.run(
        videoRevisionId, videoAssetId, 'media/video/own.mp4', 'video/mp4', 'own', 7.25, timestamp
      )
      insertRevision.run(
        imageRevisionId, imageAssetId, 'media/image/still.png', 'image/png', 'still', 0, timestamp
      )
      const setActive = projectDb.prepare('UPDATE assets SET active_revision_id = ? WHERE id = ?')
      setActive.run(videoRevisionId, videoAssetId)
      setActive.run(imageRevisionId, imageAssetId)
    })

    it('inserts the take, makes it active, and mirrors queue-landing slot writes', () => {
      // Pre-existing generated take, active — the upload must supersede it.
      const priorTakeId = uuid(50)
      const priorTimestamp = '2026-01-01T00:00:00.000Z'
      projectDb
        .prepare(
          `INSERT INTO clip_takes
             (id, clip_slot_id, asset_revision_id, generation_job_id, order_key, created_at)
           VALUES (?, ?, ?, NULL, ?, ?)`
        )
        .run(priorTakeId, slotId, imageRevisionId, `${priorTimestamp}:${priorTakeId}`, priorTimestamp)
      projectDb
        .prepare('UPDATE clip_slots SET active_video_take_id = ? WHERE id = ?')
        .run(priorTakeId, slotId)

      const take = session.attachVideoTake(projectId, slotId, videoRevisionId)

      expect(take.clipSlotId).toBe(slotId)
      expect(take.assetRevisionId).toBe(videoRevisionId)
      expect(take.generationJobId).toBeNull()
      expect(take.isActive).toBe(true)
      expect(take.durationSeconds).toBe(7.25)
      // Real order keys are `${timestamp}:${id}` — the fresh take sorts last.
      const listed = session.listClipTakes(projectId, slotId)
      expect(listed.map((t) => t.id)).toEqual([priorTakeId, take.id])
      expect(listed.find((t) => t.id === priorTakeId)?.isActive).toBe(false)
      // Queue-landing parity: BOTH slot fields flip.
      const slotRow = projectDb
        .prepare('SELECT active_asset_revision_id, active_video_take_id FROM clip_slots WHERE id = ?')
        .get<{ active_asset_revision_id: string; active_video_take_id: string }>(slotId)
      expect(slotRow).toEqual({
        active_asset_revision_id: videoRevisionId,
        active_video_take_id: take.id
      })
    })

    it('refuses a non-video revision and leaves the slot untouched', () => {
      expect(() => session.attachVideoTake(projectId, slotId, imageRevisionId)).toThrowError(
        /needs a video file/
      )
      const slotRow = projectDb
        .prepare('SELECT active_asset_revision_id, active_video_take_id FROM clip_slots WHERE id = ?')
        .get<{ active_asset_revision_id: string | null; active_video_take_id: string | null }>(
          slotId
        )
      expect(slotRow).toEqual({ active_asset_revision_id: null, active_video_take_id: null })
      expect(session.listClipTakes(projectId, slotId)).toEqual([])
    })

    it('refuses unknown revisions and unknown slots', () => {
      expect(() => session.attachVideoTake(projectId, slotId, uuid(998))).toThrowError(
        /was not found/
      )
      expect(() => session.attachVideoTake(projectId, uuid(999), videoRevisionId)).toThrowError(
        /was not found/
      )
    })
  })
})
