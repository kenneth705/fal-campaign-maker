import type { Migration } from '../migrations'

export const onboardingMigration: Migration = {
  version: 28,
  name: 'onboarding',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE onboarding_sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES project_meta(id) ON UPDATE CASCADE ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('active','completed','archived')),
        stage TEXT NOT NULL CHECK (stage IN ('interview','characters','voices','locations','breakdown')),
        story TEXT NOT NULL,
        model_id TEXT NOT NULL,
        transcript TEXT NOT NULL DEFAULT '[]',
        state TEXT NOT NULL DEFAULT '{}',
        planning_session_id TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_onboarding_active
        ON onboarding_sessions(project_id) WHERE status = 'active';

      ALTER TABLE entity_views ADD COLUMN pending_generation_job_id TEXT NULL;
    `)
  }
}
