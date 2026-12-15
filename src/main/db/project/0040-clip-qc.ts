import type { Migration } from '../migrations'

export const clipQcMigration: Migration = {
  version: 40,
  name: 'clip-qc',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE image_judgements_v40 (
        id TEXT PRIMARY KEY,
        candidate_revision_id TEXT NOT NULL REFERENCES asset_revisions(id) ON DELETE CASCADE,
        rubric_kind TEXT NOT NULL CHECK (rubric_kind IN ('character-sheet','character-turnaround','location-master','coverage-view','setup-still','clip-still','clip-video')),
        status TEXT NOT NULL CHECK (status IN ('judged','error')),
        verdict TEXT NULL CHECK (verdict IN ('pass','fail')),
        score REAL NULL,
        issues_json TEXT NOT NULL DEFAULT '[]',
        critique TEXT NULL,
        raw_output TEXT NULL,
        reference_revision_ids_json TEXT NOT NULL DEFAULT '[]',
        brief TEXT NOT NULL,
        judge_model TEXT NOT NULL,
        prompt_version TEXT NOT NULL,
        error_message TEXT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (candidate_revision_id, rubric_kind, judge_model, prompt_version)
      );
      INSERT INTO image_judgements_v40
        (id, candidate_revision_id, rubric_kind, status, verdict, score, issues_json,
         critique, raw_output, reference_revision_ids_json, brief, judge_model,
         prompt_version, error_message, created_at)
      SELECT id, candidate_revision_id, rubric_kind, status, verdict, score, issues_json,
             critique, raw_output, reference_revision_ids_json, brief, judge_model,
             prompt_version, error_message, created_at
      FROM image_judgements;
      DROP TABLE image_judgements;
      ALTER TABLE image_judgements_v40 RENAME TO image_judgements;
      CREATE INDEX idx_image_judgements_revision ON image_judgements(candidate_revision_id);

      CREATE TABLE clip_qc_results (
        id TEXT PRIMARY KEY,
        lineage_id TEXT NOT NULL,
        target_kind TEXT NOT NULL CHECK (target_kind IN ('take','clip-still','setup-still')),
        clip_slot_id TEXT NULL REFERENCES clip_slots(id) ON DELETE CASCADE,
        take_id TEXT NULL REFERENCES clip_takes(id) ON DELETE CASCADE,
        storyboard_clip_id TEXT NULL REFERENCES storyboard_clips(id) ON DELETE CASCADE,
        setup_id TEXT NULL REFERENCES scene_setups(id) ON DELETE CASCADE,
        candidate_revision_id TEXT NOT NULL REFERENCES asset_revisions(id) ON DELETE CASCADE,
        frame_revision_ids_json TEXT NOT NULL DEFAULT '[]',
        attempt INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK (status IN ('judging','passed','failed','regenerating',
          'exhausted','regen-blocked','judge-error','needs-approval')),
        judgement_id TEXT NULL REFERENCES image_judgements(id) ON DELETE SET NULL,
        critique TEXT NULL,
        regen_job_id TEXT NULL,
        error_message TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (take_id),
        UNIQUE (storyboard_clip_id, candidate_revision_id),
        UNIQUE (setup_id, candidate_revision_id)
      );
      CREATE INDEX idx_clip_qc_lineage ON clip_qc_results(lineage_id);
      CREATE INDEX idx_clip_qc_slot ON clip_qc_results(clip_slot_id);
    `)
  }
}
