/**
 * Design generation for HyperFrames masters (plan 2026-10-01 §4).
 *
 * Opus writes ONE declarative design (LLM-facing JSON, `llmDesignSchema`);
 * `expandLlmDesign` turns it into a validated campaign-design-v1 document with
 * brand fonts, supplied-asset revision ids and per-family plate placeholders,
 * and `validateDesignAgainst` adds the checks a schema can't express (copy in
 * frame, text fits, type off the subject, approved copy kept, end card held,
 * reroll changed the mechanism). `generateDesign` runs the call with one
 * repair retry carrying the validation errors.
 *
 * No Node imports: this module is pure apart from the injected model call.
 */
import { stripDust } from '@shared/campaign/design-guards'
import { z } from 'zod'
import type { CampaignBrief, Concept } from '@shared/campaign/domain'
import {
  campaignDesignSchema,
  designBoxSchema,
  designColorSchema,
  designLayerRoleSchema,
  designStyleSchema,
  enterSchema,
  exitSchema,
  keyframeSchema,
  resolveVariant,
  variantLayerOverrideSchema,
  ENTER_PRESETS,
  EXIT_PRESETS,
  DESIGN_EASES,
  type CampaignDesign,
  type CampaignDesignInput,
  type DesignBox,
  type DesignFamily,
  type DesignLayerInput
} from '@shared/campaign/design'
import { claimRule, unsupportedClaims } from '@shared/campaign/claims'
import { composeAfterFit, composeBeforeFit, minFontFor, plateGeometry, SAFE_ZONE, subjectRegion } from './design-compose'

export const DESIGN_PROMPT_VERSION = 'campaign-design-2026-10-01.2'

export const FAMILY_FRAME: Record<DesignFamily, { width: number; height: number; aspect: string }> = {
  square: { width: 1080, height: 1080, aspect: '1:1' },
  tall: { width: 1080, height: 1920, aspect: '9:16' },
  landscape: { width: 1920, height: 1080, aspect: '16:9' }
}

// ---------------------------------------------------------------------------
// Request

export interface DesignAssetSlot {
  /** Slug the model references in `asset` (e.g. logo-1, character-1, clip-1). */
  key: string
  role: 'logo' | 'character' | 'image' | 'clip'
  name: string
  revisionId: string
  width: number | null
  height: number | null
  durationSec?: number | null
  /** Placement the client asked for (characters), or other binding notes. */
  note?: string
}

export interface DesignFontOption {
  family: string
  revisionId: string
  style: 'normal' | 'italic'
  /** CSS weight or range ("400", "100 900"). */
  weight: string
}

export interface PreviousDesignSummary {
  mechanism: string
  summary: string
}

export interface DesignRequest {
  brief: CampaignBrief
  concept: Concept
  fonts: DesignFontOption[]
  /** Font roles the client named in art direction (exact families). */
  fontDirection: { display?: string; body?: string; captions?: string }
  assets: DesignAssetSlot[]
  /** Families that need a plate (stills + videos). */
  families: DesignFamily[]
  /** Family of the video master, null = no video. */
  motionFamily: DesignFamily | null
  /** Planned video length (s). */
  duration: number
  /** Where the hero picture comes from. */
  plateSource: 'generate' | 'supplied-image' | 'supplied-frames'
  /** Montage shots the concept planned (H3 text-to-video), referenced as montage-1..n. */
  montage: Array<{ subject: string }>
  audio: { vo: boolean; music: boolean; sfx: boolean; captions: boolean }
  isFal: boolean
  /** fal glitch dust allowed (fal brand, or the art direction asks). Default: isFal. */
  dust?: boolean
  /** Client direction: no on-screen text in the video until the end card (logo + CTA only). */
  endCardTextOnly?: boolean
  palette: { background: string; text: string; accent: string; ctaText: string } | null
  previous: PreviousDesignSummary[]
  seed: number
  artDirection: string
}

// ---------------------------------------------------------------------------
// LLM-facing schema

const slug = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/, 'ids/keys are lower-case slugs (a-z, 0-9, -), max 41 chars')
const familyKey = z.enum(['square', 'tall', 'landscape'])

const llmMotionSchema = z
  .object({
    start: z.number().min(0),
    end: z.number().min(0),
    enter: enterSchema.optional(),
    exit: exitSchema.optional(),
    keyframes: z.array(keyframeSchema).max(16).optional(),
    loop: z.enum(['none', 'pulse', 'float']).optional()
  })
  .strict()

export const llmLayerSchema = z
  .object({
    id: slug,
    role: designLayerRoleSchema,
    kind: z.enum(['text', 'image', 'video', 'shape']),
    z: z.number().int().min(-100).max(100),
    box: designBoxSchema,
    rotation: z.number().min(-360).max(360).optional(),
    opacity: z.number().min(0).max(1).optional(),
    text: z.string().max(400).optional(),
    /** 'plate', 'montage-N' or a supplied asset key. */
    asset: slug.optional(),
    fit: z.enum(['cover', 'contain']).optional(),
    style: designStyleSchema.optional(),
    motion: llmMotionSchema.optional(),
    /** Layer exists only in the static or only in the video. */
    only: z.enum(['static', 'video']).optional(),
    hideIn: z.array(familyKey).max(3).optional()
  })
  .strict()
export type LlmLayer = z.infer<typeof llmLayerSchema>

export const llmPlateSchema = z
  .object({
    family: familyKey,
    /** Subject + action + viewpoint/crop + light/material + palette + exclusions. */
    prompt: z.string().min(20).max(2500),
    /** Where the plate's focal subject sits (frame %), kept clear of type. */
    subjectZone: designBoxSchema
  })
  .strict()

export const llmDesignSchema = z
  .object({
    mechanism: z.string().min(3).max(120),
    spine: z.string().min(10).max(600),
    firstRead: z.string().min(3).max(300),
    secondRead: z.string().min(3).max(300),
    layoutIdea: z.string().min(3).max(400),
    differsFromPrevious: z.string().max(400).optional(),
    background: designColorSchema,
    duration: z.number().min(3).max(60),
    plateMotion: z.enum(['h3', 'still', 'none']).default('h3'),
    footagePrompt: z.string().max(1500).optional(),
    layers: z.array(llmLayerSchema).min(2).max(40),
    variants: z
      .object({
        tall: z.record(slug, variantLayerOverrideSchema).optional(),
        landscape: z.record(slug, variantLayerOverrideSchema).optional()
      })
      .strict()
      .default({}),
    plates: z.array(llmPlateSchema).max(3).default([]),
    audio: z
      .array(
        z
          .object({
            role: z.enum(['vo', 'music', 'sfx']),
            start: z.number().min(0).max(60),
            volume: z.number().min(0).max(1.5),
            fadeIn: z.number().min(0).max(10).default(0),
            fadeOut: z.number().min(0).max(10).default(0)
          })
          .strict()
      )
      .max(3)
      .default([])
  })
  .strict()
export type LlmDesign = z.infer<typeof llmDesignSchema>

// ---------------------------------------------------------------------------
// Prompts

