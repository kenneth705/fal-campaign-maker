import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { AppError } from '@shared/ipc/envelope'
import type { SceneSetup } from '@shared/domain/scene-card'
import type { FalQueueAdapter } from '../generation/adapter'
import type { ProjectSessionService } from './project-session'
import type { MediaService } from './media'
import type { StoryboardService } from './storyboard'
import type { ProductionOperationsService } from './production-operations'
import type { Logger } from './logger'

const endpoint = 'fal-ai/esrgan'
const inputSchema = z.object({
  setupId: z.string().min(1),
  sourceRevisionId: z.string().min(1),
  scale: z.union([z.literal(2), z.literal(4)])
})
const responseSchema = z.object({ image: z.object({ url: z.string().url() }) })
interface SetupRow {
  id: string
  scene_id: string
  name: string
  kind: string
  still_status: string
  still_asset_revision_id: string | null
  still_job_id: string | null
}
export interface CropUpscaleServiceOptions {
  session: ProjectSessionService
  media: MediaService
  adapter: FalQueueAdapter
  operations: ProductionOperationsService
  storyboard: Pick<StoryboardService, 'getSceneCard'>
  logger: Logger
}

/** Direct ESRGAN operation: the source and approval remain immutable evidence. */
export class CropUpscaleService {
  private readonly active = new Set<string>()
  constructor(private readonly options: CropUpscaleServiceOptions) {}

