import type { Migration } from '../migrations'

// Reshapes audio_placements for semantic targets (spec §9.3): discriminated
// clip/range/scene/project targeting, asset-level binding, ordering, and
// integrity CHECKs. The 0001 shape was never written to by any code path, so
// dropping it loses nothing; flagged non-destructive for that reason.
export const audioPlacementsMigration: Migration = {
  version: 3,
  name: 'audio-placements-semantic-targets',
  destructive: false,
  up(db) {
    db.exec(`
      DROP TABLE IF EXISTS audio_placements;

      CREATE TABLE audio_placements (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES project_meta(id) ON UPDATE CASCADE ON DELETE CASCADE,
        target_kind TEXT NOT NULL,
        clip_slot_id TEXT NULL REFERENCES clip_slots(id),
        start_clip_slot_id TEXT NULL REFERENCES clip_slots(id),
        end_clip_slot_id TEXT NULL REFERENCES clip_slots(id),
        scene_id TEXT NULL REFERENCES scenes(id),
        asset_id TEXT NOT NULL REFERENCES assets(id),
        trim_start_seconds REAL NOT NULL DEFAULT 0,
        trim_end_seconds REAL NULL,
        loop INTEGER NOT NULL DEFAULT 0,
        volume REAL NOT NULL DEFAULT 1,
        fade_in_seconds REAL NOT NULL DEFAULT 0,
        fade_out_seconds REAL NOT NULL DEFAULT 0,
        order_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (target_kind IN ('clip', 'range', 'scene', 'project')),
        CHECK (trim_start_seconds >= 0),
        CHECK (volume >= 0 AND volume <= 1),
        CHECK (fade_in_seconds >= 0),
        CHECK (fade_out_seconds >= 0),
        CHECK (
          (target_kind = 'clip' AND clip_slot_id IS NOT NULL AND start_clip_slot_id IS NULL AND end_clip_slot_id IS NULL AND scene_id IS NULL) OR
          (target_kind = 'range' AND clip_slot_id IS NULL AND start_clip_slot_id IS NOT NULL AND end_clip_slot_id IS NOT NULL AND scene_id IS NULL) OR
          (target_kind = 'scene' AND clip_slot_id IS NULL AND start_clip_slot_id IS NULL AND end_clip_slot_id IS NULL AND scene_id IS NOT NULL) OR
          (target_kind = 'project' AND clip_slot_id IS NULL AND start_clip_slot_id IS NULL AND end_clip_slot_id IS NULL AND scene_id IS NULL)
        )
      );

      CREATE INDEX idx_audio_placements_scene ON audio_placements(scene_id);
      CREATE INDEX idx_audio_placements_clip ON audio_placements(clip_slot_id);
    `)
  }
}
