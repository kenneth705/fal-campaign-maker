import type { Migration } from '../migrations'

export const floorplanLayoutMigration: Migration = {
  version: 38,
  name: 'floorplan-layout',
  destructive: false,
  up(db) {
    db.exec('ALTER TABLE scene_cards ADD COLUMN floor_plan_json TEXT NULL;')
  }
}
