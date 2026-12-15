import type { Migration } from '../migrations'

export const campaignMigration: Migration = {
  version: 41,
  name: 'campaign',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE campaigns (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        brand_id TEXT,
        product_id TEXT,
        stage TEXT NOT NULL CHECK (stage IN ('brief','concepts','masters','deliverables','export')),
        brief_json TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
        library_pins_json TEXT NOT NULL DEFAULT '{}',
        placement_catalog_version TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX campaign_single_workspace ON campaigns ((1));

      CREATE TABLE campaign_messages (
        id TEXT PRIMARY KEY NOT NULL,
        campaign_id TEXT NOT NULL REFERENCES campaigns(id),
        seq INTEGER NOT NULL CHECK (seq > 0),
        role TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
        text TEXT NOT NULL,
        meta_json TEXT NOT NULL,
        at TEXT NOT NULL,
        UNIQUE (campaign_id, seq)
      );
      CREATE TABLE campaign_concepts (
        id TEXT PRIMARY KEY NOT NULL,
        campaign_id TEXT NOT NULL REFERENCES campaigns(id),
        body_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('proposed','selected','rejected')),
        sort INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX campaign_concepts_order ON campaign_concepts(campaign_id, sort);
      CREATE UNIQUE INDEX campaign_selected_concept ON campaign_concepts(campaign_id)
        WHERE status = 'selected';

      CREATE TABLE campaign_deliverables (
        id TEXT PRIMARY KEY NOT NULL,
        campaign_id TEXT NOT NULL REFERENCES campaigns(id),
        body_json TEXT NOT NULL,
        document_id TEXT NOT NULL UNIQUE REFERENCES campaign_documents(id)
          DEFERRABLE INITIALLY DEFERRED,
        removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0,1)),
        sort INTEGER NOT NULL
      );
      CREATE INDEX campaign_deliverables_order ON campaign_deliverables(campaign_id, removed, sort);
      CREATE TABLE campaign_documents (
        id TEXT PRIMARY KEY NOT NULL,
        deliverable_id TEXT NOT NULL UNIQUE REFERENCES campaign_deliverables(id),
        head_revision INTEGER NOT NULL CHECK (head_revision > 0),
        FOREIGN KEY (id, head_revision) REFERENCES campaign_document_revisions(document_id, revision)
          DEFERRABLE INITIALLY DEFERRED
      );
      CREATE TABLE campaign_change_sets (
        id TEXT PRIMARY KEY NOT NULL,
        campaign_id TEXT NOT NULL REFERENCES campaigns(id),
        body_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('applied','undone','failed')),
        undo_of TEXT UNIQUE REFERENCES campaign_change_sets(id),
        created_at TEXT NOT NULL
      );
      CREATE INDEX campaign_change_sets_campaign ON campaign_change_sets(campaign_id, created_at);
      CREATE TABLE campaign_document_revisions (
        document_id TEXT NOT NULL REFERENCES campaign_documents(id),
        revision INTEGER NOT NULL CHECK (revision > 0),
        body_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        change_set_id TEXT REFERENCES campaign_change_sets(id) DEFERRABLE INITIALLY DEFERRED,
        created_at TEXT NOT NULL,
        PRIMARY KEY (document_id, revision)
      );
      CREATE TABLE campaign_approvals (
        id TEXT PRIMARY KEY NOT NULL,
        campaign_id TEXT NOT NULL REFERENCES campaigns(id),
        subject TEXT NOT NULL CHECK (subject IN ('concept','master-still','master-motion','deliverable')),
        subject_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 0),
        content_hash TEXT NOT NULL,
        note TEXT NOT NULL,
        "by" TEXT NOT NULL CHECK ("by" = 'human'),
        at TEXT NOT NULL
      );
      CREATE INDEX campaign_approvals_subject ON campaign_approvals(subject_id, at);
      CREATE TABLE campaign_exports (
        id TEXT PRIMARY KEY NOT NULL,
        campaign_id TEXT NOT NULL REFERENCES campaigns(id),
        status TEXT NOT NULL CHECK (status IN ('staging','complete','failed','cancelled')),
        manifest_json TEXT,
        rel_path TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX campaign_exports_campaign ON campaign_exports(campaign_id, created_at);
      CREATE TABLE campaign_source_attachments (
        id TEXT PRIMARY KEY NOT NULL,
        campaign_id TEXT NOT NULL REFERENCES campaigns(id),
        sha256 TEXT NOT NULL,
        original_name TEXT NOT NULL,
        mime TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        owner_scope TEXT NOT NULL CHECK (owner_scope IN ('brand','product','campaign')),
        derived_asset_id TEXT REFERENCES assets(id),
        derived_text TEXT,
        library_asset_id TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (campaign_id, sha256)
      );
      CREATE TABLE campaign_job_links (
        job_id TEXT PRIMARY KEY NOT NULL REFERENCES generation_jobs(id),
        campaign_id TEXT NOT NULL REFERENCES campaigns(id),
        purpose TEXT NOT NULL,
        target_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX campaign_job_links_campaign ON campaign_job_links(campaign_id, created_at);
    `)

    // Protect history even when a future caller bypasses the repositories.
    for (const table of ['campaign_document_revisions', 'campaign_messages', 'campaign_approvals']) {
      for (const action of ['UPDATE', 'DELETE']) {
        db.exec(`CREATE TRIGGER ${table}_no_${action.toLowerCase()}
          BEFORE ${action} ON ${table} BEGIN
            SELECT RAISE(ABORT, '${table} is append-only');
          END`)
      }
    }
    for (const table of ['campaign_concepts', 'campaign_change_sets']) {
      db.exec(`CREATE TRIGGER ${table}_preserve_body
        BEFORE UPDATE OF body_json ON ${table} BEGIN
          SELECT RAISE(ABORT, '${table} body is immutable');
        END;
        CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table} BEGIN
          SELECT RAISE(ABORT, '${table} history is immutable');
        END`)
    }
  }
}
