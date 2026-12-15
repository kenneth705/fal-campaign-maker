import { describe, expect, it } from 'vitest'
import type { StoryboardDraft } from '@shared/domain/storyboard'
import { StoryboardBreakdown } from './breakdown'

const draftWithMonologue = (monologue: string | null): StoryboardDraft => ({
  id: '00000000-0000-4000-8000-000000000001',
  projectId: '00000000-0000-4000-8000-000000000002',
  status: 'ready',
  sourceStory: 'A memory returns.',
  modelId: 'test/model',
  error: null,
  createdAt: '2026-08-30T00:00:00.000Z',
  updatedAt: '2026-08-30T00:00:00.000Z',
  appliedAt: null,
  usage: null,
  planningSessionId: null,
  revisionFeedback: null,
  targetFilmDurationSeconds: null,
  revisedFromDraftId: null,
  videoFamilyId: null,
  acts: [
    {
      id: '00000000-0000-4000-8000-000000000003',
      draftId: '00000000-0000-4000-8000-000000000001',
      title: 'Act One',
      summary: '',
      orderKey: 'a0',
      appliedActId: null,
      scenes: [
        {
          id: '00000000-0000-4000-8000-000000000004',
          actId: '00000000-0000-4000-8000-000000000003',
          title: 'Room',
          description: '',
          orderKey: 'a0',
          appliedSceneId: null,
          clips: [
            {
              id: '00000000-0000-4000-8000-000000000005',
              sceneId: '00000000-0000-4000-8000-000000000004',
              orderKey: 'a0',
              title: 'Remembering',
              videoPrompt: 'Mara watches rain cross the window.',
              imagePrompt: 'Mara at a rain-streaked window.',
              videoPromptDocument: {
                version: 1,
                nodes: [{ type: 'text', text: 'Mara watches rain cross the window.' }]
              },
              imagePromptDocument: {
                version: 1,
                nodes: [{ type: 'text', text: 'Mara at a rain-streaked window.' }]
              },
              imageRole: 'first-frame',
              dialogue: null,
              monologue,
              durationSeconds: 6,
              entityTags: [{ name: 'Brass Key', entityType: 'prop', entityId: null }],
              edited: false,
              imageStatus: 'none',
              imageJobId: null,
              imageAssetRevisionId: null,
              confirmedImageRevisionId: null,
              imageError: null,
              appliedSlotId: null,
              createdAt: '2026-08-30T00:00:00.000Z',
              updatedAt: '2026-08-30T00:00:00.000Z'
            }
          ]
        }
      ]
    }
  ]
})

describe('StoryboardBreakdown.toLlmShape', () => {
  const breakdown = Object.create(StoryboardBreakdown.prototype) as StoryboardBreakdown

  it('emits monologue only when set', () => {
    expect(
      breakdown.toLlmShape(draftWithMonologue('MARA: I remember the rain.')).acts[0]?.scenes[0]
        ?.clips[0]
    ).toMatchObject({ monologue: 'MARA: I remember the rain.' })
    expect(
      breakdown.toLlmShape(draftWithMonologue(null)).acts[0]?.scenes[0]?.clips[0]
    ).not.toHaveProperty('monologue')
  })

  it('reproduces prop tags in the LLM revision shape', () => {
    expect(
      breakdown.toLlmShape(draftWithMonologue(null)).acts[0]?.scenes[0]?.clips[0]?.props
    ).toEqual(['Brass Key'])
  })
})
