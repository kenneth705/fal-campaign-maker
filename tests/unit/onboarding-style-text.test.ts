import { describe, expect, it } from 'vitest'
import { buildStyleText } from '@main/services/onboarding/service'

describe('onboarding style text', () => {
  it('is pure and deterministic', () => {
    const input = {
      visualStyle: 'Painterly stop motion',
      styleKeywords: ['paper texture', 'warm shadows'],
      tone: 'Tender'
    }
    expect(buildStyleText(input)).toBe(buildStyleText(input))
    expect(buildStyleText(input)).toBe(
      'Visual direction: Painterly stop motion. Style keywords: paper texture, warm shadows. Tone: Tender.'
    )
  })

  it('degrades to an empty style layer when all fields are empty', () => {
    expect(buildStyleText({ visualStyle: '', styleKeywords: [], tone: '' })).toBe('')
  })
})
