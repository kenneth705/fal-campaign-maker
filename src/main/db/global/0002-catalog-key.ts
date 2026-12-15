import type { Migration } from '../migrations'

export const addCatalogFamilyKey: Migration = {
  version: 2,
  name: 'catalog-family-key',
  destructive: false,
  up(db) {
    db.exec('ALTER TABLE model_families ADD COLUMN key TEXT')
    db.exec(`
      UPDATE model_families SET key = id WHERE key IS NULL;
      CREATE UNIQUE INDEX model_families_key_unique ON model_families(key);
    `)
  }
}
