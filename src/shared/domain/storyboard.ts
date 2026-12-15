import { z } from 'zod'
import { referenceEntityTypeSchema } from './entities'
import { mentionDocumentSchema, type MentionDocument } from './mention-document'

const idSchema = z.string().uuid()
const timestampSchema = z.iso.datetime()
const orderKeySchema = z
  .string()
  .min(1)
  .regex(/^[0-9A-Za-z]+$/)

// ---------------------------------------------------------------------------
// Draft tree (persisted in storyboard_* tables, project DB migration 0008)
// ---------------------------------------------------------------------------

export const storyboardDraftStatusSchema = z.enum([
  'generating',
  'ready',
  'failed',
  'applied',
  'archived'
])

export const storyboardImageRoleSchema = z.enum(['first-frame', 'reference'])

export const storyboardImageStatusSchema = z.enum([
  'none',
  'queued',
  'generating',
  'ready',
  'failed'
])

/**
 * Character/location/prop names tagged on a clip, resolved against the
 * entity library at breakdown time. `entityId` stays null when no entity
 * matched — unmatched tags remain visible in the UI, never silently dropped.
 */
export const storyboardEntityTagSchema = z.object({
  name: z.string().min(1),
  entityType: referenceEntityTypeSchema,
  entityId: idSchema.nullable()
})

export const storyboardClipSchema = z.object({
  id: idSchema,
  sceneId: idSchema,
  orderKey: orderKeySchema,
  title: z.string(),
  /** Derived plain text (cards, LLM serialization); the documents are canonical. */
  videoPrompt: z.string(),
  imagePrompt: z.string(),
  videoPromptDocument: mentionDocumentSchema,
  imagePromptDocument: mentionDocumentSchema,
  imageRole: storyboardImageRoleSchema,
  /** Spoken lines, one per line as "NAME: line". Script metadata — not sent to
   *  video models in v1 (future hook: speech-capable families like Veo). */
  dialogue: z.string().nullable(),
  /** Inner voice, written in first person with an optional `NAME:` first-line label.
   *  Becomes VO audio; never on-camera speech and never sent to video models. */
  monologue: z.string().nullable(),
  durationSeconds: z.number().positive().nullable(),
  entityTags: z.array(storyboardEntityTagSchema),
  edited: z.boolean(),
  imageStatus: storyboardImageStatusSchema,
  imageJobId: z.string().nullable(),
  imageAssetRevisionId: idSchema.nullable(),
  /** Last storyboard image the user confirmed (reviewed). Differs from
   *  imageAssetRevisionId while a regenerated image awaits review. */
  confirmedImageRevisionId: idSchema.nullable(),
  imageError: z.string().nullable(),
  appliedSlotId: idSchema.nullable(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema
})

export const storyboardSceneSchema = z.object({
  id: idSchema,
  actId: idSchema,
  title: z.string(),
  description: z.string(),
  orderKey: orderKeySchema,
  appliedSceneId: idSchema.nullable(),
  clips: z.array(storyboardClipSchema)
})

export const storyboardActSchema = z.object({
  id: idSchema,
  draftId: idSchema,
  title: z.string(),
  summary: z.string(),
  orderKey: orderKeySchema,
  appliedActId: idSchema.nullable(),
  scenes: z.array(storyboardSceneSchema)
})

export const storyboardDraftSchema = z.object({
  id: idSchema,
  projectId: idSchema,
  status: storyboardDraftStatusSchema,
  sourceStory: z.string(),
  modelId: z.string(),
  error: z.string().nullable(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  appliedAt: timestampSchema.nullable(),
  usage: z
    .object({ inputTokens: z.number().nullable(), outputTokens: z.number().nullable() })
    .nullable(),
  /** Planning session this draft was generated from, if any. */
  planningSessionId: idSchema.nullable(),
  /** Set when this draft was produced by revising a previous one. */
  revisionFeedback: z.string().nullable(),
  /** Total runtime the user asked for; null when no target was set. */
  targetFilmDurationSeconds: z.number().positive().nullable().default(null),
  /** The draft this one revised (null for fresh breakdowns). A ready draft
   *  with this set is a revision proposal: accepting reconciles it onto the
   *  live board, declining restores the predecessor. */
  revisedFromDraftId: z.string().nullable(),
  /** Video family this breakdown was written for — the Review sheet's default
   *  for the act-level stamp (null = project default). */
  videoFamilyId: z.string().nullable(),
  acts: z.array(storyboardActSchema)
})

// ---------------------------------------------------------------------------
// Draft edit commands (mirrors the projectCommand discriminated-union style)
// ---------------------------------------------------------------------------

const clipPatchSchema = z
  .object({
    title: z.string().optional(),
    videoPrompt: z.string().optional(),
    imagePrompt: z.string().optional(),
    /** Setting a document also re-derives the matching plain-text field. */
    videoPromptDocument: mentionDocumentSchema.optional(),
    imagePromptDocument: mentionDocumentSchema.optional(),
    imageRole: storyboardImageRoleSchema.optional(),
    /** Screenplay-formatted spoken lines ("NAME: line"); null clears. */
    dialogue: z.string().max(4000).nullable().optional(),
    monologue: z.string().max(4000).nullable().optional(),
    durationSeconds: z.number().positive().nullable().optional(),
    entityTags: z.array(storyboardEntityTagSchema).optional(),
    /** Manually chosen storyboard image (library pick/upload); null clears it. */
    imageAssetRevisionId: idSchema.nullable().optional()
  })
  .strict()

export const storyboardCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('clip.update'), clipId: idSchema, patch: clipPatchSchema }),
  z.object({
    type: z.literal('clip.add'),
    clipId: idSchema,
    sceneId: idSchema,
    orderKey: orderKeySchema.optional()
  }),
  z.object({ type: z.literal('clip.remove'), clipId: idSchema }),
  z.object({
    type: z.literal('clip.move'),
    clipId: idSchema,
    sceneId: idSchema,
    orderKey: orderKeySchema
  }),
  z.object({
    type: z.literal('scene.update'),
    sceneId: idSchema,
    patch: z.object({ title: z.string().optional(), description: z.string().optional() }).strict()
  }),
  z.object({
    type: z.literal('act.update'),
    actId: idSchema,
    patch: z.object({ title: z.string().optional(), summary: z.string().optional() }).strict()
  })
])

