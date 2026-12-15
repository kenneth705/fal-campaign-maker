import { expect, it } from 'vitest'
import type { ProductionOperation } from '@shared/domain/production-operations'
import type { VoiceWithRevisions } from '@shared/domain/voices'
import { recoverVoiceCasting } from './castingRecovery'

it('reloads unpaid remaining proposals and only currently assigned voice rationales', () => {
  const operations = [
    {
      kind: 'voice-casting-apply',
      targetId: 'a',
      status: 'ready',
      result: { voiceId: 'v', rationale: 'Calm fits A.' }
    },
    {
      kind: 'voice-casting-apply',
      targetId: 'b',
      status: 'ready',
      result: { voiceId: 'old', rationale: 'Stale rationale' }
    },
    {
      kind: 'voice-casting',
      status: 'ready',
      result: {
        plan: [
          {
            characterId: 'a',
            characterName: 'A',
            choice: 'existing',
            voiceId: 'v',
            rationale: 'Calm fits A.'
          },
          {
            characterId: 'c',
            characterName: 'C',
            choice: 'design',
            designPrompt: 'Warm tenor',
            rationale: 'Warmth fits C.'
          }
        ],
        skipped: []
      }
    }
  ] as unknown as ProductionOperation[]
  const voices = [
    { voice: { id: 'v', assignedCharacterIds: ['a'] } },
    { voice: { id: 'new', assignedCharacterIds: ['b'] } }
  ] as VoiceWithRevisions[]
  const saved = recoverVoiceCasting(operations, voices)
  expect(saved.plan?.plan.map((entry) => entry.characterId)).toEqual(['c'])
  expect(saved.rationale).toEqual({ a: 'Calm fits A.' })
})
