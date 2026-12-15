import { describe, expect, it } from 'vitest'
import { CAMERA_MOVES, cameraMoveIdSchema, transitionPrompt } from './camera-moves'

describe('camera moves', () => {
  it('defines 17 unique, complete moves accepted by the schema', () => {
    expect(CAMERA_MOVES).toHaveLength(17)
    expect(new Set(CAMERA_MOVES.map(({ id }) => id))).toHaveLength(17)
    for (const move of CAMERA_MOVES) {
      expect(move.label).not.toBe('')
      expect(move.description).not.toBe('')
      expect(move.phrase).not.toBe('')
      expect(cameraMoveIdSchema.parse(move.id)).toBe(move.id)
    }
  })

  it('opens with the move phrase and pins both endpoint frames', () => {
    for (const move of CAMERA_MOVES) {
      const prompt = transitionPrompt(move.id)
      expect(prompt).toContain(move.phrase)
      expect(prompt).toContain('begin exactly on the provided first frame')
    }
  })
})
