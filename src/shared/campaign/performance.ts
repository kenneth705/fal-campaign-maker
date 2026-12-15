/**
 * Talking-character performance clips (pure helpers; no Node imports).
 *
 * A campaign with a character overlay and spoken lines gets a performance
 * clip for its video deliverables: MiniMax H3 Max reference-to-video renders
 * the character on a solid green screen SPEAKING the lines itself (H3's own
 * speech; the campaign's TTS take is passed only as a voice reference), the
 * green is keyed locally into an alpha WebM, and that clip — with its own
 * speech as the voice track — replaces the still + bob in motion documents.
 * Statics keep the still image.
 */

/** H3 Max clip length bounds (integer seconds, endpoint schema verified 2026-09-30). */
export const PERFORMANCE_MIN_SEC = 5
export const PERFORMANCE_MAX_SEC = 15
/** Longest speech we ask one H3 clip to perform (leaves head/tail room inside 15 s). */
export const PERFORMANCE_MAX_SPEECH_SEC = 14
/** H3 reference audio must be 2–15 s. */
export const VOICE_REFERENCE_MIN_SEC = 2

/** Asset meta `purpose` values written by the performance pipeline. */
export const PERFORMANCE_PURPOSES = ['performance-plate', 'performance-keyed', 'performance-voice'] as const

export function isPerformancePurpose(purpose: unknown): boolean {
  return typeof purpose === 'string' && (purpose.startsWith('performance') || purpose.startsWith('regen:performance'))
}

/**
 * H3 Max keeps a clean green screen reliably for clips up to 10 s; seen live
 * (2026-09-30, 4/4 runs) 12 s clips drifted to an invented backdrop and
 * babbled extra words. So the clip covers the speech with head/tail room,
 * capped at 10 s unless the speech itself needs longer (then up to 15 s).
 */
export const PERFORMANCE_RELIABLE_MAX_SEC = 10

/** Whole-second H3 duration that covers the speech with a little head/tail room. */
export function performanceDuration(speechSec: number | null, script: string): number {
  const words = script.split(/\s+/).filter(Boolean).length
  const speech = speechSec ?? (words ? words / 2.5 : 4)
  const wanted = Math.ceil(speech + 0.9 - 1e-6)
  const cap = wanted > PERFORMANCE_RELIABLE_MAX_SEC ? PERFORMANCE_MAX_SEC : PERFORMANCE_RELIABLE_MAX_SEC
  return Math.min(cap, Math.max(PERFORMANCE_MIN_SEC, wanted))
}

/** Green-screen canvas for the plate, chosen from the character art's aspect (w / h). */
export function plateCanvas(aspect: number): [number, number] {
  if (aspect < 0.55) return [1080, 1920]
  if (aspect < 0.85) return [1080, 1440]
  return [1080, 1080]
}

export interface PerformancePromptInput {
  /** Exact lines the character speaks. */
  lines: string
  /** Delivery direction (concept VO direction) — voice and acting only. */
  delivery: string
  /** True when Audio 1 (the campaign voice take) is attached as a voice reference. */
  voiceReference: boolean
  /** A chat revision request ("more excited", "wave at the end"), optional. */
  revision?: string
}

/**
 * H3 Max reference-to-video prompt. The lines are quoted verbatim so H3 speaks
 * them; the look, framing and the green screen are locked for keying.
 *
 * Learned live (2026-09-30): short, POSITIVE instructions keep the green
 * screen; a quoted character name became a drawn name plate, and long
 * "no buildings / no light rays" lists primed exactly those. So: no names, no
 * scene nouns, the screen is stated first and last.
 */
export function performancePrompt(input: PerformancePromptInput): string {
  const lines = input.lines.trim().replace(/\s+/g, ' ').replace(/"/g, '\u201D')
  const delivery = input.delivery.trim() || 'Warm, confident and lively.'
  return [
    'Image 1 is the character, standing in front of a plain flat pure green (#00FF00) chroma-key screen.',
    input.voiceReference ? 'Audio 1 is the character\u2019s voice.' : '',
    `The character faces the viewer and speaks directly to camera${input.voiceReference ? ' in that voice' : ''}, saying exactly once: "${lines}" Clear, expressive lip movements matching every word, lively hand gestures and head bobs. After the last word the character smiles and stays lively without speaking.`,
    `Delivery: ${delivery}`,
    input.revision?.trim() ? `Performance notes: ${input.revision.trim()}` : '',
    'Keep the character\u2019s exact look, colours, outlines and art style from Image 1.',
    'Static locked-off camera; the full body stays visible and centred at the same size the whole time.',
    'The entire background is the same plain flat pure green (#00FF00) chroma-key screen, evenly lit, in every frame of the video.',
    'Only the character\u2019s voice; no music.'
  ]
    .filter(Boolean)
    .join(' ')
}
