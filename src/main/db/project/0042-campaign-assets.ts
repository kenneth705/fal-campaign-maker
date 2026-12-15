import type { Migration } from '../migrations'

/**
 * Campaign role of each project media asset (logo, background, footage, VO …)
 * and where it came from: user import, brand-library adoption (pinned library
 * revision, A10) or a generation job. Media bytes stay in the existing media
 * store; this is only the campaign's semantic index over it.
 */
export const campaignAssetsMigration: Migration = {
  version: 42,
  name: 'campaign-assets',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE campaign_assets (
        asset_id TEXT PRIMARY KEY NOT NULL REFERENCES assets(id),
        campaign_id TEXT NOT NULL REFERENCES campaigns(id),
        role TEXT NOT NULL,
        slot TEXT NULL,
        name TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('import','library','generated')),
        library_asset_id TEXT NULL,
        library_revision_id TEXT NULL,
        job_id TEXT NULL,
        /** Role-specific JSON (e.g. VO caption timings from transcription). */
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_campaign_assets_campaign ON campaign_assets(campaign_id, role);
    `)
  }
}
