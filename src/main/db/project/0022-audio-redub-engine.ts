import type { Migration } from '../migrations'

/**
 * Redub rows gain an engine (resemble | elevenlabs), an attempt counter for
 * fresh redos, and a denormalized voice_key so both engines share one
 * idempotency identity: UNIQUE(segment_id, engine, voice_key). SQLite can't
 * alter a UNIQUE constraint, so the table is rebuilt; existing rows carry over
 * as engine='resemble', voice_key = voice_revision_id, attempt = 1.
 */
export const audioRedubEngineMigration: Migration = {
  version: 22,
  name: 'audio-redub-engine',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE audio_redub_segments_v22 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        segment_id TEXT NOT NULL REFERENCES audio_dialogue_segments(id) ON DELETE CASCADE,
        character_id TEXT NULL REFERENCES entities(id) ON DELETE SET NULL,
        engine TEXT NOT NULL DEFAULT 'resemble' CHECK (engine IN ('resemble','elevenlabs')),
        voice_revision_id TEXT NULL REFERENCES asset_revisions(id) ON DELETE CASCADE,
        el_voice TEXT NULL,
        voice_key TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL CHECK (state IN ('running','succeeded','failed')),
        asset_id TEXT NULL REFERENCES assets(id) ON DELETE SET NULL,
        output_duration_seconds REAL NULL,
        error_message TEXT NULL,
        placed_at TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (segment_id, engine, voice_key)
      );
      INSERT INTO audio_redub_segments_v22
        (id, project_id, segment_id, character_id, engine, voice_revision_id, el_voice,
         voice_key, attempt, state, asset_id, output_duration_seconds, error_message,
         placed_at, created_at, updated_at)
      SELECT id, project_id, segment_id, character_id, 'resemble', voice_revision_id, NULL,
             voice_revision_id, 1, state, asset_id, output_duration_seconds, error_message,
             placed_at, created_at, updated_at
      FROM audio_redub_segments;
      DROP TABLE audio_redub_segments;
      ALTER TABLE audio_redub_segments_v22 RENAME TO audio_redub_segments;
      CREATE INDEX idx_audio_redub_segments_project
        ON audio_redub_segments(project_id);
    `)
  }
}
