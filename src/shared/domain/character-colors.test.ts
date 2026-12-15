import { describe, expect, it } from 'vitest'
import {
  autoCharacterColor,
  CHARACTER_COLOR_PALETTE,
  effectiveCharacterColor,
  hexToRgba
} from './character-colors'

describe('character-colors', () => {
  it('auto color is deterministic and drawn from the palette', () => {
    const id = '4f2c9b6e-1a58-4d2e-9f30-6c8f5a7b1d42'
    const first = autoCharacterColor(id)
    expect(autoCharacterColor(id)).toBe(first)
    expect(CHARACTER_COLOR_PALETTE).toContain(first)
  })

  it('distinct ids spread across the palette', () => {
    const colors = new Set(
      Array.from({ length: 40 }, (_, i) =>
        autoCharacterColor(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
      )
    )
    // 40 hashed ids must hit well more than one bucket.
    expect(colors.size).toBeGreaterThan(4)
  })

  it('stored color wins; null and malformed fall back to auto', () => {
    const id = '4f2c9b6e-1a58-4d2e-9f30-6c8f5a7b1d42'
    expect(effectiveCharacterColor({ id, color: '#112233' })).toBe('#112233')
    expect(effectiveCharacterColor({ id, color: null })).toBe(autoCharacterColor(id))
    expect(effectiveCharacterColor({ id, color: 'red' })).toBe(autoCharacterColor(id))
  })

  it('hexToRgba converts channels', () => {
    expect(hexToRgba('#ff8000', 0.25)).toBe('rgba(255, 128, 0, 0.25)')
  })
})
