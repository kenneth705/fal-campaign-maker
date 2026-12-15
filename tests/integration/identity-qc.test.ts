import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import { configureFfmpeg, runFfmpeg } from '@main/media/ffmpeg'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { SettingsRepository } from '@main/repositories/settings'
import { EntityService } from '@main/services/entities'
import { IdentityQcService } from '@main/services/identity-qc'
import { createLogger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import {
  COSINE_MATCH_THRESHOLD,
  type IdentityQcEvent,
  type TakeIdentityScore
} from '@shared/domain/identity-qc'

function uuid(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`
}

const repoRoot = resolve(import.meta.dirname, '../..')
const faceA = resolve(repoRoot, 'tests/fixtures/identity/face-a.jpg')
const faceB = resolve(repoRoot, 'tests/fixtures/identity/face-b.jpg')
let fixtureRoot: string
let sameIdentityVideo: string
let crossIdentityVideo: string
let noFaceVideo: string
let referenceFaceA: string

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = await mkdtemp(join(tmpdir(), 'falmm-identity-fixtures-'))
  sameIdentityVideo = join(fixtureRoot, 'face-a.mp4')
  crossIdentityVideo = join(fixtureRoot, 'face-b.mp4')
  noFaceVideo = join(fixtureRoot, 'no-face.mp4')
  referenceFaceA = join(fixtureRoot, 'face-a.png')
  const stillVideo = (input: string, output: string): Promise<unknown> =>
    runFfmpeg([
      '-y',
      '-loop',
      '1',
      '-i',
      input,
      '-t',
      '1',
      '-pix_fmt',
      'yuv420p',
      '-r',
      '12',
      output
    ])
  await Promise.all([
    runFfmpeg(['-y', '-i', faceA, '-frames:v', '1', referenceFaceA]),
    stillVideo(faceA, sameIdentityVideo),
    stillVideo(faceB, crossIdentityVideo),
    runFfmpeg([
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=320x320:r=12',
      '-t',
      '1',
      '-pix_fmt',
      'yuv420p',
      noFaceVideo
    ])
  ])
})

afterAll(async () => rm(fixtureRoot, { recursive: true, force: true }))

describe('IdentityQcService', () => {
  let root: string
  let globalDb: Database
  let projectDb: Database
  let projectId: string
  let session: ProjectSessionService
  let media: MediaService
  let entities: EntityService
  let service: IdentityQcService
  let events: IdentityQcEvent[]
  const actId = uuid(1)
  const sceneId = uuid(2)
  const slotId = uuid(3)

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'falmm-identity-test-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    const logger = createLogger({ dir: workspace.logsDir, name: 'identity-qc-test' })
    const pathAuthorizer = new PathAuthorizer()
    pathAuthorizer.addRoot(workspace.root)
    pathAuthorizer.addRoot(fixtureRoot)
    pathAuthorizer.addRoot(resolve(repoRoot, 'tests/fixtures/identity'))
    const projects = new ProjectService({
      workspace,
      db: globalDb,
      settings: new SettingsRepository(globalDb),
      logger,
      pathAuthorizer
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Identity QC').id
    projects.open(projectId)
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
    session.execute(projectId, { type: 'act.create', actId, name: 'Act' })
    session.execute(projectId, { type: 'scene.create', sceneId, actId, name: 'Scene' })
    session.execute(projectId, { type: 'slot.create', slotId, sceneId, name: 'Slot' })
    media = new MediaService({ session, pathAuthorizer, logger })
    entities = new EntityService({ session, media, logger })
    events = []
    service = new IdentityQcService({
      session,
      media,
      logger,
      emit: (event) => events.push(event),
      modelsDir: resolve(repoRoot, 'resources/models/identity')
    })
  })

  afterEach(async () => {
    session.close()
    globalDb.close()
    await rm(root, { recursive: true, force: true })
  })

  async function seedTake(
    videoPath: string,
    options: { referencePath?: string } = {}
  ): Promise<{ takeId: string; entityId: string }> {
    const created = entities.create(projectId, 'character', 'Rob')
    const entityId = created.entity.id
    const viewId = created.views[0]!.id
    if (options.referencePath) {
      await entities.uploadViewImage(projectId, viewId, options.referencePath)
    }
    projectDb
      .prepare('UPDATE clip_slots SET prompt_document = ? WHERE id = ?')
      .run(
        JSON.stringify({
          version: 1,
          nodes: [{ type: 'mention', entityType: 'character', entityId }]
        }),
        slotId
      )
    const imported = await media.importFiles(projectId, [videoPath])
    const revisionId = imported[0]?.asset?.activeRevisionId
    if (!revisionId) throw new Error(`Video fixture import failed: ${videoPath}`)
    const take = session.attachVideoTake(projectId, slotId, revisionId)
    return { takeId: take.id, entityId }
  }

  async function scoreAndWait(takeId: string): Promise<TakeIdentityScore> {
    expect(service.scoreSlotTakes(projectId, slotId)).toEqual({ queuedTakeIds: [takeId] })
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      const score = service.listScoresForSlot(projectId, slotId).find((row) => row.takeId === takeId)
      if (score) return score
      await new Promise((resolveWait) => setTimeout(resolveWait, 100))
    }
    throw new Error(`Timed out waiting for identity score for take ${takeId}`)
  }

  it('scores the same identity above the match threshold', { timeout: 60_000 }, async () => {
    const { takeId, entityId } = await seedTake(sameIdentityVideo, {
      referencePath: referenceFaceA
    })

    const score = await scoreAndWait(takeId)

    expect(score).toMatchObject({ takeId, entityId, status: 'scored' })
    expect(score.score).toBeGreaterThan(COSINE_MATCH_THRESHOLD)
    expect(events.some((event) => event.takeId === takeId)).toBe(true)
  })

  it('scores a cross identity below the match threshold', { timeout: 60_000 }, async () => {
    const { takeId, entityId } = await seedTake(crossIdentityVideo, {
      referencePath: referenceFaceA
    })

    const score = await scoreAndWait(takeId)

    expect(score).toMatchObject({ takeId, entityId, status: 'scored' })
    expect(score.score).toBeLessThan(COSINE_MATCH_THRESHOLD)
  })

  it('stores no_face_detected when sampled frames contain no faces', { timeout: 60_000 }, async () => {
    const { takeId, entityId } = await seedTake(noFaceVideo, { referencePath: referenceFaceA })

    const score = await scoreAndWait(takeId)

    expect(score).toMatchObject({
      takeId,
      entityId,
      status: 'no_face_detected',
      score: null,
      meanScore: null,
      frameScores: [null, null, null, null, null]
    })
  })

  it('stores no_face_reference when the mentioned entity has no active view image', { timeout: 60_000 }, async () => {
    const { takeId, entityId } = await seedTake(sameIdentityVideo)

    const score = await scoreAndWait(takeId)

    expect(score).toMatchObject({
      takeId,
      entityId,
      status: 'no_face_reference',
      score: null,
      meanScore: null,
      frameScores: []
    })
  })

  it('creates both identity QC tables in a fresh project database', () => {
    const tables = projectDb
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name IN ('entity_identity_embeddings', 'take_identity_scores')
         ORDER BY name`
      )
      .all<{ name: string }>()

    expect(tables.map(({ name }) => name)).toEqual([
      'entity_identity_embeddings',
      'take_identity_scores'
    ])
  })
})