// ---------------------------------------------------------------------------
// LLM breakdown output contract (validated against the raw model response)
// ---------------------------------------------------------------------------

export const llmClipSchema = z.object({
  title: z.string().min(1),
  // Empty prompts are legal: the board holds user-added placeholder clips
  // (clip.add mints them empty), and a revision must reproduce them verbatim —
  // min(1) here failed the ENTIRE revision of any board with a placeholder.
  videoPrompt: z.string(),
  imagePrompt: z.string(),
  imageRole: storyboardImageRoleSchema,
  dialogue: z.string().min(1).max(4000).optional(),
  monologue: z.string().min(1).max(4000).optional(),
  characters: z.array(z.string()).default([]),
  locations: z.array(z.string()).default([]),
  props: z.array(z.string()).default([]),
  durationSeconds: z.number().positive().max(30).optional()
})

export const llmBreakdownSchema = z.object({
  acts: z
    .array(
      z.object({
        title: z.string().min(1),
        summary: z.string().default(''),
        scenes: z
          .array(
            z.object({
              title: z.string().min(1),
              description: z.string().default(''),
              clips: z.array(llmClipSchema).min(1).max(12)
            })
          )
          .min(1)
          .max(12)
      })
    )
    .min(1)
    .max(8)
})

// ---------------------------------------------------------------------------
// Planning session (pre-breakdown Q&A between the user and the model)
// ---------------------------------------------------------------------------

export const planningMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  text: z.string(),
  at: timestampSchema
})

