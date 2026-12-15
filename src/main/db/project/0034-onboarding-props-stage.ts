import type { Migration } from '../migrations'

export const onboardingPropsStageMigration: Migration = {
  version: 34,
  name: 'onboarding-props-stage',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE onboarding_sessions_v34 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES project_meta(id) ON UPDATE CASCADE ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('active','completed','archived')),
        stage TEXT NOT NULL CHECK (stage IN ('interview','characters','voices','locations','props','breakdown')),
        story TEXT NOT NULL,
        model_id TEXT NOT NULL,
        transcript TEXT NOT NULL DEFAULT '[]',
        state TEXT NOT NULL DEFAULT '{}',
        planning_session_id TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO onboarding_sessions_v34
        (id, project_id, status, stage, story, model_id, transcript, state,
         planning_session_id, created_at, updated_at)
      SELECT id, project_id, status, stage, story, model_id, transcript, state,
             planning_session_id, created_at, updated_at
      FROM onboarding_sessions;
      DROP TABLE onboarding_sessions;
      ALTER TABLE onboarding_sessions_v34 RENAME TO onboarding_sessions;
      CREATE UNIQUE INDEX idx_onboarding_active ON onboarding_sessions(project_id) WHERE status = 'active';
    `)
  }
}
