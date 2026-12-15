import type { Migration } from '../migrations'

// The image model family targeted by this breakdown (toolbar pick at start
// time). Persisted so Revise injects the SAME image prompting guide as the
// original breakdown — otherwise unchanged clips would get "improved" against
// the reproduce-exactly revision contract.
export const storyboardImageFamilyMigration: Migration = {
  version: 11,
  name: 'storyboard-image-family',
  destructive: false,
  up(db) {
    db.exec('ALTER TABLE storyboard_drafts ADD COLUMN image_family_id TEXT NULL')
  }
}
