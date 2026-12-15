import type { Migration } from '../migrations'

export const storyboardMigration: Migration = {
  version: 8,
  name: 'storyboard-drafts',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE storyboard_drafts (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES project_meta(id) ON UPDATE CASCADE ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('generating','ready','failed','applied','archived')),
        source_story TEXT NOT NULL,
        model_id TEXT NOT NULL,
        llm_raw_output TEXT NULL,
        error TEXT NULL,
        usage_input_tokens INTEGER NULL,
        usage_output_tokens INTEGER NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        applied_at TEXT NULL
      );
      CREATE UNIQUE INDEX idx_storyboard_active_draft
        ON storyboard_drafts(project_id) WHERE status != 'archived';

      CREATE TABLE storyboard_acts (
        id TEXT PRIMARY KEY,
        draft_id TEXT NOT NULL REFERENCES storyboard_drafts(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        order_key TEXT NOT NULL,
        applied_act_id TEXT NULL
      );
      CREATE INDEX idx_storyboard_acts_draft_order
        ON storyboard_acts(draft_id, order_key, id);

      CREATE TABLE storyboard_scenes (
        id TEXT PRIMARY KEY,
        act_id TEXT NOT NULL REFERENCES storyboard_acts(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        order_key TEXT NOT NULL,
        applied_scene_id TEXT NULL
      );
      CREATE INDEX idx_storyboard_scenes_act_order
        ON storyboard_scenes(act_id, order_key, id);

      CREATE TABLE storyboard_clips (
        id TEXT PRIMARY KEY,
        scene_id TEXT NOT NULL REFERENCES storyboard_scenes(id) ON DELETE CASCADE,
        order_key TEXT NOT NULL,
        title TEXT NOT NULL,
        video_prompt TEXT NOT NULL,
        image_prompt TEXT NOT NULL,
        image_role TEXT NOT NULL CHECK (image_role IN ('first-frame','reference')),
        duration_seconds REAL NULL,
        entity_tags TEXT NOT NULL DEFAULT '[]',
        edited INTEGER NOT NULL DEFAULT 0,
        image_status TEXT NOT NULL DEFAULT 'none'
          CHECK (image_status IN ('none','queued','generating','ready','failed')),
        image_job_id TEXT NULL,
        image_asset_revision_id TEXT NULL REFERENCES asset_revisions(id),
        image_error TEXT NULL,
        applied_slot_id TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_storyboard_clips_scene_order
        ON storyboard_clips(scene_id, order_key, id);
    `)
  }
}
