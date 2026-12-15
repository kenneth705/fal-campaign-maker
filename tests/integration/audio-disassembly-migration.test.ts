import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { runMigrations } from '@main/db/migrations'
import { projectMigrations } from '@main/db/project'

let db: Database | null = null

afterEach(() => {
  db?.close()
  db = null
})

describe('audio disassembly migration', () => {
  it('creates the tables on a fresh database and upgrades a v18 database', () => {
    db = openDatabase(':memory:')
    runMigrations(db, projectMigrations.slice(0, 18))
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name = 'audio_disassemblies'").get()
    ).toBeUndefined()
    const result = runMigrations(db, projectMigrations)
    expect(result).toMatchObject({
      fromVersion: 18,
      toVersion: 44,
      applied: [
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
      db.prepare("SELECT name FROM sqlite_master WHERE name = 'audio_dialogue_segments'").get()
    ).toBeTruthy()
    expect(
      db.prepare("SELECT name FROM pragma_table_info('entities') WHERE name = 'color'").get()
    ).toBeTruthy()
  })

  it('cascades segments and nulls their deleted character', () => {
    db = openDatabase(':memory:')
    runMigrations(db, projectMigrations)
    const ids = {
      project: '00000000-0000-4000-8000-000000000001',
      asset: '00000000-0000-4000-8000-000000000002',
      revision: '00000000-0000-4000-8000-000000000003',
      character: '00000000-0000-4000-8000-000000000004',
      disassembly: '00000000-0000-4000-8000-000000000005',
      segment: '00000000-0000-4000-8000-000000000006'
    }
    const timestamp = '2026-08-19T12:00:00.000Z'
    db.prepare(
      `INSERT INTO project_meta
         (id, name, slug, schema_version, prompt_document, default_settings,
          assembly_timeline_id, created_at, updated_at)
       VALUES (?, 'Project', 'project', 19, '{}', '{}', 'assembly', ?, ?)`
    ).run(ids.project, timestamp, timestamp)
    db.prepare(
      `INSERT INTO assets
         (id, project_id, kind, display_name, origin, active_revision_id, created_at, updated_at)
       VALUES (?, ?, 'video', 'Clip', 'imported', NULL, ?, ?)`
    ).run(ids.asset, ids.project, timestamp, timestamp)
    db.prepare(
      `INSERT INTO asset_revisions
         (id, asset_id, version, relative_path, mime_type, checksum, byte_size, created_at)
       VALUES (?, ?, 1, 'media/clip.mp4', 'video/mp4', 'checksum', 1, ?)`
    ).run(ids.revision, ids.asset, timestamp)
    db.prepare('UPDATE assets SET active_revision_id = ? WHERE id = ?').run(ids.revision, ids.asset)
    db.prepare(
      `INSERT INTO entities
         (id, project_id, type, name, description, created_at, updated_at)
       VALUES (?, ?, 'character', 'Rob', '', ?, ?)`
    ).run(ids.character, ids.project, timestamp, timestamp)
    db.prepare(
      `INSERT INTO audio_disassemblies
         (id, project_id, source_revision_id, state, step, created_at, updated_at)
       VALUES (?, ?, ?, 'running', 'match', ?, ?)`
    ).run(ids.disassembly, ids.project, ids.revision, timestamp, timestamp)
    db.prepare(
      `INSERT INTO audio_dialogue_segments
         (id, disassembly_id, idx, start_seconds, end_seconds, speaker_key, text, character_id)
       VALUES (?, ?, 0, 0, 1, 'speaker_0', 'Line', ?)`
    ).run(ids.segment, ids.disassembly, ids.character)

    db.prepare('DELETE FROM entities WHERE id = ?').run(ids.character)
    expect(
      db.prepare('SELECT character_id FROM audio_dialogue_segments WHERE id = ?').get(ids.segment)
    ).toEqual({ character_id: null })
    db.prepare('DELETE FROM audio_disassemblies WHERE id = ?').run(ids.disassembly)
    expect(
      db.prepare('SELECT 1 FROM audio_dialogue_segments WHERE id = ?').get(ids.segment)
    ).toBeUndefined()
  })

  it('0022 carries v21 redub rows over as resemble/attempt-1 with the new identity', () => {
    db = openDatabase(':memory:')
    runMigrations(db, projectMigrations.slice(0, 21))
    const ids = {
      project: '00000000-0000-4000-8000-000000000001',
      asset: '00000000-0000-4000-8000-000000000002',
      revision: '00000000-0000-4000-8000-000000000003',
      character: '00000000-0000-4000-8000-000000000004',
      disassembly: '00000000-0000-4000-8000-000000000005',
      segment: '00000000-0000-4000-8000-000000000006',
      redub: '00000000-0000-4000-8000-000000000007'
    }
    const timestamp = '2026-08-21T12:00:00.000Z'
    db.prepare(
      `INSERT INTO project_meta
         (id, name, slug, schema_version, prompt_document, default_settings,
          assembly_timeline_id, created_at, updated_at)
       VALUES (?, 'Project', 'project', 21, '{}', '{}', 'assembly', ?, ?)`
    ).run(ids.project, timestamp, timestamp)
    db.prepare(
      `INSERT INTO assets
         (id, project_id, kind, display_name, origin, active_revision_id, created_at, updated_at)
       VALUES (?, ?, 'audio', 'Sample', 'imported', NULL, ?, ?)`
    ).run(ids.asset, ids.project, timestamp, timestamp)
    db.prepare(
      `INSERT INTO asset_revisions
         (id, asset_id, version, relative_path, mime_type, checksum, byte_size, created_at)
       VALUES (?, ?, 1, 'media/sample.wav', 'audio/wav', 'checksum', 1, ?)`
    ).run(ids.revision, ids.asset, timestamp)
    db.prepare(
      `INSERT INTO entities (id, project_id, type, name, description, created_at, updated_at)
       VALUES (?, ?, 'character', 'Rob', '', ?, ?)`
    ).run(ids.character, ids.project, timestamp, timestamp)
    db.prepare(
      `INSERT INTO audio_disassemblies
         (id, project_id, source_revision_id, state, step, created_at, updated_at)
       VALUES (?, ?, ?, 'succeeded', 'done', ?, ?)`
    ).run(ids.disassembly, ids.project, ids.revision, timestamp, timestamp)
    db.prepare(
      `INSERT INTO audio_dialogue_segments
         (id, disassembly_id, idx, start_seconds, end_seconds, speaker_key, text, character_id)
       VALUES (?, ?, 0, 0, 1, 'speaker_0', 'Line', ?)`
    ).run(ids.segment, ids.disassembly, ids.character)
    db.prepare(
      `INSERT INTO audio_redub_segments
         (id, project_id, segment_id, character_id, voice_revision_id, state, placed_at,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'succeeded', ?, ?, ?)`
    ).run(
      ids.redub,
      ids.project,
      ids.segment,
      ids.character,
      ids.revision,
      timestamp,
      timestamp,
      timestamp
    )

    runMigrations(db, projectMigrations)
    const row = db
      .prepare(
        `SELECT engine, voice_revision_id, el_voice, voice_key, attempt, state, placed_at
         FROM audio_redub_segments WHERE id = ?`
      )
      .get(ids.redub)
    expect(row).toEqual({
      engine: 'resemble',
      voice_revision_id: ids.revision,
      el_voice: null,
      voice_key: ids.revision,
      attempt: 1,
      state: 'succeeded',
      placed_at: timestamp
    })
    // The rebuilt UNIQUE allows a different engine for the same segment…
    db.prepare(
      `INSERT INTO audio_redub_segments
         (id, project_id, segment_id, character_id, engine, el_voice, voice_key, state,
          created_at, updated_at)
       VALUES ('00000000-0000-4000-8000-000000000008', ?, ?, ?, 'elevenlabs', 'Brian',
               'el:Brian', 'running', ?, ?)`
    ).run(ids.project, ids.segment, ids.character, timestamp, timestamp)
    // …but still refuses a duplicate of the same identity.
    expect(() =>
      db
        .prepare(
          `INSERT INTO audio_redub_segments
             (id, project_id, segment_id, character_id, engine, el_voice, voice_key, state,
              created_at, updated_at)
           VALUES ('00000000-0000-4000-8000-000000000009', ?, ?, ?, 'elevenlabs', 'Brian',
                   'el:Brian', 'running', ?, ?)`
        )
        .run(ids.project, ids.segment, ids.character, timestamp, timestamp)
    ).toThrow(/UNIQUE/i)
  })
})
