import { describe, expect, it } from 'vitest'
import {
  aggregateFrameScores,
  cosineSimilarity,
  embeddingFromBytes,
  embeddingToBytes
} from './identity-qc'

describe('aggregateFrameScores', () => {
  it('returns null aggregates when no frame contains a face', () => {
    expect(aggregateFrameScores([null, null])).toEqual({ score: null, meanScore: null })
  })

  it('aggregates only non-null frame scores', () => {
    expect(aggregateFrameScores([0.2, null, 0.8, 0.5])).toEqual({
      score: 0.8,
      meanScore: 0.5
    })
  })

  it('uses the single score for both aggregates', () => {
    expect(aggregateFrameScores([null, 0.4])).toEqual({ score: 0.4, meanScore: 0.4 })
  })
})

describe('embedding blob codec', () => {
  it('round-trips 128 little-endian floats', () => {
    const embedding = Float32Array.from({ length: 128 }, (_, index) => index / 7 - 4)
    expect(embeddingFromBytes(embeddingToBytes(embedding))).toEqual(embedding)
  })

  it('decodes a subarray with a nonzero byte offset', () => {
    const embedding = Float32Array.from({ length: 128 }, (_, index) => index * 0.125)
    const encoded = embeddingToBytes(embedding)
    const container = new Uint8Array(encoded.length + 11)
    container.set(encoded, 7)

    expect(embeddingFromBytes(container.subarray(7, 7 + encoded.length))).toEqual(embedding)
  })
})

describe('cosineSimilarity', () => {
  it('returns one for identical normalized vectors', () => {
    expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0]))).toBe(1)
  })

  it('returns zero for orthogonal normalized vectors', () => {
    expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([0, 1]))).toBe(0)
  })
})
