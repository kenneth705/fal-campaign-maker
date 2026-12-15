import { z } from 'zod'
import { capabilitySchema } from './seed-list'

/**
 * Bring-your-own-LoRA: a user-added style that generates through an EXISTING
 * serving endpoint with a `loras` input riding along. Stored as JSON in
 * model_families.lora_config (global migration 0005); a family with a config
 * is a "custom LoRA family".
 *
 * Custom families own NO model_endpoints rows (endpoint_id is a PRIMARY KEY —
 * two families cannot share one). Instead the config names the target endpoint
 * per capability and resolution/mapping/queue-validation read that endpoint's
 * row wherever it lives. The trigger phrase swaps the project style layer the
 * same way shipped style families did; `{ loras: [{ path, scale }] }` is
 * merged into the provider input ahead of mapped controls.
 */
export const customLoraConfigSchema = z.object({
  /** Weights URL (a .safetensors the serving endpoint can fetch). */
  path: z.string().url(),
  scale: z.number().positive().max(4).default(1),
  /** Replaces the project style prompt layer when set (e.g. "mystyle look."). */
  triggerPhrase: z.string().max(200).nullable().default(null),
  /** Serving endpoint per capability this LoRA generates through.
   *  partialRecord: an enum-keyed z.record is EXHAUSTIVE in Zod 4. */
  endpoints: z.partialRecord(capabilitySchema, z.string().min(1)),
  /** Family key whose prompt conventions apply (reference labels, guides) —
   *  the BASE model's key, since the LoRA only restyles it. */
  labelKey: z.string().min(1).nullable().default(null)
})

export type CustomLoraConfig = z.infer<typeof customLoraConfigSchema>

/** The provider-input fragment a LoRA family rides on every generation. */
export function loraExtraInputs(config: CustomLoraConfig): Record<string, unknown> {
  return { loras: [{ path: config.path, scale: config.scale }] }
}

/** Appended to the base family's prompt guide for a LoRA family: the look is
 *  trained in, so prompts must not restate it. */
export const LORA_GUIDE_NOTE =
  '- Style LoRA variant: the look is TRAINED INTO the model and activated by a trigger phrase the app adds automatically. Do not restate style or grade language — describe only content: subject, action, setting, camera. Style words dilute the trigger.'
