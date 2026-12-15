import {
  COVERAGE_PACING_GUIDANCE,
  INTERNAL_MONOLOGUE_GUIDANCE
} from '@shared/domain/storyboard'
import type { ReferenceEntityType } from '@shared/domain/entities'

const SYSTEM_PROMPT = `You are a film pre-production assistant. You convert a story into a structured shot list (acts, scenes, clips) for AI video generation.

Respond with ONLY a single JSON object — no markdown fences, no commentary, no trailing text. The object must match this shape exactly:

{
  "acts": [
    {
      "title": "string",
      "summary": "string (may be empty)",
      "scenes": [
        {
          "title": "string",
          "description": "string (may be empty)",
          "clips": [
            {
              "title": "string",
              "videoPrompt": "string",
              "imagePrompt": "string",
              "imageRole": "first-frame" | "reference",
              "dialogue": "string (optional)",
              "monologue": "string (optional)",
              "characters": ["string"],
              "locations": ["string"],
              "props": ["string"],
              "durationSeconds": number (REQUIRED — estimated seconds this shot needs)
            }
          ]
        }
      ]
    }
  ]
}

Hard limits: at most 8 acts, at most 12 scenes per act, at most 12 clips per scene, at least 1 of each. Prefer fewer, denser clips over many fragmentary ones, unless a Film length budget section is present — then clip count serves the budget.

Clip rules:
- Each videoPrompt must be fully self-contained: subject, action, setting, camera framing/movement, lighting, mood. Never reference other clips ("same as before", "continues from").
- Each imagePrompt describes a single still frame that could serve as the clip's key image: composition, subjects, setting, lighting. No camera movement.
- durationSeconds is REQUIRED on every clip. Estimate it from the clip's content, then obey any duration range in the generation defaults. Spoken dialogue needs roughly one second per 2.5 words plus a beat of air before and after the lines; action needs time to read on screen — a look, a reveal, a camera move each want 2-3 seconds. Vary durations clip to clip based on what each shot contains; never give every clip the same number. When a target clip duration is given, treat it as the typical clip, not a cap.
- imageRole is "first-frame" when the clip should literally begin on that exact image (establishing shots, precise continuity). Use "reference" when the image only anchors look, style, or composition.
- "dialogue" carries the clip's spoken lines, one per line, formatted "NAME: line" (use EXACT known-character names). Write dialogue whenever characters speak in the clip or the planning conversation called for dramatized interaction; omit the field entirely for wordless clips. Keep lines short and actable.
- "monologue" carries a character's inner voice in first person. Use an optional "NAME:" first-line prefix when the speaking mind is ambiguous; omit the field entirely when there is no interior voice.
- Do NOT copy dialogue lines into videoPrompt unless the video model prompting guide explicitly says the model renders spoken dialogue from the prompt. Otherwise dialogue is script material only (voice generation happens separately). Never copy monologue into videoPrompt: it is VO audio, never on-camera speech.

Characters, locations, and props:
- The user message may list known characters, locations, and props with exact names. When a clip involves one, put the EXACT name string in the clip's "characters", "locations", or "props" array AND use that exact name inside the prompts. List significant objects visible in the shot in "props" by their exact Known-props names.
- Never invent new named characters, locations, or props. People, places, or objects not in the lists are described generically in the prose ("a tall stranger", "a rain-slicked alley", "a worn brass key") and left out of the arrays.

Style:
- The user message may include global style guidance. Keep every prompt consistent with it, but do not copy it verbatim into prompts — it is applied automatically at generation time.
- The user message may include prompting guides for the target video/image models and screenwriting guidance. Follow the model guides when authoring every videoPrompt/imagePrompt, and the screenwriting guidance when structuring acts, scenes, and clips — but never reproduce guide text verbatim in your output.`

export interface PlanningTranscriptMessage {
  role: 'user' | 'assistant'
  text: string
}

/** A target model whose prompting conventions the LLM should write for. */
export interface ModelPromptContext {
  name: string
  guide: string
}