export function designSystemPrompt(opts: { dust?: boolean } = {}): string {
  return `You are the art director AND motion designer for one advertising master. You write a single declarative design as JSON. The app compiles it into a HyperFrames HTML composition: the STATIC ad is the design's settled state; the VIDEO is the same design with a timeline. You never write HTML, CSS or code — only the JSON contract at the end.

# Find the argument before the look
Write a creative spine first ("For [audience in a situation], [product] offers [one value]. We make it believable through [visible demonstration / evidence / honest metaphor]. They should [action]."). A striking background with a slogan pasted on it is NOT a concept. Decide what the picture contributes and what the words complete — they must say different, connected things.

Choose ONE mechanism (the visual argument) and build the layout from it. Useful mechanisms: literal demonstration (the product visibly doing the thing), transformed brand asset (a real brand shape/character doing a new job), an unexpected but instantly clear metaphor, human consequence (a specific person/moment the product changes), type-led observation (a sharp phrase IS the image), evidence-led comparison (before/after, split, side-by-side), capability montage (genuinely different examples proving breadth). Colour, palette or camera angle changes alone are not a different mechanism.

Composition patterns (pick what the idea needs — none is mandatory): product and copy facing each other across a shared axis; editorial stack with a strong alignment; type as image (huge words, line breaks carry meaning, the picture yields); immersive scene with copy in an intentionally quiet region; brand device as the idea; split/diptych contrast; extreme crop of the subject bleeding off the frame; framed window or panel; a stamp/sticker cutting across. Quiet space, centring, asymmetry, giant type and dense editorial copy can each be right — reject universal formulas (no mandatory gradient scrim, floating card, glow, or a button on every ad). If the frame feels empty, the idea or subject is too small — do not fill it with ornaments.

# Static craft
- One dominant entry point; a deliberate second read (proof/support); then brand + action. Write the read order before placing boxes.
- Typography by role: hero / support / signature with visibly different scale or weight. Use ONLY the listed brand font families, exactly as spelled; the art-direction font roles are binding. 2 families max, few weights. Never give every text layer a different style.
- Copy budget: the concept's headline is approved copy — keep its words exactly (you may change line breaks with "\\n" and split it across headline-role layers, nothing else). Subhead is optional support (you may drop it if the image already says it); CTA words exactly as given. Break lines on grammatical units; never isolate an article or split the product name.
- Legibility repair order: place copy in a calm area of the plate → change ink/scale/weight → a local panel or tight scrim behind just that copy → restrained shadow. Never darken the whole picture.
- The logo is the real supplied file (choose the light or dark version that contrasts with what sits behind it). Size it as a signature, not a sticker; brand specificity must survive beyond a corner logo (palette, a brand device, voice).
- Decorative marks must reinforce rhythm, brand or meaning and stay subordinate.
- One alignment system per frame: text in a group shares an axis (all left on one x, or all centred on one axis); the logo and CTA belong to that system.
- Shapes are axis-aligned boxes. Do NOT build diagrams, triangles or angled lines from rotated thin shapes: boxes are % of a different width/height in every aspect, so angles and joints break in the tall and wide versions. If the idea needs a drawn figure, ask the plate to depict it (and keep its zone clear of type), or use straight horizontal/vertical rules, panels, frames and blocks of colour.

# The plate (generated hero picture)
The plate is a full-bleed image generated AFTER your layout, one per aspect family, from your plate brief. Write each brief as: subject + meaningful action + viewpoint/crop + lighting/material + where the subject sits in THIS aspect + palette relationship + exclusions. Example of the specificity wanted: "Close three-quarter view of the ratchet engaging a bolt in a cramped engine bay; tool and hand occupy the right half; brushed steel teeth clearly visible; warm work light from upper right; left third low-detail charcoal". The plate must carry this ad's focal subject or visual proof: a haze, void, bokeh or abstract gradient is NOT a subject — use an empty field only when the design is deliberately type-led, and then the type must be the idea. Ignore a concept's "empty studio void" suggestion when it leaves the frame with nothing to look at. For a product that itself makes images or video, a vivid, specific example output (a concrete scene with a real subject, material and light) can be the proof. The app generates each plate at the aspect of the box the plate layer fills in that family (a full-frame plate = the frame's aspect; a right-hand column = a portrait image), so describe the WHOLE picture as it should look inside that box — never write "band", "strip", "column", "slice", "letterbox" or a rotated/sideways framing into a brief. Put the subject in "subjectZone" (frame %) and keep every text layer out of it. The app automatically tells the generator to keep your text boxes calm and empty and to draw no lettering/logos/UI. Never ask for text, logos, UI, badges or fake screens in a plate. A design may skip the plate entirely (type-led on a colour field, or supplied media only) — then omit plate layers and "plates".

# Video
- The video uses the SAME layers on a timeline (seconds, absolute). Structure: hook (0–~2 s: the first frame must mean something — the tension, the product fact or the result, not a logo animation), proof (the product/benefit visibly demonstrated, held long enough to understand), payoff/end card (headline resolution + CTA + logo held still and readable for at least the final 2 s).
- Something meaningful (a hook line, the subject) must be readable by 0.6 s — never open on an empty plate.
- One attention-demanding event at a time; offset entrances in importance order; keep words still while they are read; motion reveals relationships or emphasises a word, it doesn't animate every noun. Avoid the stock logo-spring + headline-slam + CTA-pop choreography; vary presets and eases to suit THIS brand and idea.
- Layers can appear only in a window (motion.start/end) and leave with an exit — use this for a hook line that gives way to the headline, beats over a montage, or scene changes. Mark such layers "only":"video" so the static shows just the settled ad. Layers the video doesn't need get "only":"static".
- With "plateMotion":"h3" the plate becomes an H3 Max video animated from the plate (same framing); give "footagePrompt" (camera move + subject action that reveals the proof; no new focal objects). "still" keeps the image (use keyframes for a slow push). Montage shots (if offered) are 5 s H3 clips: place them as kind "video" layers with asset "montage-N", each cut to a short window that lands on meaning; text over them must stay readable.
- Sound: VO, music and SFX tracks are generated separately; set their start/volume/fades in "audio" (VO usually starts 0.3–0.8 s; music under VO ≈0.25–0.35). If captions are on, add ONE text layer with role "caption", "only":"video", text "(captions)" — the app replaces it with timed caption cues in that box/style; keep other copy out of that box while VO plays. Make the argument understandable muted.

# Placements
Your base layout is the 1080×1080 square. "variants.tall" (1080×1920) and "variants.landscape" (1920×1080) override boxes/fontSize/visibility per layer: RE-ALLOCATE for the aspect (move the subject, restack copy, drop the subhead if needed), don't just scale. Tall is the phone motion master (Reels/TikTok/Stories) and matters most: the plate (and any montage clip that plays in the plate's place) is ALWAYS full-bleed in tall — the app forces box 0,0,100,100 — so write the tall plate brief as a full vertical 9:16 picture with the subject in the upper or middle part and a calm region where the copy block sits, and do not draw windows, seams or bands around it in tall. Set tall type for a phone held at arm's length: headline at least as large as the square's (fontSize is % of the 1080 px width in both) and usually larger (≈10–16), support/CTA ≥ 3.6, captions ≈ 4; stack the copy as one block in the lower or upper part over the calm region (the app adds a soft scrim in the background colour behind that block only). Landscape: use the width (subject on one side, copy column on the other). Every visible text box must stay inside the frame in every family. Platform safe areas — tall: keep text and logo within x 6–90 %, y 13–80 % (status/top bar, right action rail, bottom caption/CTA UI); square/landscape: ≥ 4 % margins.

# Units and sizing (critical — text overflow is the most common failure)
- box = % of frame (x,y from top-left; w of width, h of height). Images/shapes may bleed outside 0–100.
- fontSize = % of the frame's SHORT side (square/tall: % of 1080 px; landscape: % of 1080 px height). A line of N characters needs about N × fontSize × 0.55 short-side % of width (bold/condensed differs). Box height needed ≈ lines × lineHeight × fontSize × (short side / frame height).
  Square: headline fontSize 8 → ~14 chars per 60 %-wide line; line height ≈ 8 % of height per line at lineHeight 1.0.
  Tall: fontSize % of WIDTH; 1 % fontSize ≈ 0.56 % of height.
  Landscape: fontSize % of HEIGHT; 1 % ≈ 0.56 % of width per em.
- Leave ≥15 % slack in text boxes. CTA pill: a text layer with background + borderRadius 50 + padding, textAlign center, verticalAlign middle.
- style whitelist: fontFamily, fontWeight (100–900), fontSize, lineHeight, letterSpacing (em), textTransform, textAlign, verticalAlign (top|middle|bottom), color, background (colour or linear-gradient(...) only), borderRadius, padding (short-side %), textShadow / boxShadow (e.g. "0 0.4cqmin 2cqmin rgba(0,0,0,0.4)"), mixBlendMode, objectPosition. Colours: #hex, rgb()/rgba()/hsl(), transparent/white/black. Nothing else — no url(), no semicolons.
- Motion: enter/exit {preset, at, dur, ease}; enter presets ${ENTER_PRESETS.join(', ')}; exit presets ${EXIT_PRESETS.join(', ')}; eases ${DESIGN_EASES.join(', ')}. keyframes: [{t, x?, y? (offsets in frame % from the settled box), scale?, rotation?, opacity?, ease?}] sorted by t; loop none|pulse|float. All times ≤ duration; motion.end > motion.start.

# Output — ONLY this JSON object
{
  "mechanism": string,          // 3–8 words naming the visual argument, e.g. "type-as-image with subject crop"
  "spine": string,              // the creative spine sentence
  "firstRead": string, "secondRead": string,
  "layoutIdea": string,         // one sentence: how attention is allocated in the frame
  "differsFromPrevious": string,// rerolls: how the argument AND layout differ from earlier designs
  "background": "#hex",         // frame colour under everything
  "duration": number,           // video seconds
  "plateMotion": "h3"|"still"|"none",
  "footagePrompt": string,      // when plateMotion is h3
  "layers": [ {
    "id": slug, "role": "headline"|"subhead"|"cta"|"logo"|"character"|"plate"|"footage"|"shape"|"image"|"caption"|"badge"|"other",
    "kind": "text"|"image"|"video"|"shape", "z": int (bottom→top),
    "box": {"x","y","w","h"}, "rotation"?: deg, "opacity"?: 0–1,
    "text"?: string (text layers only), "asset": "plate" | "montage-N" | supplied asset key (REQUIRED on every image/video layer),
    "fit"?: "cover"|"contain", "style"?: {...}, "motion"?: {"start","end","enter"?,"exit"?,"keyframes"?,"loop"?},
    "only"?: "static"|"video", "hideIn"?: ["tall"|"landscape"|"square"]
  } ],
  "variants": { "tall": { layerId: {"box"?: partial box, "fontSize"?, "visible"?, "rotation"?} }, "landscape": { ... } },
  "plates": [ { "family": "square"|"tall"|"landscape", "prompt": string, "subjectZone": box } ],   // one per required family when a plate is used
  "audio": [ { "role": "vo"|"music"|"sfx", "start", "volume", "fadeIn", "fadeOut" } ]
}
Keep it compact: at most ~22 layers in total${opts.dust ? ' (glitch dust ≤ 8 nodes)' : ''}, and only override in variants what actually changes. Write the JSON MINIFIED (no indentation or line breaks) and keep the prose fields to one short sentence each (mechanism ≤ 8 words, spine/layoutIdea/differsFromPrevious ≤ 300 characters) — output length is the main cost of every design. Every "enter"/"exit" needs preset, at (s), dur (s, > 0) and ease. Every layer needs "motion" if it should not span the whole video. The plate layer uses asset "plate" (kind image) — the app swaps in the right image per family and the H3 video in the video. Shapes are coloured boxes (style.background, borderRadius, boxShadow) for panels, rules, frames, scrims, stamps.`
}

