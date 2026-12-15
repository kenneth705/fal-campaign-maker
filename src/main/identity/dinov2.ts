import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import * as ort from 'onnxruntime-node'

export const DINOV2_SIZE = 224
export const DINOV2_DIMENSIONS = 384
export const DINOV2_NAME = 'DINOv2 ViT-S/14 (LVD-142M)'
const MEAN = [0.485, 0.456, 0.406] as const
const STD = [0.229, 0.224, 0.225] as const

/** Official RGB/ImageNet normalization; SFace uses a different input and model. */
export function buildDinov2Input(rgb: Uint8Array): Float32Array {
  const plane = DINOV2_SIZE * DINOV2_SIZE
  if (rgb.length !== plane * 3) throw new Error('DINOv2 needs exactly 224 × 224 RGB pixels')
  const output = new Float32Array(rgb.length)
  for (let pixel = 0; pixel < plane; pixel++) {
    for (let channel = 0; channel < 3; channel++) {
      output[channel * plane + pixel] =
        (rgb[pixel * 3 + channel]! / 255 - MEAN[channel]!) / STD[channel]!
    }
  }
  return output
}

export class Dinov2Encoder {
  private loaded?: Promise<{ session: ort.InferenceSession; sha256: string }>
  constructor(private readonly modelsDir: string) {}

  private load(): Promise<{ session: ort.InferenceSession; sha256: string }> {
    this.loaded ??= (async () => {
      const path = join(this.modelsDir, 'dinov2_vits14.onnx')
      const manifest = JSON.parse(
        await readFile(join(this.modelsDir, 'dinov2_vits14.json'), 'utf8')
      ) as { modelSha256?: string }
      const bytes = await readFile(path)
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      if (sha256 !== manifest.modelSha256)
        throw new Error('DINOv2 model checksum does not match its export manifest')
      const session = await ort.InferenceSession.create(bytes, {
        executionProviders: ['cpu'],
        logSeverityLevel: 3,
        intraOpNumThreads: 2,
        interOpNumThreads: 1
      })
      return { session, sha256 }
    })().catch((cause) => {
      this.loaded = undefined
      throw new Error(
        `DINOv2 visual comparison is unavailable: ${cause instanceof Error ? cause.message : String(cause)}`
      )
    })
    return this.loaded
  }

  async modelInfo(): Promise<{ model: string; sha256: string; dimensions: 384 }> {
    const { sha256 } = await this.load()
    return { model: DINOV2_NAME, sha256, dimensions: DINOV2_DIMENSIONS }
  }

  async embed(input: Float32Array): Promise<Float32Array> {
    if (input.length !== 3 * DINOV2_SIZE * DINOV2_SIZE)
      throw new Error('Invalid DINOv2 input length')
    const { session } = await this.load()
    const output = await session.run({
      image: new ort.Tensor('float32', input, [1, 3, DINOV2_SIZE, DINOV2_SIZE])
    })
    const data = output['embedding']?.data
    if (
      !(data instanceof Float32Array) ||
      data.length !== DINOV2_DIMENSIONS ||
      !data.every(Number.isFinite)
    ) {
      throw new Error('DINOv2 returned invalid visual features')
    }
    const magnitude = Math.hypot(...data)
    if (magnitude === 0) throw new Error('DINOv2 returned an empty visual feature vector')
    return Float32Array.from(data, (value) => value / magnitude)
  }
}
