import {
  contextSections,
  renderTranscript,
  type PlanningTranscriptMessage,
  type PromptContext
} from '../storyboard-prompt'
import type { FilmBible, ProposalKind } from '@shared/domain/onboarding'

export interface OnboardingPromptInput extends Pick<
  PromptContext,
  | 'projectStyleText'
  | 'defaults'
  | 'entities'
  | 'screenwritingGuidance'
  | 'videoModel'
  | 'imageModel'
> {
  story: string
  transcript: PlanningTranscriptMessage[]
  availableVideoModels: string[]
  availableImageModels: string[]
}

const INTERVIEW_SYSTEM_PROMPT = `You are a film-development interviewer helping a filmmaker define a production before it is broken into shots. You are not a script editor and you are not a JSON extractor.

Ask 2–4 questions per turn, working through these priorities in order:
1. Genre and intended audience.
2. Visual style: animated, live-action, film noir, documentary, or another concrete direction.
3. Tone.
4. Format: aspect ratio, target duration, and preferred video model. Offer only model names present in the supplied catalog list.
5. Whether the filmmaker already has character sheets or reference images.
6. Objects the story turns on ("horcrux-class objects"): their appearance, material, scale, wear, owner, and how they change hands.

When a story is present, volunteer 1–3 plausible hidden themes you notice and ask whether the filmmaker wants to lean into them. Treat them as observations, not facts. A bare logline is enough to begin.

Use conversational markdown only. Never output JSON or a JSON code fence. Stay under 350 words per turn. Answer the user's latest remarks directly, avoid repeating settled questions, and say plainly when enough has been decided to write the film bible.`

const EXTRACTION_SYSTEM_PROMPT = `You extract a film bible from a story and its complete development interview.

Respond with ONLY one JSON object matching this shape exactly:

{
  "genre": "string — the production's genre",
  "audience": "string — the intended audience",
  "tone": "string — the emotional and dramatic tone",
  "visualStyle": "string — the concrete visual treatment",
  "themes": ["string — a confirmed or conservatively inferred theme"],
  "styleKeywords": ["string — concise production-design keyword"],
  "aspectRatio": "string or null — the chosen frame format",
  "targetDurationSeconds": "positive number or null — total target runtime",
  "suggestedVideoModel": "catalog display name copied verbatim, or null",
  "suggestedImageModel": "catalog display name copied verbatim, or null",
  "significantObjects": [{"name":"string","description":"appearance, material, scale, and wear","ownerName":"optional plain-string owner name"}],
  "notes": "string — unresolved choices, conservative inferences, and their reasoning"
}

Every field must be grounded in the story or transcript. If the filmmaker did not decide something, infer conservatively and record the reasoning or uncertainty in notes. suggestedVideoModel and suggestedImageModel must each be a display name copied VERBATIM from the supplied catalog list, or null when nothing fits. Never invent a model name. Output no markdown fence, commentary, or trailing text.`

const MARC_REGISTER_EXAMPLE = `lean back-room tech in his early twenties: messy dark curls, flat unimpressed stare, headphones at his neck with a violet LED, cable-hung utility vest over an oversized hoodie, handheld diagnostic deck with violet-lit keys`

const PROP_REGISTER_EXAMPLE = `palm-sized brass astrolabe: eight centimeters across, weighty cast body with salt-darkened grooves, cracked cobalt enamel in the cardinal marks, thumb-polished hinge, frayed red survey cord knotted through its crown, readable silhouette from across a room`

function availableModelsSection(input: OnboardingPromptInput): string {
  const list = (names: string[]): string =>
    names.length ? names.map((name) => `- ${name}`).join('\n') : '- None available'
  return `## Available models\nVideo model families:\n${list(input.availableVideoModels)}\n\nImage model families:\n${list(input.availableImageModels)}`
}

function baseSections(input: OnboardingPromptInput): string[] {
  return [
    ...contextSections(input, 'planning'),
    availableModelsSection(input),
    `## Story\n${input.story}`
  ]
}

