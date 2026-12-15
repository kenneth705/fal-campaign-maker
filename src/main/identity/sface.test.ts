import { describe, expect, it } from 'vitest'
import { buildSfaceInput, normalizeEmbedding, SFACE_INPUT_SIZE } from './sface'

describe('buildSfaceInput', () => {
  it('packs BGR pixels into B, G, R planes', () => {
    const patch = new Uint8Array(SFACE_INPUT_SIZE * SFACE_INPUT_SIZE * 3)
    patch.set([1, 2, 3, 4, 5, 6])
    const input = buildSfaceInput(patch)
    const planeSize = SFACE_INPUT_SIZE * SFACE_INPUT_SIZE

    expect(Array.from(input.slice(0, 2))).toEqual([1, 4])
    expect(Array.from(input.slice(planeSize, planeSize + 2))).toEqual([2, 5])
    expect(Array.from(input.slice(planeSize * 2, planeSize * 2 + 2))).toEqual([3, 6])
  })
})

describe('normalizeEmbedding', () => {
  it('returns an embedding with unit L2 magnitude', () => {
    const normalized = normalizeEmbedding(new Float32Array([3, 4]))
    expect(normalized[0]).toBeCloseTo(0.6)
    expect(normalized[1]).toBeCloseTo(0.8)
    expect(Math.hypot(...normalized)).toBeCloseTo(1)
  })

  it('rejects a zero vector', () => {
    expect(() => normalizeEmbedding(new Float32Array(128))).toThrow('zero-magnitude embedding')
  })
})