export const planningSessionSchema = z.object({
  id: idSchema,
  projectId: idSchema,
  /** active → consumed (breakdown ran from it) | archived (discarded). */
  status: z.enum(['active', 'consumed', 'archived']),
  story: z.string(),
  modelId: z.string(),
  /** Model families confirmed for this session (toolbar picks at start time);
   *  null falls back to project defaults. Persisted so every stateless
   *  planning turn resolves the same prompting guides. */
  videoFamilyId: idSchema.nullable(),
  imageFamilyId: idSchema.nullable(),
  transcript: z.array(planningMessageSchema),
  createdAt: timestampSchema,
  updatedAt: timestampSchema
})

// ---------------------------------------------------------------------------
// Breakdown progress event + model picker suggestions
// ---------------------------------------------------------------------------

export const storyboardEventSchema = z.object({
  projectId: idSchema,
  draftId: idSchema,
  phase: z.enum([
    'breakdown-started',
    'breakdown-ready',
    'breakdown-failed',
    'clip-image-updated',
    'coverage-started',
    'coverage-ready',
    'coverage-failed',
    'setup-still-updated'
  ]),
  clipId: idSchema.optional(),
  sceneId: idSchema.optional(),
  setupId: idSchema.optional(),
  message: z.string().optional()
})

/** Provider-prefixed OpenRouter ids, verified live 2026-08. Free-text ids are
 *  also accepted; invalid ids fail loudly at the fal endpoint. */
export const SUGGESTED_STORYBOARD_MODELS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'anthropic/claude-opus-5', label: 'Claude Opus 5' },
  { id: 'openai/gpt-5.6-sol', label: 'GPT-5.6 Sol' },
  { id: 'anthropic/claude-sonnet-5', label: 'Claude Sonnet 5' },
  { id: 'google/gemini-2.5-pro', label: 'Gemini 2.5 Pro' }
]

export const DEFAULT_STORYBOARD_MODEL = 'anthropic/claude-opus-5'

/** Hard input cap: stories beyond this fail with INVALID_INPUT ("split it"),
 *  never silent truncation. 250k chars ≈ 65k tokens — safe on every suggested
 *  storyboard writer (all ≥200k context) even with guidance/bible alongside;
 *  raised from 60k for full production scripts (Episode 1 master ≈ 116k). */
export const MAX_STORY_CHARS = 250_000

// ---------------------------------------------------------------------------
// Screenwriting guidance (global setting, injected into breakdown + planning)
// ---------------------------------------------------------------------------

/** Global-settings key. Absent = shipped default below; stored '' = cleared. */
export const SCREENWRITING_GUIDANCE_SETTING = 'storyboard_screenwriting_guidance'
export const MAX_SCREENWRITING_GUIDANCE_CHARS = 60_000

/** Shipped craft default — editable in Settings → Storyboard (resolved at
 *  read time, never persisted, so improved defaults reach existing installs).
 *
 *  Verbatim copy of `skill/breakdown-guidance-deluxe-100.md`, chosen as the
 *  default after the 2026-08-13 guidance bake-off (docs/guidance-bakeoff.md);
 *  the other seven tiers stay archived in `skill/` for future comparisons.
 *  Kept byte-identical to that file — tests/unit/default-screenwriting-guidance
 *  .test.ts fails if they drift. */
