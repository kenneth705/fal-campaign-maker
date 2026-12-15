import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { SettingsRepository } from '@main/repositories/settings'
import { createLogger } from '@main/services/logger'
import { ProjectService } from '@main/services/projects'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import { DEFAULT_VIDEO_FAMILY_KEY } from '@shared/catalog/seed-list'
import { AppError } from '@shared/ipc/envelope'

const expectedDirectories = [
  join('media', 'images'),
  join('media', 'video'),
  join('media', 'audio'),
  join('media', 'references'),
  join('media', 'voices'),
  'thumbnails',
  'waveforms',
  'proxies',
  'renders',
  'imports',
  'temp'
]

const expectedProjectTables = [
  'acts',
  'assembly_bindings',
  'asset_revisions',
  'assets',
  'audio_denoise_runs',
  'audio_dialogue_segments',
  'audio_disassemblies',
  'audio_placements',
  'audio_redub_segments',
  'campaign_approvals',
  'campaign_asset_removals',
  'campaign_assets',
  'campaign_change_sets',
  'campaign_concepts',
  'campaign_deliverables',
  'campaign_document_revisions',
  'campaign_documents',
  'campaign_exports',
  'campaign_job_links',
  'campaign_messages',
  'campaign_qc_checks',
  'campaign_source_attachments',
  'campaigns',
  'clip_qc_results',
  'clip_slots',
  'clip_takes',
  'dialogue_lines',
  'dialogue_scripts',
  'editor_documents',
  'entities',
  'entity_identity_embeddings',
  'entity_views',
  'generation_jobs',
  'image_judgements',
  'job_events',
  'narration_sessions',
  'onboarding_sessions',
  'production_operations',
  'project_meta',
  'project_preferences',
  'reference_bindings',
  'scene_cards',
  'scene_ledger_rows',
  'scene_setup_attempts',
  'scene_setups',
  'scenes',
  'schema_migrations',
  'storyboard_acts',
  'storyboard_clips',
  'storyboard_drafts',
  'storyboard_planning_sessions',
  'storyboard_scenes',
  'take_identity_scores',
  'visual_identity_embeddings',
  'visual_identity_reviews',
  'voice_assignments',
  'voice_clone_artifacts',
  'voice_profiles',
  'voice_revisions'
]

function expectAppError(error: unknown, code: AppError['code']): void {
  expect(error).toBeInstanceOf(AppError)
  expect((error as AppError).code).toBe(code)
}

