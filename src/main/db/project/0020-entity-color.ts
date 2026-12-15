import type { Migration } from '../migrations'

/**
 * Optional per-character display color (#rrggbb). Null means "no explicit
 * pick" — the renderer falls back to a deterministic palette color.
 */
export const entityColorMigration: Migration = {
  version: 20,
  name: 'entity-color',
  destructive: false,
  up(db) {
    db.exec('ALTER TABLE entities ADD COLUMN color TEXT NULL')
  }
}
