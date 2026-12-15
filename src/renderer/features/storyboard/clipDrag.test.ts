import { describe, expect, it } from 'vitest'
import { CLIP_DRAG_TYPE, isClipDrag } from './StoryboardClipCard'

/** Minimal stand-in: only `types` is readable during dragover. */
function dataTransfer(types: string[]): DataTransfer {
  return { types } as unknown as DataTransfer
}

describe('isClipDrag', () => {
  it('accepts a drag that carries the board card marker', () => {
    expect(isClipDrag(dataTransfer([CLIP_DRAG_TYPE, 'text/plain']))).toBe(true)
  })

  it('refuses a Finder file drop and anything else without the marker', () => {
    expect(isClipDrag(dataTransfer(['Files']))).toBe(false)
    expect(isClipDrag(dataTransfer(['text/plain']))).toBe(false)
    expect(isClipDrag(dataTransfer([]))).toBe(false)
    expect(isClipDrag(null)).toBe(false)
  })
})
