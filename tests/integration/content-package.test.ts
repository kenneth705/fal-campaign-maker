import { randomUUID } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  type WriteStream
} from 'node:fs'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { configureFfmpeg, runFfmpeg } from '@main/media/ffmpeg'
import { exportLibraryPackage } from '@main/package/content-export'
import { bootstrapApp, type AppServices } from '@main/services/bootstrap'
import { AppError } from '@shared/ipc/envelope'

// End-to-end content packages: build a real source project (media on disk,
// entity with a view image, a voice with a sample, an applied act with a
// take), export .falmmact + .falmmlib, import both into a FRESH project, and
// assert the target is whole — rows, files, and referential integrity.

const roots: string[] = []
const services: AppServices[] = []
let fixtureRoot: string
let videoFixture: string
let imageFixture: string
let audioFixture: string

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString()
}

function tempRoot(prefix = 'falmm-content-package-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

function startServices(): AppServices {
  const root = tempRoot()
  const licenses = join(root, 'resources', 'licenses')
  mkdirSync(licenses, { recursive: true })
  writeFileSync(join(licenses, 'NOTICE.txt'), 'Content package fixture notice\n')
  const app = bootstrapApp({ isPackaged: false, repoRoot: root, safeStorage })
  app.pathAuthorizer.addRoot(fixtureRoot)
  services.push(app)
  return app
}

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = tempRoot('falmm-content-fixtures-')
  videoFixture = join(fixtureRoot, 'video.mp4')
  imageFixture = join(fixtureRoot, 'image.png')
  audioFixture = join(fixtureRoot, 'audio.wav')
  await runFfmpeg([
    '-y', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=160x90:rate=12',
    '-pix_fmt', 'yuv420p', videoFixture
  ])
  await runFfmpeg([
    '-y', '-f', 'lavfi', '-i', 'color=c=purple:size=80x60', '-frames:v', '1', '-threads', '1',
    imageFixture
  ])
  await runFfmpeg([
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'pcm_s16le', audioFixture
  ])
}, 120_000)

