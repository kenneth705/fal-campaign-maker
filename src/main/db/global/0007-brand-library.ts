import type { Migration } from '../migrations'

export const addBrandLibrary: Migration = {
  version: 7,
  name: 'brand-library',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE brands (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE CHECK(length(trim(name)) > 0),
        created_at TEXT NOT NULL
      );
      CREATE TABLE products (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL REFERENCES brands(id),
        name TEXT NOT NULL CHECK(length(trim(name)) > 0),
        created_at TEXT NOT NULL,
        UNIQUE(brand_id, name),
        UNIQUE(id, brand_id)
      );
      CREATE TABLE library_assets (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL REFERENCES brands(id),
        product_id TEXT,
        role TEXT NOT NULL CHECK(role IN ('logo', 'product', 'character', 'background', 'ornament', 'audio', 'reference', 'font', 'guide')),
        name TEXT NOT NULL CHECK(length(trim(name)) > 0),
        alteration_rule TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY(product_id, brand_id) REFERENCES products(id, brand_id)
      );
      CREATE INDEX library_assets_owner ON library_assets(brand_id, product_id);
      CREATE TABLE library_asset_revisions (
        id TEXT PRIMARY KEY,
        asset_id TEXT NOT NULL REFERENCES library_assets(id),
        version INTEGER NOT NULL CHECK(version >= 1),
        sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
        rel_path TEXT NOT NULL UNIQUE,
        mime TEXT NOT NULL,
        original_name TEXT NOT NULL,
        width INTEGER CHECK(width > 0),
        height INTEGER CHECK(height > 0),
        approved INTEGER NOT NULL DEFAULT 0 CHECK(approved IN (0, 1)),
        provenance_json TEXT NOT NULL CHECK(json_valid(provenance_json)),
        created_at TEXT NOT NULL,
        UNIQUE(asset_id, version),
        UNIQUE(asset_id, sha256)
      );
      -- Approval is separate so even approval never rewrites imported evidence.
      CREATE TABLE library_revision_approvals (
        revision_id TEXT PRIMARY KEY REFERENCES library_asset_revisions(id),
        approved_at TEXT NOT NULL,
        approved_by TEXT NOT NULL CHECK(approved_by = 'human')
      );
      CREATE TRIGGER library_revisions_no_update
        BEFORE UPDATE ON library_asset_revisions BEGIN
          SELECT RAISE(ABORT, 'Library asset revisions are immutable');
        END;
      CREATE TRIGGER library_revisions_no_delete
        BEFORE DELETE ON library_asset_revisions BEGIN
          SELECT RAISE(ABORT, 'Library asset revisions are immutable');
        END;
      CREATE TRIGGER library_approvals_no_update
        BEFORE UPDATE ON library_revision_approvals BEGIN
          SELECT RAISE(ABORT, 'Library approvals are immutable');
        END;
      CREATE TRIGGER library_approvals_no_delete
        BEFORE DELETE ON library_revision_approvals BEGIN
          SELECT RAISE(ABORT, 'Library approvals are immutable');
        END;
    `)
  }
}