  recover(projectId: string): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    for (const operation of this.options.operations.list(projectId)) {
      if (
        operation.kind !== 'crop-upscale' ||
        operation.status !== 'interrupted' ||
        this.active.has(operation.targetId)
      )
        continue
      db.prepare(
        `UPDATE scene_setups SET still_status='failed', error=?, updated_at=?
        WHERE id=? AND still_status='generating' AND still_job_id IS NULL`
      ).run(
        'Crop upscale interrupted. The source and earlier approval were kept; review the operation before retrying.',
        new Date().toISOString(),
        operation.targetId
      )
    }
  }

  async upscale(
    projectId: string,
    rawInput: z.infer<typeof inputSchema>
  ): Promise<{ setup: SceneSetup }> {
    const input = inputSchema.parse(rawInput)
    const { db, projectPath } = this.options.session.getOpenProjectContext(projectId)
    const row = db
      .prepare(
        `SELECT u.*, c.scene_id FROM scene_setups u
      JOIN scene_cards c ON c.id=u.card_id JOIN storyboard_scenes s ON s.id=c.scene_id
      JOIN storyboard_acts a ON a.id=s.act_id JOIN storyboard_drafts d ON d.id=a.draft_id
      WHERE u.id=? AND d.project_id=?`
      )
      .get<SetupRow>(input.setupId, projectId)
    if (!row) throw new AppError('NOT_FOUND', 'Crop setup was not found')
    if (row.kind !== 'crop')
      throw new AppError('INVALID_INPUT', 'Upscaling is available for crop setups')
    if (this.active.has(row.id) || ['queued', 'generating'].includes(row.still_status))
      throw new AppError('CONFLICT', 'This crop already has an active operation')
    if (
      !db
        .prepare('SELECT id FROM scene_setup_attempts WHERE setup_id=? AND asset_revision_id=?')
        .get(row.id, input.sourceRevisionId)
    )
      throw new AppError('INVALID_INPUT', 'Select a saved attempt from this crop setup')
    const source = this.options.media.getRevisionFile(projectId, input.sourceRevisionId)
    const model = input.scale === 2 ? 'RealESRGAN_x2plus' : 'RealESRGAN_x4plus'
    const provenance = { kind: 'crop-upscale', ...input, endpoint, model, face: false }
    const operation = this.options.operations.start(projectId, {
      kind: 'crop-upscale',
      targetId: row.id,
      input: provenance
    })
    this.active.add(row.id)
    const tempPath = join(projectPath, 'temp', `${randomUUID()}.png`)
    let requestId: string | undefined
    let providerCompleted = false
    let result: Record<string, unknown> = {}
    try {
      this.options.operations.update(projectId, operation.id, { status: 'running' })
      db.prepare(
        "UPDATE scene_setups SET still_status='generating', still_job_id=NULL, error=NULL, updated_at=? WHERE id=?"
      ).run(new Date().toISOString(), row.id)
      const imageUrl = await this.options.adapter.uploadFile(source.absolutePath)
      ;({ requestId } = await this.options.adapter.submit(endpoint, {
        image_url: imageUrl,
        model,
        scale: input.scale,
        face: false,
        output_format: 'png'
      }))
      result = { endpoint, requestId }
      this.options.operations.update(projectId, operation.id, { result })
      const deadline = Date.now() + 300_000
      while ((await this.options.adapter.status(endpoint, requestId)).phase !== 'completed') {
        if (Date.now() >= deadline)
          throw new AppError('IO_ERROR', 'Crop upscale timed out after 300 seconds')
        await new Promise((resolve) => setTimeout(resolve, 1500))
      }
      const response = await this.options.adapter.result(endpoint, requestId)
      providerCompleted = true
      const root =
        response && typeof response === 'object' ? (response as Record<string, unknown>) : {}
      const output = responseSchema.parse(root['data'] ?? root)
      await mkdir(join(projectPath, 'temp'), { recursive: true })
      await this.options.adapter.download(output.image.url, tempPath)
      const { revision } = await this.options.media.ingestGenerated(
        projectId,
        tempPath,
        `${row.name} — ${input.scale}× upscale`,
        { ...provenance, requestId, operationId: operation.id }
      )
      db.transaction(() => {
        db.prepare(
          `INSERT INTO scene_setup_attempts (id,setup_id,asset_revision_id,generation_job_id,note,created_at) VALUES (?,?,?,NULL,?,?)`
        ).run(
          randomUUID(),
          row.id,
          revision.id,
          `${input.scale}× ESRGAN upscale of ${input.sourceRevisionId}`,
          new Date().toISOString()
        )
        // A later crop/edit can supersede this request. Keep the result in history in that case.
        db.prepare(
          `UPDATE scene_setups SET still_asset_revision_id=?, still_status='ready',error=NULL,updated_at=?
          WHERE id=? AND still_status='generating' AND still_job_id IS NULL AND still_asset_revision_id IS ?`
        ).run(revision.id, new Date().toISOString(), row.id, row.still_asset_revision_id)
      })
      result = {
        ...result,
        revisionId: revision.id,
        sourceRevisionId: input.sourceRevisionId,
        scale: input.scale,
        approved: false
      }
      this.options.operations.update(projectId, operation.id, { status: 'ready', result })
      const setup = this.options.storyboard
        .getSceneCard(projectId, row.scene_id)
        ?.setups.find((item) => item.id === row.id)
      if (!setup)
        throw new AppError(
          'NOT_FOUND',
          'The crop setup was removed; the upscaled revision remains in media'
        )
      return { setup }
    } catch (error) {
      if (requestId && !providerCompleted) {
        try {
          await this.options.adapter.cancel(endpoint, requestId)
        } catch (cancelError) {
          this.options.logger.warn('Crop upscale cancellation failed', {
            requestId,
            error: String(cancelError)
          })
        }
      }
      const message = error instanceof Error ? error.message : String(error)
      db.prepare(
        `UPDATE scene_setups SET still_status='failed',error=?,updated_at=? WHERE id=? AND still_status='generating' AND still_job_id IS NULL AND still_asset_revision_id IS ?`
      ).run(message, new Date().toISOString(), row.id, row.still_asset_revision_id)
      this.options.operations.update(projectId, operation.id, {
        status: 'failed',
        result,
        error: message
      })
      throw error
    } finally {
      this.active.delete(row.id)
      await rm(tempPath, { force: true }).catch(() => {})
    }
  }
}
