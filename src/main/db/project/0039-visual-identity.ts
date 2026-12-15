import type { Migration } from '../migrations'

export const visualIdentityMigration: Migration = {
  version: 39,
  name: 'visual-identity',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE visual_identity_embeddings (
        id TEXT PRIMARY KEY,
        revision_id TEXT NOT NULL REFERENCES asset_revisions(id) ON DELETE CASCADE,
        roi_json TEXT NOT NULL,
        model_sha256 TEXT NOT NULL,
        embedding BLOB NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(revision_id,roi_json,model_sha256)
      );
      CREATE TABLE visual_identity_reviews (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES project_meta(id) ON UPDATE CASCADE ON DELETE CASCADE,
        input_json TEXT NOT NULL,
        result_json TEXT NOT NULL,
        model_sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `)
  }
}