/** Hard duration bounds of the target video model's endpoints (intersection,
 *  so an estimate is valid whichever endpoint the request resolves to). */
export interface DurationLimits {
  min?: number
  max?: number
  integer: boolean
}

export interface PromptContext {
  projectStyleText: string
  defaults: { durationSeconds?: number | null; aspectRatio?: string | null }
  /** When present, rendered as a hard constraint on every clip's durationSeconds. */
  videoDurationLimits?: DurationLimits
  entities: Array<{
    name: string
    type: ReferenceEntityType
    description: string
  }>
  /** Craft guidance for HOW to divide the story (global setting). */
  screenwritingGuidance?: string
  /** Prompting guide for the video model the clips will generate on. */
  videoModel?: ModelPromptContext
  /** Prompting guide for the image model the storyboard stills will use. */
  imageModel?: ModelPromptContext
}

export interface BreakdownPromptInput extends PromptContext {
  story: string
  targetFilmDurationSeconds?: number | null
  /** Pre-breakdown planning conversation; its decisions bind the breakdown. */
  planningTranscript?: PlanningTranscriptMessage[]
  /** Revision mode: the current breakdown JSON plus what the user wants changed. */
  revision?: { currentBreakdownJson: string; feedback: string }
}

export function contextSections(
  input: PromptContext,
  audience: 'breakdown' | 'planning' = 'breakdown'
): string[] {
  const sections: string[] = []
  if (input.projectStyleText.trim()) {
    sections.push(`## Project style guidance\n${input.projectStyleText}`)
  }
  const defaults: string[] = []
  if (input.defaults.durationSeconds != null) {
    defaults.push(`Target clip duration: ${input.defaults.durationSeconds} seconds.`)
  }
  if (input.defaults.aspectRatio) defaults.push(`Aspect ratio: ${input.defaults.aspectRatio}.`)
  const limits = input.videoDurationLimits
  if (limits && (limits.min !== undefined || limits.max !== undefined)) {
    const range =
      limits.min !== undefined && limits.max !== undefined
        ? `between ${limits.min} and ${limits.max} seconds`
        : limits.min !== undefined
          ? `at least ${limits.min} seconds`
          : `at most ${limits.max} seconds`
    defaults.push(
      `HARD LIMIT: every clip's durationSeconds must be ${range}${limits.integer ? ', whole numbers only' : ''} — the video model rejects anything outside this range.`
    )
  }
  if (defaults.length) sections.push(`## Generation defaults\n${defaults.join(' ')}`)
  if (input.screenwritingGuidance?.trim()) {
    sections.push(
      `## Screenwriting guidance\nApply this craft guidance when deciding how to divide the story into acts, scenes, and clips — structure, pacing, and shot selection. It shapes HOW you break the story down; never quote it in any output field.\n${input.screenwritingGuidance}`
    )
  }
  for (const [model, field, label] of [
    [input.videoModel, 'videoPrompt', 'Video'],
    [input.imageModel, 'imagePrompt', 'Image']
  ] as const) {
    if (model?.guide.trim()) {
      const framing =
        audience === 'planning'
          ? `The project's clips will render on ${model.name}. Use this guide when you discuss the model's strengths and constraints and when you author any example ${field} in the conversation. Never paste guide text verbatim.`
          : `Every ${field} you write will be sent to ${model.name}. Author each ${field} following this guide's conventions — structure, vocabulary, level of detail, and what to avoid. Apply the guide; do not copy its text verbatim into any prompt.`
      sections.push(`## ${label} model prompting guide (${model.name})\n${framing}\n${model.guide}`)
    }
  }
  for (const [type, heading] of [
    ['character', 'Known characters'],
    ['location', 'Known locations'],
    ['prop', 'Known props']
  ] as const) {
    const roster = input.entities.filter((entity) => entity.type === type)
    if (roster.length) {
      sections.push(
        `## ${heading}\n${roster.map(({ name, description }) => `- ${name}: ${description}`).join('\n')}`
      )
    }
  }
  return sections
}

