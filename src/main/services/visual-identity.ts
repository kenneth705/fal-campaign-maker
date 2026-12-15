import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  visualIdentityInputSchema,
  visualIdentityEvidenceSchema,
  type VisualIdentityInput,
  type VisualIdentityEvidence,
  type VisualIdentityRoi
} from '@shared/domain/visual-identity'
import { AppError } from '@shared/ipc/envelope'
import { Dinov2Encoder, buildDinov2Input, DINOV2_DIMENSIONS } from '../identity/dinov2'
import { getFfmpegPath } from '../media/ffmpeg'
import { probeMedia } from '../media/probe'
import type { ProjectSessionService } from './project-session'
import type { MediaService } from './media'
import type { Logger } from './logger'

export interface VisualIdentityServiceOptions {
  session: ProjectSessionService
  media: MediaService
  modelsDir: string
  logger: Logger
  encoder?: Pick<Dinov2Encoder, 'embed' | 'modelInfo'>
}

export function canonicalVisualRoi(roi: VisualIdentityRoi | null): VisualIdentityRoi {
  const value = roi ?? { x: 0, y: 0, width: 1, height: 1 }
  return { x: value.x, y: value.y, width: value.width, height: value.height }
}

/** Integer ROI followed by official evaluation geometry (short edge 256, crop 224). */
export function visualIdentityFilter(
  width: number,
  height: number,
  roi: VisualIdentityRoi | null
): string {
  const rect = canonicalVisualRoi(roi)
  const x = Math.min(width - 1, Math.floor(rect.x * width))
  const y = Math.min(height - 1, Math.floor(rect.y * height))
  const w = Math.max(1, Math.min(width - x, Math.round(rect.width * width)))
  const h = Math.max(1, Math.min(height - y, Math.round(rect.height * height)))
  const scale = 256 / Math.min(w, h)
  return `crop=${w}:${h}:${x}:${y},scale=${Math.round(w * scale)}:${Math.round(h * scale)}:flags=bicubic,crop=224:224,format=rgb24`
}

function encode(embedding: Float32Array): Uint8Array {
  const bytes = new Uint8Array(DINOV2_DIMENSIONS * 4)
  const view = new DataView(bytes.buffer)
  embedding.forEach((value, index) => view.setFloat32(index * 4, value, true))
  return bytes
}

function decode(bytes: Uint8Array): Float32Array {
  if (bytes.byteLength !== DINOV2_DIMENSIONS * 4)
    throw new Error('Stored DINOv2 embedding has the wrong dimensions')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return Float32Array.from({ length: DINOV2_DIMENSIONS }, (_, index) =>
    view.getFloat32(index * 4, true)
  )
}

export class VisualIdentityService {
  private readonly encoder: Pick<Dinov2Encoder, 'embed' | 'modelInfo'>
  private readonly pending = new Map<string, Promise<Float32Array>>()
  constructor(private readonly options: VisualIdentityServiceOptions) {
    this.encoder = options.encoder ?? new Dinov2Encoder(options.modelsDir)
  }

  modelInfo(): ReturnType<Dinov2Encoder['modelInfo']> {
    return this.encoder.modelInfo()
  }

  list(projectId: string): VisualIdentityEvidence[] {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    return db
      .prepare(
        'SELECT result_json FROM visual_identity_reviews WHERE project_id = ? ORDER BY created_at DESC'
      )
      .all<{ result_json: string }>(projectId)
      .map((row) => visualIdentityEvidenceSchema.parse(JSON.parse(row.result_json)))
  }

