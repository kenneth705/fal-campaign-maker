import type { Migration } from '../migrations'

/**
 * Advisory machine QC of campaign renders (VLM legibility / composition
 * check). One append-only row per judged document revision and round; a fix
 * round links the change set it applied. QC is advice, never an approval —
 * approvals stay in campaign_approvals, issued by a human.
 */
export const campaignQcMigration: Migration = {
  version: 43,
  name: 'campaign-qc',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE campaign_qc_checks (
        id TEXT PRIMARY KEY NOT NULL,
        campaign_id TEXT NOT NULL REFERENCES campaigns(id),
        document_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision > 0),
        round INTEGER NOT NULL CHECK (round >= 0),
        verdict TEXT NOT NULL CHECK (verdict IN ('pass','fixed','needs-attention','error')),
        score REAL NULL,
        issues_json TEXT NOT NULL DEFAULT '[]',
        fix_change_set_id TEXT NULL,
        model TEXT NOT NULL,
        images_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_campaign_qc_doc_rev ON campaign_qc_checks(document_id, revision);
      CREATE TRIGGER campaign_qc_checks_no_update BEFORE UPDATE ON campaign_qc_checks BEGIN
        SELECT RAISE(ABORT, 'campaign_qc_checks is append-only');
      END;
      CREATE TRIGGER campaign_qc_checks_no_delete BEFORE DELETE ON campaign_qc_checks BEGIN
        SELECT RAISE(ABORT, 'campaign_qc_checks is append-only');
      END;
    `)
  }
}
