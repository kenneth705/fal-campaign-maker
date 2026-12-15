import type { Migration } from '../migrations'

/**
 * SQLite cannot alter foreign-key actions, so the denoise table is rebuilt to
 * make source deletion cascade and result deletion clear the optional output.
 * generation_jobs is deliberately not rebuilt: it is a parent table, and
 * dropping it would cascade-delete its job_events even during the rebuild.
 */
export const audioDenoiseFkActionsMigration: Migration = {
  version: 26,
  name: 'audio-denoise-fk-actions',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE audio_denoise_runs_v26 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        editor_document_id TEXT NOT NULL,
        timeline_clip_id TEXT NOT NULL,
        source_revision_id TEXT NOT NULL REFERENCES asset_revisions(id) ON DELETE CASCADE,
        source_in_seconds REAL NOT NULL,
        source_out_seconds REAL NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('running','succeeded','failed')),
        result_asset_id TEXT NULL REFERENCES assets(id) ON DELETE SET NULL,
        output_duration_seconds REAL NULL,
        error_message TEXT NULL,
        placed_at TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO audio_denoise_runs_v26
        (id, project_id, editor_document_id, timeline_clip_id, source_revision_id,
         source_in_seconds, source_out_seconds, state, result_asset_id,
         output_duration_seconds, error_message, placed_at, created_at, updated_at)
      SELECT id, project_id, editor_document_id, timeline_clip_id, source_revision_id,
             source_in_seconds, source_out_seconds, state, result_asset_id,
             output_duration_seconds, error_message, placed_at, created_at, updated_at
      FROM audio_denoise_runs;
      DROP TABLE audio_denoise_runs;
      ALTER TABLE audio_denoise_runs_v26 RENAME TO audio_denoise_runs;
      CREATE INDEX idx_audio_denoise_runs_project_state
        ON audio_denoise_runs(project_id, state);
    `)
  }
}