afterAll(() => {
  for (const app of services.splice(0)) {
    app.generation.dispose()
    app.projectSession.close()
    app.db.close()
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('act and library content packages', () => {
  it('closes archive streams and removes the temp when a validated source disappears', async () => {
    const app = startServices()
    const source = app.projects.create('Vanishing media')
    app.projects.open(source.id)
    app.projectSession.open(source.id)
    const { db, projectPath } = app.projectSession.getOpenProjectContext(source.id)
    const [imported] = await app.media.importFiles(source.id, [imageFixture])
    const revisionId = imported?.asset?.activeRevisionId
    expect(revisionId).toBeDefined()
    const row = db
      .prepare('SELECT relative_path FROM asset_revisions WHERE id = ?')
      .get<{ relative_path: string }>(revisionId)
    if (!row) throw new Error('imported revision fixture is missing')
    const sourcePath = join(projectPath, ...row.relative_path.split('/'))
    const outputRoot = tempRoot()
    const outputPath = join(outputRoot, 'vanishing.falmmlib')
    let destination: WriteStream | undefined

    await expect(
      exportLibraryPackage(
        {
          db,
          projectPath,
          projectId: source.id,
          projectName: source.name,
          appVersion: 'test',
          logger: app.logger,
          fileSystem: {
            createReadStream: (path) => {
              if (path === sourcePath) rmSync(sourcePath)
              return createReadStream(path)
            },
            createWriteStream: (path, options) => {
              destination = createWriteStream(path, options)
              return destination
            }
          }
        },
        outputPath
      )
    ).rejects.toMatchObject({ code: 'IO_ERROR' })

    expect(destination?.destroyed).toBe(true)
    expect(existsSync(outputPath)).toBe(false)
    expect((await readdir(outputRoot)).filter((name) => name.endsWith('.part'))).toEqual([])
  })

  it('rejects a database-controlled media path that escapes the project', async () => {
    const app = startServices()
    const source = app.projects.create('Escaping media path')
    app.projects.open(source.id)
    app.projectSession.open(source.id)
    const { db } = app.projectSession.getOpenProjectContext(source.id)
    const [imported] = await app.media.importFiles(source.id, [imageFixture])
    expect(imported?.ok).toBe(true)
    const revisionId = imported?.asset?.activeRevisionId
    expect(revisionId).toBeDefined()
    db.prepare('UPDATE asset_revisions SET relative_path = ? WHERE id = ?').run(
      '../escape.bin',
      revisionId
    )

    await expect(
      app.contentPackages.exportLibrary(source.id, join(tempRoot(), 'escape.falmmlib'))
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED_PATH',
      message: expect.stringContaining(String(revisionId))
    })
  })

  it('round-trips an act + library into a fresh project, then adopts on re-import', async () => {
    const app = startServices()

    // ---- source project -----------------------------------------------------
    const source = app.projects.create('Source Story')
    app.projects.open(source.id)
    app.projectSession.open(source.id)
    const { db: sourceDb } = app.projectSession.getOpenProjectContext(source.id)

    const imported = await app.media.importFiles(source.id, [videoFixture, imageFixture])
    expect(imported.every(({ ok }) => ok)).toBe(true)
    const videoRevision = imported[0]?.asset?.activeRevisionId as string

    const rob = app.entities.create(source.id, 'character', 'Rob', 'A rabbit.')
    const robView = rob.views[0]
    if (!robView) throw new Error('entity fixture has no view')
    await app.entities.uploadViewImage(source.id, robView.id, imageFixture)
    const robViewRevision = app.entities
      .list(source.id, 'character')[0]
      ?.views[0]?.activeRevisionId as string

    const voice = app.voices.create(source.id, 'Rob voice', 'Gravelly.')
    await app.voices.addImportedRevision(source.id, voice.voice.id, audioFixture)

    const actId = randomUUID()
    const sceneId = randomUUID()
    const slotId = randomUUID()
    app.projectSession.executeBatch(source.id, [
      { type: 'act.create', actId, name: 'Act Zero' },
      { type: 'scene.create', sceneId, actId, name: 'Scene One' },
      { type: 'slot.create', slotId, sceneId, name: 'Opening' },
      {
        type: 'ref.add',
        bindingId: randomUUID(),
        ownerType: 'clip',
        ownerId: slotId,
        role: 'character',
        assetRevisionId: robViewRevision,
        sourceEntityType: 'character',
        sourceEntityId: rob.entity.id,
        sourceViewId: robView.id
      }
    ])
    // A slot prompt that MENTIONS Rob — the id must remap on import.
    sourceDb
      .prepare('UPDATE clip_slots SET prompt_document = ? WHERE id = ?')
      .run(
        JSON.stringify({
          version: 1,
          nodes: [
            { type: 'mention', entityType: 'character', entityId: rob.entity.id },
            { type: 'text', text: ' hops in' }
          ]
        }),
        slotId
      )
    // A generated take on the slot, marked active.
    const takeId = randomUUID()
    const timestamp = new Date().toISOString()
    sourceDb
      .prepare(
        `INSERT INTO clip_takes (id, clip_slot_id, asset_revision_id, generation_job_id, order_key, created_at)
         VALUES (?, ?, ?, NULL, 'a0', ?)`
      )
      .run(takeId, slotId, videoRevision, timestamp)
    sourceDb
      .prepare('UPDATE clip_slots SET active_video_take_id = ?, active_asset_revision_id = ? WHERE id = ?')
      .run(takeId, videoRevision, slotId)

    // The applied storyboard board for the act.
    const draftId = randomUUID()
    const storyboardActId = randomUUID()
    const storyboardSceneId = randomUUID()
    sourceDb
      .prepare(
        `INSERT INTO storyboard_drafts (id, project_id, status, source_story, model_id, created_at, updated_at, applied_at)
         VALUES (?, ?, 'applied', 'Once upon a time', 'test-model', ?, ?, ?)`
      )
      .run(draftId, source.id, timestamp, timestamp, timestamp)
    sourceDb
      .prepare(
        `INSERT INTO storyboard_acts (id, draft_id, title, summary, order_key, applied_act_id)
         VALUES (?, ?, 'Act Zero', 'The beginning.', 'a0', ?)`
      )
      .run(storyboardActId, draftId, actId)
    sourceDb
      .prepare(
        `INSERT INTO storyboard_scenes (id, act_id, title, description, order_key, applied_scene_id)
         VALUES (?, ?, 'Scene One', 'It starts.', 'a0', ?)`
      )
      .run(storyboardSceneId, storyboardActId, sceneId)
    sourceDb
      .prepare(
        `INSERT INTO storyboard_clips (
           id, scene_id, order_key, title, video_prompt, image_prompt,
           video_prompt_document, image_prompt_document, image_role, dialogue, monologue,
           duration_seconds, entity_tags, edited, image_status, image_asset_revision_id,
           applied_slot_id, created_at, updated_at
         ) VALUES (?, ?, 'a0', 'Opening', '@Rob hops in', 'A rabbit', ?, NULL, 'first-frame',
                   'ROB: Hello.', 'ROB: I should keep moving.', 4, ?, 0, 'ready', ?, ?, ?, ?)`
      )
      .run(
        randomUUID(),
        storyboardSceneId,
        JSON.stringify({
          version: 1,
          nodes: [{ type: 'mention', entityType: 'character', entityId: rob.entity.id }]
        }),
        JSON.stringify([{ name: 'Rob', entityType: 'character', entityId: rob.entity.id }]),
        robViewRevision,
        slotId,
        timestamp,
        timestamp
      )

    // ---- export both packages ----------------------------------------------
    const actPackagePath = join(tempRoot(), 'act-zero.falmmact')
    const libraryPackagePath = join(tempRoot(), 'library.falmmlib')
    const exportedAct = await app.contentPackages.exportAct(source.id, storyboardActId, actPackagePath)
    expect(exportedAct.title).toBe('Act Zero')
    expect(existsSync(exportedAct.path)).toBe(true)
    const exportedLibrary = await app.contentPackages.exportLibrary(source.id, libraryPackagePath)
    expect(existsSync(exportedLibrary.path)).toBe(true)

    // ---- fresh target project ------------------------------------------------
    app.projectSession.close()
    const target = app.projects.create('Fresh Start')
    app.projects.open(target.id)
    app.projectSession.open(target.id)
    const { db: targetDb, projectPath: targetPath } =
      app.projectSession.getOpenProjectContext(target.id)

    // Library first (the user's stated flow), then the act.
    const librarySummary = await app.contentPackages.import(target.id, exportedLibrary.path)
    expect(librarySummary.kind).toBe('library')
    expect(librarySummary.entitiesCreated).toBe(1)
    expect(librarySummary.voicesCreated).toBe(1)

    const actSummary = await app.contentPackages.import(target.id, exportedAct.path)
    expect(actSummary.kind).toBe('act')
    expect(actSummary.actTitle).toBe('Act Zero')
    expect(actSummary.scenes).toBe(1)
    expect(actSummary.clips).toBe(1)
    expect(actSummary.takes).toBe(1)
    // Rob traveled with the library import — the act ADOPTS him.
    expect(actSummary.entitiesMatched).toBe(1)
    expect(actSummary.entitiesCreated).toBe(0)
    // The view image revision is content-identical → adopted by checksum.
    expect(actSummary.mediaAssetsMatched).toBeGreaterThanOrEqual(1)

    // ---- the target is whole --------------------------------------------------
    expect(targetDb.pragma('foreign_key_check')).toEqual([])

    const acts = targetDb.prepare('SELECT * FROM acts').all<{ id: string; name: string }>()
    expect(acts).toHaveLength(1)
    expect(acts[0]?.name).toBe('Act Zero')
    const slots = targetDb
      .prepare('SELECT * FROM clip_slots')
      .all<{ id: string; prompt_document: string; active_video_take_id: string | null }>()
    expect(slots).toHaveLength(1)
    const takes = targetDb
      .prepare('SELECT * FROM clip_takes')
      .all<{ id: string; asset_revision_id: string }>()
    expect(takes).toHaveLength(1)
    expect(slots[0]?.active_video_take_id).toBe(takes[0]?.id)

    // No source id crossed over.
    for (const foreignId of [actId, sceneId, slotId, takeId, rob.entity.id, videoRevision]) {
      const hits = targetDb
        .prepare(
          `SELECT (SELECT COUNT(*) FROM acts WHERE id = ?) +
                  (SELECT COUNT(*) FROM scenes WHERE id = ?) +
                  (SELECT COUNT(*) FROM clip_slots WHERE id = ?) +
                  (SELECT COUNT(*) FROM clip_takes WHERE id = ?) +
                  (SELECT COUNT(*) FROM entities WHERE id = ?) +
                  (SELECT COUNT(*) FROM asset_revisions WHERE id = ?) AS count`
        )
        .get<{ count: number }>(foreignId, foreignId, foreignId, foreignId, foreignId, foreignId)
      expect(hits?.count).toBe(0)
    }

    // The slot's mention remapped to the target's Rob.
    const targetRob = targetDb
      .prepare("SELECT id FROM entities WHERE name = 'Rob'")
      .all<{ id: string }>()
    expect(targetRob).toHaveLength(1)
    const slotDoc = JSON.parse(slots[0]?.prompt_document ?? '{}') as {
      nodes: Array<{ type: string; entityId?: string }>
    }
    expect(slotDoc.nodes[0]?.entityId).toBe(targetRob[0]?.id)

    // Take media exists on disk at the imported revision's path.
    const takeRevision = targetDb
      .prepare('SELECT relative_path FROM asset_revisions WHERE id = ?')
      .get<{ relative_path: string }>(takes[0]?.asset_revision_id as string)
    expect(takeRevision).toBeDefined()
    expect(existsSync(join(targetPath, ...(takeRevision?.relative_path ?? '').split('/')))).toBe(true)

    // The board is live: an applied draft with the act on it.
    const targetDraft = targetDb
      .prepare("SELECT id, status FROM storyboard_drafts WHERE status != 'archived'")
      .get<{ id: string; status: string }>()
    expect(targetDraft?.status).toBe('applied')
    const boardClips = targetDb
      .prepare('SELECT applied_slot_id, image_status, monologue FROM storyboard_clips')
      .all<{ applied_slot_id: string | null; image_status: string; monologue: string | null }>()
    expect(boardClips).toHaveLength(1)
    expect(boardClips[0]?.applied_slot_id).toBe(slots[0]?.id)
    expect(boardClips[0]?.image_status).toBe('ready')
    expect(boardClips[0]?.monologue).toBe('ROB: I should keep moving.')

    // Voice with its sample; clone artifacts intentionally absent.
    const voices = targetDb
      .prepare('SELECT id, active_revision_id FROM voice_profiles')
      .all<{ id: string; active_revision_id: string | null }>()
    expect(voices).toHaveLength(1)
    expect(voices[0]?.active_revision_id).not.toBeNull()
    expect(targetDb.prepare('SELECT COUNT(*) AS count FROM voice_clone_artifacts').get<{ count: number }>()?.count).toBe(0)

    // ---- idempotent-ish re-import: everything adopts, nothing duplicates ----
    const secondLibrary = await app.contentPackages.import(target.id, exportedLibrary.path)
    expect(secondLibrary.entitiesCreated).toBe(0)
    expect(secondLibrary.entitiesMatched).toBe(1)
    expect(secondLibrary.voicesCreated).toBe(0)
    expect(secondLibrary.voicesMatched).toBe(1)
    expect(secondLibrary.mediaAssetsCreated).toBe(0)
    expect(targetDb.prepare('SELECT COUNT(*) AS count FROM entities').get<{ count: number }>()?.count).toBe(1)

    // A second ACT import intentionally creates a sibling act (acts are not
    // deduped — the user may want two copies to edit apart) but adopts all
    // media and entities.
    const secondAct = await app.contentPackages.import(target.id, exportedAct.path)
    expect(secondAct.entitiesCreated).toBe(0)
    expect(secondAct.mediaAssetsCreated).toBe(0)
    expect(targetDb.prepare('SELECT COUNT(*) AS count FROM acts').get<{ count: number }>()?.count).toBe(2)
    expect(targetDb.pragma('foreign_key_check')).toEqual([])
  }, 120_000)

  it('refuses an act import while a draft is generating and stays clean on failure', async () => {
    const app = startServices()
    const source = app.projects.create('Blocked Import')
    app.projects.open(source.id)
    app.projectSession.open(source.id)
    const { db } = app.projectSession.getOpenProjectContext(source.id)

    // Minimal act package from this same project: applied draft + storyboard act.
    const timestamp = new Date().toISOString()
    const draftId = randomUUID()
    const storyboardActId = randomUUID()
    db.prepare(
      `INSERT INTO storyboard_drafts (id, project_id, status, source_story, model_id, created_at, updated_at, applied_at)
       VALUES (?, ?, 'applied', 'story', 'test-model', ?, ?, ?)`
    ).run(draftId, source.id, timestamp, timestamp, timestamp)
    db.prepare(
      `INSERT INTO storyboard_acts (id, draft_id, title, summary, order_key, applied_act_id)
       VALUES (?, ?, 'Lone Act', '', 'a0', NULL)`
    ).run(storyboardActId, draftId)
    const packagePath = join(tempRoot(), 'lone-act.falmmact')
    await app.contentPackages.exportAct(source.id, storyboardActId, packagePath)

    // A tampered package with an undeclared archive entry must be rejected.
    const { openPromise } = await import('yauzl')
    const { ZipFile } = await import('yazl')
    const { createWriteStream } = await import('node:fs')
    const { finished } = await import('node:stream/promises')
    const sourceZip = await openPromise(packagePath, { autoClose: false, lazyEntries: true })
    const entries = new Map<string, Buffer>()
    for await (const entry of sourceZip.eachEntry()) {
      if (entry.fileName.endsWith('/')) continue
      const chunks: Buffer[] = []
      for await (const chunk of await sourceZip.openReadStreamPromise(entry)) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      entries.set(entry.fileName, Buffer.concat(chunks))
    }
    sourceZip.close()
    entries.set('media/smuggled.bin', Buffer.from('not declared by the manifest'))
    const tamperedPath = join(tempRoot(), 'tampered.falmmact')
    const tampered = new ZipFile()
    const output = createWriteStream(tamperedPath)
    tampered.outputStream.pipe(output)
    for (const [name, body] of entries) tampered.addBuffer(body, name)
    tampered.end()
    await finished(output)
    await expect(app.contentPackages.import(source.id, tamperedPath)).rejects.toMatchObject({
      code: 'INVALID_INPUT'
    })

    // Flip the draft into a generating state — the import must refuse.
    db.prepare("UPDATE storyboard_drafts SET status = 'generating', applied_at = NULL WHERE id = ?").run(draftId)
    await expect(app.contentPackages.import(source.id, packagePath)).rejects.toMatchObject({
      code: 'CONFLICT'
    })
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM storyboard_acts").get<{ count: number }>()?.count
    ).toBe(1)
    expect(AppError).toBeDefined()
  }, 60_000)
})
