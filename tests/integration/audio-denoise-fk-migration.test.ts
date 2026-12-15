import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { runMigrations } from '@main/db/migrations'
import { projectMigrations } from '@main/db/project'

let db: Database | null = null

afterEach(() => {
  db?.close()
  db = null
})

describe('audio denoise FK actions migration', () => {
  it('preserves rows, nulls deleted results, and cascades deleted sources', () => {
    db = openDatabase(':memory:')
    runMigrations(db, projectMigrations.slice(0, 25))
    const ids = {
      project: '00000000-0000-4000-8000-000000000001',
      sourceAsset: '00000000-0000-4000-8000-000000000002',
      sourceRevision: '00000000-0000-4000-8000-000000000003',
      resultAsset: '00000000-0000-4000-8000-000000000004',
      run: '00000000-0000-4000-8000-000000000005'
    }
    const timestamp = '2026-08-24T12:00:00.000Z'
    db.prepare(
      `INSERT INTO project_meta
         (id, name, slug, schema_version, prompt_document, default_settings,
          assembly_timeline_id, created_at, updated_at)
       VALUES (?, 'Project', 'project', 25, '{}', '{}', 'assembly', ?, ?)`
    ).run(ids.project, timestamp, timestamp)
    db.prepare(
      `INSERT INTO assets
         (id, project_id, kind, display_name, origin, active_revision_id, created_at, updated_at)
       VALUES (?, ?, 'audio', 'Source', 'imported', NULL, ?, ?),
              (?, ?, 'audio', 'Result', 'generated', NULL, ?, ?)`
    ).run(
      ids.sourceAsset,
      ids.project,
      timestamp,
      timestamp,
      ids.resultAsset,
      ids.project,
      timestamp,
      timestamp
    )
    db.prepare(
      `INSERT INTO asset_revisions
         (id, asset_id, version, relative_path, mime_type, checksum, byte_size, created_at)
       VALUES (?, ?, 1, 'media/audio/source.wav', 'audio/wav', 'checksum', 1, ?)`
    ).run(ids.sourceRevision, ids.sourceAsset, timestamp)
    db.prepare(
      `INSERT INTO audio_denoise_runs
         (id, project_id, editor_document_id, timeline_clip_id, source_revision_id,
          source_in_seconds, source_out_seconds, state, result_asset_id,
          output_duration_seconds, error_message, placed_at, created_at, updated_at)
       VALUES (?, ?, 'document', 'clip', ?, 1.25, 4.5, 'succeeded', ?, 3.25,
               NULL, ?, ?, ?)`
    ).run(
      ids.run,
      ids.project,
      ids.sourceRevision,
      ids.resultAsset,
      timestamp,
      timestamp,
      timestamp
    )
    const before = db.prepare('SELECT * FROM audio_denoise_runs WHERE id = ?').get(ids.run)

    const result = runMigrations(db, projectMigrations)

    expect(result).toMatchObject({
      fromVersion: 25,
      toVersion: 44,
      applied: [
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
    expect(db.prepare('SELECT * FROM audio_denoise_runs WHERE id = ?').get(ids.run)).toEqual(before)
    expect(
      db
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'index' AND name = 'idx_audio_denoise_runs_project_state'`
        )
        .get()
    ).toEqual({ name: 'idx_audio_denoise_runs_project_state' })

    db.prepare('DELETE FROM assets WHERE id = ?').run(ids.resultAsset)
    expect(
      db.prepare('SELECT result_asset_id FROM audio_denoise_runs WHERE id = ?').get(ids.run)
    ).toEqual({ result_asset_id: null })

    db.prepare('DELETE FROM assets WHERE id = ?').run(ids.sourceAsset)
    expect(db.prepare('SELECT 1 FROM audio_denoise_runs WHERE id = ?').get(ids.run)).toBeUndefined()
  })
})
