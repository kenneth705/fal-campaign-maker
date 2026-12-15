import type { Migration } from '../migrations'

export const generationQueueProjectMigration: Migration = {
  version: 2,
  name: 'generation-queue-durability',
  destructive: false,
  up(db) {
    db.exec(`
      ALTER TABLE generation_jobs ADD COLUMN batch_id TEXT NULL;
      ALTER TABLE generation_jobs ADD COLUMN media_kind TEXT NOT NULL DEFAULT 'video';
      ALTER TABLE generation_jobs ADD COLUMN capability TEXT NOT NULL DEFAULT '';
      ALTER TABLE generation_jobs ADD COLUMN uploads_json TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE generation_jobs ADD COLUMN provenance_json TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE generation_jobs ADD COLUMN display_name TEXT NOT NULL DEFAULT '';
      ALTER TABLE generation_jobs ADD COLUMN attach_to_slot INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE generation_jobs ADD COLUMN progress_message TEXT NULL;
      ALTER TABLE generation_jobs ADD COLUMN error_message TEXT NULL;
      ALTER TABLE generation_jobs ADD COLUMN provider_output_metadata TEXT NULL;
      ALTER TABLE generation_jobs ADD COLUMN result_asset_id TEXT NULL REFERENCES assets(id);
      ALTER TABLE generation_jobs ADD COLUMN resume_state TEXT NULL;
      CREATE INDEX idx_generation_jobs_family_state
        ON generation_jobs(model_family_id, state, created_at);
      CREATE INDEX idx_generation_jobs_batch ON generation_jobs(batch_id);
    `)
  }
}