const fmtBox = (b: DesignBox): string => `x ${round(b.x)} y ${round(b.y)} w ${round(b.w)} h ${round(b.h)}`
const round = (n: number): number => Math.round(n * 10) / 10

/** Exploration nudges: a seeded starting point the model may take or beat. */
const NUDGES = [
  'type as image — the headline is the picture, the plate (if any) supports it',
  'extreme crop — the subject is huge and bleeds off one edge; copy uses the remaining field',
  'split / diptych — two halves contrast (before/after, problem/answer, two capabilities)',
  'editorial stack — a strong left alignment, picture window, headline, proof line',
  'product and copy facing each other across a shared baseline',
  'immersive full-bleed scene with copy in an intentionally quiet region',
  'framed window — the picture sits in a bordered panel inside a colour field',
  'brand device as the idea — a recognisable brand shape does the communicating',
  'centered monument — one symmetrical, quiet, confident hero with small signature',
  'evidence sequence — numbered or stepped proof read in order'
]

export function nudgeFor(seed: number, previous: PreviousDesignSummary[]): string {
  const used = previous.map((p) => `${p.mechanism} ${p.summary}`.toLowerCase())
  const free = NUDGES.filter((n) => !used.some((u) => u.includes(n.split(' — ')[0]!.split(' ')[0]!)))
  const pool = free.length ? free : NUDGES
  return pool[seed % pool.length]!
}

