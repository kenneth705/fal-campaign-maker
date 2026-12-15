import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { safeStorage } from 'electron'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import { configureFfmpeg, runFfmpeg } from '@main/media/ffmpeg'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { SettingsRepository } from '@main/repositories/settings'
import { CatalogService } from '@main/services/catalog'
import { SecureCredentialService } from '@main/services/credentials'
import { EntityService } from '@main/services/entities'
import { createLogger, type Logger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { ProjectService } from '@main/services/projects'
import { ProjectSessionService } from '@main/services/project-session'
import { StoryboardService } from '@main/services/storyboard'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import { catalogFamilyId } from '@shared/catalog/ids'
import { transitionPrompt } from '@shared/domain/camera-moves'
import { AppError } from '@shared/ipc/envelope'

let fixtureRoot: string
let videoFixture: string
let videoFixtureB: string

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = mkdtempSync(join(tmpdir(), 'falmm-transition-fixture-'))
  videoFixture = join(fixtureRoot, 'video.mp4')
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc=duration=1:size=160x90:rate=12',
    '-pix_fmt',
    'yuv420p',
    videoFixture
  ])
  // A visibly DIFFERENT video (distinct checksum + frames): stands in for a
  // regenerated neighbor take in the frame-refresh tests.
  videoFixtureB = join(fixtureRoot, 'video-b.mp4')
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'smptebars=duration=1:size=160x90:rate=12',
    '-pix_fmt',
    'yuv420p',
    videoFixtureB
  ])
})

afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }))

