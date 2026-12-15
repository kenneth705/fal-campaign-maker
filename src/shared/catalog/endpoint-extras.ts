/**
 * Inputs an endpoint declares REQUIRED that the normalized-control model does
 * not cover — provider knobs with no equivalent anywhere else in the app.
 *
 * A missing one is a hard 422 at submit, not a degraded result, so each entry
 * is a value checked against the live endpoint rather than a guess. Callers
 * apply these FIRST so a real mapped control always wins.
 */
export const REQUIRED_ENDPOINT_INPUTS: Readonly<Record<string, Readonly<Record<string, unknown>>>> =
  {
    // f5-tts requires model_type and declares no default. Both variants clone
    // from a reference sample; F5-TTS is the current model, E2-TTS the older
    // architecture kept alongside it. Verified 2026-08-14 with a 2.6s sample.
    'fal-ai/f5-tts': { model_type: 'F5-TTS' },
    // This endpoint alone marks prompt_expansion_mode required despite its
    // "balanced" default; omitting it risks a 422, so pin the schema default.
    // Neither h3/reference-to-video's enable_prompt_expansion nor h3 Max i2v
    // has this field — it is specific to this endpoint.
    'minimax/h3-max/reference-to-video': { prompt_expansion_mode: 'balanced' }
    // NOTE: user-added LoRA weights do NOT belong here — they ride per-request
    // via createProviderInput's extraInputs, sourced from the family's
    // lora_config (shared/catalog/custom-lora.ts).
  }

export function requiredInputsFor(endpointId: string): Readonly<Record<string, unknown>> {
  return REQUIRED_ENDPOINT_INPUTS[endpointId] ?? {}
}
