import type { Migration } from '../migrations'

export const narrationSessionsMigration: Migration = {
  version: 17,
  name: 'narration-sessions',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE narration_sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES project_meta(id) ON UPDATE CASCADE ON DELETE CASCADE,
        act_id TEXT NOT NULL REFERENCES acts(id) ON DELETE CASCADE,
        transcript TEXT NOT NULL DEFAULT '[]',
        narration TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_narration_sessions_act ON narration_sessions(act_id);
    `)
  }
}
