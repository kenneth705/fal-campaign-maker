import { describe, expect, it } from 'vitest'
import { llmClipSchema, storyboardEntityTagSchema } from './storyboard'

describe('storyboard entity tags', () => {
  it('accepts prop tags', () => {
    expect(
      storyboardEntityTagSchema.parse({
        name: 'Brass Key',
        entityType: 'prop',
        entityId: '00000000-0000-4000-8000-000000000001'
      })
    ).toEqual({
      name: 'Brass Key',
      entityType: 'prop',
      entityId: '00000000-0000-4000-8000-000000000001'
    })
  })

  it('accepts clip props and defaults the array when omitted', () => {
    const clip = {
      title: 'The key turns',
      videoPrompt: 'A brass key turns in the lock.',
      imagePrompt: 'A brass key seated in an iron lock.',
      imageRole: 'first-frame' as const,
      characters: [],
      locations: []
    }

    expect(llmClipSchema.parse({ ...clip, props: ['Brass Key'] }).props).toEqual(['Brass Key'])
    expect(llmClipSchema.parse(clip).props).toEqual([])
  })
})
