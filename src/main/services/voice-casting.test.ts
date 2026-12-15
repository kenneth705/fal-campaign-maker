import { describe, expect, it } from 'vitest'
import { llmVoiceCastingSchema } from '@shared/domain/voices'
import {
  deriveSpeakingCharacterIds,
  resolveUniqueName,
  resolveVoiceCastingPlan,
  selectVoiceCastingCandidates
} from './voice-casting'

const characters = [
  { id: 'mara-id', name: 'Mara Voss', description: 'A guarded courier.', voiceProfile: null },
  { id: 'rob-id', name: 'Rob', description: 'A tired detective.', voiceProfile: null },
  { id: 'ann-id', name: 'Ann', description: 'A witness.', voiceProfile: null },
  { id: 'anna-id', name: 'Anna', description: 'A reporter.', voiceProfile: null }
]

describe('llmVoiceCastingSchema', () => {
  it('accepts valid existing and designed voice castings', () => {
    expect(
      llmVoiceCastingSchema.parse({
        castings: [
          {
            characterName: 'Mara Voss',
            choice: 'existing',
            voiceName: 'Night Courier',
            rationale: 'A restrained contralto fits the guarded lead.'
          },
          {
            characterName: 'Rob',
            choice: 'design',
            designPrompt: 'Weathered middle-aged masculine baritone, low energy, Boston accent',
            rationale: 'A worn baritone supports the detective carrying the case.'
          }
        ]
      }).castings
    ).toHaveLength(2)
  })

  it('rejects missing or blank fields required by each choice', () => {
    expect(
      llmVoiceCastingSchema.safeParse({
        castings: [
          {
            characterName: 'Mara',
            choice: 'existing',
            voiceName: '   ',
            rationale: 'Reason.'
          }
        ]
      }).success
    ).toBe(false)
    expect(
      llmVoiceCastingSchema.safeParse({
        castings: [
          {
            characterName: 'Rob',
            choice: 'design',
            designPrompt: '',
            rationale: 'Reason.'
          }
        ]
      }).success
    ).toBe(false)
  })
})

describe('voice casting candidate derivation', () => {
  it('finds mixed-case production speakers without casting silent characters, prose signs or narration', () => {
    expect(
      deriveSpeakingCharacterIds(
        [
          { id: 'pushti', name: 'Pushti' },
          { id: 'latoya', name: 'Latoya Comfort' },
          { id: 'jasmine', name: 'Jasmine' },
          { id: 'narrator', name: 'Narrator' }
        ],
        [
          {
            dialogue:
              'Pushti: Keep the leaves whole.\nJasmine: Pick precisely.\nNarrator: Time passes.',
            monologue: null,
            video_prompt: ''
          },
          { dialogue: null, monologue: null, video_prompt: 'Latoya Comfort: "The Final Picture"' }
        ],
        new Set()
      )
    ).toEqual(new Set(['pushti', 'jasmine']))
  })
  it('finds dialogue and monologue labels while excluding reserved narration labels', () => {
    const ids = deriveSpeakingCharacterIds(
      characters,
      [
        {
          dialogue: "MARA VOSS (O.S.): Don't open it.\nNARRATOR: The rain keeps falling.",
          monologue: null,
          video_prompt: ''
        },
        {
          dialogue: 'V.O.: The city remembers.',
          monologue: 'ROB: I should have stayed home.',
          video_prompt: ''
        },
        {
          dialogue: null,
          monologue: 'NARRATOR: Nobody sees the signal.',
          video_prompt: ''
        }
      ],
      new Set()
    )
    expect(ids).toEqual(new Set(['mara-id', 'rob-id']))
  })

  it('includes approved onboarding speakers and removes assigned candidates', () => {
    const speaking = deriveSpeakingCharacterIds(characters, [], new Set(['rob-id']))
    const selected = selectVoiceCastingCandidates(characters, speaking, new Set(['rob-id']))
    expect(selected).toEqual({ candidates: [], skipped: [] })
  })

  it('still non-clobber-checks explicit ids and reports unknown ids', () => {
    const selected = selectVoiceCastingCandidates(characters, new Set(), new Set(['rob-id']), [
      'rob-id',
      'mara-id',
      'missing-id'
    ])
    expect(selected.candidates.map(({ id }) => id)).toEqual(['mara-id'])
    expect(selected.skipped).toEqual([
      { characterName: 'Rob', reason: 'already has a voice' },
      { characterName: 'missing-id', reason: 'character was not found in this project' }
    ])
  })
})

describe('voice casting name resolution', () => {
  it('prefers exact matches, accepts unique containment, and rejects ambiguous names', () => {
    expect(resolveUniqueName('MARA-VOSS (V.O.)', characters).item?.id).toBe('mara-id')
    expect(resolveUniqueName('Rob', characters).item?.id).toBe('rob-id')
    expect(resolveUniqueName('An', characters)).toMatchObject({ item: null })
    expect(resolveUniqueName('Missing', characters)).toMatchObject({
      item: null,
      reason: 'name does not match any item'
    })
  })

  it('resolves ids into the plan and makes unresolved model names explicit skips', () => {
    const voices = [
      {
        voice: {
          id: '10000000-0000-4000-8000-000000000001',
          projectId: '10000000-0000-4000-8000-000000000002',
          name: 'Night Courier',
          description: '',
          assignedCharacterIds: [],
          activeRevisionId: null,
          createdAt: '',
          updatedAt: ''
        },
        revisions: []
      }
    ]
    const result = resolveVoiceCastingPlan(characters, voices, {
      castings: [
        {
          characterName: 'Mara-Voss',
          choice: 'existing',
          voiceName: 'Night Courier voice',
          rationale: 'The low voice fits the guarded courier.'
        },
        {
          characterName: 'Rob',
          choice: 'existing',
          voiceName: 'Missing voice',
          rationale: 'The texture fits the detective.'
        },
        {
          characterName: 'Ghost',
          choice: 'design',
          designPrompt: 'Quiet elderly tenor',
          rationale: 'The quiet voice fits the unseen observer.'
        }
      ]
    })
    expect(result.plan[0]).toMatchObject({
      characterId: 'mara-id',
      voiceId: '10000000-0000-4000-8000-000000000001'
    })
    expect(result.skipped).toContainEqual(
      expect.objectContaining({
        characterName: 'Rob',
        reason: expect.stringContaining('could not resolve voice')
      })
    )
    expect(result.skipped).toContainEqual(
      expect.objectContaining({
        characterName: 'Ghost',
        reason: expect.stringContaining('could not resolve character')
      })
    )
  })
})
