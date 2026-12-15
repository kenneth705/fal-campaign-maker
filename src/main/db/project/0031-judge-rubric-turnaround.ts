import type { Migration } from '../migrations'

export const judgeRubricTurnaroundMigration: Migration = {
  version: 31,
  name: 'judge-rubric-turnaround',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE image_judgements_v31 (
        id TEXT PRIMARY KEY,
        candidate_revision_id TEXT NOT NULL REFERENCES asset_revisions(id) ON DELETE CASCADE,
        rubric_kind TEXT NOT NULL CHECK (rubric_kind IN ('character-sheet','character-turnaround','location-master','coverage-view','setup-still')),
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
      INSERT INTO image_judgements_v31
        (id, candidate_revision_id, rubric_kind, status, verdict, score, issues_json,
         critique, raw_output, reference_revision_ids_json, brief, judge_model,
         prompt_version, error_message, created_at)
      SELECT id, candidate_revision_id, rubric_kind, status, verdict, score, issues_json,
             critique, raw_output, reference_revision_ids_json, brief, judge_model,
             prompt_version, error_message, created_at
      FROM image_judgements;
      DROP TABLE image_judgements;
      ALTER TABLE image_judgements_v31 RENAME TO image_judgements;
      CREATE INDEX idx_image_judgements_revision ON image_judgements(candidate_revision_id);
    `)
  }
}
