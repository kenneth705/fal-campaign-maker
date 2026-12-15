import type { Migration } from '../migrations'

export const storyboardRecoveryMigration: Migration = {
  version: 36,
  name: 'storyboard-recovery',
  destructive: false,
  up(db) {
    db.exec(`
      DROP INDEX idx_storyboard_active_draft;
      CREATE UNIQUE INDEX idx_storyboard_active_draft ON storyboard_drafts(project_id)
        WHERE status IN ('ready','applied');
      ALTER TABLE scene_ledger_rows ADD COLUMN original_clip_json TEXT NULL;
      ALTER TABLE scene_ledger_rows ADD COLUMN stamped_clip_json TEXT NULL;
    `)
  }
}
