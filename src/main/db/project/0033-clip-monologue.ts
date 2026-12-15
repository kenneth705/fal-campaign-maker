import type { Migration } from '../migrations'

export const clipMonologueMigration: Migration = {
  version: 33,
  name: 'clip-monologue',
  destructive: false,
  up(db) {
    db.exec(`
      ALTER TABLE storyboard_clips ADD COLUMN monologue TEXT NULL;
    `)
  }
}
