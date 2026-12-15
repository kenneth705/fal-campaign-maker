import { loraExtraInputs } from '@shared/catalog/custom-lora'
import type { EntityView, EntityWithViews } from '@shared/domain/entities'
import type { GenerationEvent, GenerationJob } from '@shared/domain/jobs'
import { createProviderInput } from '@shared/generation/provider-input'
import { AppError } from '@shared/ipc/envelope'
import type { CompletionEvent, GenerationQueue } from '../generation/queue'
import type { CatalogService } from './catalog'
import type { EntityService } from './entities'
import type { Logger } from './logger'
import type { ProjectSessionService } from './project-session'

export interface EntityViewGenerationServiceOptions {
  session: ProjectSessionService
  entities: EntityService
  catalog: CatalogService
  generation: GenerationQueue
  logger: Logger
  onOutcome?: (outcome: EntityViewGenerationOutcome) => void
}

export interface EntityViewGenerationOutcome {
  projectId: string
  viewId: string
  jobId: string
  outcome: 'succeeded' | 'failed' | 'cancelled'
  revisionId?: string
}

const activeJobStates = new Set([
  'draft',
  'uploading-inputs',
  'submitting',
  'queued',
  'running',
  'downloading-result',
  'ingesting-result',
  'cancelling'
])

export class EntityViewGenerationService {
  constructor(private readonly options: EntityViewGenerationServiceOptions) {}

  generateViewImage(
    projectId: string,
    input: {
      viewId: string
      familyId?: string
      prompt?: string
      styleText?: string
      referenceRevisionId?: string
      critique?: string
    }
  ): GenerationJob {
    const snapshot = this.options.session.getSnapshot(projectId)
    const selectedFamily =
      input.familyId ?? snapshot.project.defaultSettings.imageModelFamilyId ?? undefined
    if (!selectedFamily) {
      throw new AppError(
        'INVALID_INPUT',
        'No image model: pick one in the storyboard toolbar (or set a project image default in Overview)'
      )
    }
    const family = this.options.catalog.listFamilies().find(({ id }) => id === selectedFamily)
    if (!family) throw new AppError('INVALID_INPUT', 'The selected image model no longer exists')
    if (!family.enabled) {
      throw new AppError(
        'INVALID_INPUT',
        `Image model "${family.displayName}" is disabled — enable it in Settings → Models`
      )
    }

    const { entity, view } = this.requireView(projectId, input.viewId)
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const pendingJobId = db
      .prepare('SELECT pending_generation_job_id FROM entity_views WHERE id = ?')
      .get<{ pending_generation_job_id: string | null }>(view.id)?.pending_generation_job_id
    if (pendingJobId) {
      const state = db
        .prepare('SELECT state FROM generation_jobs WHERE id = ?')
        .get<{ state: string }>(pendingJobId)?.state
      if (state && activeJobStates.has(state)) {
        throw new AppError('CONFLICT', 'An image job for this entity view is already running')
      }
    }

    const referenceImageCount = input.referenceRevisionId ? 1 : 0
    const endpoint = this.options.catalog.resolveEndpointForRequest(selectedFamily, 'image', {
      hasFirstFrame: false,
      hasLastFrame: false,
      referenceImageCount,
      hasReferenceVideo: false,
      hasSourceAudio: false
    })
    const mapping = this.options.catalog.getEndpointMapping(endpoint.endpointId)
    const promptControl = mapping.controls.find(({ control }) => control === 'prompt')
    if (!promptControl) throw new AppError('CONFLICT', 'Image endpoint has no prompt mapping')
    const referenceControl = mapping.controls.find(({ control }) => control === 'referenceImages')
    if (input.referenceRevisionId && !referenceControl) {
      throw new AppError(
        'CONFLICT',
        `"${family.displayName}" resolved an endpoint with no image input — it cannot edit an existing image`
      )
    }

    const builder = createProviderInput(
      mapping.controls,
      endpoint.endpointId,
      family.loraConfig ? loraExtraInputs(family.loraConfig) : undefined
    )
    const aspectApplied = snapshot.project.defaultSettings.aspectRatio
      ? builder.setControl('aspectRatio', snapshot.project.defaultSettings.aspectRatio)
      : false
    const effectivePrompt = this.composePrompt({
      entity,
      view,
      ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
      styleText: input.styleText ?? snapshot.project.promptText,
      ...(input.referenceRevisionId
        ? { referenceRevisionId: input.referenceRevisionId }
        : {}),
      ...(input.critique !== undefined ? { critique: input.critique } : {})
    })
    builder.setControl('prompt', effectivePrompt)
    if (input.referenceRevisionId) {
      builder.pushUpload('referenceImages', input.referenceRevisionId)
    }

    const job = this.options.generation.submit({
      projectId,
      ownerType: 'entity-view',
      ownerId: view.id,
      mediaKind: 'image',
      familyId: selectedFamily,
      endpointId: endpoint.endpointId,
      capability: endpoint.capability,
      providerInput: builder.input,
      uploads: builder.uploads,
      provenance: {
        promptLayers: [],
        effectivePrompt,
        referenceRevisionIds: input.referenceRevisionId ? [input.referenceRevisionId] : [],
        normalizedSettings: {
          entityViewId: view.id,
          ...(input.referenceRevisionId ? { masterRevisionId: input.referenceRevisionId } : {}),
          ...(input.critique !== undefined ? { critique: input.critique } : {}),
          ...(aspectApplied ? { aspectRatio: snapshot.project.defaultSettings.aspectRatio } : {})
        }
      },
      displayName: `${entity.name} — ${view.label}`,
      attachToSlot: false
    })
    db.prepare(
      'UPDATE entity_views SET pending_generation_job_id = ?, updated_at = ? WHERE id = ?'
    ).run(job.id, new Date().toISOString(), view.id)
    return job
  }