export const DEFAULT_SCREENWRITING_GUIDANCE = `# Story Breakdown — Deluxe compact: Short Story → Acts → Scenes → Clips

From five books (Cowgill, Phillips, Johnson, Gurskis, Giglio), for a pipeline where a
clip = one continuous generated shot (4–8 s), a scene = clips in one place/time, an act
= a movement. A **story beat** = one unit of change ≈ one scene; a **shot beat** = one
attack/counter/pause/reaction inside a scene = one clip.

## Foundations

- Two engines: **conflict** (someone wants something and is having trouble getting it)
  and **connection** (stories also turn on moments of connection/disconnection —
  comedy ends in connection, tragedy in disconnection: test every ending's valence).
- Phrase the **dramatic question** as a question; every scene serves it, the climax
  answers it.
- **Want** must be specific to this plot (never "happiness"); the **need** is what the
  character couldn't tell you if asked; pursuing the want exposes the need, and endings
  often satisfy the need while the want is lost.
- The atoms of story are **discoveries and decisions** (discovery → deliberation →
  decision → doing); a dramatic choice must be able to alter a life or the world.
- **Emotion is the story** — vary it scene to scene; it flows across cuts.
- **Show, don't tell**: run "How Do We Know?" on every fact; mute the film and the plot
  should still track. Character is action; deliberation gets a clip.
- **Voltage rule**: the shorter the film, the less trauma it carries before melodrama.
  One main event per short; narrative cram kills — smaller is better.
- Arc scales with runtime: no pole-to-pole transformation under ~10 min — moderate
  change seeded before scene one, or an unchanged protagonist who changes others.
- Antagonist: hero of their own story, worthy opponent within this conflict; unity of
  opposites (mutually exclusive objectives). Confidant = the naturalistic outlet for
  interiority (prefer over VO). Cast: 2–3 min film ≈ two characters.

## Size, then map beats (two passes)

- Sizes (Gurskis): 2–4 min = 1–2 scenes, one crisis; 7–12 min ≈ 5–8 scenes; 20–25 min
  ≈ 12–15; 30+ ≈ 20–30. No B-plot in short-shorts or conventional shorts (≤12 min).
  Compress story time toward hours; add
  a time lock or condition lock. Pipeline: one story beat = one scene of 2–6 clips
  (≥3 shot beats); board under ~100 clips — cut named beats, never thin everything.
- **Pass 1 (step outline)**: number every story beat (~10–30) with its source passage,
  scanning for conflict AND connection beats; tag each +/− (tags must alternate); mark
  inciting incident, midpoint, crisis, climax, resolution, plants/payoffs, locks; test
  the chain reads "A, THEREFORE B, BUT C" — never "and then"; check each major event
  has a preparation beat before and reaction beat after; flag unfilmable passages.
- **Pass 2 (scene outline)**: per scene list every minor beat — that list becomes the
  clips.
- **Verify after drafting**: every story beat → ≥1 clip or consciously cut with a
  reason; bridge scenes (pure transitions) go first.

## Acts

- **Setup**: setting, tone, protagonist hint, and the inciting incident *ending* the
  setup (≈ quarter mark at latest, or pre-story). Three scenes max to open; under 15
  min, conflict by scene two. Plant now what the ending pays off.
- **Middle**: cause and effect; state the plan in one plain line; vary opposition
  (person, physical, inner, mystic/fate/chance/moral); alternate wins and losses;
  midpoint reversal or pseudo-solution; the middle is the promise of the premise and
  ends at the worst moment. Pick the knowledge dial per scene: mystery (audience knows
  less), suspense (same), dramatic irony (more — the short's cheapest tension).
- **Ending**: climax external — protagonist present, personally staked, a visible
  event, never internal. Shorts end on twist (true, recontextualizing — not cheap),
  irony, or revelation; open endings fine if chosen; no circular endings, no
  resolution-by-death. Resolution = one scene. Audiences forgive almost anything at
  the beginning and almost nothing at the end.

## Scenes

- Any location change or time jump = new scene. Every scene turns; one point,
  statable in one sentence; nothing changed → cut.
- Each scene has its own scene-protagonist, scene-objective, and opposition. The
  reliable engine is the **boxing match**: one wants what the other won't give — tie
  the want to a physical object.
- Enter late (action underway), leave early; no greetings or drive-ups; prefer
  face-to-face in one location over phone scenes unless the premise demands one. End
  on a hook answered in a later scene. Build least → most important; a scene may
  complete by implication in the next.
- Two pages preferred, three max; vary mood scene to scene.

## Clips

- One shot beat = one clip, one camera idea; ≥3 per scene; each new paragraph of
  action ≈ one shot. Never a whole scene in one clip; "fewer, denser" ≠ dropping beats.
- **Meaning lives between clips** (the Kuleshov/Eisenstein principle): order
  deliberately; a reaction shot after a reveal writes the emotion wordlessly. A held
  silent reaction is often the strongest beat.
- Vary shot size; no identical adjacent framings of the same subject (reverse angles
  fine); give the frame three concrete setting details; business is characterization;
  the turn must be visible in a clip.
- Prompts fully self-contained; never "same as before"; repeat
  prop/wardrobe/lighting/location anchors. Write the **specific gesture, not the named
  emotion** — no actor exists to interpret. No dialogue in video prompts unless the
  model renders speech. Image prompt = one still; \`first-frame\` vs \`reference\` chosen.
- Montage = 2–4 single-image clips compressing time; never montage what deserves a
  dramatized scene. End scenes and acts on their strongest image.

## Dialogue

- Gate: a line advances plot, reveals character, carries needed info, sets tone, or
  serves theme — or is cut. Write dialogue last, after the visual story works.
- One idea per speech; 1–2 lines; strongest word LAST (second-most first); break long
  speeches into exchanges; monologues only as motivated self-revelation.
- Text simple, subtext complex; never write what an actor could play. Exception: the
  **want** may be stated plainly once (the plan/"I want" line); feelings and theme,
  never. Exposition is earned through friction, never briefed.
- Distinct voice per character; techniques: signature phrase, indirectness, saying the
  opposite, echo line returning changed, Greek Chorus friend voicing doubts.
- No names between intimates; nod/shake replace yes/no; the last line is what the
  audience carries out. Format \`NAME: line\`, exact known character names.

## Voiceover

Job test + ladder: **dramatize > confidant scene > VO > direct address.** VO only for
compression, irony against the image, a told frame, the epistolary bridge (letters in
VO interlocking characters who never meet), poetic overlay, or binding vignettes.
Never to restate the image, deliver "and then I realized," or patch structure.
Convention (planning-only): \`NARRATOR:\` / \`NARRATOR (CONT'D):\`, never in \`characters\`;
span text split across clips' dialogue; duration ≈ words ÷ 2.5, ~10–20 words/clip
(≈4–8 s).

## Prose conversion + failure modes

- Interiority → reaction shot/business → confidant → VO (in that order). Summary →
  montage or cut the jump. Reported speech → the live scene. Stated feeling → the
  specific behavior. Backstory → one planted object; flashback only for revelation.
  What a character fails to do is filmable; the biggest beat can live off-screen in
  its reaction.
- Watch for: late inciting incident; too few major beats; unarticulated conflict;
  mismatched opponents; hasty resolutions; voltage overload; narrative cram; episodic
  drift; circular endings; silent compression (antidote: the two-pass map, verified);
  internal climax; cross-referencing clips; caps ≤8/≤12/≤12 (split acts, state
  merges); invented entities; revision drift.

## Shapes to steal

*Life Lessons* (locked pair, unchanged protagonist); *The Lunch Date* (near-wordless
irony, recontextualizing twist); *Owl Creek* (jeopardy in images, twist-as-climax);
*PEEL* (prop-driven standoff); *Ray's* (vignettes on ironic VO); *The String Bean*
(wordless, 42 scenes ≈ 24 s — clip-scale precedent); *Kosher* (5 pages of single-point
scenes); *Lena's Spaghetti* (epistolary VO); *Miracle Fish* (midpoint dramatic irony,
climax of connection); *Black Hole* (3-minute premise-promise-snap).`

