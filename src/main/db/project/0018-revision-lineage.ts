import type { Migration } from '../migrations'

/**
 * A revision draft records which draft it revised. The reconciling accept
 * needs this to find the predecessor's applied acts/slots (reuse the slots,
 * delete the leftover acts), and Decline needs it to restore the predecessor.
 * Existing archived drafts stay NULL — they predate the always-live board and
 * are never accepted again.
 */
export const revisionLineageMigration: Migration = {
  version: 18,
  name: 'revision-lineage',
  destructive: false,
  up(db) {
    db.exec('ALTER TABLE storyboard_drafts ADD COLUMN revised_from_draft_id TEXT NULL;')
  }
}