export function designUserPrompt(req: DesignRequest): string {
  const c = req.concept
  const assetLines = req.assets.map((a) => {
    const size = a.width && a.height ? `${a.width}×${a.height}px (aspect ${round(a.width / a.height)})` : 'size unknown'
    const dur = a.durationSec ? `, ${round(a.durationSec)} s` : ''
    return `- "${a.key}": ${a.role} — ${a.name}, ${size}${dur}${a.note ? ` — ${a.note}` : ''}`
  })
  const fonts = [...new Map(req.fonts.map((f) => [`${f.family}|${f.style}`, f])).values()]
    .map((f) => `- "${f.family}" ${f.style}, weights ${f.weight}`)
  const dir = req.fontDirection
  const fontRoles = [dir.display && `display/headlines: ${dir.display}`, dir.body && `body/support: ${dir.body}`, dir.captions && `captions: ${dir.captions}`].filter(Boolean).join('; ')
  const plateLine =
    req.plateSource === 'generate'
      ? `Plates are GENERATED from your briefs for these families: ${req.families.join(', ')} — give one "plates" entry per family (or none if your design uses no plate).`
      : req.plateSource === 'supplied-image'
        ? 'The plate is the client\'s own supplied image (asset "plate"): design around it; "plates" is ignored. Use its real aspect when choosing the crop.'
        : 'The plate is a frame of the client\'s own footage (asset "plate"; the video uses the clip itself): design around it; "plates" is ignored.'
  const prev = req.previous.length
    ? `\n# Earlier designs for this concept (REROLL)\nThe client asked for a new design. These exist already:\n${req.previous.map((p, i) => `${i + 1}. mechanism "${p.mechanism}" — ${p.summary}`).join('\n')}\nChoose a genuinely different visual argument AND layout (different allocation of attention, focal subject, type treatment and motion idea), not the same idea re-coloured or mirrored. The approved copy stays the same. Explain the difference in "differsFromPrevious".\n`
    : ''
  return `Design the master for this concept.

# Brief
<project_data>
brand: ${req.brief.brand}
product: ${req.brief.product}
audience: ${req.brief.audience}
message: ${req.brief.message}
tone: ${req.brief.tone}
claims (qualitative unless evidence is given): ${req.brief.claims.map((cl) => `${cl.claim}${cl.evidence ? ` [evidence: ${cl.evidence}]` : ' [no evidence]'}`).join('; ') || 'none'}
constraints: ${req.brief.constraints.join('; ') || 'none'}
${claimRule(req.brief)}
</project_data>
${req.artDirection.trim() ? `\n# Art direction from the client (binding)\n<project_data>\n${req.artDirection.trim()}\n</project_data>\n` : ''}
# Selected concept
<project_data>
title: ${c.title}
hook: ${c.hook}
message: ${c.message}
composition idea (a starting suggestion, not a template): ${c.compositionIdea}
HEADLINE (approved, keep words): ${c.headline}
SUBHEAD (optional support): ${c.subhead || '(none)'}
CTA (approved, keep words): ${c.cta || req.brief.cta || '(none)'}
VO script: ${c.voScript || '(none)'}
VO delivery: ${c.voDirection || '-'}
beats: ${c.beats.join(' | ') || '(none)'}
why it fits: ${c.whyItFits}
</project_data>

# Production facts
- Fonts available (use exact family names): \n${fonts.join('\n') || '- none: use "sans-serif"'}${fontRoles ? `\n- Client font roles (binding): ${fontRoles}` : ''}
- Supplied assets (reference by key in "asset"; logos must be used as the brand signature; characters in the position the client asked for):\n${assetLines.join('\n') || '- none'}
- ${plateLine}
- Video: ${req.motionFamily ? `yes — the video master is ${req.motionFamily} (${FAMILY_FRAME[req.motionFamily].aspect}); planned length ${req.duration} s (it is extended automatically if the VO runs longer)` : 'no video for this campaign (still design only; keep motion minimal)'}.
- Montage clips offered: ${req.montage.length ? req.montage.map((m, i) => `"montage-${i + 1}" (${m.subject})`).join(', ') + ' — 5 s H3 clips, use any subset (or none) as video layers' : 'none'}
- Audio tracks: ${[req.audio.vo && 'voiceover', req.audio.music && 'music', req.audio.sfx && 'sound effect'].filter(Boolean).join(', ') || 'none'}; captions ${req.audio.captions ? 'ON (add the caption layer)' : 'off'}.
- Palette: ${req.palette ? `background ${req.palette.background}, text ${req.palette.text}, accent ${req.palette.accent}, CTA text ${req.palette.ctaText}` : 'derive from the brand/art direction'}.
${(req.dust ?? req.isFal) ? '- fal brand: Focal headlines, HAL Timezone support; purple primary accent (#8B5CF6) with blue/turquoise/green families; clean dark or light fields. Signature "glitch dust" = small SQUARE pixel nodes of ONE size clustering and tapering into open space — you may draw it with up to 8 tiny square shape layers (same size, e.g. 0.9 % box, accent colours, varied opacity) along one edge or flowing from the subject; keep it subordinate. Do not give dust nodes variant overrides (the app keeps them square per aspect and hides any that touch type). Never put dust, logos or type inside plates.\n' : `- ${req.isFal ? 'fal brand, but the glitch dust is off for this campaign' : 'Not the fal brand'}: no glitch dust, no tiny square/pixel/node shape layers, no scattered decorative squares${req.isFal ? '' : ' and no fal purple unless the art direction asks'}.\n`}${req.endCardTextOnly && req.motionFamily ? `- CLIENT DIRECTION (binding, video): NO text layers on screen before the end card — no headline, subhead, captions, chapter titles, counters or badges during the shots. The video's only text is the end card: the logo plus the CTA line (role "cta", motion starting at the end card). Mark any headline/subhead "only":"static".\n` : ''}${prev}
# Variation
Seed ${req.seed}. A starting point to consider (beat it if the idea wants something else): ${nudgeFor(req.seed, req.previous)}.

Output only the JSON object.`
}

// ---------------------------------------------------------------------------
// Expansion

const ALL_FAMILIES: DesignFamily[] = ['square', 'tall', 'landscape']

export interface ExpandedDesign {
  design: CampaignDesign
  /** Layers that exist only in one mode (by expanded id). */
  only: Record<string, 'static' | 'video'>
  plateMotion: 'h3' | 'still' | 'none'
  footagePrompt: string
  /** Generated plates needed, per family. */
  plateFamilies: DesignFamily[]
  montageUsed: number[]
  usesPlate: boolean
  /** Mechanical type fits applied after the model (autoFitText). */
  fitNotes: string[]
}

/** Fill brand fonts, revision ids and per-family plate slots; validate with campaignDesignSchema. */
/** Media layers whose asset key was left out but whose id names it ("plate", "montage-3", "logo-1"). */
export function inferAssetKeys(out: LlmDesign, req: DesignRequest): LlmDesign {
  const keys = new Set(req.assets.map((a) => a.key))
  return {
    ...out,
    layers: out.layers.map((l) => {
      if ((l.kind !== 'image' && l.kind !== 'video') || l.asset) return l
      const m = /^(plate|montage-\d+|(?:logo|character|image|clip)-\d+)/.exec(l.id)
      if (m && (m[1] === 'plate' || m[1]!.startsWith('montage-') || keys.has(m[1]!))) return { ...l, asset: m[1] }
      if (l.role === 'plate') return { ...l, asset: 'plate' }
      if (l.role === 'logo') {
        const logo = req.assets.find((a) => a.role === 'logo')
        if (logo) return { ...l, asset: logo.key }
      }
      return l
    })
  }
}

/**
 * Role bookkeeping the model gets wrong without the design being wrong: a
 * text layer that holds exactly the approved headline (or CTA) becomes that
 * role, and other layers wearing the role are retagged ("other").
 */
export function normalizeCopyRoles(out: LlmDesign, req: DesignRequest): LlmDesign {
  let layers = out.layers
  const fix = (role: 'headline' | 'cta', approved: string) => {
    const target = words(approved)
    if (!target) return
    const statics = layers.filter((l) => l.kind === 'text' && l.only !== 'video')
    const joined = words(statics.filter((l) => l.role === role).map((l) => l.text ?? '').join(' '))
    if (joined === target) return
    // A contiguous run of static text layers (in order) that spells the copy exactly.
    for (let i = 0; i < statics.length; i++) {
      let acc = ''
      for (let j = i; j < statics.length; j++) {
        acc = words(`${acc} ${statics[j]!.text ?? ''}`)
        if (acc === target) {
          const keep = new Set(statics.slice(i, j + 1).map((l) => l.id))
          layers = layers.map((l) => (keep.has(l.id) ? { ...l, role } : l.role === role && l.kind === 'text' && l.only !== 'video' ? { ...l, role: 'other' } : l))
          return
        }
        if (!target.startsWith(acc)) break
      }
    }
  }
  fix('headline', req.concept.headline)
  fix('cta', req.concept.cta || req.brief.cta)
  return { ...out, layers }
}

export function expandLlmDesign(out: LlmDesign, req: DesignRequest): ExpandedDesign {
  const assetByKey = new Map(req.assets.map((a) => [a.key, a]))
  const only: Record<string, 'static' | 'video'> = {}
  const layers: DesignLayerInput[] = []
  const variants: { tall: Record<string, unknown>; landscape: Record<string, unknown> } = {
    tall: { ...(out.variants.tall ?? {}) },
    landscape: { ...(out.variants.landscape ?? {}) }
  }
  const ids = new Set(out.layers.map((l) => l.id))
  for (const v of ['tall', 'landscape'] as const) {
    for (const id of Object.keys(variants[v])) if (!ids.has(id)) delete variants[v][id]
  }
  const montageUsed = new Set<number>()
  let usesPlate = false
  const duration = out.duration
  for (const l of out.layers) {
    const motion = l.motion
      ? {
          ...l.motion,
          start: Math.min(l.motion.start, duration - 0.1),
          end: Math.min(Math.max(l.motion.end, l.motion.start + 0.1), duration)
        }
      : undefined
    const base: DesignLayerInput = {
      id: l.id,
      role: l.role,
      kind: l.kind,
      z: l.z,
      box: l.box,
      ...(l.rotation !== undefined ? { rotation: l.rotation } : {}),
      ...(l.opacity !== undefined ? { opacity: l.opacity } : {}),
      ...(l.kind === 'text' ? { text: l.text ?? '' } : {}),
      ...(l.fit ? { fit: l.fit } : {}),
      ...(l.style || l.kind === 'text' ? { style: bindFontRole(l.kind, l.role, l.style ?? {}, req) } : {}),
      ...(motion ? { motion } : {}),
      ...(l.hideIn?.length ? { hiddenPlacements: l.hideIn } : {})
    }
    if (l.only) only[l.id] = l.only
    if (l.kind === 'image' || l.kind === 'video') {
      const key = l.asset ?? ''
      if (key === 'plate') {
        usesPlate = true
        // One clone per family; each family shows only its own plate.
        for (const family of ALL_FAMILIES) {
          const id = `${l.id}-${family}`.slice(0, 48)
          layers.push({
            ...base,
            id,
            kind: 'image',
            role: 'plate',
            src: { pending: true, slot: `plate-${family}` },
            hiddenPlacements: [...new Set([...(l.hideIn ?? []), ...ALL_FAMILIES.filter((f) => f !== family)])]
          })
          if (l.only) only[id] = l.only
          for (const v of ['tall', 'landscape'] as const) {
            if (variants[v][l.id]) variants[v][id] = variants[v][l.id]
          }
        }
        delete variants.tall[l.id]
        delete variants.landscape[l.id]
        continue
      }
      const m = /^montage-(\d+)$/.exec(key)
      if (m) {
        const n = Number(m[1])
        montageUsed.add(n)
        for (const family of ALL_FAMILIES) {
          const id = `${l.id}-${family}`.slice(0, 48)
          layers.push({
            ...base,
            id,
            kind: 'video',
            role: 'footage',
            src: { pending: true, slot: `montage-${n}-${family}` },
            hiddenPlacements: [...new Set([...(l.hideIn ?? []), ...ALL_FAMILIES.filter((f) => f !== family)])]
          })
          only[id] = 'video'
          for (const v of ['tall', 'landscape'] as const) {
            if (variants[v][l.id]) variants[v][id] = variants[v][l.id]
          }
        }
        delete variants.tall[l.id]
        delete variants.landscape[l.id]
        continue
      }
      const asset = assetByKey.get(key)
      if (asset) {
        const isClip = asset.role === 'clip'
        layers.push({ ...base, kind: isClip ? 'video' : 'image', src: { revisionId: asset.revisionId, slot: asset.key } })
        if (isClip) only[l.id] = 'video'
        continue
      }
      // Unknown asset: keep as pending so validation can name it.
      layers.push({ ...base, src: { pending: true, slot: key || 'missing' } })
      continue
    }
    layers.push(base)
  }

  const fonts = dedupeFonts(req.fonts).map((f) => {
    const w = /^\d+$/.test(f.weight.trim()) ? Number(f.weight.trim()) : undefined
    return { family: f.family, revisionId: f.revisionId, ...(w ? { weight: w } : {}), style: f.style }
  })
  const designInput: CampaignDesignInput = {
    format: 'campaign-design-v1',
    mechanism: out.mechanism,
    seed: req.seed,
    fps: 30,
    duration,
    background: { color: out.background },
    base: { width: 1080, height: 1080 },
    fonts,
    layers,
    audio: [],
    variants: {
      square: { width: 1080, height: 1080, layers: {} },
      tall: { width: 1080, height: 1920, layers: variants.tall as never },
      landscape: { width: 1920, height: 1080, layers: variants.landscape as never }
    },
    plateBriefs: [],
    mediaSlots: {}
  }
  const plateFamilies = usesPlate && req.plateSource === 'generate' ? req.families : []
  const composeOpts = { families: req.families, motionFamily: req.motionFamily }
  const pre = composeBeforeFit(campaignDesignSchema.parse(designInput), only, composeOpts)
  const fitted = autoFitText(pre.design, [...req.families, ...(req.motionFamily ? [req.motionFamily] : [])], only)
  const post = composeAfterFit(fitted.design, only, composeOpts)
  const design = post.design
  // Plate briefs: generated at the aspect of the box the plate really fills,
  // with the copy zones mapped into the picture's own coordinates.
  design.plateBriefs = plateFamilies.flatMap((family) => {
    const brief = out.plates.find((p) => p.family === family) ?? out.plates.find((p) => p.family === 'square') ?? out.plates[0]
    if (!brief) return []
    const zones = copyZonesFor(design, family, only)
    const geo = plateGeometry(design, family, zones)
    // The subject's region (frame %) after the copy settled, mapped into the plate image.
    const own = out.plates.find((p) => p.family === family)
    const region = own ? subjectRegion(own.subjectZone, zones) : null
    const mapped = region ? plateGeometry(design, family, [region]).zones[0] : undefined
    // In words, not brackets: a bracketed box makes the image model draw a literal frame.
    const where = mapped ? `\n${subjectPlacementWords(mapped)}` : ''
    return [{ id: `plate-${family}`, family, prompt: `${brief.prompt}${where}`, copyZones: geo.zones, aspect: geo.aspect }]
  })
  for (const p of design.plateBriefs) design.mediaSlots[p.id] = null
  return {
    design: campaignDesignSchema.parse(design),
    only,
    plateMotion: usesPlate ? out.plateMotion : 'none',
    footagePrompt: out.footagePrompt ?? '',
    plateFamilies,
    montageUsed: [...montageUsed].sort((a, b) => a - b),
    usesPlate,
    fitNotes: [...pre.notes, ...fitted.notes, ...post.notes]
  }
}

/**
 * The client's art-direction font roles are binding (e.g. "Focal for
 * headlines, HAL Timezone for body"): a text layer whose family contradicts
 * its role is switched mechanically instead of costing a repair round.
 */
function bindFontRole(kind: string, role: string, style: Record<string, unknown>, req: DesignRequest): Record<string, unknown> {
  if (kind !== 'text') return style
  const dir = req.fontDirection
  const want = role === 'headline' ? dir.display : role === 'caption' ? (dir.captions ?? dir.body) : ['subhead', 'cta', 'badge', 'other'].includes(role) ? dir.body : undefined
  if (!want || !req.fonts.some((f) => f.family === want) || style['fontFamily'] === want) return style
  return { ...style, fontFamily: want }
}

function dedupeFonts(fonts: DesignFontOption[]): DesignFontOption[] {
  return [...new Map(fonts.map((f) => [f.revisionId, f])).values()]
}

const TYPE_ROLES = new Set(['headline', 'subhead', 'cta', 'logo', 'badge', 'caption'])

/** Copy zones for a family's plate: padded boxes of the static's visible type and logo. */
export function copyZonesFor(design: CampaignDesign, family: DesignFamily, only: Record<string, 'static' | 'video'> = {}): DesignBox[] {
  const resolved = resolveVariant(design, family)
  return resolved.layers
    .filter((l) => l.visible && only[l.id] !== 'video' && (l.kind === 'text' || TYPE_ROLES.has(l.role)) && l.role !== 'caption')
    .map((l) => clampBox({ x: l.box.x - 2, y: l.box.y - 2, w: l.box.w + 4, h: l.box.h + 4 }))
    .slice(0, 8)
}

function clampBox(b: DesignBox): DesignBox {
  const x = Math.max(0, b.x)
  const y = Math.max(0, b.y)
  return { x, y, w: Math.max(1, Math.min(100, b.x + b.w) - x), h: Math.max(1, Math.min(100, b.y + b.h) - y) }
}

// ---------------------------------------------------------------------------
// Validation

const words = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

function overlapRatio(a: DesignBox, b: DesignBox): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  if (w <= 0 || h <= 0) return 0
  return (w * h) / (a.w * a.h)
}

/** Rough wrapped-text height (as % of frame height) for a text layer in a family. */
export function estimateTextHeight(text: string, box: DesignBox, fontSize: number, lineHeight: number, family: DesignFamily, uppercase = false): number {
  const f = FAMILY_FRAME[family]
  const short = Math.min(f.width, f.height)
  const fontPx = (fontSize / 100) * short
  const boxPx = (box.w / 100) * f.width
  const charPx = fontPx * (uppercase ? 0.62 : 0.53)
  const perLine = Math.max(1, Math.floor(boxPx / charPx))
  let lines = 0
  for (const para of text.split('\n')) {
    // Greedy word wrap.
    let current = 0
    let n = 1
    for (const w of para.split(/\s+/).filter(Boolean)) {
      const len = w.length
      if (current === 0) current = len
      else if (current + 1 + len <= perLine) current += 1 + len
      else {
        n += 1
        current = len
      }
      while (current > perLine) {
        n += 1
        current -= perLine
      }
    }
    lines += n
  }
  // One display line: the ink (cap height + overshoot) is what must fit, not the CSS line box.
  const lh = lines === 1 && fontSize >= 12 ? Math.min(lineHeight, 0.8) : lineHeight
  return ((lines * lh * fontPx) / f.height) * 100
}

/**
 * Mechanical type fitting the model shouldn't spend a repair round on: pull
 * text boxes inside the frame and shrink fontSize (≥ 60 % of the designed
 * size, then grow the box) until the wrapped estimate fits. Square edits the
 * base; tall / landscape write variant overrides. Returns notes of what moved.
 */
export function autoFitText(design: CampaignDesign, families: DesignFamily[], only: Record<string, 'static' | 'video'> = {}): { design: CampaignDesign; notes: string[] } {
  const notes: string[] = []
  let d = design
  const ordered = [...new Set<DesignFamily>(['square', ...families])]
  for (const family of ordered) {
    const r = resolveVariant(d, family)
    const layers = d.layers.map((l) => ({ ...l, style: { ...l.style } }))
    const variants = JSON.parse(JSON.stringify(d.variants)) as CampaignDesign['variants']
    r.layers.forEach((rl, i) => {
      if (!rl.visible || rl.kind !== 'text' || rl.role === 'caption') return
      const m = 1.5
      let b = { ...rl.box }
      // Display type whose box bleeds off the frame: trim the box to the ink
      // (around its vertical anchor) before pulling it in, so a deliberately
      // cropped giant numeral doesn't shove the whole stack down.
      const fsIn = rl.style.fontSize ?? 4
      if (fsIn >= 12 && (b.y < m || b.y + b.h > 100 - m)) {
        const ink = estimateTextHeight(rl.text ?? '', b, fsIn, rl.style.lineHeight ?? 1.2, family, rl.style.textTransform === 'uppercase') * 1.08
        if (ink < b.h * 0.85) {
          const va = rl.style.verticalAlign ?? 'middle'
          const y = va === 'top' ? b.y : va === 'bottom' ? b.y + b.h - ink : b.y + (b.h - ink) / 2
          b = { ...b, y, h: ink }
        }
      }
      b.w = Math.min(b.w, 100 - 2 * m)
      b.h = Math.min(b.h, 100 - 2 * m)
      b.x = Math.min(Math.max(b.x, m), 100 - m - b.w)
      b.y = Math.min(Math.max(b.y, m), 100 - m - b.h)
      const fs0 = rl.style.fontSize ?? 4
      let fs = fs0
      const need = (size: number) => estimateTextHeight(rl.text ?? '', b, size, rl.style.lineHeight ?? 1.2, family, rl.style.textTransform === 'uppercase')
      const floor = Math.min(fs0, Math.max(fs0 * 0.5, minFontFor(family, rl.role)))
      while (need(fs) > b.h * 1.08 && fs * 0.95 >= floor) fs = Math.round(fs * 0.95 * 100) / 100
      if (need(fs) > b.h * 1.08) {
        const h = Math.min(100 - 2 * m, need(fs) * 1.1)
        const grow = h - b.h
        b = { ...b, h, y: Math.max(m, Math.min(b.y - grow / 2, 100 - m - h)) }
      }
      const moved = ['x', 'y', 'w', 'h'].some((k) => Math.abs(b[k as keyof DesignBox] - rl.box[k as keyof DesignBox]) > 0.05)
      if (!moved && fs === fs0) return
      notes.push(`${family}: fitted ${rl.id}${fs !== fs0 ? ` font ${round(fs0)}→${round(fs)}` : ''}${moved ? ` box → ${fmtBox(b)}` : ''}`)
      if (family === 'square') {
        layers[i]!.box = b
        if (fs !== fs0) layers[i]!.style.fontSize = fs
      } else {
        const v = variants[family] ?? { width: FAMILY_FRAME[family].width, height: FAMILY_FRAME[family].height, layers: {} }
        v.layers[rl.id] = { ...(v.layers[rl.id] ?? {}), box: b, ...(fs !== fs0 ? { fontSize: fs } : {}) }
        variants[family] = v
      }
    })
    // De-collide stacked copy: a text/logo box that starts inside the one above
    // it (and shares columns) moves down below it when there is room.
    {
      const cur = resolveVariant(campaignDesignSchema.parse({ ...d, layers, variants }), family)
      const stack = cur.layers
        // Video-only lines share space by TIME (the timeline rules separate them), not by position.
        .filter((l) => l.visible && (l.kind === 'text' || l.role === 'logo') && l.role !== 'caption' && only[l.id] !== 'video')
        .map((l) => ({ id: l.id, box: { ...l.box } }))
        .sort((a, b) => a.box.y - b.box.y)
      for (let j = 1; j < stack.length; j++) {
        for (let i = 0; i < j; i++) {
          const a = stack[i]!.box
          const b = stack[j]!.box
          const cols = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 0
          const inside = b.y < a.y + a.h - 0.5 && b.y >= a.y
          if (!cols || !inside || Math.max(overlapRatio(a, b), overlapRatio(b, a)) <= 0.12) continue
          const y = a.y + a.h + 0.8
          if (y + b.h > 98.5) {
            // No room below: lift the upper box instead when the space above it is free.
            const up = a.y + a.h + 0.8 - b.y
            const lifted = { ...a, y: a.y - up }
            const free = lifted.y >= 1.5 && stack.every((o, k) => k === i || k === j || overlapRatio(lifted, o.box) <= 0.12)
            if (!free) continue
            a.y = lifted.y
            notes.push(`${family}: lifted ${stack[i]!.id} above ${stack[j]!.id}`)
            const ia = layers.findIndex((l) => l.id === stack[i]!.id)
            if (family === 'square') layers[ia]!.box = { ...layers[ia]!.box, y: a.y }
            else {
              const v = variants[family] ?? { width: FAMILY_FRAME[family].width, height: FAMILY_FRAME[family].height, layers: {} }
              v.layers[stack[i]!.id] = { ...(v.layers[stack[i]!.id] ?? {}), box: { ...(v.layers[stack[i]!.id]?.box ?? {}), ...a } }
              variants[family] = v
            }
            continue
          }
          b.y = y
          notes.push(`${family}: moved ${stack[j]!.id} below ${stack[i]!.id}`)
          const idx = layers.findIndex((l) => l.id === stack[j]!.id)
          if (family === 'square') layers[idx]!.box = { ...layers[idx]!.box, y }
          else {
            const v = variants[family] ?? { width: FAMILY_FRAME[family].width, height: FAMILY_FRAME[family].height, layers: {} }
            v.layers[stack[j]!.id] = { ...(v.layers[stack[j]!.id] ?? {}), box: { ...(v.layers[stack[j]!.id]?.box ?? {}), ...b } }
            variants[family] = v
          }
        }
      }
    }
    // Tiny square shapes (pixel nodes) stay square in every aspect.
    if (family !== 'square') {
      const f = FAMILY_FRAME[family]
      r.layers.forEach((rl) => {
        const base = design.layers.find((l) => l.id === rl.id)
        if (!base || rl.kind !== 'shape' || base.box.w > 3 || Math.abs(base.box.w - base.box.h) > 0.3) return
        const side = Math.min(rl.box.w * f.width, rl.box.h * f.height) / 100
        const v = variants[family] ?? { width: f.width, height: f.height, layers: {} }
        v.layers[rl.id] = { ...(v.layers[rl.id] ?? {}), box: { ...rl.box, w: (side / f.width) * 100, h: (side / f.height) * 100 } }
        variants[family] = v
      })
    }
    d = campaignDesignSchema.parse({ ...d, layers, variants })
  }
  return { design: d, notes }
}

export function similarMechanism(a: string, b: string): boolean {
  const ta = new Set(words(a).split(' ').filter((w) => w.length > 2))
  const tb = new Set(words(b).split(' ').filter((w) => w.length > 2))
  if (!ta.size || !tb.size) return false
  const inter = [...ta].filter((w) => tb.has(w)).length
  return words(a) === words(b) || inter / Math.min(ta.size, tb.size) >= 0.75
}

const PAINTED_PANELS = /\b(?:divided into|split into|triptych|diptych|split[- ]screen|grid of|collage|stacked (?:scenes|panels|pictures|images)|(?:edges?|gaps?|seams?|lines?) between (?:the )?(?:scenes|panels|bands|pictures|images)|(?:two|three|four|five|six|2|3|4|5|6) (?:[a-z-]+ ){0,3}(?:panels|frames|tiles|bands|strips|scenes|pictures|images|vignettes))\b/i

export function validateDesignAgainst(x: ExpandedDesign, out: LlmDesign, req: DesignRequest): string[] {
  const errors: string[] = []
  const { design, only } = x
  const fontFamilies = new Set(req.fonts.map((f) => f.family))
  const assetKeys = new Set(req.assets.map((a) => a.key))
  for (const l of out.layers) {
    const fam = l.style?.fontFamily
    if (fam && !fontFamilies.has(fam) && !['sans-serif', 'serif', 'monospace', 'system-ui'].includes(fam)) {
      errors.push(`layer ${l.id}: font "${fam}" is not available; use one of ${[...fontFamilies].map((f) => `"${f}"`).join(', ') || '"sans-serif"'}`)
    }
    if ((l.kind === 'image' || l.kind === 'video') && l.asset !== 'plate' && !/^montage-\d+$/.test(l.asset ?? '') && !assetKeys.has(l.asset ?? '')) {
      errors.push(`layer ${l.id}: asset "${l.asset ?? ''}" does not exist; use "plate", an offered montage-N, or one of ${[...assetKeys].join(', ') || '(no supplied assets)'}`)
    }
    const m = /^montage-(\d+)$/.exec(l.asset ?? '')
    if (m && (Number(m[1]) < 1 || Number(m[1]) > req.montage.length)) errors.push(`layer ${l.id}: montage-${m[1]} was not offered`)
    if (l.kind === 'text' && !l.text?.trim()) errors.push(`layer ${l.id}: text layer without text`)
  }
  // Copy only makes claims the brief approved (the concept's approved headline/CTA words excepted).
  const keep = `${req.concept.headline} ${req.concept.cta || req.brief.cta}`.toLowerCase()
  for (const l of out.layers) {
    if (l.kind !== 'text' || !l.text) continue
    const bad = unsupportedClaims(l.text, req.brief).filter((p) => !keep.includes(p.toLowerCase()))
    if (bad.length) errors.push(`layer ${l.id}: "${bad.join('", "')}" is not in the brief's approved claims — rephrase concretely without it`)
  }
  for (const v of ['tall', 'landscape'] as const) {
    for (const id of Object.keys(out.variants[v] ?? {})) {
      if (!out.layers.some((l) => l.id === id)) errors.push(`variants.${v}.${id}: no layer has that id`)
    }
  }
  // Approved copy.
  const staticText = (role: string) => out.layers.filter((l) => l.role === role && l.kind === 'text' && l.only !== 'video').map((l) => l.text ?? '').join(' ')
  const headline = req.concept.headline
  if (headline.trim() && words(staticText('headline')) !== words(headline)) {
    errors.push(`the static's headline-role text must be exactly the approved headline words "${headline}" (line breaks may change); got "${staticText('headline')}"`)
  }
  const cta = req.concept.cta || req.brief.cta
  if (cta.trim() && words(staticText('cta')) !== words(cta)) errors.push(`the CTA layer must read exactly "${cta}"`)
  if (req.assets.some((a) => a.role === 'logo') && !out.layers.some((l) => l.role === 'logo' && req.assets.find((a) => a.key === l.asset)?.role === 'logo')) {
    errors.push('use the supplied logo (role "logo", asset = a logo key) as the brand signature')
  }
  for (const a of req.assets.filter((s) => s.role === 'character' && s.note)) {
    if (!out.layers.some((l) => l.asset === a.key)) errors.push(`the client asked for ${a.name} (${a.note}); place asset "${a.key}"`)
  }
  if (x.usesPlate && req.plateSource === 'generate') {
    for (const family of req.families) {
      if (!out.plates.some((p) => p.family === family)) errors.push(`plates: missing the "${family}" plate brief`)
    }
    // A painted panel grid puts hard picture edges under the live type (the
    // copy pass can't see edges inside an image): panels are layout, not plate.
    for (const p of out.plates) {
      if (PAINTED_PANELS.test(p.prompt)) errors.push(`plates.${p.family}: describe ONE continuous picture — no panels, grid, triptych/diptych or divided frame painted into the plate (build panels from separate image/video layers instead)`)
    }
  }
  // Geometry per family.
  const families = [...new Set<DesignFamily>(['square', ...req.families, ...(req.motionFamily ? [req.motionFamily] : [])])]
  for (const family of families) {
    const r = resolveVariant(design, family)
    const plate = out.plates.find((p) => p.family === family)
    for (const role of ['headline', 'cta', 'logo'] as const) {
      if (out.layers.some((l) => l.role === role && l.only !== 'video') && !r.layers.some((l) => l.role === role && l.visible && only[l.id] !== 'video')) {
        errors.push(`${family}: the ${role} is hidden — every placement keeps the headline, CTA and logo`)
      }
    }
    // Static text layers must not collide with each other (video-only layers come and go).
    const statics = r.layers.filter((l) => l.visible && (l.kind === 'text' || l.role === 'logo') && l.role !== 'caption' && only[l.id] !== 'video')
    for (let i = 0; i < statics.length; i++) {
      for (let j = i + 1; j < statics.length; j++) {
        const a = statics[i]!
        const b = statics[j]!
        if (Math.max(overlapRatio(a.box, b.box), overlapRatio(b.box, a.box)) > 0.12) {
          errors.push(`${family}: ${a.id} (${fmtBox(a.box)}) and ${b.id} (${fmtBox(b.box)}) overlap — restack them${family === 'square' ? '' : ` in variants.${family}`}`)
        }
      }
    }
    // Thin rules (dividers, underlines, strike-throughs) must not cut through other copy by accident.
    const rules = r.layers.filter((l) => l.visible && l.kind === 'shape' && only[l.id] !== 'video' && ((l.box.w / 100) * FAMILY_FRAME[family].width < 12 || (l.box.h / 100) * FAMILY_FRAME[family].height < 12) && l.box.w * l.box.h > 2)
    for (const rule of rules) {
      for (const t of statics) {
        if (t.kind !== 'text' || overlapRatio(rule.box, t.box) <= 0) continue
        const strike = (rule.box.h / 100) * FAMILY_FRAME[family].height < 12 && rule.box.y > t.box.y && rule.box.y < t.box.y + t.box.h
        if (strike && overlapRatio(rule.box, t.box) > 0.5) continue // a deliberate strike-through / underline inside the line box
        errors.push(`${family}: rule ${rule.id} (${fmtBox(rule.box)}) cuts through ${t.id} (${fmtBox(t.box)}) — move one of them`)
      }
    }
    for (const l of r.layers) {
      if (!l.visible || l.kind !== 'text') continue
      if (l.role === 'caption') continue
      const b = l.box
      if (b.x < -0.5 || b.y < -0.5 || b.x + b.w > 100.5 || b.y + b.h > 100.5) {
        errors.push(`${family}: text layer ${l.id} box (${fmtBox(b)}) leaves the frame`)
      }
      const fs = l.style.fontSize ?? 4
      const need = estimateTextHeight(l.text ?? '', b, fs, l.style.lineHeight ?? 1.2, family, l.style.textTransform === 'uppercase')
      if (need > b.h * 1.2 + 1) {
        errors.push(`${family}: text "${(l.text ?? '').slice(0, 40)}" (${l.id}) needs ≈${round(need)} % height at fontSize ${fs} but its box is ${round(b.h)} % — enlarge the box (w or h), reduce fontSize, or re-break lines`)
      }
      const safe = SAFE_ZONE.tall
      if (family === 'tall' && ['headline', 'subhead', 'cta'].includes(l.role) && (b.y < safe.top - 1 || b.y + b.h > safe.bottom + 1)) {
        errors.push(`tall: ${l.id} sits in platform UI (keep y ${safe.top}–${safe.bottom} %)`)
      }
      if (plate && only[l.id] !== 'video' && ['headline', 'subhead', 'cta'].includes(l.role) && overlapRatio(b, plate.subjectZone) > 0.3) {
        errors.push(`${family}: ${l.id} (${l.role}) covers the plate's subjectZone (${fmtBox(plate.subjectZone)}) — move the copy or the subject`)
      }
    }
  }
  // Tall frames: use the height (no accidental dead band). A full-bleed plate
  // (always, when the design has one) fills the frame by itself.
  const tallFull = resolveVariant(design, 'tall').layers.some((l) => l.role === 'plate' && l.visible && l.box.w >= 99 && l.box.h >= 99)
  if (families.includes('tall') && !tallFull) {
    const r = resolveVariant(design, 'tall')
    const boxes = r.layers.filter((l) => l.visible && only[l.id] !== 'video' && (l.kind === 'text' || l.role === 'logo') && l.role !== 'caption').map((l) => l.box)
    const plate = out.plates.find((p) => p.family === 'tall')
    if (plate && x.usesPlate) boxes.push(plate.subjectZone)
    if (boxes.length) {
      const top = Math.min(...boxes.map((b) => b.y))
      const bottom = Math.max(...boxes.map((b) => b.y + b.h))
      if (top > 24 || bottom < 74) errors.push(`tall: the copy, logo and plate subject only span y ${round(top)}–${round(bottom)} % — recompose the tall variant to use the full height (move the subject or the copy block, enlarge type)`)
    }
  }
  // Video: the end card holds CTA + logo.
  if (req.motionFamily) {
    const firstText = Math.min(...out.layers.filter((l) => l.kind === 'text' && l.role !== 'caption' && l.only !== 'static').map((l) => (l.motion ? (l.motion.enter?.at ?? l.motion.start) : 0)))
    if (firstText > 0.8) errors.push(`video: the first words appear at ${round(firstText)} s — give the viewer a readable hook line by 0.6 s`)
    const endAt = out.duration - 0.3
    for (const role of ['cta', 'logo']) {
      const ls = out.layers.filter((l) => l.role === role && l.only !== 'static')
      if (!ls.length) continue
      const held = ls.some((l) => !l.motion || ((l.motion.enter?.at ?? l.motion.start) <= out.duration - 2 && l.motion.end >= endAt && (!l.motion.exit || l.motion.exit.at >= endAt)))
      if (!held) errors.push(`video: the ${role} must be on screen and still for the final 2 s (enter by ${round(out.duration - 2)} s, no exit before the end)`)
    }
  }
  // Video: no two lines on top of each other at once; transient lines readable.
  if (req.motionFamily) {
    const r = resolveVariant(design, req.motionFamily)
    const D = design.duration
    const win = (l: (typeof r.layers)[number]) => {
      const m = l.motion
      if (!m) return { a: 0, g: D }
      return { a: Math.max(m.start, m.enter?.at ?? m.start), g: m.exit ? Math.min(m.end, m.exit.at + m.exit.dur) : m.end }
    }
    const texts = r.layers.filter((l) => l.visible && l.kind === 'text' && l.role !== 'caption' && only[l.id] !== 'static')
    for (let i = 0; i < texts.length; i++) {
      for (let j = i + 1; j < texts.length; j++) {
        const a = texts[i]!
        const b = texts[j]!
        if (Math.max(overlapRatio(a.box, b.box), overlapRatio(b.box, a.box)) <= 0.12) continue
        const wa = win(a)
        const wb = win(b)
        const both = Math.min(wa.g, wb.g) - Math.max(wa.a, wb.a)
        if (both > 0.35) errors.push(`video: ${a.id} and ${b.id} are on screen in the same place at once (${round(Math.max(wa.a, wb.a))}–${round(Math.min(wa.g, wb.g))} s) — give one an exit before the other enters, or move it`)
      }
    }
    for (const l of texts.filter((t) => only[t.id] === 'video')) {
      const w = win(l)
      const n = (l.text ?? '').split(/\s+/).filter(Boolean).length
      const need = Math.max(0.8, 0.4 + n * 0.28)
      if (w.g - w.a < need) errors.push(`video: reading time — ${l.id} ("${(l.text ?? '').slice(0, 30)}") is readable for ${round(w.g - w.a)} s, needs ≈${round(need)} s`)
    }
  }
  for (const p of req.previous) {
    if (similarMechanism(out.mechanism, p.mechanism)) errors.push(`mechanism "${out.mechanism}" repeats an earlier design ("${p.mechanism}") — choose a genuinely different visual argument and layout`)
  }
  return errors
}