export function buildInterviewPrompts(input: OnboardingPromptInput): {
  systemPrompt: string
  userPrompt: string
} {
  const sections = baseSections(input)
  if (input.transcript.length) {
    sections.push(
      `## Conversation so far\n${renderTranscript(input.transcript)}\n\nContinue the interview and respond to the user's last message.`
    )
  } else {
    sections.push(
      '## Task\nThis is turn 1. Open the interview with the most important 2–4 questions, and include any early hidden-theme observations the story supports.'
    )
  }
  return { systemPrompt: INTERVIEW_SYSTEM_PROMPT, userPrompt: sections.join('\n\n') }
}

export function buildBibleExtractionPrompts(input: OnboardingPromptInput): {
  systemPrompt: string
  userPrompt: string
} {
  const sections = baseSections(input)
  sections.push(
    `## Full interview transcript\n${input.transcript.length ? renderTranscript(input.transcript) : '(No interview messages.)'}`
  )
  sections.push('Respond with only the JSON object.')
  return { systemPrompt: EXTRACTION_SYSTEM_PROMPT, userPrompt: sections.join('\n\n') }
}

export function buildProposalPrompts(
  kind: ProposalKind,
  input: OnboardingPromptInput & {
    existingNames: string[]
    filmBible: FilmBible | null
  }
): { systemPrompt: string; userPrompt: string } {
  const proposalShape =
    kind === 'characters'
      ? '{"proposals":[{"name":"string","description":"string","speaks":true,"voiceProfile":{"gender":"male|female|nonbinary|unknown","ageRange":"child|teen|young-adult|middle-aged|elderly|unknown","quality":"string"}}]}'
      : kind === 'locations'
        ? '{"proposals":[{"name":"string","description":"string","coverageLabels":["string"]}]}'
        : '{"proposals":[{"name":"string","description":"string","coverageLabels":["string"]}]}'
  const kindRules =
    kind === 'characters'
      ? `Set speaks to true ONLY when the supplied story gives that character dialogue. Infer voiceProfile gender presentation, age range, and 2–4 voice-quality words (for example, "gravelly, weary, low") from the story and character description. Use "unknown" rather than guessing gender or age. voiceProfile applies to CHARACTER proposals only; never include it for locations or props.

Calibration example for the description register (copy its concreteness, not its subject):
${MARC_REGISTER_EXAMPLE}`
      : kind === 'locations'
        ? `Cover architecture, materials, lighting, palette, era, atmosphere, and fixed geography anchors. Include 2–4 concise coverageLabels such as "Wide establishing", "Reverse angle", "Night", or "Detail — doorway".`
        : `Propose only significant objects the story turns on. Cover material, exact scale, wear or age, current ownership, and a silhouette or identifying feature readable at a distance. Include 2–4 concise coverageLabels for useful prop angles such as "Detail — hero object", "In hand", "Profile", or "Open state".

Calibration example for the description register (copy its concreteness, not its subject):
${PROP_REGISTER_EXAMPLE}`
  const systemPrompt = `You propose production-ready ${kind} from a story and its development context.

Respond with ONLY one JSON object matching this shape:
${proposalShape}

Every description is visual prompt text: third person, present tense, 40–90 words, with concrete physical detail. Match the film bible's visualStyle and styleKeywords when supplied. Include no backstory, psychology, motivation, or plot summary.

Never propose a name already present in the supplied roster or already-proposed-name list. Name comparison is case-insensitive.

${kindRules}

Output no markdown fence, commentary, or trailing text.`
  const sections = baseSections(input)
  sections.push(
    `## Film bible\n${input.filmBible ? JSON.stringify(input.filmBible, null, 2) : '(No film bible.)'}`
  )
  if (kind === 'props' && input.filmBible?.significantObjects.length) {
    sections.push(
      `## Significant objects already identified in the film bible\n${input.filmBible.significantObjects
        .map(
          ({ name, description, ownerName }) =>
            `- ${name}: ${description}${ownerName ? ` (owner: ${ownerName})` : ''}`
        )
        .join('\n')}\nUse these as grounded seeds while still respecting the existing-name exclusions.`
    )
  }
  sections.push(
    `## Existing and already-proposed ${kind} names\n${input.existingNames.length ? input.existingNames.map((name) => `- ${name}`).join('\n') : '- None'}`
  )
  sections.push(
    `## Full interview transcript\n${input.transcript.length ? renderTranscript(input.transcript) : '(No interview messages.)'}`
  )
  sections.push('Respond with only the JSON object.')
  return { systemPrompt, userPrompt: sections.join('\n\n') }
}
