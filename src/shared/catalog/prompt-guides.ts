// Shipped per-family prompting guides: instructions for the storyboard
// breakdown LLM on how to AUTHOR prompts for each target model. Keyed by
// SeedFamily.key / model_families.key. Resolved at read time as
// `prompt_guide ?? DEFAULT_PROMPT_GUIDES[key] ?? null` — never written to the
// DB, so user overrides survive reseeds and improved defaults reach existing
// installs on app update. These are editable starting points (Settings →
// Models), not authoritative model documentation.

export const MAX_PROMPT_GUIDE_CHARS = 8000

const SEEDANCE_GUIDE = `Seedance follows dense, cinematic natural-language prompts and excels at multi-shot coherence and dynamic action. Clips run 4-15 seconds.
- Structure each prompt as: subject and appearance → action → setting → camera → lighting/atmosphere. One flowing description, not keyword lists.
- It natively supports CUTS inside one clip: script a longer clip (10-15s) as a timed shot list — "0-4s: wide shot, she crosses the flooded street. Cut. 4-9s: close-up, rain on her face as she looks up. Cut. 9-13s: over-the-shoulder, the door opens." Prefer one such multi-cut clip over several fragmentary 4-second clips when the beats belong together; set durationSeconds to fit the full sequence (up to 15).
- Be specific about motion: describe WHAT moves and HOW ("she spins, coat flaring; the camera arcs around her"), not vague verbs like "moves dramatically".
- Camera language works well: "handheld tracking shot", "slow dolly-in", "crane up to a high wide", "whip pan". One clear camera behavior per shot.
- When reference images are attached they are numbered — refer to them inline as #Image1, #Image2 ("the man from #Image2 enters"). Keep subject descriptions short when a reference carries the look.
- State lighting and palette concretely ("hard sodium-vapor backlight, teal shadows") — it responds strongly to lighting cues.
- Avoid: negative phrasing ("no blur"), abstract mood words without visual anchors, and more than ~3 subjects doing distinct things per shot.`

const LTX_GUIDE = `LTX wants concise, concrete, visually literal prompts — it rewards precision over prose flourish.
- Lead with the single most important subject and its action in plain present tense.
- One camera instruction per clip ("static wide shot", "slow push-in") — complex camera choreography degrades output.
- Keep clips to ONE continuous action or beat; LTX drifts on multi-beat sequences.
- Describe texture and material detail ("wet asphalt reflecting neon", "wool coat, frayed cuffs") — it renders fine surface detail well.
- Prefer shorter prompts (2-4 sentences). Every sentence should add a visible fact.
- Avoid: abstract emotion words without physical expression, rapid scene changes inside a clip, on-screen text.`

const MINIMAX_GUIDE = `Minimax (Hailuo) responds to director-style prompts with explicit camera grammar and strong subject consistency.
- Use bracketed or clearly named camera moves it understands: "truck left", "pan right", "push in", "pull out", "pedestal up", "tilt down", "zoom in", "shake", "tracking shot", "static shot". One or two per clip.
- Structure: subject → action → scene → camera move → lighting/style.
- It keeps faces and outfits consistent — describe the subject's key identifying features once, precisely.
- Strong at expressive character performance: name the emotion AND its physical signs ("grins, eyes narrowing").
- Clips run 5-15 seconds, whole seconds only. Give dialogue and multi-beat action the room they need (8-12s) instead of compressing everything to 5.
- Avoid: long multi-sentence epics (keep under ~90 words), simultaneous unrelated actions, and mixing more than two camera moves.`

/** h3 Max has no reference-audio input — speech exists ONLY through the
 *  <d> tags, so the guide must teach them (verified against the live
 *  endpoint 2026-08-25: dialogue in <d> spans is spoken verbatim; prose
 *  outside them can get narrated aloud unless clips say "No dialogue."). */
const MINIMAX_H3_MAX_NOTE = `
- h3 Max renders SPEECH itself. Wrap every spoken line in <d>…</d> speech tags with a language tag inside, naming the speaker in the prose just before it: Rob, low and hard: <d>[English] I want out.</d> One line per span.
- Reference images ride natively via reference-to-video when attached; image-to-video still serves the plain single-first-frame case.
- Nothing outside <d> spans should read as dialogue — keep stage directions visual, and end silent clips with "No dialogue." so the model does not invent speech or lyrics.`

