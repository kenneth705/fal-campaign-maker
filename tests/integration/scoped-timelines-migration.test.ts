import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { runMigrations } from '@main/db/migrations'
import { projectMigrations } from '@main/db/project'

let db: Database | null = null

afterEach(() => {
  db?.close()
  db = null
})

describe('scoped timelines migration', () => {
  it('backfills v2 scopes and enforces one Film timeline per project', () => {
    db = openDatabase(':memory:')
    runMigrations(db, projectMigrations.slice(0, 15))
    const projectId = '00000000-0000-4000-8000-000000000001'
    const timestamp = '2026-08-17T12:00:00.000Z'
    db.prepare(
      `INSERT INTO project_meta
         (id, name, slug, schema_version, prompt_document, default_settings,
          assembly_timeline_id, created_at, updated_at)
       VALUES (?, 'Scoped', 'scoped', 15, '{}', '{}', 'assembly', ?, ?)`
    ).run(projectId, timestamp, timestamp)
    for (const [id, name, orderKey] of [
      ['00000000-0000-4000-8000-000000000010', 'Act I', 'b'],
      ['00000000-0000-4000-8000-000000000011', 'Act I', 'a'],
      ['00000000-0000-4000-8000-000000000012', 'Act II', 'c']
    ]) {
      db.prepare(
        `INSERT INTO acts
           (id, project_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
         VALUES (?, ?, ?, ?, '{}', '{}', ?, ?)`
      ).run(id, projectId, name, orderKey, timestamp, timestamp)
    }
    for (const [id, name, kind] of [
      ['00000000-0000-4000-8000-000000000020', 'Full film', 'editor-model-v2'],
      ['00000000-0000-4000-8000-000000000021', '  Act I  ', 'editor-model-v2'],
      ['00000000-0000-4000-8000-000000000022', 'Scratch', 'editor-model-v2'],
      ['00000000-0000-4000-8000-000000000023', 'Legacy', 'editor-model']
    ]) {
      db.prepare(
        `INSERT INTO editor_documents
           (id, project_id, name, is_assembly, created_at, updated_at, kind, body, revision)
         VALUES (?, ?, ?, 0, ?, ?, ?, '{}', 1)`
      ).run(id, projectId, name, timestamp, timestamp, kind)
    }

    runMigrations(db, projectMigrations.slice(0, 16))

    const rows = db
      .prepare(
        `SELECT name, scope_type, scope_id FROM editor_documents
         ORDER BY name`
      )
      .all<{ name: string; scope_type: string | null; scope_id: string | null }>()
    expect(rows).toEqual([
      {
        name: '  Act I  ',
        scope_type: 'act',
        scope_id: '00000000-0000-4000-8000-000000000011'
      },
      { name: 'Full film', scope_type: 'film', scope_id: null },
      { name: 'Legacy', scope_type: null, scope_id: null },
      { name: 'Scratch', scope_type: 'custom', scope_id: null }
    ])

    expect(() =>
      db!.prepare(
        `INSERT INTO editor_documents
           (id, project_id, name, is_assembly, created_at, updated_at,
            kind, body, revision, scope_type, scope_id)
         VALUES ('00000000-0000-4000-8000-000000000024', ?, 'Another film', 0, ?, ?,
                 'editor-model-v2', '{}', 1, 'film', NULL)`
      ).run(projectId, timestamp, timestamp)
    ).toThrow()
  })
})
