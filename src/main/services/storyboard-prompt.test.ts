import { describe, expect, it } from 'vitest'
import {
  buildBreakdownPrompts,
  buildEnhancePrompts,
  buildPlanningPrompts
} from './storyboard-prompt'
import {
  COVERAGE_PACING_GUIDANCE,
  INTERNAL_MONOLOGUE_GUIDANCE
} from '@shared/domain/storyboard'

const minimalBreakdownPrompt = (story: string) =>
  `## Clip pacing (coverage doctrine)\n${COVERAGE_PACING_GUIDANCE}\n\n## Internal monologue\n${INTERNAL_MONOLOGUE_GUIDANCE}\n\n## Story\n${story}`

describe('buildBreakdownPrompts', () => {
  it('includes style, defaults, rosters, story, and the JSON contract', () => {
    const result = buildBreakdownPrompts({
      story: 'A courier crosses a flooded city.',
      projectStyleText: 'Painterly neo-noir',
      defaults: { durationSeconds: 6, aspectRatio: '9:16' },
      entities: [
        { name: 'Mara', type: 'character', description: 'A determined courier' },
        { name: 'Old Harbor', type: 'location', description: 'A storm-battered port' },
        { name: 'Brass Key', type: 'prop', description: 'A salt-worn key with a split bow' }
      ]
    })

    expect(result.systemPrompt).toContain('Respond with ONLY a single JSON object')
    expect(result.systemPrompt).toContain('"videoPrompt": "string"')
    expect(result.systemPrompt).toContain('"props": ["string"]')
    expect(result.systemPrompt).toContain(
      'List significant objects visible in the shot in "props" by their exact Known-props names.'
    )
    expect(result.userPrompt).toContain('## Project style guidance\nPainterly neo-noir')
    expect(result.userPrompt).toContain('Target clip duration: 6 seconds. Aspect ratio: 9:16.')
    expect(result.userPrompt).toContain('## Known characters\n- Mara: A determined courier')
    expect(result.userPrompt).toContain('## Known locations\n- Old Harbor: A storm-battered port')
    expect(result.userPrompt).toContain(
      '## Known props\n- Brass Key: A salt-worn key with a split bow'
    )
    expect(result.userPrompt).toContain('## Story\nA courier crosses a flooded city.')
  })

  it('omits empty optional sections', () => {
    const result = buildBreakdownPrompts({
      story: 'Only the story.',
      projectStyleText: '   ',
      defaults: {},
      entities: []
    })

    expect(result.userPrompt).toBe(minimalBreakdownPrompt('Only the story.'))
  })

  it('injects model prompting guides and screenwriting guidance as sections', () => {
    const result = buildBreakdownPrompts({
      story: 'A courier crosses a flooded city.',
      projectStyleText: '',
      defaults: {},
      entities: [],
      screenwritingGuidance: 'Enter late, leave early.',
      videoModel: { name: 'Seedance 2.0', guide: 'Dense cinematic prose.' },
      imageModel: { name: 'FLUX 2 Pro', guide: 'Flowing natural-language paragraphs.' }
    })

    expect(result.userPrompt).toContain('## Screenwriting guidance')
    expect(result.userPrompt).toContain('Enter late, leave early.')
    expect(result.userPrompt).toContain('## Video model prompting guide (Seedance 2.0)')
    expect(result.userPrompt).toContain('Every videoPrompt you write will be sent to Seedance 2.0')
    expect(result.userPrompt).toContain('Dense cinematic prose.')
    expect(result.userPrompt).toContain('## Image model prompting guide (FLUX 2 Pro)')
    expect(result.userPrompt).toContain('Every imagePrompt you write will be sent to FLUX 2 Pro')
    // Sections come before the story so they read as context, not content.
    expect(result.userPrompt.indexOf('## Screenwriting guidance')).toBeLessThan(
      result.userPrompt.indexOf('## Story')
    )
    expect(result.systemPrompt).toContain('never reproduce guide text verbatim')
  })

  // The 5-second trap this contract answers: durationSeconds was optional with
  // no target, models omitted it, and every clip fell back to the endpoint
  // default (Minimax h3: 5s). Durations are now REQUIRED and estimated from
  // content, bounded by the target model's real limits.
  describe('duration contract', () => {
    it('requires durationSeconds and states the estimation rules', () => {
      const result = buildBreakdownPrompts({
        story: 'A story.',
        projectStyleText: '',
        defaults: {},
        entities: []
      })
      expect(result.systemPrompt).toContain(
        '"durationSeconds": number (REQUIRED — estimated seconds this shot needs)'
      )
      expect(result.systemPrompt).toContain('durationSeconds is REQUIRED on every clip')
      expect(result.systemPrompt).toContain('one second per 2.5 words')
      expect(result.systemPrompt).toContain('never give every clip the same number')
    })

    it('renders the video model limits as a hard constraint', () => {
      const result = buildBreakdownPrompts({
        story: 'A story.',
        projectStyleText: '',
        defaults: {},
        entities: [],
        videoDurationLimits: { min: 5, max: 15, integer: true }
      })
      expect(result.userPrompt).toContain(
        "HARD LIMIT: every clip's durationSeconds must be between 5 and 15 seconds, whole numbers only"
      )
    })

    it('renders one-sided limits and omits the line without limits', () => {
      const minOnly = buildBreakdownPrompts({
        story: 'A story.',
        projectStyleText: '',
        defaults: {},
        entities: [],
        videoDurationLimits: { min: 3, integer: false }
      })
      expect(minOnly.userPrompt).toContain('must be at least 3 seconds —')

      const none = buildBreakdownPrompts({
        story: 'Only the story.',
        projectStyleText: '',
        defaults: {},
        entities: []
      })
      expect(none.userPrompt).toBe(minimalBreakdownPrompt('Only the story.'))
    })

    it('lets a revision add durations to clips that lack them', () => {
      const result = buildBreakdownPrompts({
        story: 'A story.',
        projectStyleText: '',
        defaults: {},
        entities: [],
        revision: { currentBreakdownJson: '{"acts":[]}', feedback: 'Tighten act one.' }
      })
      expect(result.userPrompt).toContain(
        'a clip missing durationSeconds must be given one'
      )
      expect(result.userPrompt).toContain('EXPAND toward a runtime target')
    })
  })

  describe('film length budget', () => {
    it('omits the budget section when no target is set', () => {
      const result = buildBreakdownPrompts({
        story: 'A story.',
        projectStyleText: '',
        defaults: {},
        entities: []
      })

      expect(result.userPrompt).not.toContain('## Film length budget')
    })

    it('spells out the runtime, clip range, tolerance, and precedence', () => {
      const result = buildBreakdownPrompts({
        story: 'A story.',
        projectStyleText: '',
        defaults: {},
        entities: [],
        targetFilmDurationSeconds: 1710
      })

      expect(result.userPrompt).toContain('## Film length budget')
      expect(result.userPrompt).toContain('28 minutes 30 seconds')
      expect(result.userPrompt).toContain('roughly 114–214 clips')
      expect(result.userPrompt).toContain('between 1539 and 1881 seconds')
      expect(result.userPrompt).toContain('THIS BUDGET WINS')
      expect(result.userPrompt.indexOf('## Film length budget')).toBeLessThan(
        result.userPrompt.indexOf('## Story')
      )
    })
  })

  it('skips guide sections whose text is blank', () => {
    const result = buildBreakdownPrompts({
      story: 'Only the story.',
      projectStyleText: '',
      defaults: {},
      entities: [],
      screenwritingGuidance: '  ',
      videoModel: { name: 'Seedance 2.0', guide: '   ' }
    })

    expect(result.userPrompt).toBe(minimalBreakdownPrompt('Only the story.'))
  })
})

