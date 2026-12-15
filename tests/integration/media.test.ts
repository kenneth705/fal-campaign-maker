import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { configureFfmpeg, runFfmpeg } from '@main/media/ffmpeg'
import { addRevision, ingestFile } from '@main/media/ingest'
import { createMediaProtocolHandler } from '@main/media/protocol'
import { SettingsRepository } from '@main/repositories/settings'
import { createLogger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import { AppError } from '@shared/ipc/envelope'

let fixtureRoot: string
let videoFixture: string
let imageFixture: string
let audioFixture: string
let corruptFixture: string

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = mkdtempSync(join(tmpdir(), 'falmm-media-fixtures-'))
  videoFixture = join(fixtureRoot, 'test-video.mp4')
  imageFixture = join(fixtureRoot, 'test-image.png')
  audioFixture = join(fixtureRoot, 'test-audio.wav')
  corruptFixture = join(fixtureRoot, 'corrupt.mp4')

  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc=duration=3:size=320x240:rate=24',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=3',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    videoFixture
  ])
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
    imageFixture
  ])
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=880:duration=2',
    '-c:a',
    'pcm_s16le',
    audioFixture
  ])
  writeFileSync(corruptFixture, 'not an mp4')
})

afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }))

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

describe('media backend', () => {
  let root: string
  let globalDb: Database
  let projectDb: Database
  let projects: ProjectService
  let session: ProjectSessionService
  let media: MediaService
  let projectId: string
  let projectPath: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-media-test-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    const pathAuthorizer = new PathAuthorizer()
    pathAuthorizer.addRoot(fixtureRoot)
    const logger = createLogger({ dir: workspace.logsDir, name: 'media-test' })
    projects = new ProjectService({
      workspace,
      db: globalDb,
      settings: new SettingsRepository(globalDb),
      logger,
      pathAuthorizer
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Media').id
    projectPath = projects.getPath(projectId)
    projects.open(projectId)
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
    media = new MediaService({ session, pathAuthorizer, logger })
  })

  afterEach(() => {
    session.close()
    globalDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  async function ingest(sourcePath: string) {
    return ingestFile(
      {},
      {
        projectId,
        projectDb,
        projectPath,
        sourcePath,
        origin: 'imported'
      }
    )
  }

  it('ingests video, image, and audio with verified metadata, checksums, and thumbnails', async () => {
    const video = await ingest(videoFixture)
    const image = await ingest(imageFixture)
    const audio = await ingest(audioFixture)

    expect(video.asset.kind).toBe('video')
    expect(video.revision).toMatchObject({
      checksum: sha256(videoFixture),
      width: 320,
      height: 240,
      hasAudio: true
    })
    expect(video.revision.durationSeconds).toBeCloseTo(3, 1)
    expect(video.revision.fps).toBeCloseTo(24, 1)
    expect(video.revision.relativePath).toContain('media/video/')
    expect(image.asset.kind).toBe('image')
    expect(image.revision.checksum).toBe(sha256(imageFixture))
    expect(image.revision.relativePath).toContain('media/images/')
    expect(audio.asset.kind).toBe('audio')
    expect(audio.revision.checksum).toBe(sha256(audioFixture))
    expect(audio.revision.durationSeconds).toBeCloseTo(2, 1)
    expect(audio.revision.relativePath).toContain('media/audio/')

    for (const revision of [video.revision, image.revision, audio.revision]) {
      expect(existsSync(join(projectPath, revision.relativePath))).toBe(true)
    }
    expect(existsSync(join(projectPath, video.revision.thumbnailRelativePath ?? 'missing'))).toBe(
      true
    )
    expect(existsSync(join(projectPath, image.revision.thumbnailRelativePath ?? 'missing'))).toBe(
      true
    )
    expect(audio.revision.thumbnailRelativePath).toBeUndefined()
    expect(projectDb.prepare('SELECT COUNT(*) AS count FROM assets').get()).toEqual({ count: 3 })
    expect(projectDb.prepare('SELECT COUNT(*) AS count FROM asset_revisions').get()).toEqual({
      count: 3
    })
    expect(readdirSync(join(projectPath, 'temp'))).toEqual([])
  })

  it('rejects corrupt input without database rows or leftovers', async () => {
    await expect(ingest(corruptFixture)).rejects.toMatchObject<AppError>({
      code: 'INVALID_INPUT',
      message: 'Unsupported or corrupt media file'
    })
    expect(projectDb.prepare('SELECT COUNT(*) AS count FROM assets').get()).toEqual({ count: 0 })
    expect(readdirSync(join(projectPath, 'temp'))).toEqual([])
    expect(readdirSync(join(projectPath, 'media', 'video'))).toEqual([])
  })

  it('imports a batch independently when one file is bad', async () => {
    const results = await media.importFiles(projectId, [videoFixture, corruptFixture, audioFixture])
    expect(results.map(({ ok }) => ok)).toEqual([true, false, true])
    expect(results[1]?.error?.code).toBe('INVALID_INPUT')
    expect(media.listAssets(projectId)).toHaveLength(2)
  })

  it('adds a revision and makes it active', async () => {
    const first = await ingest(videoFixture)
    const second = await addRevision(
      {},
      {
        projectId,
        projectDb,
        projectPath,
        sourcePath: videoFixture,
        assetId: first.asset.id
      }
    )
    expect(second.revision.version).toBe(2)
    expect(second.asset.activeRevisionId).toBe(second.revision.id)
    expect(media.listAssets(projectId)[0]?.revisions.map(({ version }) => version)).toEqual([2, 1])
  })

  it('reports references, blocks deletion, then removes rows and files after references clear', async () => {
    const imported = await ingest(videoFixture)
    const actId = crypto.randomUUID()
    const sceneId = crypto.randomUUID()
    const slotId = crypto.randomUUID()
    session.execute(projectId, { type: 'act.create', actId, name: 'Act' })
    session.execute(projectId, { type: 'scene.create', sceneId, actId, name: 'Scene' })
    session.execute(projectId, { type: 'slot.create', slotId, sceneId, name: 'Opening shot' })
    projectDb
      .prepare('UPDATE clip_slots SET active_asset_revision_id = ? WHERE id = ?')
      .run(imported.revision.id, slotId)

    expect(media.listReferences(projectId, imported.asset.id)).toContainEqual({
      kind: 'clip_slot',
      id: slotId,
      label: 'Clip slot "Opening shot"'
    })
    await expect(media.permanentlyDeleteAsset(projectId, imported.asset.id)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Asset is still referenced'
    })
    projectDb
      .prepare('UPDATE clip_slots SET active_asset_revision_id = NULL WHERE id = ?')
      .run(slotId)
    const mediaPath = join(projectPath, imported.revision.relativePath)
    const thumbnailPath = join(projectPath, imported.revision.thumbnailRelativePath ?? 'missing')
    await media.permanentlyDeleteAsset(projectId, imported.asset.id)
    expect(media.listAssets(projectId)).toEqual([])
    expect(existsSync(mediaPath)).toBe(false)
    expect(existsSync(thumbnailPath)).toBe(false)
  })

  it('deletes generated job output without deleting its completed job history', async () => {
    const generated = await media.ingestGenerated(projectId, videoFixture, 'Generated clip', {
      jobId: 'completed-job'
    })
    const timestamp = '2026-08-24T12:00:00.000Z'
    projectDb
      .prepare(
        `INSERT INTO generation_jobs
           (id, project_id, owner_type, owner_id, state, model_family_id, endpoint_id,
            endpoint_schema_fingerprint, provider_input, result_asset_id, created_at, updated_at,
            completed_at)
         VALUES ('completed-job', ?, 'free', '', 'completed', 'family', 'endpoint',
                 'fingerprint', '{}', ?, ?, ?, ?)`
      )
      .run(projectId, generated.asset.id, timestamp, timestamp, timestamp)
    const mediaPath = join(projectPath, generated.revision.relativePath)
    const thumbnailPath = join(projectPath, generated.revision.thumbnailRelativePath ?? 'missing')

    expect(media.listReferences(projectId, generated.asset.id)).toEqual([])
    await media.permanentlyDeleteAsset(projectId, generated.asset.id)

    expect(
      projectDb
        .prepare('SELECT result_asset_id FROM generation_jobs WHERE id = ?')
        .get('completed-job')
    ).toEqual({ result_asset_id: null })
    expect(existsSync(mediaPath)).toBe(false)
    expect(existsSync(thumbnailPath)).toBe(false)
  })

  it('blocks deletion for both storyboard image revision pointers', async () => {
    const imported = await ingest(imageFixture)
    const timestamp = '2026-08-24T12:00:00.000Z'
    projectDb
      .prepare(
        `INSERT INTO storyboard_drafts
           (id, project_id, status, source_story, model_id, created_at, updated_at)
         VALUES ('draft', ?, 'archived', 'Story', 'model', ?, ?)`
      )
      .run(projectId, timestamp, timestamp)
    projectDb
      .prepare(
        `INSERT INTO storyboard_acts (id, draft_id, title, order_key)
         VALUES ('storyboard-act', 'draft', 'Act', 'a')`
      )
      .run()
    projectDb
      .prepare(
        `INSERT INTO storyboard_scenes (id, act_id, title, order_key)
         VALUES ('storyboard-scene', 'storyboard-act', 'Scene', 'a')`
      )
      .run()
    const insertClip = projectDb.prepare(
      `INSERT INTO storyboard_clips
         (id, scene_id, order_key, title, video_prompt, image_prompt, image_role,
          image_asset_revision_id, confirmed_image_revision_id, created_at, updated_at)
       VALUES (?, 'storyboard-scene', ?, ?, '', '', 'first-frame', ?, ?, ?, ?)`
    )
    insertClip.run(
      'current-image-clip',
      'a',
      'Current image',
      imported.revision.id,
      null,
      timestamp,
      timestamp
    )
    insertClip.run(
      'confirmed-image-clip',
      'b',
      'Confirmed image',
      null,
      imported.revision.id,
      timestamp,
      timestamp
    )

    expect(media.listReferences(projectId, imported.asset.id)).toEqual(
      expect.arrayContaining([
        {
          kind: 'storyboard_clip',
          id: 'current-image-clip',
          label: 'Storyboard clip "Current image"'
        },
        {
          kind: 'storyboard_clip',
          id: 'confirmed-image-clip',
          label: 'Storyboard clip "Confirmed image"'
        }
      ])
    )
    await expect(media.permanentlyDeleteAsset(projectId, imported.asset.id)).rejects.toMatchObject({
      code: 'CONFLICT',
      details: {
        blockers: expect.arrayContaining([
          expect.objectContaining({ label: 'Storyboard clip "Current image"' }),
          expect.objectContaining({ label: 'Storyboard clip "Confirmed image"' })
        ])
      }
    })
  })

  it('blocks deletion of a voice preview asset', async () => {
    const imported = await ingest(audioFixture)
    const timestamp = '2026-08-24T12:00:00.000Z'
    projectDb
      .prepare(
        `INSERT INTO voice_profiles
           (id, project_id, name, description, active_revision_id, created_at, updated_at)
         VALUES ('voice', ?, 'Narrator', '', NULL, ?, ?)`
      )
      .run(projectId, timestamp, timestamp)
    projectDb
      .prepare(
        `INSERT INTO voice_revisions
           (id, voice_id, version, source, source_audio_revision_ids, preview_asset_id, created_at)
         VALUES ('voice-revision', 'voice', 1, 'design', '[]', ?, ?)`
      )
      .run(imported.asset.id, timestamp)

    expect(media.listReferences(projectId, imported.asset.id)).toContainEqual({
      kind: 'voice_preview',
      id: 'voice-revision',
      label: 'Voice preview for "Narrator"'
    })
    await expect(media.permanentlyDeleteAsset(projectId, imported.asset.id)).rejects.toMatchObject({
      code: 'CONFLICT'
    })
  })

  it('blocks timeline-only references, ignores malformed bodies, and deletes after removal', async () => {
    const imported = await ingest(videoFixture)
    const timestamp = '2026-08-24T12:00:00.000Z'
    const insertDocument = projectDb.prepare(
      `INSERT INTO editor_documents
         (id, project_id, name, is_assembly, created_at, updated_at, kind, body, revision,
          scope_type, scope_id)
       VALUES (?, ?, ?, 0, ?, ?, 'editor-model-v2', ?, 1, 'custom', NULL)`
    )
    insertDocument.run('malformed-document', projectId, 'Broken', timestamp, timestamp, '{')
    insertDocument.run(
      'timeline-document',
      projectId,
      'Trailer cut',
      timestamp,
      timestamp,
      JSON.stringify({
        timeline: { clips: [{ id: 'clip', source: { revisionId: imported.revision.id } }] }
      })
    )

    expect(media.listReferences(projectId, imported.asset.id)).toEqual([
      {
        kind: 'editor_document',
        id: 'timeline-document',
        label: 'Timeline "Trailer cut"'
      }
    ])
    await expect(media.permanentlyDeleteAsset(projectId, imported.asset.id)).rejects.toMatchObject({
      code: 'CONFLICT',
      details: {
        blockers: [expect.objectContaining({ label: 'Timeline "Trailer cut"' })]
      }
    })

    projectDb
      .prepare('UPDATE editor_documents SET body = ? WHERE id = ?')
      .run(JSON.stringify({ timeline: { clips: [] } }), 'timeline-document')
    await media.permanentlyDeleteAsset(projectId, imported.asset.id)
    expect(
      projectDb.prepare('SELECT 1 FROM assets WHERE id = ?').get(imported.asset.id)
    ).toBeUndefined()
  })

  it('translates residual FK constraints and leaves database rows and files intact', async () => {
    const imported = await ingest(videoFixture)
    const mediaPath = join(projectPath, imported.revision.relativePath)
    projectDb.exec(
      `CREATE TABLE tmp_fk (
         id TEXT PRIMARY KEY,
         asset_id TEXT REFERENCES assets(id)
       )`
    )
    projectDb
      .prepare("INSERT INTO tmp_fk (id, asset_id) VALUES ('reference', ?)")
      .run(imported.asset.id)

    await expect(media.permanentlyDeleteAsset(projectId, imported.asset.id)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Asset is still referenced',
      details: {
        blockers: [
          {
            kind: 'database',
            id: imported.asset.id,
            label: 'Internal records still reference this media (no data was changed)'
          }
        ]
      }
    })
    expect(projectDb.prepare('SELECT 1 FROM assets WHERE id = ?').get(imported.asset.id)).toEqual({
      1: 1
    })
    expect(existsSync(mediaPath)).toBe(true)
  })

  it('streams full and ranged protocol responses and returns 416/404 correctly', async () => {
    const imported = await ingest(videoFixture)
    const handler = createMediaProtocolHandler({ media })
    const url = media.resolvePlaybackUrl(projectId, imported.revision.id)

    const full = await handler(new Request(url))
    expect(full.status).toBe(200)
    expect(full.headers.get('accept-ranges')).toBe('bytes')
    expect(Number(full.headers.get('content-length'))).toBe(imported.revision.byteSize)
    expect((await full.arrayBuffer()).byteLength).toBe(imported.revision.byteSize)

    const first = await handler(new Request(url, { headers: { Range: 'bytes=0-99' } }))
    expect(first.status).toBe(206)
    expect(first.headers.get('content-range')).toBe(`bytes 0-99/${imported.revision.byteSize}`)
    expect((await first.arrayBuffer()).byteLength).toBe(100)

    const openEnded = await handler(new Request(url, { headers: { Range: 'bytes=100-' } }))
    expect(openEnded.status).toBe(206)
    expect(openEnded.headers.get('content-range')).toBe(
      `bytes 100-${imported.revision.byteSize - 1}/${imported.revision.byteSize}`
    )
    expect((await openEnded.arrayBuffer()).byteLength).toBe(imported.revision.byteSize - 100)

    const invalid = await handler(
      new Request(url, { headers: { Range: `bytes=${imported.revision.byteSize}-` } })
    )
    expect(invalid.status).toBe(416)
    expect(invalid.headers.get('content-range')).toBe(`bytes */${imported.revision.byteSize}`)

    const missing = await handler(
      new Request(`falmm-media://media/${projectId}/00000000-0000-4000-8000-000000000000`)
    )
    expect(missing.status).toBe(404)
  })

  it('extracts a video frame into a generated image asset', async () => {
    const imported = await ingest(videoFixture)
    const frame = await media.extractFrame(projectId, imported.revision.id, 1.25)
    expect(frame.asset).toMatchObject({ kind: 'image', origin: 'generated' })
    expect(frame.asset.displayName).toContain('frame @1.25s')
    expect(frame.revision.mimeType).toBe('image/png')
    expect(existsSync(join(projectPath, frame.revision.relativePath))).toBe(true)
    expect(readdirSync(join(projectPath, 'temp'))).toEqual([])
  })

  it('crops an image revision with normalized geometry and preserves provenance', async () => {
    const imported = await ingest(imageFixture)
    const crop = await media.cropImage(
      projectId,
      imported.revision.id,
      { x: 0, y: 0, width: 0.5, height: 1 },
      { kind: 'setup-crop', sourceRevisionId: imported.revision.id }
    )
    expect(crop.asset).toMatchObject({ kind: 'image', origin: 'generated' })
    expect(crop.revision).toMatchObject({ width: 32, height: 48, mimeType: 'image/png' })
    expect(crop.revision.provenance).toMatchObject({
      kind: 'setup-crop',
      sourceRevisionId: imported.revision.id
    })
    expect(readdirSync(join(projectPath, 'temp'))).toEqual([])
  })
})
