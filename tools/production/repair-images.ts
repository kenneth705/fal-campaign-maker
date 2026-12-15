import { readFileSync, realpathSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve, relative, isAbsolute, sep } from 'node:path'
import { z } from 'zod'
import type { AppServices } from '../../src/main/services/bootstrap'
import { renderDocument } from '../../src/shared/prompting/resolve'
import type { MentionDocument } from '../../src/shared/domain/mention-document'

export const imageRepairManifestSchema = z
  .object({
    projectId: z.string().uuid(),
    items: z
      .array(
        z
          .object({
            clipId: z.string().uuid(),
            revisionId: z.string().uuid(),
            imagePrompt: z.string().trim().min(1),
            addReferenceEntityIds: z
              .array(z.string().uuid())
              .min(1)
              .refine((ids) => new Set(ids).size === ids.length, 'Duplicate reference entity IDs')
              .optional()
          })
          .strict()
      )
      .min(1)
  })
  .strict()
const KIND = 'production-image-repair'

export async function repairImages(
  app: AppServices,
  projectId: string,
  options: { execute: boolean; familyId: string; reviewManifest: string },
  hooks: {
    report: (event: Record<string, unknown>) => void
    waitForJobs: (ids: string[]) => Promise<void>
    stopping?: () => boolean
  }
) {
  const manifest = imageRepairManifestSchema.parse(
    JSON.parse(readFileSync(options.reviewManifest, 'utf8'))
  )
  if (manifest.projectId !== projectId)
    throw new Error('Repair manifest belongs to another project')
  if (new Set(manifest.items.map((item) => item.clipId)).size !== manifest.items.length)
    throw new Error('Repair manifest contains duplicate clips')
  const family = app.catalog.listFamilies().find((entry) => entry.id === options.familyId)
  if (!family?.enabled) throw new Error('Repair image family is missing or disabled')
  const { db, projectPath } = app.projectSession.getOpenProjectContext(projectId)
  const draft = app.storyboard.getDraft(projectId)
  if (draft?.status !== 'applied') throw new Error('Repair requires the current applied storyboard')
  const clips = new Map(
    draft.acts
      .flatMap((act) => act.scenes.flatMap((scene) => scene.clips))
      .map((clip) => [clip.id, clip])
  )
  const operations = app.operations.list(projectId)
  const jobs = () =>
    db
      .prepare(
        "SELECT id,owner_id,state,error_message FROM generation_jobs WHERE owner_type='storyboard-clip' AND media_kind='image'"
      )
      .all<{ id: string; owner_id: string; state: string; error_message: string | null }>()
  const existingJobs = jobs()
  const addsReferences = manifest.items.some((item) => item.addReferenceEntityIds)
  const entities = new Map(
    (addsReferences
      ? (['character', 'location', 'prop'] as const).flatMap((type) =>
          app.entities.list(projectId, type)
        )
      : []
    ).map((entry) => [entry.entity.id, entry])
  )
  const assets = addsReferences ? app.media.listAssets(projectId) : []
  const referenceEvidence = (entityId: string) => {
    const entry = entities.get(entityId)
    if (!entry || entry.entity.projectId !== projectId)
      throw new Error(`Unknown project reference entity: ${entityId}`)
    const { entity, views } = entry
    const view = views.find((candidate) => candidate.id === entity.defaultViewId)
    if (!view || view.entityId !== entityId || !view.activeRevisionId)
      throw new Error(`Reference entity has no usable default view: ${entityId}`)
    const media = assets.find((candidate) =>
      candidate.revisions.some((revision) => revision.id === view.activeRevisionId)
    )
    const revision = media?.revisions.find((revision) => revision.id === view.activeRevisionId)
    if (
      !media ||
      media.asset.projectId !== projectId ||
      media.asset.kind !== 'image' ||
      !revision ||
      revision.assetId !== media.asset.id ||
      !revision.mimeType.startsWith('image/')
    )
      throw new Error(`Reference default view is not project image media: ${entityId}`)
    const file = app.media.getRevisionFile(projectId, revision.id)
    const filePath = realpathSync(file.absolutePath)
    const relativePath = relative(realpathSync(projectPath), filePath)
    if (
      relativePath === '..' ||
      relativePath.startsWith(`..${sep}`) ||
      isAbsolute(relativePath) ||
      !file.mimeType.startsWith('image/') ||
      !statSync(filePath).isFile() ||
      statSync(filePath).size === 0
    )
      throw new Error(`Reference image file is unusable or outside project: ${entityId}`)
    return {
      entityId,
      entityType: entity.type,
      name: entity.name,
      viewId: view.id,
      revisionId: revision.id,
      assetId: media.asset.id,
      relativePath,
      mimeType: file.mimeType,
      byteSize: statSync(filePath).size,
      sha256: createHash('sha256').update(readFileSync(filePath)).digest('hex')
    }
  }
  const plan = manifest.items.map((item) => {
    const clip = clips.get(item.clipId)
    if (!clip || !clip.appliedSlotId)
      throw new Error(`Repair clip is not in the applied storyboard: ${item.clipId}`)
    const current = db
      .prepare(
        `SELECT COALESCE(c.confirmed_image_revision_id,c.image_asset_revision_id,s.active_asset_revision_id) AS revisionId
      FROM storyboard_clips c LEFT JOIN clip_slots s ON s.id=c.applied_slot_id WHERE c.id=?`
      )
      .get<{ revisionId: string | null }>(item.clipId)
    if (current?.revisionId !== item.revisionId)
      throw new Error(`Reviewed image is stale: ${item.clipId}`)
    const revision = db
      .prepare('SELECT relative_path,mime_type FROM asset_revisions WHERE id=?')
      .get<{ relative_path: string; mime_type: string }>(item.revisionId)
    if (!revision?.mime_type.startsWith('image/'))
      throw new Error(`Reviewed image revision is missing: ${item.clipId}`)
    const file = resolve(projectPath, revision.relative_path)
    const rel = relative(projectPath, file)
    if (rel.startsWith('..') || isAbsolute(rel) || !statSync(file).isFile())
      throw new Error(`Reviewed image file is missing or outside project: ${item.clipId}`)
    if (
      existingJobs.some(
        (job) =>
          (job.owner_id === item.clipId || job.id === clip.imageJobId) &&
          (!['succeeded', 'failed', 'cancelled'].includes(job.state) ||
            /submission outcome unknown/i.test(job.error_message ?? ''))
      )
    )
      throw new Error(`Clip has active or uncertain image generation: ${item.clipId}`)
    if (
      operations.some(
        (operation) =>
          operation.kind === KIND &&
          operation.targetId === item.clipId &&
          operation.input.revisionId === item.revisionId
      )
    )
      throw new Error(
        `This reviewed image already has a repair operation; inspect its result before another purchase: ${item.clipId}`
      )
    const addedReferenceEvidence = item.addReferenceEntityIds?.map(referenceEvidence)
    const entityTags = addedReferenceEvidence ? [...clip.entityTags] : undefined
    const mentions = clip.imagePromptDocument.nodes.filter((node) => node.type === 'mention')
    for (const reference of addedReferenceEvidence ?? []) {
      if (!entityTags!.some((tag) => tag.entityId === reference.entityId))
        entityTags!.push({
          name: reference.name,
          entityType: reference.entityType,
          entityId: reference.entityId
        })
      if (
        !mentions.some(
          (mention) =>
            mention.entityId === reference.entityId && mention.viewId === reference.viewId
        )
      )
        mentions.push({
          type: 'mention',
          entityType: reference.entityType,
          entityId: reference.entityId,
          viewId: reference.viewId
        })
    }
    const imagePromptDocument: MentionDocument = {
      version: 1,
      nodes: [
        { type: 'text', text: item.imagePrompt },
        ...(mentions.length
          ? [
              { type: 'text' as const, text: '\nVisual references: ' },
              ...mentions.flatMap((mention) => [mention, { type: 'text' as const, text: ' ' }])
            ]
          : [])
      ]
    }
    let referenceEndpointEvidence: { endpointId: string; revisionIds: string[] } | undefined
    if (addedReferenceEvidence) {
      // Mirror the real generator's tag + mention union before its scalar-reference
      // truncation can silently omit an explicitly reviewed addition.
      const tagRevisions = entityTags!.flatMap((tag) => {
        const entry = tag.entityId ? entities.get(tag.entityId) : undefined
        const revisionId = entry?.views.find(
          (view) => view.id === entry.entity.defaultViewId
        )?.activeRevisionId
        return revisionId ? [revisionId] : []
      })
      const lookups = new Map(
        [...entities].map(([id, entry]) => [id, { ...entry.entity, views: entry.views }])
      )
      const mentionRevisions = renderDocument(imagePromptDocument, lookups).mentions.flatMap(
        (mention) => (mention.revisionId ? [mention.revisionId] : [])
      )
      const revisionIds = [...new Set([...tagRevisions, ...mentionRevisions])]
      const endpoint = app.catalog.resolveEndpointForRequest(options.familyId, 'image', {
        hasFirstFrame: false,
        hasLastFrame: false,
        referenceImageCount: revisionIds.length,
        hasReferenceVideo: false,
        hasSourceAudio: false
      })
      const control = app.catalog
        .getEndpointMapping(endpoint.endpointId)
        .controls.find((control) => control.control === 'referenceImages')
      if (
        !control ||
        control.schemaType !== 'array' ||
        (control.maxItems !== undefined && revisionIds.length > control.maxItems)
      )
        throw new Error(`Image endpoint cannot preserve all reviewed references: ${item.clipId}`)
      referenceEndpointEvidence = { endpointId: endpoint.endpointId, revisionIds }
    }
    return {
      ...item,
      originalImagePrompt: clip.imagePrompt,
      originalImagePromptDocument: clip.imagePromptDocument,
      originalEntityTags: clip.entityTags,
      ...(addedReferenceEvidence
        ? { addedReferenceEvidence, referenceEndpointEvidence, entityTags }
        : {}),
      imagePromptDocument
    }
  })
  if (app.budget.getSnapshot()?.uncertainCount)
    throw new Error('Reconcile ambiguous charges before image repair')
  hooks.report({ projectId, kind: 'repair-images-plan', execute: options.execute, items: plan })
  if (!options.execute) return { items: plan, jobIds: [] }
  if (!app.budget.context(projectId))
    throw new Error('An active shared production budget is required')
  if (hooks.stopping?.()) throw new Error('Stopped before image repair')
  // Every guard above completes before this atomic durable intent + prompt edit.
  const records = db.transaction(() =>
    plan.map((item) => {
      const operation = app.operations.start(projectId, {
        kind: KIND,
        targetId: item.clipId,
        input: { ...item, familyId: options.familyId, reviewManifest: options.reviewManifest }
      })
      app.storyboard.storyboardCommand(projectId, {
        type: 'clip.update',
        clipId: item.clipId,
        patch: {
          imagePromptDocument: item.imagePromptDocument,
          ...(item.entityTags ? { entityTags: item.entityTags } : {})
        }
      })
      app.operations.update(projectId, operation.id, { status: 'running' })
      return { ...operation, clipId: item.clipId }
    })
  )
  const oldIds = new Set(existingJobs.map((job) => job.id))
  let admitted: Array<{ id: string; owner_id: string }> = []
  try {
    const generated = app.storyboard.generateImages(
      projectId,
      plan.map((item) => item.clipId),
      options.familyId
    )
    admitted = generated.map((job) => ({ id: job.id, owner_id: job.ownerId! }))
    for (const record of records)
      app.operations.update(projectId, record.id, {
        jobIds: admitted.filter((job) => job.owner_id === record.clipId).map((job) => job.id)
      })
    const jobIds = admitted.map((job) => job.id)
    hooks.report({
      projectId,
      kind: 'repair-images-admitted',
      operationIds: records.map((record) => record.id),
      admittedJobIds: jobIds
    })
    if (admitted.length !== plan.length)
      throw new Error('Not every reviewed repair was admitted; inspect durable operations')
    await hooks.waitForJobs(jobIds)
    for (const record of records)
      app.operations.update(projectId, record.id, { status: 'completed' })
    return { jobIds, operationIds: records.map((record) => record.id) }
  } catch (error) {
    // submitBatch can throw after accepting a subset. Capture those IDs too;
    // the runner shutdown drains them, and replay remains blocked.
    admitted = jobs().filter(
      (job) => !oldIds.has(job.id) && records.some((record) => record.clipId === job.owner_id)
    )
    for (const record of records)
      app.operations.update(projectId, record.id, {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
        jobIds: admitted.filter((job) => job.owner_id === record.clipId).map((job) => job.id)
      })
    hooks.report({
      projectId,
      kind: 'repair-images-failed',
      admittedJobIds: admitted.map((job) => job.id)
    })
    throw error
  }
}