describe('ProjectService', () => {
  let tempRoot: string
  let db: Database
  let service: ProjectService
  let timestampIndex: number

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'falmm-projects-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: tempRoot })
    ensureWorkspaceDirs(workspace)
    db = openDatabase(workspace.globalDbPath)
    runMigrations(db, globalMigrations)
    timestampIndex = 0
    service = new ProjectService({
      workspace,
      db,
      settings: new SettingsRepository(db),
      logger: createLogger({ dir: workspace.logsDir, name: 'projects-test' }),
      pathAuthorizer: new PathAuthorizer(),
      now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, timestampIndex++))
    })
  })

  afterEach(() => {
    db.close()
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('refreshes project-card counts on open (in-app boards used to read 0 forever)', () => {
    const project = service.create('Counted')
    expect(service.list().find((p) => p.id === project.id)?.actCount).toBe(0)

    const projectDb = openDatabase(join(project.path, 'project.sqlite'))
    projectDb
      .prepare(
        `INSERT INTO acts (id, project_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
         VALUES ('act-1', ?, 'Act I', 'a0', '{"version":1,"nodes":[]}', '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(project.id)
    projectDb
      .prepare(
        `INSERT INTO scenes (id, act_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
         VALUES ('scene-1', 'act-1', 'Scene 1', 'a0', '{"version":1,"nodes":[]}', '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run()
    projectDb
      .prepare(
        `INSERT INTO clip_slots (id, scene_id, name, order_key, prompt_document, settings_override, created_at, updated_at)
         VALUES ('slot-1', 'scene-1', 'Clip 1', 'a0', '{"version":1,"nodes":[]}', '{"durationSeconds":7}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run()
    projectDb.close()

    service.open(project.id)
    const summary = service.list().find((p) => p.id === project.id)
    expect(summary?.actCount).toBe(1)
    expect(summary?.sceneCount).toBe(1)
    expect(summary?.clipCount).toBe(1)
  })

  it('creates the complete layout, migrates project.sqlite, and indexes the project', () => {
    const project = service.create('  My Fîlm!! 2  ')

    expect(project.name).toBe('My Fîlm!! 2')
    expect(project.slug).toBe('my-film-2')
    expect(project.path).toBe(join(tempRoot, 'projects', `${project.slug}--${project.id}`))
    for (const relativePath of expectedDirectories) {
      expect(existsSync(join(project.path, relativePath))).toBe(true)
    }

    const projectDb = openDatabase(join(project.path, 'project.sqlite'))
    expect(
      projectDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all<{ name: string }>()
        .map(({ name }) => name)
    ).toEqual(expectedProjectTables)
    expect(
      projectDb.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()
    ).toEqual({ version: 44 })
    expect(
      projectDb
        .prepare(
          `SELECT id, name, slug, schema_version, prompt_document, default_settings
           FROM project_meta`
        )
        .get()
    ).toEqual({
      id: project.id,
      name: 'My Fîlm!! 2',
      slug: 'my-film-2',
      schema_version: 44,
      prompt_document: '{"version":1,"nodes":[]}',
      default_settings: '{}'
    })
    projectDb.close()

    expect(db.prepare('SELECT project_id, path FROM project_index').get()).toEqual({
      project_id: project.id,
      path: project.path
    })

    try {
      service.create('   ')
      expect.fail('Expected an empty name to be rejected')
    } catch (error) {
      expectAppError(error, 'INVALID_INPUT')
    }
  })

  it('opens projects, updates recency, and distinguishes unknown projects from missing directories', () => {
    const project = service.create('Open Me')
    expect(project.lastOpenedAt).toBeNull()

    const opened = service.open(project.id)
    expect(opened.lastOpenedAt).toBe('2026-01-01T00:00:01.000Z')

    try {
      service.open('00000000-0000-4000-8000-000000000000')
      expect.fail('Expected unknown project to be rejected')
    } catch (error) {
      expectAppError(error, 'NOT_FOUND')
    }

    rmSync(project.path, { recursive: true })
    try {
      service.open(project.id)
      expect.fail('Expected a missing directory to be rejected')
    } catch (error) {
      expectAppError(error, 'IO_ERROR')
      expect((error as AppError).details).toMatchObject({ path: project.path })
    }
  })

  it('renames only the display name and leaves the stable directory and slug unchanged', () => {
    const project = service.create('Original Name')
    const renamed = service.rename(project.id, '  New Display Name  ')

    expect(renamed).toMatchObject({
      id: project.id,
      name: 'New Display Name',
      slug: project.slug,
      path: project.path
    })
    expect(existsSync(project.path)).toBe(true)

    const projectDb = openDatabase(join(project.path, 'project.sqlite'))
    expect(projectDb.prepare('SELECT name, slug FROM project_meta').get()).toEqual({
      name: 'New Display Name',
      slug: project.slug
    })
    projectDb.close()
  })

  it('duplicates the full self-contained project with a new identity', () => {
    const source = service.create('Source')
    const mediaPath = join(source.path, 'media', 'video', 'take.mp4')
    writeFileSync(mediaPath, 'copied-media')

    const copy = service.duplicate(source.id)

    expect(copy.id).not.toBe(source.id)
    expect(copy.name).toBe('Source Copy')
    expect(copy.slug).toBe('source-copy')
    expect(copy.path).not.toBe(source.path)
    expect(readFileSync(join(copy.path, 'media', 'video', 'take.mp4'), 'utf8')).toBe('copied-media')
    expect(readFileSync(mediaPath, 'utf8')).toBe('copied-media')

    const sourceDb = openDatabase(join(source.path, 'project.sqlite'))
    const copyDb = openDatabase(join(copy.path, 'project.sqlite'))
    expect(sourceDb.prepare('SELECT id, name FROM project_meta').get()).toEqual({
      id: source.id,
      name: 'Source'
    })
    expect(copyDb.prepare('SELECT id, name FROM project_meta').get()).toEqual({
      id: copy.id,
      name: 'Source Copy'
    })
    sourceDb.close()
    copyDb.close()
  })

  it('picks a cover from project media without an open session, and copies it in', () => {
    const project = service.create('Cover Art')
    const seed = (id: string, kind: string, relativePath: string, thumb: string | null) => {
      const db = openDatabase(join(project.path, 'project.sqlite'))
      db.prepare(
        `INSERT INTO assets (id, project_id, kind, display_name, origin, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'generated', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      ).run(`asset-${id}`, project.id, kind, `${kind} ${id}`)
      db.prepare(
        `INSERT INTO asset_revisions
           (id, asset_id, version, relative_path, mime_type, checksum, byte_size,
            thumbnail_relative_path, created_at)
         VALUES (?, ?, 1, ?, 'image/png', 'sum', 4, ?, '2026-01-01T00:00:0${id}.000Z')`
      ).run(id, `asset-${id}`, relativePath, thumb)
      db.close()
    }
    const still = join('media', 'images', 'still.png')
    const poster = join('thumbnails', 'take.png')
    writeFileSync(join(project.path, still), 'PNG1')
    writeFileSync(join(project.path, poster), 'PNG2')
    seed('1', 'image', still, null)
    seed('2', 'video', join('media', 'video', 'take.mp4'), poster)

    // No project session is open here — this is the Projects grid case.
    const candidates = service.listCoverCandidates(project.id)
    expect(candidates.map((c) => `${c.kind}:${c.revisionId}`)).toEqual(['video:2', 'image:1'])
    // A video candidate previews as its poster frame, not the .mp4.
    expect(readFileSync(service.resolveCoverCandidateFile(project.id, '2'), 'utf8')).toBe('PNG2')

    const withCover = service.setThumbnailFromRevision(project.id, '1')
    expect(withCover.thumbnailPath).toMatch(/^thumbnails[/\\]cover-.*\.png$/)
    // Copied, not referenced: deleting the source must not blank the card.
    const coverPath = service.resolveCoverFile(project.id)
    expect(coverPath).not.toBeNull()
    rmSync(join(project.path, still))
    expect(readFileSync(coverPath!, 'utf8')).toBe('PNG1')

    // Re-setting replaces the file (new name busts the renderer's URL cache).
    const replaced = service.setThumbnailFromRevision(project.id, '2')
    expect(replaced.thumbnailPath).not.toBe(withCover.thumbnailPath)
    expect(existsSync(coverPath!)).toBe(false)

    const cleared = service.clearThumbnail(project.id)
    expect(cleared.thumbnailPath).toBeNull()
    expect(service.resolveCoverFile(project.id)).toBeNull()
  })

  it('refuses a cover path that escapes the project directory', () => {
    const project = service.create('Escape Attempt')
    const db = openDatabase(join(project.path, 'project.sqlite'))
    db.prepare(
      `INSERT INTO assets (id, project_id, kind, display_name, origin, created_at, updated_at)
       VALUES ('asset-evil', ?, 'image', 'evil', 'generated', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
    ).run(project.id)
    db.prepare(
      `INSERT INTO asset_revisions
         (id, asset_id, version, relative_path, mime_type, checksum, byte_size, created_at)
       VALUES ('evil', 'asset-evil', 1, ?, 'image/png', 'sum', 4, '2026-01-01T00:00:00.000Z')`
    ).run(join('..', '..', 'secrets.png'))
    db.close()

    expect(() => service.resolveCoverCandidateFile(project.id, 'evil')).toThrow(AppError)
    expect(() => service.resolveCoverCandidateFile(project.id, 'evil')).toThrow(
      /outside the project/
    )
  })

  it('re-stamps the editor document’s project id when duplicating', () => {
    const source = service.create('Editable')
    const sourceDb = openDatabase(join(source.path, 'project.sqlite'))
    const body = JSON.stringify({
      schemaVersion: 1,
      projectId: source.id,
      timeline: { tracks: [], clips: [], transitions: [], markers: [] }
    })
    sourceDb
      .prepare(
        `INSERT INTO editor_documents
           (id, project_id, name, is_assembly, created_at, updated_at, kind, body, revision)
         VALUES ('editor-model-v2', ?, 'Editor Model', 0, '2026-01-01T00:00:00.000Z',
                 '2026-01-01T00:00:00.000Z', 'editor-model-v2', ?, 1)`
      )
      .run(source.id, body)
    sourceDb.close()

    const copy = service.duplicate(source.id)

    // Rows follow project_meta.id by cascade; the JSON does not, and every v2
    // editor feature reads the project id from INSIDE the document.
    const copyDb = openDatabase(join(copy.path, 'project.sqlite'))
    const row = copyDb
      .prepare("SELECT body FROM editor_documents WHERE kind = 'editor-model-v2'")
      .get<{ body: string }>()
    copyDb.close()
    expect(JSON.parse(row!.body).projectId).toBe(copy.id)
    expect(row!.body).not.toContain(source.id)
  })

  it('archives and unarchives without touching the project directory', () => {
    const project = service.create('Shelved')
    const before = readFileSync(join(project.path, 'project.sqlite'))

    const archived = service.archive(project.id)
    expect(archived.archivedAt).toBe('2026-01-01T00:00:01.000Z')
    // Still indexed and still on disk — archive is a view state, not a move.
    expect(service.list().find((p) => p.id === project.id)?.archivedAt).toBe(archived.archivedAt)
    expect(existsSync(project.path)).toBe(true)
    expect(readFileSync(join(project.path, 'project.sqlite'))).toEqual(before)

    const restored = service.unarchive(project.id)
    expect(restored.archivedAt).toBeNull()
    expect(service.list().find((p) => p.id === project.id)?.archivedAt).toBeNull()
    expect(restored.path).toBe(project.path)
  })

  it('starts new projects on the default video family, and unset when the catalog lacks it', () => {
    // No catalog seeded yet: the lookup misses and the project starts unset
    // rather than pointing at a family row that does not exist.
    const unseeded = service.create('Before Catalog')
    const unseededDb = openDatabase(join(unseeded.path, 'project.sqlite'))
    expect(unseededDb.prepare('SELECT default_settings FROM project_meta').get()).toEqual({
      default_settings: '{}'
    })
    unseededDb.close()

    db.prepare(
      `INSERT INTO model_families (id, key, display_name, media_type)
       VALUES ('fam-seedance-25', ?, 'Seedance 2.5', 'video')`
    ).run(DEFAULT_VIDEO_FAMILY_KEY)

    const seeded = service.create('After Catalog')
    const seededDb = openDatabase(join(seeded.path, 'project.sqlite'))
    expect(seededDb.prepare('SELECT default_settings FROM project_meta').get()).toEqual({
      default_settings: '{"videoModelFamilyId":"fam-seedance-25"}'
    })
    seededDb.close()
  })

  it('moves projects to trash and restores to the original or a collision-safe path', () => {
    const first = service.create('Round Trip')
    const firstTrashPath = join(tempRoot, 'projects', '.trash', first.id)

    service.moveToTrash(first.id)
    expect(existsSync(first.path)).toBe(false)
    expect(existsSync(firstTrashPath)).toBe(true)
    expect(service.list()).toEqual([])
    expect(service.listTrash()).toEqual([
      {
        projectId: first.id,
        name: first.name,
        slug: first.slug,
        trashedAt: '2026-01-01T00:00:01.000Z'
      }
    ])

    const restored = service.restore(first.id)
    expect(restored.path).toBe(first.path)
    expect(existsSync(first.path)).toBe(true)
    expect(service.listTrash()).toEqual([])

    service.moveToTrash(first.id)
    mkdirSync(first.path, { recursive: true })
    const collisionSafe = service.restore(first.id)
    expect(collisionSafe.path).toBe(`${first.path}-restored-1`)
    expect(existsSync(collisionSafe.path)).toBe(true)
  })

  it('permanently deletes only trashed projects', () => {
    const project = service.create('Delete Me')

    try {
      service.permanentlyDelete(project.id)
      expect.fail('Expected a live project delete to be rejected')
    } catch (error) {
      expectAppError(error, 'NOT_FOUND')
    }

    service.moveToTrash(project.id)
    const trashPath = join(tempRoot, 'projects', '.trash', project.id)
    service.permanentlyDelete(project.id)
    expect(existsSync(trashPath)).toBe(false)
    expect(service.listTrash()).toEqual([])
  })

  it('lists durable project state after constructing a fresh service', () => {
    const project = service.create('Persistent')
    service.open(project.id)
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: tempRoot })

    const restarted = new ProjectService({
      workspace,
      db,
      settings: new SettingsRepository(db),
      logger: createLogger({ dir: workspace.logsDir, name: 'restart-test' }),
      pathAuthorizer: new PathAuthorizer()
    })

    expect(restarted.list()).toEqual(service.list())
    expect(restarted.list()[0]).toMatchObject({ id: project.id, name: 'Persistent' })
  })
})
