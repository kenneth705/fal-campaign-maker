import type { Migration } from '../migrations'

export const campaignAssetRemovalsMigration: Migration = {
  version: 44,
  name: 'campaign-asset-removals',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE campaign_asset_removals (
        id TEXT PRIMARY KEY NOT NULL,
        campaign_id TEXT NOT NULL REFERENCES campaigns(id),
        kind TEXT NOT NULL CHECK (kind IN ('asset','source')),
        ref_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('remove','restore')),
        at TEXT NOT NULL
      );
      CREATE INDEX idx_campaign_asset_removals_ref ON campaign_asset_removals(campaign_id, kind, ref_id);
      CREATE TRIGGER campaign_asset_removals_no_update BEFORE UPDATE ON campaign_asset_removals BEGIN
        SELECT RAISE(ABORT, 'campaign_asset_removals is append-only');
      END;
      CREATE TRIGGER campaign_asset_removals_no_delete BEFORE DELETE ON campaign_asset_removals BEGIN
        SELECT RAISE(ABORT, 'campaign_asset_removals is append-only');
      END;
    `)
  }
}
