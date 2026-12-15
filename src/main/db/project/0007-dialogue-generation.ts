import type { Migration } from '../migrations'

export const dialogueGenerationMigration: Migration = {
  version: 7,
  name: 'dialogue-generation-durability',
  destructive: false,
  up(db) {
    db.exec(`
      ALTER TABLE dialogue_scripts
        ADD COLUMN last_generated_asset_ids TEXT NOT NULL DEFAULT '[]';

      ALTER TABLE dialogue_lines RENAME TO dialogue_lines_legacy;
      CREATE TABLE dialogue_lines (
        id TEXT PRIMARY KEY,
        script_id TEXT NOT NULL REFERENCES dialogue_scripts(id) ON DELETE CASCADE,
        order_key TEXT NOT NULL,
        character_id TEXT NULL REFERENCES entities(id),
        voice_revision_id TEXT NULL REFERENCES voice_revisions(id),
        text TEXT NOT NULL,
        direction TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO dialogue_lines (
        id, script_id, order_key, character_id, voice_revision_id, text, direction,
        created_at, updated_at
      ) SELECT
        id, script_id, order_key, character_id, voice_revision_id, text, direction,
        created_at, updated_at
      FROM dialogue_lines_legacy;
      DROP TABLE dialogue_lines_legacy;
      CREATE INDEX idx_dialogue_lines_script_order
        ON dialogue_lines(script_id, order_key, id);
    `)
  }
}