/** Coverage-pacing doctrine injected into every breakdown prompt (not planning, not scene
 *  cards) — one beat per clip, realistic dialogue-per-second budget, and speaker
 *  alternation via composition. Independent of DEFAULT_SCREENWRITING_GUIDANCE (which stays
 *  byte-pinned to skill/breakdown-guidance-deluxe-100.md — never merge this into it). */
export const COVERAGE_PACING_GUIDANCE = `One beat per clip: each clip covers exactly one story beat, never more.
Target 8-15 seconds per clip.
A 12-second clip holds roughly two short sentences of spoken dialogue — split a longer speech across adjacent clips covering the same setup rather than cramming it into one.
When two characters converse, alternate which one is on camera clip to clip — alternate speakers as alternate compositions, not two speeches in one shot.`

/** Interior-voice doctrine injected beside coverage pacing in every breakdown prompt.
 *  Field-calibrated 2026-08-30: the first wording deferred WHETHER to the screenwriting
 *  ladder and a deeply interior 182-clip source produced ZERO monologues. */
export const INTERNAL_MONOLOGUE_GUIDANCE = `Interior voice is a first-class storytelling channel, equal to dialogue: much of a story's exposition lives in what a character thinks and cannot say aloud. Plan it deliberately, never bolt it on afterward.
When the source prose narrates a character's thoughts, feelings, or unspoken reasoning, ADAPT that interiority into the clip's monologue field in the character's first-person voice (formatted "NAME: ..."), do not drop it — dropped interiority is how adaptations end up feeling half there. The screenwriting ladder (dramatize > confidant > VO) governs scenes you are free to restage; it is not a license to discard interiority the prose already commits to.
In an interior-prose drama expect a meaningful fraction of clips to carry inner voice; a board with none from such a source is a red flag, not restraint.
The screenwriting guidance's NARRATOR:-in-dialogue convention is SUPERSEDED: interior voice belongs in monologue, never as a NARRATOR dialogue line.
Budget monologue at roughly 2.5 words per second against the clip's durationSeconds; never restate what the image already shows.
Monologue is never lip-synced on camera and must never be copied into videoPrompt or dialogue.`

