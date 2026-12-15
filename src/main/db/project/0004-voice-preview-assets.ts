import type { Migration } from '../migrations'

export const voicePreviewAssetsMigration: Migration = {
  version: 4,
  name: 'voice-revision-preview-assets',
  destructive: false,
  up(db) {
    db.exec(`
      ALTER TABLE voice_revisions
        ADD COLUMN preview_asset_id TEXT NULL REFERENCES assets(id);
      CREATE INDEX idx_voice_revisions_preview_asset
        ON voice_revisions(preview_asset_id);
      CREATE INDEX idx_voice_assignments_character
        ON voice_assignments(character_id, created_at, voice_id);
    `)
  }
}
