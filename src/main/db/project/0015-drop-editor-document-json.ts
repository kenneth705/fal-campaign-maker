import type { Migration } from '../migrations'

/**
 * Retires the dead `document_json` column. Since migration 0005 every editor
 * write stored the document in `body` and mirrored it into `document_json`
 * purely to satisfy the original NOT NULL — a double write of up-to-50MB
 * payloads on every autosave, read back by nothing (the duplicate() restamp
 * path updated it, but only so it stayed consistent with `body`). The v1
 * editor is deleted, so nothing can ever read it again.
 *
 * Destructive (drops a column), so the runner snapshots a backup first. No
 * unique data is lost: every row written since 0005 carries the same content
 * in `body`, and the only pre-0005 rows are legacyAssemblyRow placeholders
 * whose document_json was the literal '{}'.
 */
export const dropEditorDocumentJsonMigration: Migration = {
  version: 15,
  name: 'drop-editor-document-json',
  destructive: true,
  up(db) {
    db.exec('ALTER TABLE editor_documents DROP COLUMN document_json;')
  }
}
