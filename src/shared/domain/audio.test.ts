import { describe, expect, it } from 'vitest'
import { audioPlacementSchema, audioPreferenceSchema } from './audio'

const id = (suffix: string) => `00000000-0000-4000-8000-${suffix.padStart(12, '0')}`

describe('audio domain schemas', () => {
  it('accepts semantic targets and bounded mix controls', () => {
    expect(
      audioPlacementSchema.parse({
        id: id('1'),
        projectId: id('2'),
        target: {
          kind: 'range',
          startClipSlotId: id('3'),
          endClipSlotId: id('4')
        },
        assetId: id('5'),
        trimStartSeconds: 0,
        trimEndSeconds: null,
        loop: true,
        volume: 0.5,
        fadeInSeconds: 1,
        fadeOutSeconds: 2,
        orderKey: 'a0',
        createdAt: '2026-08-02T12:00:00.000Z',
        updatedAt: '2026-08-02T12:00:00.000Z'
      }).target.kind
    ).toBe('range')
    expect(audioPreferenceSchema.options).toEqual(['model-audio', 'replacement', 'mix', 'muted'])
  })

  it('rejects invalid volume and negative trim/fades', () => {
    const base = {
      id: id('1'),
      projectId: id('2'),
      target: { kind: 'project' as const },
      assetId: id('5'),
      trimStartSeconds: 0,
      trimEndSeconds: null,
      loop: false,
      volume: 1,
      fadeInSeconds: 0,
      fadeOutSeconds: 0,
      orderKey: 'a0',
      createdAt: '2026-08-02T12:00:00.000Z',
      updatedAt: '2026-08-02T12:00:00.000Z'
    }
    expect(audioPlacementSchema.safeParse({ ...base, volume: 1.1 }).success).toBe(false)
    expect(audioPlacementSchema.safeParse({ ...base, trimStartSeconds: -1 }).success).toBe(false)
    expect(audioPlacementSchema.safeParse({ ...base, fadeOutSeconds: -1 }).success).toBe(false)
  })
})
