import type { Migration } from '../migrations'

export const identityQcMigration: Migration = {
  version: 27,
  name: 'identity-qc',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE entity_identity_embeddings (
        id TEXT PRIMARY KEY,
        entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
        view_id TEXT NOT NULL REFERENCES entity_views(id) ON DELETE CASCADE,
        asset_revision_id TEXT NOT NULL REFERENCES asset_revisions(id) ON DELETE CASCADE,
        model_version TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ok','no_face_detected','failed')),
        embedding BLOB,
        face_box_json TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (view_id, asset_revision_id, model_version)
      );
      CREATE TABLE take_identity_scores (
        id TEXT PRIMARY KEY,
        take_id TEXT NOT NULL REFERENCES clip_takes(id) ON DELETE CASCADE,
        entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('scored','no_face_reference','no_face_detected','failed')),
        score REAL,
        mean_score REAL,
        frame_scores_json TEXT NOT NULL DEFAULT '[]',
        model_version TEXT NOT NULL,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (take_id, entity_id)
      );
      CREATE INDEX idx_take_identity_scores_take ON take_identity_scores(take_id);
    `)
  }
}