describe('buildPlanningPrompts', () => {
  it('includes screenwriting guidance and model guides with planning framing', () => {
    const result = buildPlanningPrompts({
      story: 'A courier crosses a flooded city.',
      projectStyleText: '',
      defaults: {},
      entities: [],
      screenwritingGuidance: 'Enter late, leave early.',
      videoModel: { name: 'Seedance 2.0', guide: 'Dense cinematic prose.' },
      imageModel: { name: 'FLUX 2 Pro', guide: 'Flowing natural-language paragraphs.' },
      transcript: []
    })

    expect(result.userPrompt).toContain('## Screenwriting guidance')
    expect(result.userPrompt).toContain('Enter late, leave early.')
    // Planning framing (discuss + example), not the breakdown authoring framing.
    expect(result.userPrompt).toContain('## Video model prompting guide (Seedance 2.0)')
    expect(result.userPrompt).toContain("The project's clips will render on Seedance 2.0")
    expect(result.userPrompt).toContain('Dense cinematic prose.')
    expect(result.userPrompt).not.toContain('Every videoPrompt you write will be sent to')
  })

  it('instructs model confirmation, an example prompt, dialogue planning, and the reply budget', () => {
    const result = buildPlanningPrompts({
      story: 'A courier crosses a flooded city.',
      projectStyleText: '',
      defaults: {},
      entities: [],
      transcript: []
    })

    expect(result.systemPrompt).toContain('Confirm the production target')
    expect(result.systemPrompt).toContain('Name the model in your first message')
    expect(result.systemPrompt).toContain('fenced code block')
    expect(result.systemPrompt).toContain('Interrogate the story like a script editor')
    expect(result.systemPrompt).toContain('dialogue field')
    expect(result.systemPrompt).toContain('under 450 words')
    expect(result.systemPrompt).toContain('NO headings')
    expect(result.userPrompt).toContain('## Task')
    expect(result.userPrompt).toContain('confirm the target video model')
  })

  it('continues the conversation on later turns', () => {
    const result = buildPlanningPrompts({
      story: 'A courier crosses a flooded city.',
      projectStyleText: '',
      defaults: {},
      entities: [],
      transcript: [
        { role: 'assistant', text: 'Two acts. Who is the courier?' },
        { role: 'user', text: 'The courier is Mara.' }
      ]
    })

    expect(result.userPrompt).toContain('## Conversation so far')
    expect(result.userPrompt).toContain('You: Two acts. Who is the courier?')
    expect(result.userPrompt).toContain('User: The courier is Mara.')
    expect(result.userPrompt).toContain("respond to the user's last message")
  })
})

