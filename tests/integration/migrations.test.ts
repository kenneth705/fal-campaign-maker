import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError } from '@shared/ipc/envelope'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { projectMigrations } from '@main/db/project'
import { getSchemaVersion, runMigrations, type Migration } from '@main/db/migrations'
import { initialKeys } from '@shared/util/order-key'

const tempDirs: string[] = []
const databases: Database[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'falmm-test-'))
  tempDirs.push(dir)
  return dir
}

function track(db: Database): Database {
  databases.push(db)
  return db
}

afterEach(() => {
  for (const db of databases.splice(0)) {
    try {
      db.close()
    } catch {
      // Destructive-failure restoration closes the handle by contract.
    }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('migration runner', () => {
  it('0040 preserves judgements and adds clip rubrics and durable QC constraints', () => {
    const db = track(openDatabase(':memory:'))
    const { projectId, slotIds } = seedProjectAt13(db, false)
    runMigrations(db, projectMigrations.slice(0, 39))
    const timestamp = '2026-09-04T12:00:00.000Z'
    db.prepare(
      `INSERT INTO assets (id, project_id, kind, display_name, origin, created_at, updated_at)
       VALUES ('qc-asset', ?, 'image', 'QC', 'generated', ?, ?)`
    ).run(projectId, timestamp, timestamp)
    db.prepare(
      `INSERT INTO asset_revisions
       (id, asset_id, version, relative_path, mime_type, checksum, byte_size, created_at)
       VALUES ('qc-revision', 'qc-asset', 1, 'qc.png', 'image/png', 'checksum', 1, ?)`
    ).run(timestamp)
    db.prepare(
      `INSERT INTO clip_takes (id, clip_slot_id, asset_revision_id, order_key, created_at)
       VALUES ('qc-take', ?, 'qc-revision', 'a', ?)`
    ).run(slotIds[0], timestamp)
    const insertJudgement = `INSERT INTO image_judgements
      (id, candidate_revision_id, rubric_kind, status, verdict, score, issues_json, critique,
       raw_output, reference_revision_ids_json, brief, judge_model, prompt_version, created_at)
      VALUES (?, 'qc-revision', ?, 'judged', 'fail', 4, '["rotated desk"]', 'Restore desk',
       '{"score":4}', '["master"]', 'Office', 'judge', 'v2:old', ?)`
    db.prepare(insertJudgement).run('qc-old', 'setup-still', timestamp)
    const original = db.prepare('SELECT * FROM image_judgements').get()

    expect(runMigrations(db, projectMigrations)).toMatchObject({
      fromVersion: 39,
      toVersion: 44,
      applied: ['clip-qc', 'campaign', 'campaign-assets', 'campaign-qc', 'campaign-asset-removals']
    })
    expect(db.prepare('SELECT * FROM image_judgements').get()).toEqual(original)
    for (const kind of ['clip-still', 'clip-video']) {
      expect(() => db.prepare(insertJudgement).run(kind, kind, timestamp)).not.toThrow()
    }
    expect(() => db.prepare(insertJudgement).run('bad', 'unsupported', timestamp)).toThrow()
    const insertQc = db.prepare(`INSERT INTO clip_qc_results
      (id, lineage_id, target_kind, clip_slot_id, take_id, candidate_revision_id,
       status, judgement_id, created_at, updated_at)
      VALUES (?, 'lineage', ?, ?, ?, 'qc-revision', ?, 'qc-old', ?, ?)`)
    insertQc.run('qc-result', 'take', slotIds[0], 'qc-take', 'judging', timestamp, timestamp)
    expect(() =>
      insertQc.run('duplicate', 'take', slotIds[0], 'qc-take', 'judging', timestamp, timestamp)
    ).toThrow()
    expect(() =>
      insertQc.run('bad-status', 'take', slotIds[0], null, 'unsupported', timestamp, timestamp)
    ).toThrow()
    expect(() =>
      insertQc.run('bad-target', 'unsupported', slotIds[0], null, 'judging', timestamp, timestamp)
    ).toThrow()
    expect(() =>
      insertQc.run('bad-fk', 'take', slotIds[0], 'absent', 'judging', timestamp, timestamp)
    ).toThrow()
    expect(
      db.prepare('SELECT frame_revision_ids_json, attempt FROM clip_qc_results').get()
    ).toEqual({ frame_revision_ids_json: '[]', attempt: 0 })
    db.prepare("DELETE FROM image_judgements WHERE id = 'qc-old'").run()
    expect(db.prepare('SELECT judgement_id FROM clip_qc_results').get()).toEqual({
      judgement_id: null
    })
    db.prepare("DELETE FROM clip_takes WHERE id = 'qc-take'").run()
    expect(db.prepare('SELECT id FROM clip_qc_results').all()).toEqual([])
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('applies all project migrations through audio denoise FK actions', () => {
    const db = track(openDatabase(':memory:'))
    const result = runMigrations(db, projectMigrations)
    expect(result).toMatchObject({
      fromVersion: 0,
      toVersion: 44,
      applied: [
        'project-initial-schema',
        'generation-queue-durability',
        'audio-placements-semantic-targets',
        'voice-revision-preview-assets',
        'editor-document-revisions',
        'assembly-binding-groups-and-pinning',
        'dialogue-generation-durability',
        'storyboard-drafts',
        'storyboard-planning',
        'storyboard-prompt-documents',
        'storyboard-image-family',
        'storyboard-dialogue-video-family',
        'voice-clone-artifacts',
        'named-editor-timelines',
        'drop-editor-document-json',
        'scoped-timelines',
        'narration-sessions',
        'revision-lineage',
        'audio-disassembly',
        'entity-color',
        'audio-redub',
        'audio-redub-engine',
        'clip-confirmations',
        'generation-job-order',
        'audio-denoise',
        'audio-denoise-fk-actions',
        'identity-qc',
        'onboarding',
        'image-judgements',
        'scene-cards',
        'judge-rubric-turnaround',
        'film-target',
        'clip-monologue',
        'onboarding-props-stage',
        'production-operations',
        'storyboard-recovery',
        'production-preferences',
        'floorplan-layout',
        'visual-identity',
        'clip-qc',
        'campaign',
        'campaign-assets',
        'campaign-qc',
        'campaign-asset-removals'
      ]
    })
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'audio_denoise_runs'"
        )
        .get()
    ).toBeTruthy()
    expect(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'scene_cards'")
        .get()
    ).toBeTruthy()
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'image_judgements'"
        )
        .get()
    ).toBeTruthy()
    expect(
      db
        .prepare("SELECT name FROM pragma_table_info('storyboard_clips') WHERE name = 'monologue'")
        .get()
    ).toEqual({ name: 'monologue' })
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'onboarding_sessions'"
        )
        .get()
    ).toBeTruthy()
    expect(
      db
        .prepare(
          "SELECT name FROM pragma_table_info('entity_views') WHERE name = 'pending_generation_job_id'"
        )
        .get()
    ).toEqual({ name: 'pending_generation_job_id' })
    expect(
      db
        .prepare(
          'SELECT "table", "from", "to", on_update, on_delete FROM pragma_foreign_key_list(\'onboarding_sessions\') WHERE "from" = \'project_id\''
        )
        .get()
    ).toEqual({
      table: 'project_meta',
      from: 'project_id',
      to: 'id',
      on_update: 'CASCADE',
      on_delete: 'CASCADE'
    })
  })

  it('upgrades v33 onboarding rows and admits only the new props stage', () => {
    const db = track(openDatabase(':memory:'))
    runMigrations(db, projectMigrations.slice(0, 33))
    const projectId = '00000000-0000-4000-8000-000000000001'
    const sessionId = '00000000-0000-4000-8000-000000000002'
    const timestamp = '2026-09-01T12:00:00.000Z'
    db.prepare(
      `INSERT INTO project_meta
         (id, name, slug, schema_version, prompt_document, default_settings,
          assembly_timeline_id, created_at, updated_at)
       VALUES (?, 'Props', 'props', 33, '{}', '{}', 'assembly', ?, ?)`
    ).run(projectId, timestamp, timestamp)
    db.prepare(
      `INSERT INTO onboarding_sessions
         (id, project_id, status, stage, story, model_id, transcript, state,
          planning_session_id, created_at, updated_at)
       VALUES (?, ?, 'active', 'locations', 'Story', 'model', '[]', '{}', NULL, ?, ?)`
    ).run(sessionId, projectId, timestamp, timestamp)

    runMigrations(db, projectMigrations)

    expect(
      db.prepare('SELECT id, stage, story FROM onboarding_sessions WHERE id = ?').get(sessionId)
    ).toEqual({ id: sessionId, stage: 'locations', story: 'Story' })
    expect(() =>
      db.prepare('UPDATE onboarding_sessions SET stage = ? WHERE id = ?').run('props', sessionId)
    ).not.toThrow()
    expect(() =>
      db.prepare('UPDATE onboarding_sessions SET stage = ? WHERE id = ?').run('bogus', sessionId)
    ).toThrow()
    expect(() =>
      db
        .prepare(
          `INSERT INTO onboarding_sessions
           (id, project_id, status, stage, story, model_id, transcript, state,
            planning_session_id, created_at, updated_at)
         VALUES (?, ?, 'active', 'props', 'Other', 'model', '[]', '{}', NULL, ?, ?)`
        )
        .run('00000000-0000-4000-8000-000000000003', projectId, timestamp, timestamp)
    ).toThrow()
  })

  it('backfills generation job order keys in created order', () => {
    const db = track(openDatabase(':memory:'))
    runMigrations(db, projectMigrations.slice(0, 23))
    const projectId = '00000000-0000-4000-8000-000000000001'
    db.prepare(
      `INSERT INTO project_meta
         (id, name, slug, schema_version, prompt_document, default_settings,
          assembly_timeline_id, created_at, updated_at)
       VALUES (?, 'Migration', 'migration', 23, '{}', '{}', 'timeline', ?, ?)`
    ).run(projectId, '2026-08-23T00:00:00.000Z', '2026-08-23T00:00:00.000Z')
    for (const [id, createdAt] of [
      ['job-late', '2026-08-23T00:00:03.000Z'],
      ['job-early', '2026-08-23T00:00:01.000Z'],
      ['job-middle', '2026-08-23T00:00:02.000Z']
    ]) {
      db.prepare(
        `INSERT INTO generation_jobs
           (id, project_id, owner_type, owner_id, state, model_family_id, endpoint_id,
            endpoint_schema_fingerprint, provider_input, created_at, updated_at)
         VALUES (?, ?, 'free', '', 'draft', 'family', 'endpoint', 'fingerprint', '{}', ?, ?)`
      ).run(id, projectId, createdAt, createdAt)
    }

    runMigrations(db, projectMigrations)

    const rows = db
      .prepare('SELECT id, order_key FROM generation_jobs ORDER BY order_key')
      .all<{ id: string; order_key: string }>()
    expect(rows.map(({ id }) => id)).toEqual(['job-early', 'job-middle', 'job-late'])
    expect(rows.map(({ order_key }) => order_key)).toEqual(initialKeys(3))
  })

  it('applies the global schema, records it, and is a no-op on re-run', () => {
    const db = track(openDatabase(join(makeTempDir(), 'app.sqlite')))

    const first = runMigrations(db, globalMigrations)
    expect(first).toMatchObject({
      fromVersion: 0,
      toVersion: 7,
      applied: [
        'global-initial-schema',
        'catalog-family-key',
        'family-prompt-guide',
        'project-archive',
        'custom-lora',
        'production-budget',
        'brand-library'
      ]
    })
    expect(getSchemaVersion(db)).toBe(7)
    expect(
      db.prepare('SELECT name FROM schema_migrations WHERE version = 1').get<{ name: string }>()
    ).toEqual({ name: 'global-initial-schema' })
    expect(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_index'")
        .get()
    ).toBeTruthy()

    expect(runMigrations(db, globalMigrations)).toEqual({
      fromVersion: 7,
      toVersion: 7,
      applied: []
    })
  })

  it('rejects a database created by a newer app version', () => {
    const db = track(openDatabase(':memory:'))
    db.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      )
    `)
    db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(
      99,
      'future',
      new Date().toISOString()
    )

    try {
      runMigrations(db, globalMigrations)
      expect.fail('Expected a schema conflict')
    } catch (error) {
      expect(error).toBeInstanceOf(AppError)
      expect((error as AppError).code).toBe('CONFLICT')
      expect((error as Error).message).toContain('created by a newer version')
    }
  })

  it('creates a backup before a destructive migration', () => {
    const dir = makeTempDir()
    const db = track(openDatabase(join(dir, 'app.sqlite')))
    runMigrations(db, [baseMigration])

    const result = runMigrations(db, [baseMigration, destructiveMigration])

    expect(result.backupPath).toBe(join(dir, 'app.sqlite.bak.v1'))
    expect(existsSync(result.backupPath!)).toBe(true)
    const backup = track(openDatabase(result.backupPath!))
    expect(getSchemaVersion(backup)).toBe(1)
  })

  it('rolls back and restores a destructive migration on failure', () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'app.sqlite')
    const db = track(openDatabase(filePath))
    runMigrations(db, [baseMigration])

    const failing: Migration = {
      version: 2,
      name: 'destructive-failure',
      destructive: true,
      up(database) {
        database.prepare('UPDATE marker SET value = ?').run('changed')
        throw new Error('migration exploded')
      }
    }

    expect(() => runMigrations(db, [baseMigration, failing])).toThrowError(AppError)

    const restored = track(openDatabase(filePath))
    expect(getSchemaVersion(restored)).toBe(1)
    expect(restored.prepare('SELECT value FROM marker').get<{ value: string }>()).toEqual({
      value: 'original'
    })
  })

  it('rejects non-contiguous migration versions', () => {
    const db = track(openDatabase(':memory:'))
    expect(() => runMigrations(db, [{ ...baseMigration, version: 2 }])).toThrow(
      'unique and contiguous'
    )
  })
})

function seedProjectAt13(
  db: Database,
  withV2: boolean
): {
  projectId: string
  legacyDocumentId: string
  slotIds: [string, string]
} {
  runMigrations(db, projectMigrations.slice(0, 13))
  const projectId = '00000000-0000-4000-8000-000000000001'
  const legacyDocumentId = '00000000-0000-4000-8000-000000000002'
  const actId = '00000000-0000-4000-8000-000000000003'
  const sceneId = '00000000-0000-4000-8000-000000000004'
  const slotIds: [string, string] = [
    '00000000-0000-4000-8000-000000000005',
    '00000000-0000-4000-8000-000000000006'
  ]
  const timestamp = '2026-08-16T12:00:00.000Z'
  db.prepare(
    `INSERT INTO project_meta
       (id, name, slug, schema_version, prompt_document, default_settings,
        assembly_timeline_id, created_at, updated_at)
     VALUES (?, 'Migration', 'migration', 13, '{}', '{}', ?, ?, ?)`
  ).run(projectId, legacyDocumentId, timestamp, timestamp)
  db.prepare(
    `INSERT INTO acts
       (id, project_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
     VALUES (?, ?, 'Act', 'a', '{}', '{}', ?, ?)`
  ).run(actId, projectId, timestamp, timestamp)
  db.prepare(
    `INSERT INTO scenes
       (id, act_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
     VALUES (?, ?, 'Scene', 'a', '{}', '{}', ?, ?)`
  ).run(sceneId, actId, timestamp, timestamp)
  for (const [index, slotId] of slotIds.entries()) {
    db.prepare(
      `INSERT INTO clip_slots
         (id, scene_id, name, order_key, prompt_document, settings_override,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, '{}', '{}', ?, ?)`
    ).run(
      slotId,
      sceneId,
      `Slot ${index + 1}`,
      String.fromCharCode(97 + index),
      timestamp,
      timestamp
    )
  }
  db.prepare(
    `INSERT INTO editor_documents
       (id, project_id, name, document_json, is_assembly, created_at, updated_at,
        kind, body, revision)
     VALUES (?, ?, 'Assembly', '{}', 1, ?, ?, NULL, NULL, 0)`
  ).run(legacyDocumentId, projectId, timestamp, timestamp)
  if (withV2) {
    db.prepare(
      `INSERT INTO editor_documents
         (id, project_id, name, document_json, is_assembly, created_at, updated_at,
          kind, body, revision)
       VALUES ('editor-model-v2', ?, 'Editor Model', '{"v":2}', 0, ?, ?,
               'editor-model-v2', '{"v":2}', 3)`
    ).run(projectId, timestamp, timestamp)
  }
  for (const [index, slotId] of slotIds.entries()) {
    db.prepare(
      `INSERT INTO assembly_bindings
         (id, editor_document_id, clip_slot_id, timeline_item_id, fragment_group_id,
          pinned_take_id, timing_json, created_at, updated_at, timeline_item_ids, pinned)
       VALUES (?, ?, ?, ?, ?, NULL, '{}', ?, ?, ?, 0)`
    ).run(
      `binding-${index}`,
      legacyDocumentId,
      slotId,
      `item-${index}`,
      slotId,
      timestamp,
      timestamp,
      JSON.stringify([`item-${index}`])
    )
  }
  return { projectId, legacyDocumentId, slotIds }
}

describe('named editor timeline migration', () => {
  it('remints the v2 row, repoints bindings, and permits the same slot in two documents', () => {
    const db = track(openDatabase(':memory:'))
    const { projectId, slotIds } = seedProjectAt13(db, true)

    runMigrations(db, projectMigrations)

    const migrated = db
      .prepare("SELECT id, name FROM editor_documents WHERE kind = 'editor-model-v2'")
      .get<{ id: string; name: string }>()!
    expect(migrated.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    )
    expect(migrated).toMatchObject({ name: 'Timeline 1' })
    expect(
      db
        .prepare('SELECT DISTINCT editor_document_id FROM assembly_bindings')
        .all<{ editor_document_id: string }>()
    ).toEqual([{ editor_document_id: migrated.id }])

    expect(() =>
      db
        .prepare(
          `INSERT INTO editor_documents
           (id, project_id, name, is_assembly, created_at, updated_at,
            kind, body, revision)
         VALUES (?, ?, 'Timeline 1', 0, ?, ?, 'editor-model-v2', '{}', 1)`
        )
        .run(
          '00000000-0000-4000-8000-000000000020',
          projectId,
          '2026-08-16T12:00:01.000Z',
          '2026-08-16T12:00:01.000Z'
        )
    ).toThrow()

    const secondDocumentId = '00000000-0000-4000-8000-000000000021'
    db.prepare(
      `INSERT INTO editor_documents
         (id, project_id, name, is_assembly, created_at, updated_at,
          kind, body, revision)
       VALUES (?, ?, 'Act II', 0, ?, ?, 'editor-model-v2', '{}', 1)`
    ).run(secondDocumentId, projectId, '2026-08-16T12:00:02.000Z', '2026-08-16T12:00:02.000Z')
    expect(() =>
      db
        .prepare(
          `INSERT INTO assembly_bindings
           (id, editor_document_id, clip_slot_id, timeline_item_id, fragment_group_id,
            timing_json, created_at, updated_at, timeline_item_ids, pinned)
         VALUES ('second-binding', ?, ?, 'second-item', ?, '{}', ?, ?, '["second-item"]', 0)`
        )
        .run(
          secondDocumentId,
          slotIds[0],
          slotIds[0],
          '2026-08-16T12:00:03.000Z',
          '2026-08-16T12:00:03.000Z'
        )
    ).not.toThrow()
  })

  it('leaves legacy bindings in place when no v2 row exists', () => {
    const db = track(openDatabase(':memory:'))
    const { legacyDocumentId } = seedProjectAt13(db, false)

    runMigrations(db, projectMigrations)

    expect(
      db
        .prepare('SELECT DISTINCT editor_document_id FROM assembly_bindings')
        .all<{ editor_document_id: string }>()
    ).toEqual([{ editor_document_id: legacyDocumentId }])
  })
})

describe('drop-editor-document-json migration', () => {
  it('drops the column and preserves body, revision, and bindings', () => {
    const db = track(openDatabase(':memory:'))
    seedProjectAt13(db, true)

    runMigrations(db, projectMigrations)

    const columns = db
      .prepare('PRAGMA table_info(editor_documents)')
      .all<{ name: string }>()
      .map((column) => column.name)
    expect(columns).not.toContain('document_json')

    const migrated = db
      .prepare("SELECT body, revision FROM editor_documents WHERE kind = 'editor-model-v2'")
      .get<{ body: string; revision: number }>()!
    expect(migrated).toEqual({ body: '{"v":2}', revision: 3 })
    // The FK from assembly_bindings must have survived the column drop intact.
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(db.prepare('SELECT COUNT(*) AS n FROM assembly_bindings').get<{ n: number }>()).toEqual({
      n: 2
    })
  })
})

const baseMigration: Migration = {
  version: 1,
  name: 'base',
  destructive: false,
  up(db) {
    db.exec('CREATE TABLE marker (value TEXT NOT NULL)')
    db.prepare('INSERT INTO marker (value) VALUES (?)').run('original')
  }
}

const destructiveMigration: Migration = {
  version: 2,
  name: 'destructive',
  destructive: true,
  up(db) {
    db.exec('ALTER TABLE marker ADD COLUMN note TEXT')
  }
}
