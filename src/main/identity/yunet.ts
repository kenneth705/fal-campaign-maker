import { bgr24ToPlanarFloat } from './geometry'

export interface DetectedFace {
  box: { x: number; y: number; width: number; height: number }
  landmarks: Array<{ x: number; y: number }>
  score: number
}

export const YUNET_INPUT_SIZE = 640
export const YUNET_SCORE_THRESHOLD = 0.6
export const YUNET_NMS_THRESHOLD = 0.3

interface YunetOutput {
  cls: Float32Array
  obj: Float32Array
  bbox: Float32Array
  kps: Float32Array
  stride: 8 | 16 | 32
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

export function decodeYunetOutputs(
  outputs: YunetOutput[],
  options: { scoreThreshold: number }
): DetectedFace[] {
  const faces: DetectedFace[] = []
  for (const output of outputs) {
    const cols = YUNET_INPUT_SIZE / output.stride
    const rows = cols
    const anchorCount = rows * cols
    if (
      output.cls.length !== anchorCount ||
      output.obj.length !== anchorCount ||
      output.bbox.length !== anchorCount * 4 ||
      output.kps.length !== anchorCount * 10
    ) {
      throw new Error(`Invalid YuNet output dimensions for stride ${output.stride}`)
    }

    for (let index = 0; index < anchorCount; index += 1) {
      const score = Math.sqrt(clamp01(output.cls[index]!) * clamp01(output.obj[index]!))
      if (score < options.scoreThreshold) continue

      const row = Math.floor(index / cols)
      const col = index % cols
      const bboxOffset = index * 4
      const centerX = (col + output.bbox[bboxOffset]!) * output.stride
      const centerY = (row + output.bbox[bboxOffset + 1]!) * output.stride
      const width = Math.exp(output.bbox[bboxOffset + 2]!) * output.stride
      const height = Math.exp(output.bbox[bboxOffset + 3]!) * output.stride
      const landmarks = Array.from({ length: 5 }, (_, landmarkIndex) => {
        const offset = index * 10 + landmarkIndex * 2
        return {
          x: (col + output.kps[offset]!) * output.stride,
          y: (row + output.kps[offset + 1]!) * output.stride
        }
      })

      faces.push({
        box: { x: centerX - width / 2, y: centerY - height / 2, width, height },
        landmarks,
        score
      })
    }
  }
  return faces
}

function intersectionOverUnion(a: DetectedFace['box'], b: DetectedFace['box']): number {
  const intersectionWidth = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
  const intersectionHeight = Math.max(
    0,
    Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  )
  const intersection = intersectionWidth * intersectionHeight
  const union = a.width * a.height + b.width * b.height - intersection
  return union > 0 ? intersection / union : 0
}

export function nonMaxSuppression(faces: DetectedFace[], iouThreshold: number): DetectedFace[] {
  const candidates = [...faces].sort((a, b) => b.score - a.score)
  const kept: DetectedFace[] = []
  while (candidates.length > 0) {
    const next = candidates.shift()!
    kept.push(next)
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      if (intersectionOverUnion(next.box, candidates[index]!.box) > iouThreshold) {
        candidates.splice(index, 1)
      }
    }
  }
  return kept
}

export function buildYunetInput(frame: { data: Uint8Array; width: number; height: number }): {
  tensorData: Float32Array
  scale: number
} {
  if (
    !Number.isInteger(frame.width) ||
    !Number.isInteger(frame.height) ||
    frame.width <= 0 ||
    frame.height <= 0
  ) {
    throw new Error(`Invalid frame dimensions: ${frame.width}x${frame.height}`)
  }
  if (frame.data.byteLength !== frame.width * frame.height * 3) {
    throw new Error(
      `Expected ${frame.width * frame.height * 3} BGR24 bytes, got ${frame.data.byteLength}`
    )
  }

  const scale = Math.min(1, YUNET_INPUT_SIZE / Math.max(frame.width, frame.height))
  const scaledWidth = Math.max(1, Math.round(frame.width * scale))
  const scaledHeight = Math.max(1, Math.round(frame.height * scale))
  const canvas = new Uint8Array(YUNET_INPUT_SIZE * YUNET_INPUT_SIZE * 3)

  for (let y = 0; y < scaledHeight; y += 1) {
    const sourceY = Math.min(frame.height - 1, Math.floor(y / scale))
    for (let x = 0; x < scaledWidth; x += 1) {
      const sourceX = Math.min(frame.width - 1, Math.floor(x / scale))
      const sourceOffset = (sourceY * frame.width + sourceX) * 3
      const destinationOffset = (y * YUNET_INPUT_SIZE + x) * 3
      canvas[destinationOffset] = frame.data[sourceOffset]!
      canvas[destinationOffset + 1] = frame.data[sourceOffset + 1]!
      canvas[destinationOffset + 2] = frame.data[sourceOffset + 2]!
    }
  }

  return {
    tensorData: bgr24ToPlanarFloat(canvas, YUNET_INPUT_SIZE, YUNET_INPUT_SIZE),
    scale
  }
}

export function mapFaceToSource(face: DetectedFace, scale: number): DetectedFace {
  if (!(scale > 0)) throw new Error(`Invalid face coordinate scale: ${scale}`)
  return {
    box: {
      x: face.box.x / scale,
      y: face.box.y / scale,
      width: face.box.width / scale,
      height: face.box.height / scale
    },
    landmarks: face.landmarks.map(({ x, y }) => ({ x: x / scale, y: y / scale })),
    score: face.score
  }
}
