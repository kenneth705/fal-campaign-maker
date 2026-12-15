import type { Migration } from '../migrations'

/**
 * "Reviewed" markers for regenerated media: a clip's storyboard image and a
 * slot's video take show a NEW badge until the user confirms them. Confirmation
 * is about the slot/clip's current CHOICE, not the media artifact, so the
 * pointers live on storyboard_clips / clip_slots rather than on revisions or
 * takes. Backfill = everything existing starts confirmed; only post-migration
 * regenerations light up.
 */
export const clipConfirmationsMigration: Migration = {
  version: 23,
  name: 'clip-confirmations',
  destructive: false,
  up(db) {
    db.exec(`
      ALTER TABLE storyboard_clips ADD COLUMN confirmed_image_revision_id TEXT NULL REFERENCES asset_revisions(id);
      ALTER TABLE clip_slots ADD COLUMN confirmed_video_take_id TEXT NULL REFERENCES clip_takes(id);
      UPDATE storyboard_clips SET confirmed_image_revision_id = image_asset_revision_id;
      UPDATE clip_slots SET confirmed_video_take_id = active_video_take_id;
    `)
  }
}
