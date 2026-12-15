import type { Migration } from '../migrations'

export const sceneCardsMigration: Migration = {
  version: 30,
  name: 'scene-cards',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE scene_cards (
        id TEXT PRIMARY KEY,
        scene_id TEXT NOT NULL UNIQUE REFERENCES storyboard_scenes(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('generating','draft','approved','failed')),
        floor_plan TEXT NOT NULL DEFAULT '',
        line_of_action TEXT NOT NULL DEFAULT '',
        fixed_notes TEXT NOT NULL DEFAULT '',
        state_axis_label TEXT NOT NULL DEFAULT '',
        model_id TEXT NOT NULL,
        llm_raw_output TEXT NULL,
        error TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE scene_setups (
        id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL REFERENCES scene_cards(id) ON DELETE CASCADE,
        code TEXT NOT NULL CHECK (code GLOB 'S[0-9]' OR code GLOB 'S[0-9][0-9]'),
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('master','crop','generated')),
        framing TEXT NOT NULL,
        eyeline TEXT NOT NULL,
        crop_rect TEXT NULL,
        still_prompt TEXT NOT NULL,
        still_status TEXT NOT NULL DEFAULT 'none' CHECK (still_status IN ('none','queued','generating','ready','approved','failed')),
        still_job_id TEXT NULL,
        still_asset_revision_id TEXT NULL REFERENCES asset_revisions(id),
        approved_revision_id TEXT NULL REFERENCES asset_revisions(id),
        stale INTEGER NOT NULL DEFAULT 0 CHECK (stale IN (0,1)),
        error TEXT NULL,
        order_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(card_id, code)
      );

      CREATE TABLE scene_setup_attempts (
        id TEXT PRIMARY KEY,
        setup_id TEXT NOT NULL REFERENCES scene_setups(id) ON DELETE CASCADE,
        asset_revision_id TEXT NOT NULL REFERENCES asset_revisions(id),
        generation_job_id TEXT NULL,
        note TEXT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE scene_ledger_rows (
        id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL REFERENCES scene_cards(id) ON DELETE CASCADE,
        clip_id TEXT NOT NULL UNIQUE REFERENCES storyboard_clips(id) ON DELETE CASCADE,
        setup_id TEXT NULL REFERENCES scene_setups(id) ON DELETE SET NULL,
        blocking TEXT NOT NULL DEFAULT '{}',
        state_axis TEXT NOT NULL,
        delta_prompt TEXT NOT NULL,
        original_video_prompt TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX idx_scene_setups_card_order ON scene_setups(card_id, order_key);
      CREATE INDEX idx_scene_ledger_rows_card ON scene_ledger_rows(card_id);
      CREATE INDEX idx_scene_setup_attempts_setup_created ON scene_setup_attempts(setup_id, created_at);
    `)
  }
}