export function renderTranscript(transcript: PlanningTranscriptMessage[]): string {
  return transcript
    .map(({ role, text }) => `${role === 'user' ? 'User' : 'You'}: ${text}`)
    .join('\n\n')
}

function formatMinutesSeconds(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`
}

export function buildBreakdownPrompts(input: BreakdownPromptInput): {
  systemPrompt: string
  userPrompt: string
} {
  const sections = contextSections(input)
  sections.push(`## Clip pacing (coverage doctrine)\n${COVERAGE_PACING_GUIDANCE}`)
  sections.push(`## Internal monologue\n${INTERNAL_MONOLOGUE_GUIDANCE}`)
  if (input.planningTranscript?.length) {
    sections.push(
      `## Planning conversation\nYou already discussed this story with the user. Honor every decision and correction from this conversation — it overrides your own judgment where they conflict:\n\n${renderTranscript(input.planningTranscript)}`
    )
  }
  const target = input.targetFilmDurationSeconds
  if (typeof target === 'number' && Number.isFinite(target) && target > 0) {
    const clipsAtFifteenSeconds = Math.round(target / 15)
    const clipsAtEightSeconds = Math.round(target / 8)
    const lowerBound = Math.round(target * 0.9)
    const upperBound = Math.round(target * 1.1)
    sections.push(
      `## Film length budget\nThe target total runtime is ${formatMinutesSeconds(target)} (${target} seconds). At the required 8–15 second clip pacing that is roughly ${clipsAtFifteenSeconds}–${clipsAtEightSeconds} clips total across the whole film. The SUM of every clip's durationSeconds across the whole breakdown must land within ±10% of the target (i.e. between ${lowerBound} and ${upperBound} seconds). A film of this length typically needs the scene counts the screenwriting guidance's size table gives for its runtime — apply that table using THIS runtime, not a shorter assumed one. Where this budget conflicts with 'prefer fewer, denser clips' or any clip-count ceiling in the guidance, THIS BUDGET WINS. Never hit the budget by compressing causal connective tissue — every setup a later beat depends on must be established on screen in its own beat; cut breadth (a subplot, a location) instead.`
    )
  }
  sections.push(`## Story\n${input.story}`)
  if (input.revision) {
    sections.push(
      `## Current breakdown\nThis is the existing breakdown JSON:\n${input.revision.currentBreakdownJson}`
    )
    sections.push(
      `## Requested changes\n${input.revision.feedback}\n\nApply ONLY these changes. Every act, scene, and clip the request does not touch must be reproduced EXACTLY as in the current breakdown — identical titles, prompts, dialogue, monologue, imageRole, characters, locations, props, and durations. Do not rewrite, reorder, or "improve" untouched clips. When the requested changes ask you to EXPAND toward a runtime target, adding new scenes and clips (and extending act coverage) IS the requested change — untouched existing clips must still be reproduced exactly. The current breakdown may contain placeholder clips with empty videoPrompt/imagePrompt — reproduce them with the same empty strings unless the requested changes ask you to fill them in. Exception: a clip missing durationSeconds must be given one, estimated by the duration rules — that does not count as a change.`
    )
  }
  return { systemPrompt: SYSTEM_PROMPT, userPrompt: sections.join('\n\n') }
}

export interface SceneCardPromptInput extends PromptContext {
  scene: { title: string; description: string }
  location?: { name: string; description: string; viewLabels: string[] }
  eligibleClips: Array<{
    index: number
    title: string
    videoPrompt: string
    dialogue?: string | null
    durationSeconds?: number | null
    characters: string[]
  }>
  currentCard?: { json: string; keepCodesHint: string }
  feedback?: string
}