// ---------------------------------------------------------------------------
// Generation

export interface DesignCallImage {
  path: string
  label: string
}

/** One model round-trip; returns raw text. */
export type DesignCall = (system: string, user: string) => Promise<{ output: string; model: string }>

/** Optional observer for raw model outputs (debugging / evidence). */
export interface DesignObserver {
  onOutput?: (attempt: number, output: string, errors: string[]) => void
}

export interface GeneratedDesign extends ExpandedDesign {
  llm: LlmDesign
  model: string
  attempts: number
  ms: number
  promptVersion: string
  warnings: string[]
}

/**
 * Advisory findings are reported but don't cost a repair round-trip (≈70 s):
 * copy touching the declared subject zone (the plate is generated after the
 * layout with the subject region = subjectZone minus the copy zones, so it
 * can't land under the type), safe-zone and reading-time notes, which are
 * already mechanically minimised.
 */
export function isRepairWorthy(error: string): boolean {
  return !/subjectZone|platform UI|reading time|only span y/.test(error)
}

/** Benign model habits the schema would reject: a zero-size override box means "hide it here". */
function sanitizeRaw(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value
  // Over-long prose fields are truncated, not fatal.
  const limits: Record<string, number> = { mechanism: 120, spine: 600, firstRead: 300, secondRead: 300, layoutIdea: 400, differsFromPrevious: 400, footagePrompt: 1500 }
  const rec = value as Record<string, unknown>
  for (const [k, n] of Object.entries(limits)) if (typeof rec[k] === 'string' && (rec[k] as string).length > n) rec[k] = (rec[k] as string).slice(0, n)
  // Motion / style habits that are unambiguous to repair (each used to cost a
  // whole repair round-trip): missing or zero durations, near-miss preset names,
  // layer opacity written inside style, unknown keys.
  const STYLE_KEYS = new Set(Object.keys(designStyleSchema.shape))
  const LAYER_KEYS = new Set(Object.keys(llmLayerSchema.shape))
  const presetFix = (p: unknown, allowed: readonly string[], fallback: string): string => {
    if (typeof p === 'string' && allowed.includes(p)) return p
    const s = String(p ?? '').toLowerCase()
    const near: Record<string, string> = { 'slide-down': allowed.includes('slide-down') ? 'slide-down' : 'rise', 'fade-in': 'fade', 'fade-out': 'fade', 'scale-up': 'scale-in', 'zoom-in': 'scale-in', 'zoom-out': 'scale-out', 'pop-in': 'pop', typewriter: 'type-on', blur: allowed.includes('blur-in') ? 'blur-in' : 'blur-out', 'slide-in': 'slide-up', cut: 'none' }
    const hit = near[s]
    return hit && allowed.includes(hit) ? hit : fallback
  }
  const fixMotionPart = (m: Record<string, unknown> | undefined, allowed: readonly string[], fallback: string, dur: number, ease: string, defaultAt: number) => {
    if (!m || typeof m !== 'object') return
    m['preset'] = presetFix(m['preset'], allowed, fallback)
    if (typeof m['at'] !== 'number' || !Number.isFinite(m['at'])) m['at'] = defaultAt
    m['at'] = Math.max(0, m['at'] as number)
    if (typeof m['dur'] !== 'number' || !((m['dur'] as number) > 0)) m['dur'] = m['preset'] === 'none' ? 0.01 : dur
    if (typeof m['ease'] !== 'string' || !(DESIGN_EASES as readonly string[]).includes(m['ease'] as string)) m['ease'] = ease
    for (const k of Object.keys(m)) if (!['preset', 'at', 'dur', 'ease'].includes(k)) delete m[k]
  }
  if (Array.isArray(rec['layers'])) {
    for (const raw of rec['layers'] as Array<Record<string, unknown>>) {
      if (!raw || typeof raw !== 'object') continue
      const style = raw['style'] as Record<string, unknown> | undefined
      if (style && typeof style === 'object') {
        if (typeof style['opacity'] === 'number' && raw['opacity'] === undefined) raw['opacity'] = Math.min(1, Math.max(0, style['opacity'] as number))
        for (const k of Object.keys(style)) if (!STYLE_KEYS.has(k)) delete style[k]
        if (typeof style['fontSize'] === 'number') style['fontSize'] = Math.min(60, Math.max(0.5, style['fontSize'] as number))
      }
      for (const k of Object.keys(raw)) if (!LAYER_KEYS.has(k)) delete raw[k]
      const motion = raw['motion'] as Record<string, unknown> | undefined
      if (motion && typeof motion === 'object') {
        const start = typeof motion['start'] === 'number' ? (motion['start'] as number) : 0
        if (typeof motion['start'] !== 'number') motion['start'] = 0
        if (typeof motion['end'] !== 'number') motion['end'] = typeof rec['duration'] === 'number' ? rec['duration'] : 60
        fixMotionPart(motion['enter'] as Record<string, unknown> | undefined, ENTER_PRESETS, 'fade', 0.5, 'out', start)
        fixMotionPart(motion['exit'] as Record<string, unknown> | undefined, EXIT_PRESETS, 'fade', 0.3, 'in', Math.max(start, (motion['end'] as number) - 0.3))
        if (Array.isArray(motion['keyframes'])) {
          motion['keyframes'] = (motion['keyframes'] as Array<Record<string, unknown>>)
            .filter((f) => f && typeof f['t'] === 'number')
            .sort((a, b) => (a['t'] as number) - (b['t'] as number))
            .slice(0, 16)
        }
        if (motion['loop'] !== undefined && !['none', 'pulse', 'float'].includes(String(motion['loop']))) delete motion['loop']
      }
    }
  }
  const v = value as { variants?: Record<string, Record<string, { box?: Record<string, number>; visible?: boolean }> | null> }
  for (const family of Object.values(v.variants ?? {})) {
    for (const o of Object.values(family ?? {})) {
      if (o && typeof o === 'object') {
        // `style.fontSize` in an override is the model meaning `fontSize`.
        const ov = o as Record<string, unknown>
        const st = ov['style'] as Record<string, unknown> | undefined
        if (st && typeof st['fontSize'] === 'number' && ov['fontSize'] === undefined) ov['fontSize'] = st['fontSize']
        for (const k of Object.keys(ov)) if (!['box', 'fontSize', 'visible', 'rotation'].includes(k)) delete ov[k]
        if (typeof ov['fontSize'] === 'number') ov['fontSize'] = Math.min(60, Math.max(0.5, ov['fontSize'] as number))
      }
      if (!o?.box) continue
      if ((typeof o.box['w'] === 'number' && o.box['w'] <= 0) || (typeof o.box['h'] === 'number' && o.box['h'] <= 0)) {
        delete o.box['w']
        delete o.box['h']
        o.visible = false
      }
    }
  }
  return value
}