  async compare(projectId: string, rawInput: VisualIdentityInput): Promise<VisualIdentityEvidence> {
    const input = visualIdentityInputSchema.parse(rawInput)
    const model = await this.encoder.modelInfo()
    // Serialize inference within this comparison to keep the local CPU responsive.
    const candidate = await this.embedding(projectId, input.candidate, model.sha256)
    const reference = await this.embedding(projectId, input.reference, model.sha256)
    let cosine = 0
    for (let index = 0; index < DINOV2_DIMENSIONS; index++)
      cosine += candidate[index]! * reference[index]!
    const result = visualIdentityEvidenceSchema.parse({
      id: randomUUID(),
      projectId,
      input,
      model: model.model,
      modelSha256: model.sha256,
      cosineSimilarity: Math.max(-1, Math.min(1, cosine)),
      advisory: true,
      weakSignal: input.rendering === 'stylized',
      notes: [
        'DINOv2 measures visual similarity, not face identity. No approval threshold is applied.',
        'The selected region is resized with bicubic interpolation and center-cropped to 224 pixels.',
        ...(input.rendering === 'stylized'
          ? ['Stylized characters: this is a weak visual consistency signal. Inspect the images.']
          : [])
      ],
      createdAt: new Date().toISOString()
    })
    const { db } = this.options.session.getOpenProjectContext(projectId)
    db.prepare(
      'INSERT INTO visual_identity_reviews (id,project_id,input_json,result_json,model_sha256,created_at) VALUES (?,?,?,?,?,?)'
    ).run(
      result.id,
      projectId,
      JSON.stringify(input),
      JSON.stringify(result),
      model.sha256,
      result.createdAt
    )
    return result
  }

  private async embedding(
    projectId: string,
    image: VisualIdentityInput['candidate'],
    modelHash: string
  ): Promise<Float32Array> {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const roiJson = JSON.stringify(canonicalVisualRoi(image.roi))
    const cached = db
      .prepare(
        'SELECT embedding FROM visual_identity_embeddings WHERE revision_id = ? AND roi_json = ? AND model_sha256 = ?'
      )
      .get<{ embedding: Uint8Array }>(image.revisionId, roiJson, modelHash)
    if (cached) return decode(cached.embedding)
    const key = `${projectId}:${image.revisionId}:${roiJson}:${modelHash}`
    const existing = this.pending.get(key)
    if (existing) return existing
    const work = (async () => {
      const file = this.options.media.getRevisionFile(projectId, image.revisionId)
      if (!file.mimeType.startsWith('image/'))
        throw new AppError('INVALID_INPUT', 'Visual comparison requires image revisions')
      const probe = await probeMedia(file.absolutePath)
      if (!probe.width || !probe.height)
        throw new AppError('INVALID_INPUT', 'Image dimensions could not be read')
      const filter = visualIdentityFilter(probe.width, probe.height, image.roi)
      const rgb = await new Promise<Buffer>((resolve, reject) => {
        execFile(
          getFfmpegPath(),
          [
            '-v',
            'error',
            '-i',
            file.absolutePath,
            '-frames:v',
            '1',
            '-vf',
            filter,
            '-threads',
            '1',
            '-f',
            'rawvideo',
            '-pix_fmt',
            'rgb24',
            'pipe:1'
          ],
          { encoding: 'buffer', maxBuffer: 1024 * 1024 },
          (error, stdout, stderr) => {
            if (error)
              reject(
                new Error(
                  `Visual comparison image decode failed: ${stderr.toString() || error.message}`
                )
              )
            else resolve(stdout)
          }
        )
      })
      const embedding = await this.encoder.embed(buildDinov2Input(rgb))
      const { db: currentDb } = this.options.session.getOpenProjectContext(projectId)
      currentDb
        .prepare(
          'INSERT OR IGNORE INTO visual_identity_embeddings (id,revision_id,roi_json,model_sha256,embedding,created_at) VALUES (?,?,?,?,?,?)'
        )
        .run(
          randomUUID(),
          image.revisionId,
          roiJson,
          modelHash,
          encode(embedding),
          new Date().toISOString()
        )
      return embedding
    })().finally(() => {
      this.pending.delete(key)
    })
    this.pending.set(key, work)
    return work
  }
}