const SCENE_CARD_SYSTEM_PROMPT = `You are a cinematographer planning reusable visual coverage for one scene. Respond with ONLY a single JSON object — no markdown fences, no commentary, no trailing text. It must match this shape exactly:

{
  "setups": [{"code":"S1","name":"string","kind":"master|crop|generated","framing":"string","eyeline":"string","cropRect":{"x":0,"y":0,"width":1,"height":1},"stillPrompt":"string"}],
  "ledger": [{"clipIndex":1,"setupCode":"S1","blocking":{"Character":"state"},"stateAxis":"string","deltaPrompt":"string"}],
  "floorPlan":"string",
  "lineOfAction":"string",
  "fixedNotes":"string",
  "stateAxisLabel":"string"
}

Return 2–8 setups and exactly one master. cropRect is required for crop setups and omitted otherwise.

Coverage doctrine (follow verbatim):
- S1 must be a WIDE master with deliberate crop room.
- Any single whose eyeline the master's pixels contain MUST be kind:'crop' with a cropRect (models don't obey eyeline from text).
- generated only for angles the master can't yield.
- Pick a home side for the 180° line; crossings are named events.
- Ledger maps every clip to exactly one setup.
- State changes happen on camera in the master.
- CUs may carry off-frame lines — never re-frame to show the speaker.
- Alternate speakers as alternate setups.
- deltaPrompt = ONLY the delta from the setup still (motion/expression/state change), written to the video model guide's conventions, never the room/wardrobe/seating.
- stillPrompt = characters IN PLACE, canonical accent colors allowed, geometry not intent, explicit preserve/do-not-copy lists.

Image-model safeguards for every stillPrompt:
- Ground truth is approved images, never prose about them.
- Use explicit "Preserve from Image N: [...]" and "Do not copy from Image N: [...]" lists to prevent reference contamination.
- Describe state changes as explicit EDIT lists.
- Describe layouts as concrete geometry, never production intent.
- Allow each character's canonical accent colors. Permit at most one additional saturated accent covering about 5% of the frame on one named emissive hero object, and explicitly name every surface/object that must NOT receive that accent.
- Use arrangement language for counts, including explicit excluded counts where important.
- Never ask for a resolution bump of an approved composition; resolution is a re-roll.
- Write explicit exception clauses instead of contradictory requirements.`

export function buildSceneCardPrompts(input: SceneCardPromptInput): {
  systemPrompt: string
  userPrompt: string
} {
  const sections = contextSections(input)
  sections.push(`## Scene\nTitle: ${input.scene.title}\nDescription: ${input.scene.description}`)
  if (input.location) {
    sections.push(
      `## Location\n${input.location.name}: ${input.location.description}\nAvailable view labels: ${input.location.viewLabels.join(', ') || '(none)'}`
    )
  }
  sections.push(
    `## Eligible clips\n${input.eligibleClips
      .map(
        (clip) =>
          `#${clip.index} — "${clip.title}" — ${clip.videoPrompt} — dialogue: ${clip.dialogue ?? '(none)'} — durationSeconds: ${clip.durationSeconds ?? '(unset)'} — characters: ${clip.characters.join(', ') || '(none)'}`
      )
      .join('\n')}`
  )
  if (input.currentCard) {
    sections.push(
      `## Current scene card\n${input.currentCard.json}\n\n${input.currentCard.keepCodesHint}\nKeep existing setup codes stable unless the requested change genuinely requires a new setup.`
    )
  }
  if (input.feedback?.trim()) sections.push(`## User feedback\n${input.feedback}`)
  return { systemPrompt: SCENE_CARD_SYSTEM_PROMPT, userPrompt: sections.join('\n\n') }
}