describe('storyboard transitions', () => {
  let root: string
  let globalDb: Database
  let projectDb: Database
  let logger: Logger
  let session: ProjectSessionService
  let media: MediaService
  let catalog: CatalogService
  let storyboard: StoryboardService
  let projectId: string
  let projectPath: string
  let liveSceneId: string
  let fromClipId: string
  let toClipId: string
  let fromSlotId: string
  let toSlotId: string
  const familyId = catalogFamilyId('minimax-h3')

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-transition-test-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    const settings = new SettingsRepository(globalDb)
    logger = createLogger({ dir: workspace.logsDir, name: 'transition-test' })
    const pathAuthorizer = new PathAuthorizer()
    pathAuthorizer.addRoot(fixtureRoot)
    pathAuthorizer.addRoot(workspace.root)
    const projects = new ProjectService({
      workspace,
      db: globalDb,
      settings,
      logger,
      pathAuthorizer
    })
    projectId = projects.create('Transitions').id
    projectPath = projects.getPath(projectId)
    projects.open(projectId)
    session = new ProjectSessionService({ projects, logger })
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
    media = new MediaService({ session, pathAuthorizer, logger })
    catalog = new CatalogService({
      db: globalDb,
      settings,
      logger,
      credentials: new SecureCredentialService({ settings, safeStorage, logger, env: {} })
    })
    catalog.seedFromFixtures(resolve(process.cwd(), 'resources/catalog-seed'))
    const entities = new EntityService({ session, media, logger })
    storyboard = new StoryboardService({
      session,
      entities,
      catalog,
      media,
      generation: {} as never,
      imageJudge: { judgeImage: vi.fn() } as never,
      adapter: {} as never,
      settings,
      logger,
      emit: () => undefined
    })
    seedAppliedPair()
  })

  afterEach(() => {
    session.close()
    globalDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  function seedAppliedPair(): void {
    const now = '2026-01-01T00:00:00.000Z'
    const draftId = randomUUID()
    const draftActId = randomUUID()
    const draftSceneId = randomUUID()
    const liveActId = randomUUID()
    liveSceneId = randomUUID()
    fromClipId = randomUUID()
    toClipId = randomUUID()
    fromSlotId = randomUUID()
    toSlotId = randomUUID()
    projectDb
      .prepare(
        `INSERT INTO acts
           (id, project_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
         VALUES (?, ?, 'Act', 'a0', '{"version":1,"nodes":[]}', '{}', ?, ?)`
      )
      .run(liveActId, projectId, now, now)
    projectDb
      .prepare(
        `INSERT INTO scenes
           (id, act_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
         VALUES (?, ?, 'Scene', 'a0', '{"version":1,"nodes":[]}', '{}', ?, ?)`
      )
      .run(liveSceneId, liveActId, now, now)
    projectDb
      .prepare(
        `INSERT INTO storyboard_drafts
           (id, project_id, status, source_story, model_id, created_at, updated_at, applied_at)
         VALUES (?, ?, 'applied', 'Story', 'model', ?, ?, ?)`
      )
      .run(draftId, projectId, now, now, now)
    projectDb
      .prepare(
        `INSERT INTO storyboard_acts
           (id, draft_id, title, summary, order_key, applied_act_id)
         VALUES (?, ?, 'Act', '', 'a0', ?)`
      )
      .run(draftActId, draftId, liveActId)
    projectDb
      .prepare(
        `INSERT INTO storyboard_scenes
           (id, act_id, title, description, order_key, applied_scene_id)
         VALUES (?, ?, 'Scene', '', 'a0', ?)`
      )
      .run(draftSceneId, draftActId, liveSceneId)
    const insertSlot = projectDb.prepare(
      `INSERT INTO clip_slots
         (id, scene_id, name, order_key, prompt_document, settings_override, created_at, updated_at)
       VALUES (?, ?, ?, ?, '{"version":1,"nodes":[]}', '{}', ?, ?)`
    )
    insertSlot.run(fromSlotId, liveSceneId, 'Clip A', 'a0', now, now)
    insertSlot.run(toSlotId, liveSceneId, 'Clip B', 'a1', now, now)
    const insertClip = projectDb.prepare(
      `INSERT INTO storyboard_clips
         (id, scene_id, order_key, title, video_prompt, image_prompt, video_prompt_document,
          image_prompt_document, image_role, duration_seconds, entity_tags, edited,
          image_status, applied_slot_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, '', '', '{"version":1,"nodes":[]}',
               '{"version":1,"nodes":[]}', 'reference', 5, '[]', 0, 'none', ?, ?, ?)`
    )
    insertClip.run(fromClipId, draftSceneId, 'a0', 'Clip A', fromSlotId, now, now)
    insertClip.run(toClipId, draftSceneId, 'a1', 'Clip B', toSlotId, now, now)
  }

  async function attachVideos(): Promise<void> {
    for (const slotId of [fromSlotId, toSlotId]) {
      const imported = await media.importFiles(projectId, [videoFixture])
      const revisionId = imported[0]?.asset?.activeRevisionId
      if (!revisionId) throw new Error('video fixture import failed')
      const takeId = randomUUID()
      projectDb
        .prepare(
          `INSERT INTO clip_takes
             (id, clip_slot_id, asset_revision_id, generation_job_id, order_key, created_at)
           VALUES (?, ?, ?, NULL, 'a0', ?)`
        )
        .run(takeId, slotId, revisionId, '2026-01-01T00:00:00.000Z')
      projectDb
        .prepare(
          `UPDATE clip_slots
           SET active_video_take_id = ?, active_asset_revision_id = ? WHERE id = ?`
        )
        .run(takeId, revisionId, slotId)
    }
  }

  it('reports only seeded video families that support both endpoint frames', () => {
    for (const [key, minimum] of [
      ['kling-3-v3-pro', 3],
      ['minimax-h3', 5],
      ['ltx-2-3', 6],
      ['seedance-2-5', 4]
    ] as const) {
      expect(catalog.transitionEndpointFor(catalogFamilyId(key)).minDurationSeconds).toBe(minimum)
    }
    expect(() => catalog.transitionEndpointFor(catalogFamilyId('minimax-h3-lora'))).toThrow()
    expect(() => catalog.transitionEndpointFor(catalogFamilyId('ltx-2-3-quality'))).toThrow()
    const keys = catalog.listTransitionVideoFamilies().map(({ familyKey }) => familyKey)
    expect(keys).not.toContain('minimax-h3-lora')
    expect(keys).not.toContain('ltx-2-3-quality')
  })

  it('inserts a materialized transition with extracted endpoint frames and provenance', async () => {
    await attachVideos()
    const result = await storyboard.insertTransition(projectId, {
      fromClipId,
      toClipId,
      familyId,
      cameraMove: 'push-in'
    })
    const clips = result.draft.acts[0]?.scenes[0]?.clips ?? []
    expect(clips.map(({ id }) => id)).toEqual([fromClipId, result.clipId, toClipId])
    expect(clips[1]).toMatchObject({
      title: 'Transition: Push In',
      videoPrompt: transitionPrompt('push-in'),
      durationSeconds: 5,
      imageRole: 'first-frame',
      imageStatus: 'ready',
      appliedSlotId: result.slotId
    })
    const liveSlots = projectDb
      .prepare('SELECT id FROM clip_slots WHERE scene_id = ? ORDER BY order_key, id')
      .all<{ id: string }>(liveSceneId)
    expect(liveSlots.map(({ id }) => id)).toEqual([fromSlotId, result.slotId, toSlotId])
    const bindings = projectDb
      .prepare(
        `SELECT rb.role, rb.asset_revision_id, ar.relative_path, ar.provenance
         FROM reference_bindings rb JOIN asset_revisions ar ON ar.id = rb.asset_revision_id
         WHERE rb.owner_type = 'clip' AND rb.owner_id = ? ORDER BY rb.role`
      )
      .all<{
        role: string
        asset_revision_id: string
        relative_path: string
        provenance: string
      }>(result.slotId)
    expect(bindings.map(({ role }) => role).sort()).toEqual(['first-frame', 'last-frame'])
    for (const binding of bindings) {
      expect(existsSync(join(projectPath, binding.relative_path))).toBe(true)
      expect(JSON.parse(binding.provenance)).toMatchObject({ kind: 'extracted-frame' })
    }
    const defaults = projectDb
      .prepare('SELECT settings_override FROM clip_slots WHERE id = ?')
      .get<{ settings_override: string }>(result.slotId)
    expect(JSON.parse(defaults?.settings_override ?? '{}')).toEqual({
      durationSeconds: 5,
      videoModelFamilyId: familyId
    })

    storyboard.storyboardCommand(projectId, {
      type: 'clip.update',
      clipId: result.clipId,
      patch: { durationSeconds: 7 }
    })
    const updated = projectDb
      .prepare('SELECT settings_override FROM clip_slots WHERE id = ?')
      .get<{ settings_override: string }>(result.slotId)
    expect(JSON.parse(updated?.settings_override ?? '{}')).toEqual({
      durationSeconds: 7,
      videoModelFamilyId: familyId
    })
  })

  function bindingsOf(slotId: string): Record<string, string> {
    const rows = projectDb
      .prepare(
        `SELECT role, asset_revision_id FROM reference_bindings
         WHERE owner_type = 'clip' AND owner_id = ?`
      )
      .all<{ role: string; asset_revision_id: string }>(slotId)
    return Object.fromEntries(rows.map((row) => [row.role, row.asset_revision_id]))
  }

  async function swapActiveTake(slotId: string, fixturePath: string): Promise<string> {
    const imported = await media.importFiles(projectId, [fixturePath])
    const revisionId = imported[0]?.asset?.activeRevisionId
    if (!revisionId) throw new Error('video fixture import failed')
    const takeId = randomUUID()
    projectDb
      .prepare(
        `INSERT INTO clip_takes
           (id, clip_slot_id, asset_revision_id, generation_job_id, order_key, created_at)
         VALUES (?, ?, ?, NULL, 'a1', ?)`
      )
      .run(takeId, slotId, revisionId, '2026-01-02T00:00:00.000Z')
    projectDb
      .prepare(
        `UPDATE clip_slots SET active_video_take_id = ?, active_asset_revision_id = ? WHERE id = ?`
      )
      .run(takeId, revisionId, slotId)
    return revisionId
  }

  it('updateTransition rewrites the move and re-cuts BOTH frames from the current neighbors', async () => {
    await attachVideos()
    const inserted = await storyboard.insertTransition(projectId, {
      fromClipId,
      toClipId,
      familyId,
      cameraMove: 'push-in'
    })
    const before = bindingsOf(inserted.slotId)

    const updated = await storyboard.updateTransition(projectId, {
      clipId: inserted.clipId,
      familyId,
      cameraMove: 'pan-left'
    })
    expect(updated.durationSeconds).toBe(5)
    const clip = updated.draft.acts[0]?.scenes[0]?.clips.find(({ id }) => id === inserted.clipId)
    expect(clip).toMatchObject({
      title: 'Transition: Pan Left',
      videoPrompt: transitionPrompt('pan-left'),
      durationSeconds: 5,
      imageStatus: 'ready',
      confirmedImageRevisionId: null
    })
    const after = bindingsOf(inserted.slotId)
    expect(Object.keys(after).sort()).toEqual(['first-frame', 'last-frame'])
    // Rewriting the transition rebuilds it against the board as it stands NOW:
    // both frames are freshly extracted assets, never the originals reused.
    expect(after['first-frame']).not.toBe(before['first-frame'])
    expect(after['last-frame']).not.toBe(before['last-frame'])
    expect(clip?.imageAssetRevisionId).toBe(after['first-frame'])
    const slotState = projectDb
      .prepare('SELECT name, settings_override, prompt_document FROM clip_slots WHERE id = ?')
      .get<{ name: string; settings_override: string; prompt_document: string }>(inserted.slotId)
    expect(slotState?.name).toBe('Transition: Pan Left')
    expect(JSON.parse(slotState?.settings_override ?? '{}')).toEqual({
      durationSeconds: 5,
      videoModelFamilyId: familyId
    })
    expect(slotState?.prompt_document).toContain(transitionPrompt('pan-left'))

    // A clip without the last-frame marker is not a transition — refused loudly.
    await expect(
      storyboard.updateTransition(projectId, { clipId: fromClipId, familyId, cameraMove: 'roll' })
    ).rejects.toThrow('not a camera-move transition')
  })

  it('refreshTransitionFrames no-ops while neighbors are unchanged, re-cuts the stale side after a new take', async () => {
    await attachVideos()
    const inserted = await storyboard.insertTransition(projectId, {
      fromClipId,
      toClipId,
      familyId,
      cameraMove: 'zoom-in'
    })
    const before = bindingsOf(inserted.slotId)

    const fresh = await storyboard.refreshTransitionFrames(projectId, inserted.clipId)
    expect(fresh.changed).toBe(false)
    expect(bindingsOf(inserted.slotId)).toEqual(before)

    // Clip A gets a NEW active take — the transition's opening frame is stale.
    const newRevisionId = await swapActiveTake(fromSlotId, videoFixtureB)
    const refreshed = await storyboard.refreshTransitionFrames(projectId, inserted.clipId)
    expect(refreshed.changed).toBe(true)
    const after = bindingsOf(inserted.slotId)
    expect(after['first-frame']).not.toBe(before['first-frame'])
    // The other neighbor didn't change — its frame is left exactly as it was.
    expect(after['last-frame']).toBe(before['last-frame'])
    const provenance = projectDb
      .prepare('SELECT provenance FROM asset_revisions WHERE id = ?')
      .get<{ provenance: string }>(after['first-frame'] as string)
    expect(JSON.parse(provenance?.provenance ?? '{}')).toMatchObject({
      kind: 'extracted-frame',
      sourceRevisionId: newRevisionId,
      position: 'last'
    })
    const clip = refreshed.draft.acts[0]?.scenes[0]?.clips.find(
      ({ id }) => id === inserted.clipId
    )
    expect(clip?.imageAssetRevisionId).toBe(after['first-frame'])
    // The prompt/title/duration were NOT touched — refresh is frames-only.
    expect(clip).toMatchObject({
      title: 'Transition: Zoom In',
      videoPrompt: transitionPrompt('zoom-in'),
      durationSeconds: 5
    })
  })

  it('rejects an undone apply atomically', async () => {
    await attachVideos()
    projectDb.prepare('DELETE FROM scenes WHERE id = ?').run(liveSceneId)
    const beforeClips = projectDb.prepare('SELECT COUNT(*) AS count FROM storyboard_clips').get<{
      count: number
    }>()?.count
    await expect(
      storyboard.insertTransition(projectId, {
        fromClipId,
        toClipId,
        familyId,
        cameraMove: 'arc'
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' } satisfies Partial<AppError>)
    expect(
      projectDb.prepare('SELECT COUNT(*) AS count FROM storyboard_clips').get<{ count: number }>()
        ?.count
    ).toBe(beforeClips)
    expect(projectDb.prepare('SELECT COUNT(*) AS count FROM clip_slots').get<{ count: number }>()?.count).toBe(0)
  })

  it('rejects non-adjacent clips and a missing active video', async () => {
    await attachVideos()
    await expect(
      storyboard.insertTransition(projectId, {
        fromClipId: toClipId,
        toClipId: fromClipId,
        familyId,
        cameraMove: 'pan-left'
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' } satisfies Partial<AppError>)
    projectDb
      .prepare('UPDATE clip_slots SET active_video_take_id = NULL WHERE id = ?')
      .run(toSlotId)
    await expect(
      storyboard.insertTransition(projectId, {
        fromClipId,
        toClipId,
        familyId,
        cameraMove: 'pan-left'
      })
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' } satisfies Partial<AppError>)
  })

  it('extracts a real last frame, records provenance, and cleans temp files', async () => {
    const imported = await media.importFiles(projectId, [videoFixture])
    const revisionId = imported[0]?.asset?.activeRevisionId
    if (!revisionId) throw new Error('video fixture import failed')
    const extracted = await media.extractLastFrame(projectId, revisionId, {
      kind: 'extracted-frame',
      position: 'last'
    })
    expect(extracted.revision.mimeType).toBe('image/png')
    expect(extracted.revision.provenance).toMatchObject({
      kind: 'extracted-frame',
      position: 'last'
    })
    expect(existsSync(join(projectPath, extracted.revision.relativePath))).toBe(true)
    expect(readdirSync(join(projectPath, 'temp'))).toEqual([])

    // It must be the TRUE last frame. The fixture is 12 frames at 12 fps, so
    // frame 11 (pts 0.9167) is final — an -sseof seek that stops at the first
    // decoded frame (~0.2s early) yields frame 10 instead, which shipped once.
    // Seek times sit just BELOW each frame's pts: extractFrame rounds to 3
    // decimals, and 0.917 > 0.9167 would seek past the stream's final frame.
    const lastPng = await readFile(join(projectPath, extracted.revision.relativePath))
    const finalFrame = await media.extractFrame(projectId, revisionId, 0.9)
    const earlierFrame = await media.extractFrame(projectId, revisionId, 0.8)
    const finalPng = await readFile(join(projectPath, finalFrame.revision.relativePath))
    const earlierPng = await readFile(join(projectPath, earlierFrame.revision.relativePath))
    expect(lastPng.equals(finalPng)).toBe(true)
    expect(lastPng.equals(earlierPng)).toBe(false)
  })
})
