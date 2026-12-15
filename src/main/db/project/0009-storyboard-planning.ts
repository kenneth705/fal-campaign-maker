import type { Migration } from '../migrations'

export const storyboardPlanningMigration: Migration = {
  version: 9,
  name: 'storyboard-planning',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE storyboard_planning_sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES project_meta(id) ON UPDATE CASCADE ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('active','consumed','archived')),
        story TEXT NOT NULL,
        model_id TEXT NOT NULL,
        transcript TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_storyboard_active_planning
        ON storyboard_planning_sessions(project_id) WHERE status = 'active';

      ALTER TABLE storyboard_drafts ADD COLUMN planning_session_id TEXT NULL;
      ALTER TABLE storyboard_drafts ADD COLUMN revision_feedback TEXT NULL;
    `)
  }
}
