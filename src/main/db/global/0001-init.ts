import type { Migration } from '../migrations'

export const initGlobalDatabase: Migration = {
  version: 1,
  name: 'global-initial-schema',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE model_families (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        media_type TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        favorite INTEGER NOT NULL DEFAULT 0,
        default_concurrency INTEGER NULL
      );

      CREATE TABLE model_endpoints (
        endpoint_id TEXT PRIMARY KEY,
        family_id TEXT NOT NULL REFERENCES model_families(id),
        capability TEXT NOT NULL,
        status TEXT NOT NULL,
        schema_json TEXT NOT NULL,
        schema_fingerprint TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        input_mapping TEXT NOT NULL,
        output_mapping TEXT NOT NULL,
        manual_overrides TEXT NOT NULL
      );

      CREATE TABLE endpoint_validations (
        endpoint_id TEXT NOT NULL REFERENCES model_endpoints(endpoint_id) ON DELETE CASCADE,
        validated_at TEXT NOT NULL,
        result_json TEXT NOT NULL,
        PRIMARY KEY (endpoint_id, validated_at)
      );

      CREATE TABLE project_index (
        project_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL,
        path TEXT NOT NULL,
        last_opened_at TEXT NULL,
        created_at TEXT NOT NULL,
        act_count INTEGER NOT NULL DEFAULT 0,
        scene_count INTEGER NOT NULL DEFAULT 0,
        clip_count INTEGER NOT NULL DEFAULT 0,
        duration_seconds REAL NOT NULL DEFAULT 0,
        thumbnail_path TEXT NULL,
        order_key TEXT NULL
      );

      CREATE TABLE trash_entries (
        project_id TEXT PRIMARY KEY,
        original_path TEXT NOT NULL,
        trashed_at TEXT NOT NULL,
        name TEXT NOT NULL,
        slug TEXT NOT NULL
      );
    `)
  }
}