  async onGenerationCompletion(event: CompletionEvent): Promise<void> {
    try {
      if (event.state !== 'succeeded' || event.ownerType !== 'entity-view' || !event.ownerId) return
      const { db } = this.options.session.getOpenProjectContext(event.projectId)
      if (!this.pendingMatches(db, event.ownerId, event.jobId)) return
      if (!event.resultAssetId) {
        throw new AppError('CONFLICT', `Entity view job ${event.jobId} has no result asset`)
      }
      const revisionId = db
        .prepare('SELECT active_revision_id FROM assets WHERE id = ? AND project_id = ?')
        .get<{ active_revision_id: string | null }>(
          event.resultAssetId,
          event.projectId
        )?.active_revision_id
      if (!revisionId) {
        throw new AppError('NOT_FOUND', `Result asset ${event.resultAssetId} has no active revision`)
      }
      if (!this.pendingMatches(db, event.ownerId, event.jobId)) {
        this.options.logger.info('Skipped superseded entity view generation completion', {
          projectId: event.projectId,
          viewId: event.ownerId,
          jobId: event.jobId
        })
        return
      }
      const { revision } = await this.options.entities.adoptViewImageFromMedia(
        event.projectId,
        event.ownerId,
        revisionId
      )
      const cleared = db.prepare(
        `UPDATE entity_views SET pending_generation_job_id = NULL, updated_at = ?
         WHERE id = ? AND pending_generation_job_id = ?`
      ).run(new Date().toISOString(), event.ownerId, event.jobId).changes
      if (!cleared) {
        this.options.logger.info('Entity view generation was replaced while its image was adopted', {
          projectId: event.projectId,
          viewId: event.ownerId,
          jobId: event.jobId
        })
        return
      }
      this.options.onOutcome?.({
        projectId: event.projectId,
        viewId: event.ownerId,
        jobId: event.jobId,
        outcome: 'succeeded',
        revisionId: revision.id
      })
    } catch (error) {
      this.options.logger.error('Entity view generation completion failed', {
        projectId: event.projectId,
        viewId: event.ownerId,
        jobId: event.jobId,
        error: errorMessage(error)
      })
      try {
        if (event.ownerType !== 'entity-view' || !event.ownerId) return
        const { db } = this.options.session.getOpenProjectContext(event.projectId)
        const cleared = db.prepare(
          `UPDATE entity_views SET pending_generation_job_id = NULL, updated_at = ?
           WHERE id = ? AND pending_generation_job_id = ?`
        ).run(new Date().toISOString(), event.ownerId, event.jobId).changes
        if (cleared) {
          this.options.onOutcome?.({
            projectId: event.projectId,
            viewId: event.ownerId,
            jobId: event.jobId,
            outcome: 'failed'
          })
        }
      } catch (landingError) {
        this.options.logger.error('Failed to land entity view generation completion error', {
          projectId: event.projectId,
          viewId: event.ownerId,
          jobId: event.jobId,
          error: errorMessage(landingError)
        })
      }
    }
  }