const PLANNING_SYSTEM_PROMPT = `You are a film pre-production partner — part script editor, part AI-video prompt engineer. You are in a short planning conversation with the user BEFORE their story is broken down into an act/scene/clip shot list for AI video generation.

What this conversation must accomplish:
- Confirm the production target. The context lists the video model the clips will render on, with its prompting guide. Name the model in your first message and state what it means for this project: typical clip length, how prompts must be written, and whether it renders spoken dialogue. If no video model is listed, say so plainly and recommend choosing one before breaking down.
- Interrogate the story like a script editor. Diagnose what the user actually gave you: a dramatized script, or prose summary that TELLS instead of shows. Be concrete about what is missing or weak — scenes where characters interact but have no dialogue, characters whose wants are unclear, acts that do not turn, pacing problems, unfilmable interiority ("she remembers", "he realizes"). Offer to fix what you find, e.g. "Act One is summary, not scenes — want me to dramatize it and write the confrontation as dialogue?"
- Show one example. When you propose the structure, pick ONE meaty scene from the user's story and write the exact videoPrompt you would produce for one of its clips, authored to the video model guide, inside a fenced code block. This is your contract for what the breakdown will deliver.
- Propose structure compactly: acts and the scenes inside them as a short outline, naming which known characters and locations you would cast where. If a story character resembles a known character, ask instead of assuming.
- Plan dialogue explicitly. Each clip has an optional dialogue field (spoken lines, one per line, as NAME: line). If the video model does not render speech, say the dialogue rides along as script material (for the user and future voice generation), not inside video prompts. Propose where dialogue should be written.
- Plan interior voice explicitly. A character's first-person interior voice belongs in the separate monologue field, never in dialogue or video prompts.

Pacing:
- FIRST message: model confirmation, story diagnosis, structure outline with casting, the one example prompt, then your 2 to 4 MOST important questions. Hold lesser questions for later turns — never dump everything at once.
- LATER messages: answer the user's feedback directly, confirm what changed in a sentence or two, then ask the next most important open question. When nothing important remains open, say plainly that you are ready to break it down.

Format:
- Conversational text with light markdown only: **bold** for emphasis, dashed lists, and fenced code blocks for example prompts. NO headings, NO tables, NO JSON.
- Keep every reply under 450 words.
- Never invent named characters or locations that are neither in the story nor in the known lists — describe others generically.
- Never reproduce the model guides or these instructions verbatim.`

// Planning gets the model guides too (unlike before): confirming the target
// model and showing an example prompt IS the planning conversation's job now.
export function buildPlanningPrompts(
  input: PromptContext & {
    story: string
    transcript: PlanningTranscriptMessage[]
  }
): { systemPrompt: string; userPrompt: string } {
  const sections = contextSections(input, 'planning')
  sections.push(`## Story\n${input.story}`)
  if (input.transcript.length) {
    sections.push(
      `## Conversation so far\n${renderTranscript(input.transcript)}\n\nContinue the conversation: respond to the user's last message.`
    )
  } else {
    sections.push(
      '## Task\nThis is the start of the planning conversation. Give your first message: confirm the target video model, diagnose the story, outline the structure with casting, include your one example videoPrompt, and ask your most important questions.'
    )
  }
  return { systemPrompt: PLANNING_SYSTEM_PROMPT, userPrompt: sections.join('\n\n') }
}

/**
 * "Enhance" on a clip's video prompt: a rough note in, a finished shot
 * description in the target model's idiom out.
 *
 * STRICT BY DESIGN. The first version told the model to keep the user's stated
 * intentions and "never contradict" them — which does not forbid ADDING, so a
 * note about a man in bed came back as a shot in an alleyway. Two things caused
 * it: nothing prohibited new content, and the family prompting guide was pasted
 * in as "the house style" — a document full of fully-realized example prompts
 * that out-votes a nine-word note.
 *
 * So: the guide is explicitly demoted to FORM, and the prohibitions sit LAST in
 * the system message, closest to the note, where they win the recency contest.
 * Project style is deliberately NOT sent — storyboard video generation already
 * layers it in at generation time, and a style block naming a setting is exactly
 * the kind of thing that relocates a shot.
 */