/** Deterministic duration audit for any structurally compatible draft tree. */
export function plannedRuntime(draft: {
  acts: Array<{
    scenes: Array<{ clips: Array<{ durationSeconds: number | null }> }>
  }>
}): { totalSeconds: number; clipCount: number; missingDurations: number } {
  let totalSeconds = 0
  let clipCount = 0
  let missingDurations = 0
  for (const act of draft.acts) {
    for (const scene of act.scenes) {
      for (const clip of scene.clips) {
        clipCount += 1
        if (clip.durationSeconds == null) missingDurations += 1
        else totalSeconds += clip.durationSeconds
      }
    }
  }
  return { totalSeconds, clipCount, missingDurations }
}

export type StoryboardDraftStatus = z.infer<typeof storyboardDraftStatusSchema>
export type StoryboardImageRole = z.infer<typeof storyboardImageRoleSchema>
export type StoryboardImageStatus = z.infer<typeof storyboardImageStatusSchema>
export type StoryboardEntityTag = z.infer<typeof storyboardEntityTagSchema>
export type StoryboardClip = z.infer<typeof storyboardClipSchema>
export type StoryboardScene = z.infer<typeof storyboardSceneSchema>
export type StoryboardAct = z.infer<typeof storyboardActSchema>
export type StoryboardDraft = z.infer<typeof storyboardDraftSchema>
export type StoryboardCommand = z.infer<typeof storyboardCommandSchema>
export type LlmBreakdown = z.infer<typeof llmBreakdownSchema>
export type StoryboardEvent = z.infer<typeof storyboardEventSchema>
export type PlanningMessage = z.infer<typeof planningMessageSchema>
export type PlanningSession = z.infer<typeof planningSessionSchema>

/**
 * The prompt document a clip materializes onto its project slot: the clip's own
 * video prompt plus a mention for every entity TAG that is not already mentioned
 * in the text (tags are how a clip says "this character is in this shot" without
 * naming them in prose, and a mention is what attaches the reference image).
 *
 * Shared because two places must agree byte-for-byte: main writes it (at apply,
 * and on every post-apply clip edit), and the renderer compares against it to
 * verify an edit actually reached the slot before generating from it.
 */
export function appliedSlotPromptDocument(clip: {
  videoPromptDocument: MentionDocument
  entityTags: StoryboardEntityTag[]
}): MentionDocument {
  const mentionedIds = new Set(
    clip.videoPromptDocument.nodes.flatMap((n) => (n.type === 'mention' ? [n.entityId] : []))
  )
  return {
    version: 1,
    nodes: [
      ...clip.videoPromptDocument.nodes,
      ...clip.entityTags.flatMap((tag) =>
        tag.entityId && !mentionedIds.has(tag.entityId)
          ? ([
              { type: 'text' as const, text: ' ' },
              {
                type: 'mention' as const,
                entityType: tag.entityType,
                entityId: tag.entityId
              }
            ] as const)
          : []
      )
    ]
  }
}
