import type { Migration } from '../migrations'

export const imageJudgementsMigration: Migration = {
  version: 29,
  name: 'image-judgements',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE image_judgements (
        id TEXT PRIMARY KEY,
        candidate_revision_id TEXT NOT NULL REFERENCES asset_revisions(id) ON DELETE CASCADE,
        rubric_kind TEXT NOT NULL CHECK (rubric_kind IN ('character-sheet','location-master','coverage-view','setup-still')),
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
      CREATE INDEX idx_image_judgements_revision ON image_judgements(candidate_revision_id);
    `)
  }
}
