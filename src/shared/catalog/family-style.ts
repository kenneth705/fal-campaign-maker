// SHIPPED families whose visual style is TRAINED INTO the model (a style LoRA)
// rather than described in prose. For these, the project style layer is
// replaced by the trigger phrase the LoRA was trained with: prose style on top
// of a style LoRA double-applies the look.
//
// The substitution happens at prompt-assembly time (requestBuilder), so the
// project keeps its real style text for every other family and for image
// generation. USER-added LoRA families carry their trigger in lora_config
// (shared/catalog/custom-lora.ts) — it takes precedence over this registry,
// which is kept for any future shipped style family.

const FAMILY_STYLE_TRIGGER: Readonly<Record<string, string>> = {}

export function familyStyleTrigger(familyKey: string): string | null {
  return FAMILY_STYLE_TRIGGER[familyKey] ?? null
}