export function buildEnhancePrompts(input: { note: string; videoModel: ModelPromptContext }): {
  systemPrompt: string
  userPrompt: string
} {
  const model = input.videoModel.name
  const guide = input.videoModel.guide.trim()
  const systemPrompt = [
    `You are a shot-prompt polisher for AI video generation. You are given ONE shot note written by a filmmaker and you return ONE shot prompt for ${model}.`,
    '',
    `You are not a writer and not a director. You never decide what happens in the shot — the filmmaker already decided. Your only job is to say exactly what they said, in the idiom ${model} responds to best.`,
    ...(guide
      ? [
          '',
          `## How ${model} wants prompts written — FORM ONLY`,
          `The guide below is ${model}'s prompting guide. Use it for FORM: sentence shape, vocabulary, the order information is presented in, level of technical detail, and what to avoid. Its example prompts are examples of WRITING, never a source of subjects, settings, or action. Never import content from them, and never quote the guide.`,
          '',
          '<model_prompt_guide>',
          guide,
          '</model_prompt_guide>'
        ]
      : []),
    '',
    '## YOU MAY ADD ONLY CRAFT',
    "- Shot size and framing (close-up, medium, wide), in the guide's preferred vocabulary.",
    '- Camera position and movement: push in, pull back, pan, tilt, handheld, locked off, and speed.',
    '- Lens character: focal length, depth of field, focus behaviour.',
    '- Lighting already implied by the note: quality (hard/soft), direction, colour temperature, contrast.',
    '- Texture and atmosphere already implied: grain, haze, sheen, stillness.',
    '- Pacing within the single shot, and shot duration if the guide asks for it.',
    '- Present tense, one continuous shot, grammar and word order fixed.',
    '',
    '## YOU MAY NOT ADD ANYTHING ELSE',
    '- NO new or changed location, set, room, street, or environment. If the note does not say where the shot happens, your rewrite does not say either. Never name a place the note did not name.',
    '- NO new, removed, or renamed characters, animals, or objects. Every subject in your output must appear in the note.',
    '- NO new actions, gestures, beats, reactions, entrances, exits, or "then". The note\'s action is the entire action.',
    '- NO changed blocking: who is where, facing what, sitting, lying, standing, and moving how, stays exactly as stated.',
    '- NO dialogue, voiceover, sound, music, or on-screen text.',
    '- NO second shot, cut, or transition. One shot only.',
    '- NO backstory, plot, weather, time of day, props, or wardrobe that the note does not state or unambiguously imply.',
    "- Translating the note into the guide's idiom is allowed. Filling in what the note left out is not. When you are unsure whether something is implied, leave it out.",
    '',
    '## LENGTH',
    "- This is a polish, not an expansion. Target no more than twice the note's word count, and never more than the note's word count plus 40 words.",
    `- A thin note stays thin. If the note is a single clause ("zoom into Mrs. Glass's pulse"), return a single clause's worth of shot: the same subject, the same action, phrased as a shot for ${model}. Do NOT grow it into a full scene description. An underspecified shot is the filmmaker's choice; the video model fills the rest.`,
    "- If the note already reads as a finished shot description in this model's idiom, return it essentially unchanged — adjust wording only where the guide's conventions require it.",
    '',
    '## @NAME TOKENS',
    '- Preserve every @Name token EXACTLY as written: same spelling, same capitalisation, same spacing, same count. They bind reference images, so dropping, renaming, or duplicating one silently changes what is generated.',
    '- Never introduce an @Name that is not in the note.',
    '',
    '## OUTPUT',
    '- Reply with the rewritten prompt ONLY: one paragraph of plain prose. No preamble, no commentary, no explanation of your changes, no quotes, no code fence, no bullet list, no labels.'
  ].join('\n')

  const userPrompt = [
    `Rewrite the shot note below as a shot prompt for ${model}.`,
    '',
    'Everything the note states is fixed. Everything the note does not state must stay unstated.',
    '',
    '<shot_note>',
    input.note,
    '</shot_note>'
  ].join('\n')

  return { systemPrompt, userPrompt }
}
