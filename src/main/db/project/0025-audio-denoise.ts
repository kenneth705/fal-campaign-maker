import type { Migration } from '../migrations'

export const audioDenoiseMigration: Migration = {
  version: 25,
  name: 'audio-denoise',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE audio_denoise_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        editor_document_id TEXT NOT NULL,
        timeline_clip_id TEXT NOT NULL,
        source_revision_id TEXT NOT NULL REFERENCES asset_revisions(id),
        source_in_seconds REAL NOT NULL,
        source_out_seconds REAL NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('running','succeeded','failed')),
        result_asset_id TEXT NULL REFERENCES assets(id),
        output_duration_seconds REAL NULL,
        error_message TEXT NULL,
        placed_at TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_audio_denoise_runs_project_state
        ON audio_denoise_runs(project_id, state);
    `)
  }
}
