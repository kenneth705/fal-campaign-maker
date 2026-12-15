import type { Migration } from '../migrations'

// Archive is a VIEW state, not a storage change: the project directory stays
// exactly where it is and nothing is copied or moved (that is what trash does,
// and why trash can fail on IO). NULL = active, timestamp = archived.
export const addProjectArchive: Migration = {
  version: 4,
  name: 'project-archive',
  destructive: false,
  up(db) {
    db.exec('ALTER TABLE project_index ADD COLUMN archived_at TEXT NULL')
  }
}
