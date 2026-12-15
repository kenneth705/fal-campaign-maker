import type { Migration } from '../migrations'

export const scopedTimelinesMigration: Migration = {
  version: 16,
  name: 'scoped-timelines',
  destructive: false,
  up(db) {
    db.exec(`
      ALTER TABLE editor_documents ADD COLUMN scope_type TEXT NULL
        CHECK (scope_type IN ('film','act','custom'));
      ALTER TABLE editor_documents ADD COLUMN scope_id TEXT NULL;

      UPDATE editor_documents AS document
      SET scope_type = CASE
            WHEN document.name = 'Full film' THEN 'film'
            WHEN EXISTS (
              SELECT 1 FROM acts
              WHERE acts.project_id = document.project_id
                AND acts.name = TRIM(document.name)
            ) THEN 'act'
            ELSE 'custom'
          END,
          scope_id = CASE
            WHEN document.name <> 'Full film' THEN (
              SELECT acts.id FROM acts
              WHERE acts.project_id = document.project_id
                AND acts.name = TRIM(document.name)
              ORDER BY acts.order_key, acts.id
              LIMIT 1
            )
            ELSE NULL
          END
      WHERE document.kind = 'editor-model-v2';

      CREATE UNIQUE INDEX idx_editor_documents_film
        ON editor_documents(project_id) WHERE scope_type = 'film';
    `)
  }
}
