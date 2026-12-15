import type { Migration } from '../migrations'

/** Adds the optimistic-revision editor-model row without rewriting legacy editor documents. */
export const editorDocumentRevisionsMigration: Migration = {
  version: 5,
  name: 'editor-document-revisions',
  destructive: false,
  up(db) {
    db.exec(`
      ALTER TABLE editor_documents ADD COLUMN kind TEXT NULL;
      ALTER TABLE editor_documents ADD COLUMN body TEXT NULL;
      ALTER TABLE editor_documents ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
      CREATE UNIQUE INDEX idx_editor_documents_project_kind
        ON editor_documents(project_id, kind) WHERE kind IS NOT NULL;
    `)
  }
}
