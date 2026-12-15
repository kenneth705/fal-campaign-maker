/**
 * Compact production guidance; the reusable skill is skills/advertising-design/
 * and its research is docs/research/advertising/. These are heuristics, not performance
 * claims or a substitute for the client's brief and actual visual review.
 *
 * Capability boundary: background generation currently precedes per-placement
 * arrangementSlots() geometry. Its three ratio families share images across
 * different copy boxes. Do not invent copy-safe coordinates here; supplying
 * resolved placement zones requires a separate layout/pipeline change.
 */
export const ADVERTISING_CONCEPT_GUIDANCE = `Advertising design:
- Build each concept around an audience tension, one specific substantiated promise, visible proof of that promise, and a distinctive brand cue. Put the rationale in whyItFits; do not invent evidence or product capabilities. If proof is unavailable, keep the claim modest and describe what the image actually demonstrates. Keep unresolved source/claim questions in production rationale; omit or reframe unsupported promises instead of automatically adding warnings to audience copy. Qualify audience-facing claims when needed to prevent a misleading impression.
- Vary the communication mechanism: a literal demonstration, a visual metaphor, a type-led idea, or a human story when appropriate. Different palettes and camera angles alone are not different concepts. References inform principles, not copied slogans, trade dress or campaign compositions.
- Static ads need one clear initial read, followed by intentional secondary proof or action. Choose type scale, copy density and negative space for the placement and message. Quiet space can be deliberate; neither giant type nor a busy background is mandatory. The image and headline should contribute different, connected information.
- Describe the subject, observable proof/action, framing, light, camera and intended negative space concretely. Use brand-specific details instead of relying on adjectives such as premium or cinematic. Preserve the client's art direction and supplied assets.
- For motion, plan a hook, proof and payoff; for placements likely to be viewed muted, make that argument understandable without sound. Honor explicitly sound-led creative direction and verify audio separately. Motivate motion and proposed shot order by what the viewer learns. Protect time to recognize the product, read the message and hold the final action. Product behavior must remain truthful.
- Production limits: compositionIdea must work within edge, split or band arrangements; the renderer chooses geometry per placement. Separate generated hero assets are not routed by the current pipeline: do not depend on a mediaPlan hero item for visible proof. Generated video uses one animated background plus an optional rapid showcase montage with preset timing; do not promise arbitrary scene timing, custom transitions or a bespoke narrative edit. Keep any more ambitious treatment explicitly in whyItFits as a finishing requirement, not a delivered feature.`

export const ADVERTISING_REVISION_GUIDANCE = `Design revisions: preserve the chosen audience promise, visual proof and distinctive brand cue unless the requested change affects them. Improve hierarchy and image/copy relationships within the requested scope. Negative space and restrained motion can be intentional; do not add decoration, oversized type or a new concept merely to make an edit look more designed. State unsupported layout or timing requests honestly.`

export const ADVERTISING_QC_GUIDANCE = `The score covers visible technical legibility and composition only; it does not certify agency readiness, advertising effectiveness or human approval. Intentional quiet space is not an empty-composition defect when the first read and visual purpose are clear.
Separately, when visible evidence supports it, report generic imagery, weak visual proof, competing hierarchy or weak brand distinction as advisory issues with problem "other", severity "minor", and the relevant layer id (or "creative-direction"). Describe the visible reason rather than a taste verdict; do not invent missing brief requirements. These creative notes never change the technical score and never receive automatic fixes. Client art-direction deviations remain advisory check 6.
Three video frames support only judgments about what those frames show. Do not claim to assess pacing, transitions, reading holds, synchronization, audio or full-video quality without watching/listening to the complete video.`

interface MediaDirection {
  prompt: string
  artDirection?: string
}

const artDirectionLine = (direction = ''): string => direction.trim() ? `\n\nArt direction from the client (follow it): ${direction}` : ''

/** Shared by first generation and scoped background edits. */
export function advertisingBackgroundPrompt(opts: MediaDirection & { referenceGuided?: boolean; edit?: boolean }): string {
  const treatment = opts.edit
    ? 'Keep the exact visual style, palette and lighting of this image. Full-bleed advertising background.'
    : opts.referenceGuided
      ? 'Create a NEW full-bleed advertising background in exactly the visual style of the reference images (same art style, rendering technique, palette and level of detail — e.g. keep pixel art as crisp pixel art). Do not copy characters, text, logos or UI from them.'
      : 'Full-bleed advertising background.'
  return `${opts.prompt}${artDirectionLine(opts.artDirection)}\n\n${treatment} Absolutely no text, letters, numbers, logos, watermarks or UI. The picture runs edge to edge: no letterbox bars, black bands, borders or frames. Leave calm negative space for a headline and logo.\nMake the specified subject or visual proof immediately recognizable at a small viewing size. Follow the requested framing and negative space; keep incidental detail from competing with the subject. Preserve the product's real form and behavior. Do not add unrelated decorative objects or default cinematic effects. The client's specified style and subject remain authoritative.`
}

/** Where one montage shot sits in the cut, so every shot belongs to the same film. */
export interface MontageSequence {
  index: number
  total: number
  /** The concept's argument (hook / message) the montage must prove. */
  idea: string
  /** The shared look: the master's background prompt and palette. */
  look: string
  /** Every shot's subject, in cut order (continuity across the sequence). */
  subjects: string[]
}

export function montageSequenceLine(seq: MontageSequence): string {
  const others = seq.subjects.filter((_, i) => i !== seq.index).slice(0, 7).join('; ')
  return `\n\nThis is shot ${seq.index + 1} of ${seq.total} in ONE montage that proves a single idea: ${seq.idea.trim()}. It must look like the same film as the other shots (${others}): the same visual world, colour grade, lighting quality, lens and texture, so the cut reads as one coherent argument rather than unrelated stock clips. Shared look: ${seq.look.trim()}`
}

/** Shot-level direction only; this does not change the app's preset edit. */
export function advertisingMotionPrompt(opts: MediaDirection & { montage?: boolean; sequence?: MontageSequence }): string {
  return `${opts.prompt}${opts.sequence ? montageSequenceLine(opts.sequence) : ''}${artDirectionLine(opts.artDirection)}\n\nUse the specified subject action and camera move to reveal the intended visual proof. Preserve the product's real shape, features and behavior; keep the subject recognizable and the requested negative space calm. Use restrained or energetic motion as the supplied direction requires, with stable lighting and spatial continuity. No text, letters, logos or watermarks.${opts.montage ? ' This source is cut into short showcase slices: keep its defining subject/action recognizable throughout; do not make understanding depend on a late reveal or a long setup.' : ' This shot sits behind separately composited advertising copy; avoid unnecessary camera movement or new competing focal objects.'}`
}
