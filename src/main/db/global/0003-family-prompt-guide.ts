import type { Migration } from '../migrations'

// User OVERRIDE of the shipped per-family prompting guide. NULL = use the
// shipped default from DEFAULT_PROMPT_GUIDES (resolved at read time, never
// materialized here), '' = user deliberately cleared the guide.
export const addFamilyPromptGuide: Migration = {
  version: 3,
  name: 'family-prompt-guide',
  destructive: false,
  up(db) {
    db.exec('ALTER TABLE model_families ADD COLUMN prompt_guide TEXT NULL')
  }
}