  onGenerationEvent(event: GenerationEvent): void {
    try {
      if (
        event.job.ownerType !== 'entity-view' ||
        !event.job.ownerId ||
        (event.job.state !== 'failed' && event.job.state !== 'cancelled')
      ) {
        return
      }
      const { db } = this.options.session.getOpenProjectContext(event.projectId)
      const cleared = db.prepare(
        `UPDATE entity_views SET pending_generation_job_id = NULL, updated_at = ?
         WHERE id = ? AND pending_generation_job_id = ?`
      ).run(new Date().toISOString(), event.job.ownerId, event.job.id).changes
      if (cleared) {
        this.options.onOutcome?.({
          projectId: event.projectId,
          viewId: event.job.ownerId,
          jobId: event.job.id,
          outcome: event.job.state
        })
      }
    } catch (error) {
      this.options.logger.error('Entity view generation event handling failed', {
        projectId: event.projectId,
        viewId: event.job.ownerId,
        jobId: event.job.id,
        error: errorMessage(error)
      })
    }
  }

  private requireView(projectId: string, viewId: string): EntityWithViews & { view: EntityView } {
    for (const type of ['character', 'location', 'prop'] as const) {
      for (const item of this.options.entities.list(projectId, type)) {
        const view = item.views.find(({ id }) => id === viewId)
        if (view) return { ...item, view }
      }
    }
    throw new AppError('NOT_FOUND', `Entity view ${viewId} was not found`)
  }

  private composePrompt(input: {
    entity: EntityWithViews['entity']
    view: EntityView
    prompt?: string
    styleText: string
    referenceRevisionId?: string
    critique?: string
  }): string {
    const metadata = (['angle', 'pose', 'expression', 'costume', 'notes'] as const).flatMap(
      (key) => {
        const value = input.view.metadata[key]?.trim()
        return value ? [`${key[0]!.toUpperCase()}${key.slice(1)}: ${value}`] : []
      }
    )
    const paragraphs: string[] = []
    if (input.prompt !== undefined) {
      if (input.prompt.trim()) paragraphs.push(input.prompt.trim())
    } else {
      if (input.entity.description.trim()) paragraphs.push(input.entity.description.trim())
      if (metadata.length > 0) paragraphs.push(`Camera/pose — ${metadata.join('; ')}`)
    }
    if (input.referenceRevisionId && input.prompt === undefined) {
      paragraphs.push(
        input.entity.type === 'character'
          ? `Image 1 shows ${input.entity.name}. Preserve identity, wardrobe, and rendering style from Image 1.`
          : input.entity.type === 'prop'
            ? `Image 1 is the approved master view of ${input.entity.name}. Preserve from Image 1: the object's shape, material, scale, wear, palette, and rendering style — exactly. Render a different view: ${this.viewDescription(input.view, metadata)}. Do not copy Image 1's composition.`
            : `Image 1 is the approved master view of ${input.entity.name}. Preserve from Image 1: architecture, palette, lighting, and rendering style — exactly. Render a different view: ${this.viewDescription(input.view, metadata)}. Do not copy Image 1's composition.`
      )
    }
    if (input.prompt === undefined && input.styleText.trim()) paragraphs.push(input.styleText.trim())
    if (input.critique?.trim()) paragraphs.push(input.critique.trim())
    return paragraphs.join('\n\n')
  }

  private viewDescription(view: EntityView, metadata: string[]): string {
    return metadata.length > 0 ? `${view.label} — ${metadata.join('; ')}` : view.label
  }

  private pendingMatches(
    db: ReturnType<ProjectSessionService['getOpenProjectContext']>['db'],
    viewId: string,
    jobId: string
  ): boolean {
    return (
      db
        .prepare('SELECT pending_generation_job_id FROM entity_views WHERE id = ?')
        .get<{ pending_generation_job_id: string | null }>(viewId)?.pending_generation_job_id ===
      jobId
    )
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
