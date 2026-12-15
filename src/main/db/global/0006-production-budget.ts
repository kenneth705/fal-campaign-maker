import type { Migration } from '../migrations'

export const addProductionBudget: Migration = {
  version: 6,
  name: 'production-budget',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE production_budget_campaigns (
        id TEXT PRIMARY KEY,
        project_ids TEXT NOT NULL,
        cap_nano_usd INTEGER NOT NULL CHECK(cap_nano_usd > 0),
        validation_nano_usd INTEGER NOT NULL CHECK(validation_nano_usd >= 0),
        phase TEXT NOT NULL CHECK(phase IN ('validation', 'production')),
        enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
        account_fingerprint TEXT,
        pricing_rules TEXT NOT NULL DEFAULT '[]',
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX one_active_production_budget ON production_budget_campaigns(enabled) WHERE enabled = 1;
      CREATE TABLE production_budget_reservations (
        id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES production_budget_campaigns(id),
        project_id TEXT NOT NULL,
        endpoint_id TEXT NOT NULL,
        request_id TEXT UNIQUE,
        phase TEXT NOT NULL CHECK(phase IN ('validation', 'production')),
        reserved_nano_usd INTEGER NOT NULL CHECK(reserved_nano_usd >= 0),
        actual_nano_usd INTEGER CHECK(actual_nano_usd >= 0),
        status TEXT NOT NULL CHECK(status IN ('reserved', 'submitted', 'uncertain', 'reconciled', 'rejected')),
        estimate_basis TEXT NOT NULL,
        billing_evidence TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX production_budget_campaign_reservations ON production_budget_reservations(campaign_id, phase);
    `)
  }
}