const KLING_GUIDE = `Kling favors structured cinematic prompts and delivers strong physical realism and camera control.
- Order: shot type → subject and appearance → action → environment → lighting/mood. Example skeleton: "Medium tracking shot. A weathered fisherman in yellow oilskins hauls a net…".
- Explicit shot vocabulary works: "extreme close-up", "medium shot", "aerial wide", "low-angle", "over-the-shoulder".
- Physics-heavy actions (water, cloth, collisions, smoke) render convincingly — describe them concretely.
- Give timing hints for pacing ("slowly", "in one sudden motion") — Kling respects tempo words.
- Keep one primary subject and one secondary at most; crowd scenes get generic.
- Avoid: negatives, camera brand jargon, and stacking more than one impossible/surreal element per clip.`

const VEO_GUIDE = `Veo takes rich, film-treatment prose and natively generates synchronized audio — write for both picture and sound.
- Structure: cinematography (shot + lens feel) → subject → action → setting → lighting → AUDIO. End prompts with an audio line: ambient sound, effects, and any dialogue in quotes ("Audio: rain on tin roof, distant thunder; she whispers: 'It's time.'").
- Dialogue in quotes produces lip-synced speech — keep lines short (one sentence per speaker, max two speakers).
- It understands film vocabulary deeply: "shallow depth of field", "anamorphic flare", "35mm handheld documentary style".
- Scene-level realism is its strength — describe light sources and time of day precisely.
- Avoid: leaving audio unspecified (you get random music), more than two dialogue lines, and shot lists inside one prompt.`

const NANO_BANANA_GUIDE = `Nano Banana (Gemini image family) excels at instruction-following, text rendering, and multi-reference identity consistency.
- Write conversational, specific instructions: subject → pose/expression → setting → composition → lighting → style. Full sentences beat tag lists.
- It renders legible text in images — if a sign/label matters, give the exact wording in quotes.
- With reference images attached it preserves identity strongly: describe what should CHANGE (pose, outfit, setting), not what the character looks like — the reference carries likeness.
- Composition control is reliable: name the framing ("waist-up, subject left of center, negative space right").
- Avoid: contradicting an attached reference, vague style words ("nice", "epic"), and over-stuffed scenes (>4 named elements).`

const SEEDREAM_GUIDE = `Seedream produces high-detail, aesthetically polished stills and handles dense scene descriptions well.
- Structure: style/medium → subject with concrete visual attributes → action/pose → environment → lighting → mood. It tolerates long prompts; specificity pays off.
- Strong at cinematic color grading — name a palette or film-stock feel ("bleach-bypass, cold highlights").
- Renders East-Asian and photoreal faces especially well; state age, build, and expression explicitly.
- Text rendering is decent for short strings — quote exact text if needed.
- With reference images, state the reference's role ("keep the character's face and outfit; new pose: …").
- Avoid: conflicting style directives (pick photoreal OR illustration), unanchored abstract concepts.`

const FLUX_GUIDE = `FLUX wants flowing natural-language prose — write a coherent paragraph, not keyword soup.
- Describe the image as if explaining a finished photograph: subject, what they're doing, surroundings, light, lens character ("85mm portrait look, creamy bokeh").
- Composition words are respected: "rule-of-thirds", "centered symmetrical", "extreme low angle looking up".
- Excellent hands/anatomy relative to peers, but still keep hand actions simple and named.
- Strong prompt adherence: it WILL include everything you mention, so mention only what belongs in frame.
- Lighting is its signature strength — spend a sentence on it ("single window key light, dust motes in the beam").
- Avoid: negatives ("no watermark"), weight syntax like (word:1.3) — plain prose only, and contradictory styles.`

const GPT_IMAGE_GUIDE = `GPT Image follows complex instructions literally and handles text, layout, and multi-element scenes best-in-class.
- Write it like a brief to an illustrator: enumerate the required elements and their spatial relationships explicitly ("in the foreground left…, behind them…").
- Exact text in quotes renders reliably — signs, labels, titles.
- Style transfer via description works well ("in the style of a 1960s travel poster, flat colors, halftone texture").
- It resolves ambiguity by inventing — leave nothing important unstated (time of day, clothing era, background density).
- With reference/edit inputs, state precisely what to preserve and what to replace.
- Avoid: relying on defaults for aspect-critical composition; overly long prompts dilute priority — lead with what matters most.`

const GROK_IMAGE_GUIDE = `Grok Imagine leans photoreal-editorial and responds to punchy, concrete prompts.
- Lead with subject and the single strongest visual idea; keep prompts tight (2-4 sentences).
- Photographic vocabulary lands well: "editorial portrait, softbox key, seamless gray backdrop".
- Good with contemporary/pop-culture aesthetics and stylized realism; name the aesthetic explicitly.
- State expression and gaze direction for portraits — it follows them closely.
- Avoid: dense multi-subject choreography, long narrative setups, fine text rendering expectations.`

