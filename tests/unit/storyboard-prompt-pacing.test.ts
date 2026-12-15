import { describe, expect, it } from 'vitest'
import {
  buildBreakdownPrompts,
  buildPlanningPrompts,
  buildSceneCardPrompts,
  type PromptContext
} from '@main/services/storyboard-prompt'
import { COVERAGE_PACING_GUIDANCE } from '@shared/domain/storyboard'

const context: PromptContext = {
  projectStyleText: '',
  defaults: {},
  entities: []
}

describe('storyboard breakdown coverage pacing guidance', () => {
  it.each([
    { name: 'initial', revision: undefined },
    {
      name: 'revision',
      revision: { currentBreakdownJson: '{"acts":[]}', feedback: 'Tighten the opening.' }
    }
  ])('injects the doctrine into the $name breakdown prompt', ({ revision }) => {
    const prompts = buildBreakdownPrompts({
      ...context,
      story: 'A lighthouse keeper sees an impossible signal.',
      ...(revision ? { revision } : {})
    })

    expect(prompts.userPrompt).toContain('## Clip pacing (coverage doctrine)')
    expect(prompts.userPrompt).toContain(COVERAGE_PACING_GUIDANCE)
  })

  it('does not leak the doctrine into planning or scene-card prompts', () => {
    const planning = buildPlanningPrompts({
      ...context,
      story: 'A lighthouse keeper sees an impossible signal.',
      transcript: []
    })
    const sceneCard = buildSceneCardPrompts({
      ...context,
      scene: { title: 'The signal', description: 'A beacon answers from the sea.' },
      eligibleClips: [
        {
          index: 1,
          title: 'Answering flash',
          videoPrompt: 'The keeper watches a distant flash answer the beacon.',
          characters: []
        }
      ]
    })

    expect(planning.userPrompt).not.toContain('## Clip pacing (coverage doctrine)')
    expect(sceneCard.userPrompt).not.toContain('## Clip pacing (coverage doctrine)')
  })
})
