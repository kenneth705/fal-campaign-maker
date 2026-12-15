import type { Migration } from '../migrations'

export const productionPreferencesMigration: Migration = {
  version: 37,
  name: 'production-preferences',
  destructive: false,
  up(db) {
    db.exec(`CREATE TABLE project_preferences (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );`)
  }
}
