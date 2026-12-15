import type { Migration } from '../migrations'

// video_family_id mirrors 0011's image_family_id: the video family targeted by
// a planning session / breakdown, persisted so planning turns and Revise inject
// the SAME video prompting guide, and Apply can write act-level defaults for
// the chosen family. dialogue is optional script metadata on clips (screenplay
// "NAME: line" text) — not rendered by video models in v1.
export const storyboardDialogueVideoFamilyMigration: Migration = {
  version: 12,
  name: 'storyboard-dialogue-video-family',
  destructive: false,
  up(db) {
    db.exec(`
      ALTER TABLE storyboard_drafts ADD COLUMN video_family_id TEXT NULL;
      ALTER TABLE storyboard_clips ADD COLUMN dialogue TEXT NULL;
      ALTER TABLE storyboard_planning_sessions ADD COLUMN video_family_id TEXT NULL;
      ALTER TABLE storyboard_planning_sessions ADD COLUMN image_family_id TEXT NULL;
    `)
  }
}
