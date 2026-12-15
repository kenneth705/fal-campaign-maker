import type { Migration } from '../migrations'

/**
 * User-added LoRA styles (bring-your-own-LoRA): a custom model family whose
 * generation targets an existing serving endpoint and rides a `loras` input.
 * NULL = a normal seeded family; JSON = customLoraConfigSchema
 * (shared/catalog/custom-lora.ts): { path, scale, triggerPhrase, endpoints,
 * labelKey }. Custom rows are never touched by re-seeding (the seeder only
 * upserts seed-list keys), so they survive catalog refreshes like the other
 * user-owned columns (enabled/favorite/prompt_guide).
 */
export const addCustomLoraConfig: Migration = {
  version: 5,
  name: 'custom-lora',
  destructive: false,
  up(db) {
    db.exec('ALTER TABLE model_families ADD COLUMN lora_config TEXT NULL')
  }
}
