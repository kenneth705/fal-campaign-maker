import { bgr24ToPlanarFloat } from './geometry'

export const SFACE_INPUT_SIZE = 112
export const SFACE_EMBEDDING_SIZE = 128

export function buildSfaceInput(patch: Uint8Array): Float32Array {
  return bgr24ToPlanarFloat(patch, SFACE_INPUT_SIZE, SFACE_INPUT_SIZE)
}

export function normalizeEmbedding(raw: Float32Array): Float32Array {
  let squaredMagnitude = 0
  for (const value of raw) squaredMagnitude += value * value
  const magnitude = Math.sqrt(squaredMagnitude)
  if (magnitude === 0) throw new Error('zero-magnitude embedding')

  const normalized = new Float32Array(raw.length)
  for (let index = 0; index < raw.length; index += 1) {
    normalized[index] = raw[index]! / magnitude
  }
  return normalized
}