describe('dialogue and monologue contract', () => {
  it('is in the breakdown JSON contract and clip rules', () => {
    const result = buildBreakdownPrompts({
      story: 'A story.',
      projectStyleText: '',
      defaults: {},
      entities: []
    })

    expect(result.systemPrompt).toContain('"dialogue": "string (optional)"')
    expect(result.systemPrompt).toContain('"monologue": "string (optional)"')
    expect(result.systemPrompt).toContain('formatted "NAME: line"')
    expect(result.systemPrompt).toContain('Do NOT copy dialogue lines into videoPrompt')
    expect(result.systemPrompt).toContain('Never copy monologue into videoPrompt')
    expect(result.userPrompt).toContain(
      `## Internal monologue\n${INTERNAL_MONOLOGUE_GUIDANCE}`
    )
  })

  it('is part of the reproduce-exactly revision contract', () => {
    const result = buildBreakdownPrompts({
      story: 'A story.',
      projectStyleText: '',
      defaults: {},
      entities: [],
      revision: { currentBreakdownJson: '{"acts":[]}', feedback: 'Tighten act one.' }
    })

    expect(result.userPrompt).toContain(
      'identical titles, prompts, dialogue, monologue, imageRole, characters, locations, props, and durations'
    )
  })
})

// The field failure this rewrite answers: the note "zoom into Mrs. Glass's pulse"
// over a shot of a man in bed came back as a shot set in an alleyway. These
// assertions pin that the INSTRUCTIONS are present and ordered — whether the
// model obeys them is a live judgement, not something a test can settle.
describe('buildEnhancePrompts', () => {
  const GUIDE = 'Write one flowing sentence. Example: "A neon alleyway, rain sheeting down…"'
  const build = (note: string, guide = GUIDE) =>
    buildEnhancePrompts({ note, videoModel: { name: 'Seedance 2.5', guide } })

  it('names the target model and includes its guide, delimited', () => {
    const { systemPrompt } = build('slow push in')
    expect(systemPrompt).toContain('Seedance 2.5')
    expect(systemPrompt).toContain('<model_prompt_guide>')
    expect(systemPrompt).toContain(GUIDE)
    expect(systemPrompt).toContain('</model_prompt_guide>')
  })

  it('demotes the guide to FORM so its examples cannot supply content', () => {
    // The guide is full of fully-realized example prompts; read as "the house
    // style" it out-votes a nine-word note.
    const { systemPrompt } = build('slow push in')
    expect(systemPrompt).toContain('FORM: sentence shape')
    expect(systemPrompt).toContain('never a source of subjects, settings, or action')
  })

  it('states every hard prohibition', () => {
    const { systemPrompt } = build('slow push in')
    expect(systemPrompt).toContain('NO new or changed location')
    expect(systemPrompt).toContain('NO new, removed, or renamed characters')
    expect(systemPrompt).toContain('NO new actions')
    expect(systemPrompt).toContain('NO changed blocking')
    expect(systemPrompt).toContain('NO second shot, cut, or transition')
    expect(systemPrompt).toContain('NO dialogue, voiceover, sound')
  })

  it('bounds the length and protects a thin note', () => {
    const { systemPrompt } = build('slow push in')
    expect(systemPrompt).toContain("twice the note's word count")
    expect(systemPrompt).toContain('plus 40 words')
    expect(systemPrompt).toContain('A thin note stays thin')
  })

  it('protects @Name tokens exactly, since they bind reference images', () => {
    const { systemPrompt } = build('he turns to @Rob')
    expect(systemPrompt).toContain(
      'same spelling, same capitalisation, same spacing, same count'
    )
    expect(systemPrompt).toContain('Never introduce an @Name that is not in the note')
  })

  it('demands bare prose out, with no fence or preamble', () => {
    const { systemPrompt } = build('slow push in')
    expect(systemPrompt).toContain('No preamble')
    expect(systemPrompt).toContain('no code fence')
  })

  it('puts the prohibitions AFTER the guide', () => {
    // Recency: the rules have to be the last thing before the note, or the
    // guide's examples win. This ordering is the fix, not decoration.
    const { systemPrompt } = build('slow push in')
    expect(systemPrompt.indexOf('</model_prompt_guide>')).toBeLessThan(
      systemPrompt.indexOf('YOU MAY NOT ADD ANYTHING ELSE')
    )
  })

  it('wraps the note and puts it last in the user message', () => {
    const note = "zoom into Mrs. Glass's pulse"
    const { userPrompt } = build(note)
    expect(userPrompt).toContain(`<shot_note>\n${note}\n</shot_note>`)
    expect(userPrompt.trimEnd().endsWith('</shot_note>')).toBe(true)
  })

  it('never sends project style', () => {
    // Storyboard video generation already layers project style in at generation
    // time, so repeating it here buys nothing — and a style block that names a
    // setting is exactly what relocates a shot.
    const { systemPrompt, userPrompt } = build('slow push in')
    expect(systemPrompt).not.toContain('PROJECT STYLE')
    expect(userPrompt).not.toContain('PROJECT STYLE')
  })

  it('omits the guide section when the family has no guide, keeping the rules', () => {
    const { systemPrompt } = build('slow push in', '   ')
    expect(systemPrompt).not.toContain('<model_prompt_guide>')
    expect(systemPrompt).toContain('NO new or changed location')
    expect(systemPrompt).toContain('A thin note stays thin')
  })
})
