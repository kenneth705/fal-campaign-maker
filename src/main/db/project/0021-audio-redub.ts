import type { Migration } from '../migrations'

/**
 * Persists per-segment character redubs (voice conversion of disassembled
 * dialogue segments) so batches are resumable and idempotent per
 * (segment, target voice sample revision).
 */
export const audioRedubMigration: Migration = {
  version: 21,
  name: 'audio-redub',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE audio_redub_segments (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        segment_id TEXT NOT NULL REFERENCES audio_dialogue_segments(id) ON DELETE CASCADE,
        character_id TEXT NULL REFERENCES entities(id) ON DELETE SET NULL,
        voice_revision_id TEXT NOT NULL REFERENCES asset_revisions(id) ON DELETE CASCADE,
        state TEXT NOT NULL CHECK (state IN ('running','succeeded','failed')),
        asset_id TEXT NULL REFERENCES assets(id) ON DELETE SET NULL,
        output_duration_seconds REAL NULL,
        error_message TEXT NULL,
        placed_at TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (segment_id, voice_revision_id)
      );
      CREATE INDEX idx_audio_redub_segments_project
        ON audio_redub_segments(project_id);
    `)
  }
}
