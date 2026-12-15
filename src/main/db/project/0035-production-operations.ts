import type { Migration } from '../migrations'

export const productionOperationsMigration: Migration = {
  version: 35,
  name: 'production-operations',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE production_operations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES project_meta(id) ON UPDATE CASCADE ON DELETE CASCADE,
        kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued','running','ready','completed','failed','cancelled','interrupted')),
        input_json TEXT NOT NULL,
        result_json TEXT NOT NULL DEFAULT '{}',
        job_ids_json TEXT NOT NULL DEFAULT '[]',
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX production_operations_active_target
        ON production_operations(project_id,kind,target_id)
        WHERE status IN ('queued','running');
      CREATE INDEX production_operations_project ON production_operations(project_id,updated_at);
    `)
  }
}
