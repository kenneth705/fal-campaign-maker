import { z } from 'zod'

export const IDENTITY_MODEL_VERSION = 'yunet-2023mar+sface-2021dec@1'

/** OpenCV's documented SFace cosine threshold for matching the same identity. */
export const COSINE_MATCH_THRESHOLD = 0.363

export const embeddingStatusSchema = z.enum(['ok', 'no_face_detected', 'failed'])

export const takeIdentityStatusSchema = z.enum([
  'scored',
  'no_face_reference',
  'no_face_detected',
  'failed'
])

export const takeIdentityScoreSchema = z.object({
  takeId: z.string(),
  entityId: z.string(),
  status: takeIdentityStatusSchema,
  score: z.number().nullable(),
  meanScore: z.number().nullable(),
  frameScores: z.array(z.number().nullable()).default([]),
  modelVersion: z.string(),
  updatedAt: z.string()
})

export type EmbeddingStatus = z.infer<typeof embeddingStatusSchema>
export type TakeIdentityStatus = z.infer<typeof takeIdentityStatusSchema>
export type TakeIdentityScore = z.infer<typeof takeIdentityScoreSchema>

export const identityQcEventSchema = z.object({
  projectId: z.string().uuid(),
  clipSlotId: z.string(),
  takeId: z.string(),
  scores: z.array(takeIdentityScoreSchema)
})

export type IdentityQcEvent = z.infer<typeof identityQcEventSchema>

const EMBEDDING_FLOAT_COUNT = 128
const FLOAT32_BYTE_COUNT = 4

export function aggregateFrameScores(frameBestScores: Array<number | null>): {
  score: number | null
  meanScore: number | null
} {
  const scores = frameBestScores.filter((value): value is number => value !== null)
  if (scores.length === 0) return { score: null, meanScore: null }

  return {
    score: Math.max(...scores),
    meanScore: scores.reduce((sum, value) => sum + value, 0) / scores.length
  }
}

export function embeddingToBytes(embedding: Float32Array): Uint8Array {
  if (embedding.length !== EMBEDDING_FLOAT_COUNT) {
    throw new Error(`Expected ${EMBEDDING_FLOAT_COUNT} embedding floats, got ${embedding.length}`)
  }

  const bytes = new Uint8Array(EMBEDDING_FLOAT_COUNT * FLOAT32_BYTE_COUNT)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let index = 0; index < embedding.length; index += 1) {
    view.setFloat32(index * FLOAT32_BYTE_COUNT, embedding[index]!, true)
  }
  return bytes
}

export function embeddingFromBytes(bytes: Uint8Array): Float32Array {
  const expectedByteLength = EMBEDDING_FLOAT_COUNT * FLOAT32_BYTE_COUNT
  if (bytes.byteLength !== expectedByteLength) {
    throw new Error(`Expected ${expectedByteLength} embedding bytes, got ${bytes.byteLength}`)
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const embedding = new Float32Array(EMBEDDING_FLOAT_COUNT)
  for (let index = 0; index < embedding.length; index += 1) {
    embedding[index] = view.getFloat32(index * FLOAT32_BYTE_COUNT, true)
  }
  return embedding
}

/** Computes a dot product; both inputs must already be L2-normalized. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) {
    throw new Error(`Embedding length mismatch: ${a.length} !== ${b.length}`)
  }

  let dot = 0
  for (let index = 0; index < a.length; index += 1) dot += a[index]! * b[index]!
  return dot
}