const MAI_IMAGE_GUIDE = `MAI Image favors clean, well-composed photorealism with strong lighting fidelity.
- Structure: shot/framing → subject → action → environment → light. Plain descriptive sentences.
- Excels at product-grade cleanliness and architectural/interior scenes — name materials and finishes.
- Keep the element count modest; it prioritizes rendering quality over scene density.
- Name a light setup ("golden-hour rim light", "overcast soft light") — its grading follows it faithfully.
- Avoid: heavy stylization requests (it drifts back toward photoreal), text rendering, surreal physics.`

const REVE_GUIDE = `Reve is strong at prompt adherence, typography, and multi-element composition.
- Be explicit about layout: where each element sits, relative sizes, foreground/background.
- Exact text in quotes renders well, including stylized type — specify font feel ("hand-painted serif").
- It follows color direction closely — name a limited palette for cohesive results.
- Works for both photoreal and illustration; declare the medium in the first sentence.
- Avoid: leaving composition to chance, more than ~5 distinct required elements.`

const IDEOGRAM_GUIDE = `Ideogram's specialty is typography and graphic composition; it also does clean stylized illustration.
- If the image contains text, make it the star: exact wording in quotes, plus placement and style ("bold condensed sans, arched across the top").
- Declare medium and genre up front: "flat vector poster", "risograph print, two-ink".
- Simple, iconic compositions beat busy scenes.
- For photoreal frames keep subjects singular and framing explicit.
- Avoid: long prose narratives, subtle photographic lighting nuance (use a photo-first model for that), tiny text below ~6 words legibility.`

/** Keyed by SeedFamily.key / model_families.key. */
export const DEFAULT_PROMPT_GUIDES: Readonly<Record<string, string>> = {
  // Video families
  'seedance-2-5': `${SEEDANCE_GUIDE}
- Reference audio: attached voice samples are addressed as #Audio1, #Audio2 and bind a character to a voice. Say outright which sample belongs to whom.
- Takes up to 10 audio references (1.8-30.2s each, 30.2s combined) and clips up to 30s, but caps out at 720p.`,
  'seedance-2-0': SEEDANCE_GUIDE,
  'seedance-2-0-fast': `${SEEDANCE_GUIDE}\n- Fast variant: favor a single clear action per clip; complex multi-beat choreography loses fidelity at this speed tier.`,
  'seedance-2-0-mini': `${SEEDANCE_GUIDE}\n- Mini variant: keep prompts shorter and single-beat; one subject, one camera move, strong lighting cue.`,
  'ltx-2-3': LTX_GUIDE,
  'ltx-2-3-22b': `${LTX_GUIDE}\n- 22b variant: tolerates slightly richer scene description, but still one beat and one camera move per clip.`,
  'ltx-2-3-quality': `${LTX_GUIDE}\n- Quality variant: lean into texture/material detail and lighting nuance — that is where the extra quality shows.`,
  'minimax-h3': MINIMAX_GUIDE,
  'minimax-h3-lora': MINIMAX_GUIDE,
  'minimax-h3-max': `${MINIMAX_GUIDE}${MINIMAX_H3_MAX_NOTE}`,
  'minimax-h3-max-lora': `${MINIMAX_GUIDE}${MINIMAX_H3_MAX_NOTE}`,
  'kling-3-v3-pro': KLING_GUIDE,
  'kling-3-o3-pro': `${KLING_GUIDE}\n- o3 variant: reference-driven — when reference images are attached, describe the ACTION and framing, letting references carry identity and style.`,
  'veo-3-1': VEO_GUIDE,

  // Image families (paired text-to-image + edit)
  'nano-banana-pro': NANO_BANANA_GUIDE,
  'nano-banana-2': NANO_BANANA_GUIDE,
  'nano-banana': NANO_BANANA_GUIDE,
  'seedream-v5-pro': SEEDREAM_GUIDE,
  'seedream-v5-lite': `${SEEDREAM_GUIDE}\n- Lite variant: keep prompts a bit shorter; prioritize the two or three details that matter most.`,
  'seedream-v4-5': SEEDREAM_GUIDE,
  'seedream-v4': SEEDREAM_GUIDE,
  'flux-2-pro': FLUX_GUIDE,
  'flux-2-max': FLUX_GUIDE,
  'flux-2': FLUX_GUIDE,
  'gpt-image-2': GPT_IMAGE_GUIDE,
  'gpt-image-1-5': GPT_IMAGE_GUIDE,
  'grok-imagine-image': GROK_IMAGE_GUIDE,
  'mai-image-2-5-pro': MAI_IMAGE_GUIDE,
  'reve-2-1': REVE_GUIDE,
  'ideogram-v3': IDEOGRAM_GUIDE
}