export function parseLlmDesign(raw: string): { success: true; data: LlmDesign } | { success: false; error: string } {
  let s = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  const a = s.indexOf('{')
  const b = s.lastIndexOf('}')
  if (a >= 0 && b > a) s = s.slice(a, b + 1)
  let value: unknown
  try {
    value = JSON.parse(s)
  } catch (error) {
    return { success: false, error: `JSON parse error: ${(error as Error).message}` }
  }
  const parsed = llmDesignSchema.safeParse(sanitizeRaw(value))
  return parsed.success
    ? { success: true, data: parsed.data }
    : { success: false, error: parsed.error.issues.slice(0, 20).map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ') }
}

/**
 * Design call with one repair retry (validation errors fed back). A second
 * failure with only geometry warnings is accepted (they are reported); a
 * schema failure throws — no silent template fallback.
 */
export async function generateDesign(call: DesignCall, req: DesignRequest, observer: DesignObserver = {}): Promise<GeneratedDesign> {
  const dust = req.dust ?? req.isFal
  const system = designSystemPrompt({ dust })
  const user = designUserPrompt(req)
  const t0 = Date.now()
  let prompt = user
  let last: { out: LlmDesign; x: ExpandedDesign; errors: string[]; model: string } | null = null
  let lastError = ''
  let attempts = 0
  for (let attempt = 1; attempt <= 2; attempt++) {
    attempts = attempt
    const { output, model } = await call(system, prompt)
    const parsed = parseLlmDesign(output)
    let errors: string[]
    if (!parsed.success) {
      lastError = parsed.error
      errors = [parsed.error]
    } else {
      try {
        const data = normalizeCopyRoles(inferAssetKeys(parsed.data, req), req)
        const expanded = expandLlmDesign(data, req)
        // Deterministic: no glitch dust where the brand does not allow it (the model is sometimes primed anyway).
        const x = dust ? expanded : { ...expanded, design: stripDust(expanded.design) }
        errors = validateDesignAgainst(x, data, req)
        last = { out: data, x, errors, model }
        if (!errors.some(isRepairWorthy)) break
      } catch (error) {
        lastError = error instanceof z.ZodError ? error.issues.slice(0, 20).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : String(error)
        errors = [lastError]
      }
    }
    observer.onOutput?.(attempt, output, errors)
    if (attempt === 1) {
      prompt = `${user}\n\n# Your previous design failed these checks — fix every one and return the complete corrected JSON:\n${errors.filter(isRepairWorthy).map((e) => `- ${e}`).join('\n')}\n\nPrevious output:\n${output.slice(0, 30000)}`
    }
  }
  if (!last) throw new Error(`The design model's answer did not match the design format: ${lastError}`)
  const blocking = last.errors.filter((e) => /does not exist|not available|approved headline|CTA layer must|use the supplied logo|was not offered|without text/.test(e))
  if (blocking.length) throw new Error(`The design failed validation twice: ${blocking.join('; ')}`)
  return {
    ...last.x,
    llm: last.out,
    model: last.model,
    attempts,
    ms: Date.now() - t0,
    promptVersion: DESIGN_PROMPT_VERSION,
    warnings: last.errors
  }
}

/** Short summary of a design for reroll prompts. */
export function summarizeDesign(out: Pick<LlmDesign, 'layoutIdea' | 'firstRead' | 'layers'>): string {
  const text = out.layers.filter((l) => l.kind === 'text').map((l) => `${l.role} at ${fmtBox(l.box)}`).join('; ')
  return `${out.layoutIdea} First read: ${out.firstRead}. Type: ${text}`.slice(0, 600)
}

/** "The main subject sits in the upper half, centred, filling about half the width." */
export function subjectPlacementWords(b: DesignBox): string {
  const cx = b.x + b.w / 2
  const cy = b.y + b.h / 2
  const horiz = b.w >= 70 ? 'spanning the width' : cx < 38 ? 'in the left part' : cx > 62 ? 'in the right part' : 'centred horizontally'
  const vert = b.h >= 70 ? 'running top to bottom' : cy < 38 ? 'in the upper part' : cy > 62 ? 'in the lower part' : 'around the middle'
  const size = Math.round(Math.max(b.w, b.h) / 10) * 10
  return `Place the main subject and its key action ${vert} of the picture, ${horiz}, large and clearly readable there (about ${size} % of the frame at its widest), with nothing important elsewhere.`
}

/** Plate prompt: the designer's brief + the exact calm regions for type. */
export function platePromptFor(brief: { prompt: string; copyZones: DesignBox[]; family: DesignFamily; aspect?: string }): string {
  const aspect = brief.aspect ?? FAMILY_FRAME[brief.family].aspect
  const [aw, ah] = aspect.split(':').map(Number) as [number, number]
  const shape = aw > ah ? 'horizontal (landscape)' : aw < ah ? 'vertical (portrait)' : 'square'
  const canvas = `Format: one ${shape} ${aspect} image that fills the entire canvas edge to edge, upright with a level horizon and gravity pointing down. Compose for this ${aspect} shape directly — no borders, letterbox bars, black bands, frames, split panels, insets or sideways/rotated composition.`
  const zones = brief.copyZones.length
    ? `Composition contract (percent of this ${aspect} image's width/height from the top-left): keep these regions calm, low-detail and free of any objects or edges, because live type and the logo will sit there: ${brief.copyZones.map((z) => `[${fmtBox(z)}]`).join(', ')}.`
    : ''
  // Words that make the image model paint letterbox bars or a sideways frame.
  const body = brief.prompt
    .replace(/\b(?:ultra[- ]?)?wide[- ]?screen\b|\bletter[- ]?box(?:ed)?\b|\banamorphic\b|\b2\.39:1\b|\b(?:horizontal|vertical)\s+(?:band|strip|slice|column)\b|\b(?:in|as)\s+an?\s+(?:tall\s+|narrow\s+|wide\s+)*(?:band|strip|slice|column)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;:])/g, '$1')
    .trim()
  return `${body}\n\n${canvas}${zones ? `\n${zones}` : ''}`.trim()
}
