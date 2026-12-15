import type { Migration } from '../migrations'

/** Stores the user's requested total film runtime on each storyboard draft so
 *  breakdowns and revisions share the same duration budget. */
export const filmTargetMigration: Migration = {
  version: 32,
  name: 'film-target',
  destructive: false,
  up(db) {
    db.exec(`
      ALTER TABLE storyboard_drafts ADD COLUMN target_film_duration_seconds INTEGER NULL;
    `)
  }
}
