import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import type { SubmitGenerationRequest } from '../../src/shared/domain/jobs'
import type { ProjectSnapshot, ClipSlot } from '../../src/shared/domain/hierarchy'
import type { AppServices } from '../../src/main/services/bootstrap'
import { buildVideoRequestsForSlots } from '../../src/renderer/features/storyboard/videoRequests'

/** Local request planning. Uses the same effective defaults, endpoint resolver,
 * reference ordering and provider-input builder as the Storyboard Generate action.
 * Never enqueues, uploads or makes provider calls. */
export async function planMissingVideos(projectId: string, services: AppServices) {
  const snapshot = services.projectSession.getSnapshot(projectId)
  const { db } = services.projectSession.getOpenProjectContext(projectId)
  const activeVideoSlots = new Set(
    db
      .prepare(
        `SELECT s.id FROM clip_slots s
    LEFT JOIN clip_takes t ON t.id = s.active_video_take_id
    JOIN asset_revisions r ON r.id = COALESCE(t.asset_revision_id, s.active_asset_revision_id)
    JOIN assets a ON a.id = r.asset_id WHERE a.kind = 'video'`
      )
      .all<{ id: string }>()
      .map((row) => row.id)
  )
  const pendingSlots = new Set(
    db
      .prepare(
        `SELECT DISTINCT owner_id FROM generation_jobs
    WHERE media_kind='video' AND owner_type='clip' AND (state NOT IN ('succeeded','failed','cancelled') OR error_message LIKE 'Submission outcome unknown%')`
      )
      .all<{ owner_id: string }>()
      .map((row) => row.owner_id)
  )
  const slots = snapshot.clipSlots.filter(
    (slot) => !activeVideoSlots.has(slot.id) && !pendingSlots.has(slot.id)
  )
  const plan = await planVideoSlots(projectId, services, snapshot, slots)
  return {
    ...plan,
    summary: {
      ...plan.summary,
      existingVideoSlots: activeVideoSlots.size,
      pendingVideoSlots: pendingSlots.size
    }
  }
}

/** Shared exact request/evidence builder. Selection policy belongs to the caller;
 * this never mutates slots, queues jobs or contacts providers. */
export async function planVideoSlots(
  projectId: string,
  services: AppServices,
  snapshot: ProjectSnapshot,
  slots: ClipSlot[]
) {
  const { db } = services.projectSession.getOpenProjectContext(projectId)
  const dialogueBySlotId = new Map(
    db
      .prepare(
        `SELECT c.applied_slot_id, c.dialogue
    FROM storyboard_clips c JOIN storyboard_scenes s ON s.id=c.scene_id
    JOIN storyboard_acts a ON a.id=s.act_id JOIN storyboard_drafts d ON d.id=a.draft_id
    WHERE d.status='applied' AND c.applied_slot_id IS NOT NULL`
      )
      .all<{ applied_slot_id: string; dialogue: string | null }>()
      .map((row) => [row.applied_slot_id, row.dialogue])
  )
  const outcome = await buildVideoRequestsForSlots(
    {
      snapshot,
      entities: (['character', 'location', 'prop'] as const).flatMap((type) =>
        services.entities.list(projectId, type)
      ),
      families: services.catalog.listFamilies().filter((family) => family.enabled),
      slots,
      dialogueBySlotId
    },
    {
      listCharacterVoiceSamples: async () => ({
        samples: await services.voices.listCharacterVoiceSamples(projectId)
      }),
      resolveGenerationEndpoint: async ({ familyId, mediaMode, inputs }) =>
        services.catalog.resolveEndpointForRequest(familyId, mediaMode, inputs),
      getEndpointControls: async ({ endpointId }) => ({
        controls: services.catalog.getEndpointMapping(endpointId).controls
      })
    }
  )
  const referenceFiles = []
  for (const revisionId of new Set(
    outcome.requests.flatMap((request) => request.uploads.map((upload) => upload.revisionId))
  )) {
    try {
      const file = services.media.getRevisionFile(projectId, revisionId)
      referenceFiles.push({ revisionId, sha256: await hashFile(file.absolutePath) })
    } catch {
      // Missing references are reported below and block frozen-plan validation.
    }
  }
  const requestHashes = outcome.requests.map((request) => ({
    slotId: request.ownerId,
    sha256: hashVideoRequest(request)
  }))
  const costBounds = outcome.requests.map((request) => {
    const references = request.uploads.map((upload) => ({
      ...upload,
      metadata:
        db
          .prepare(
            `SELECT a.kind, r.width, r.height, r.duration_seconds FROM asset_revisions r
        JOIN assets a ON a.id=r.asset_id WHERE r.id=?`
          )
          .get<{
            kind: string
            width: number | null
            height: number | null
            duration_seconds: number | null
          }>(upload.revisionId) ?? null
    }))
    const duration = Number(request.providerInput['duration'])
    const resolution = String(request.providerInput['resolution'] ?? '768P')
    let referenceTokens = 0
    let reason: string | null = null
    if (!request.endpointId.startsWith('minimax/h3-max/'))
      reason = 'This model needs a separate verified price bound'
    if (!Number.isFinite(duration) || duration < 5 || duration > 15)
      reason = 'No bounded 5–15 second output duration'
    if (!['480P', '768P'].includes(resolution)) reason = 'Unreviewed output resolution'
    for (const reference of references) {
      const media = reference.metadata
      if (!media) {
        reason = 'Missing reference metadata'
        continue
      }
      if (media.kind === 'image' && media.width && media.height)
        referenceTokens += Math.ceil((media.width * media.height) / 1024)
      else if (media.kind === 'audio' && media.duration_seconds && media.duration_seconds <= 15)
        referenceTokens += Math.ceil(media.duration_seconds) * 80
      else if (media.kind === 'video' && media.duration_seconds && media.duration_seconds <= 15)
        referenceTokens += Math.ceil(media.duration_seconds) * (resolution === '480P' ? 2886 : 7460)
      else reason = 'Unbounded reference dimensions/duration'
    }
    const regularOutputUsd = Math.ceil(duration) * (resolution === '480P' ? 0.05 : 0.08)
    const referenceUsd = Math.ceil(Math.max(0, referenceTokens - 4096) / 1000) * 0.02
    return {
      slotId: request.ownerId,
      endpointId: request.endpointId,
      duration,
      resolution,
      resolutionSource: request.providerInput['resolution']
        ? 'request'
        : 'official provider default',
      references,
      referenceTokens,
      regularOutputUsd,
      referenceUsd,
      conservativeUsd: reason
        ? null
        : Math.ceil((regularOutputUsd + referenceUsd) * 1.25 * 100) / 100,
      reason,
      basis:
        'Official regular output rate + rounded-up reference token surcharge + 25% reserve. Not a compute-second conversion.'
    }
  })
  const missingFiles: Array<{ slotId: string; revisionId: string }> = []
  for (const request of outcome.requests)
    for (const upload of request.uploads) {
      try {
        if (existsSync(services.media.getRevisionFile(projectId, upload.revisionId).absolutePath))
          continue
      } catch {
        /* Report the missing local reference rather than silently omit it. */
      }
      missingFiles.push({ slotId: request.ownerId!, revisionId: upload.revisionId })
    }
  const byEndpoint: Record<
    string,
    { count: number; seconds: number; resolutions: Record<string, number> }
  > = {}
  for (const request of outcome.requests) {
    const group = (byEndpoint[request.endpointId] ??= { count: 0, seconds: 0, resolutions: {} })
    group.count++
    group.seconds += Number(
      request.providerInput['duration'] ??
        request.provenance.normalizedSettings['durationSeconds'] ??
        0
    )
    const resolution = String(request.providerInput['resolution'] ?? '(provider default)')
    group.resolutions[resolution] = (group.resolutions[resolution] ?? 0) + 1
  }
  return {
    projectId,
    projectName: snapshot.project.name,
    plannedAt: new Date().toISOString(),
    summary: {
      totalSlots: snapshot.clipSlots.length,
      existingVideoSlots: 0,
      pendingVideoSlots: 0,
      missingVideoSlots: slots.length,
      builtRequests: outcome.requests.length,
      byEndpoint
    },
    missingSlotIds: slots.map((slot) => slot.id),
    missingFiles,
    costBounds,
    requestHashes,
    referenceFiles,
    ...outcome
  }
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, value]) => value !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => [key, canonical(value)])
    )
  return value
}
export function hashVideoRequest(request: SubmitGenerationRequest): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical(request)))
    .digest('hex')
}
export async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}
export type MissingVideoPlan = Awaited<ReturnType<typeof planMissingVideos>>

/** The approved file hash binds requests, metadata and immutable reference bytes.
 * Replanning may remove completed/inflight slots, but never add or alter one. */
export async function validateFrozenVideoPlan(
  projectId: string,
  services: AppServices,
  planPath: string,
  approvedSha256: string
): Promise<MissingVideoPlan> {
  if (!/^[a-f0-9]{64}$/i.test(approvedSha256))
    throw new Error('A reviewed plan SHA-256 is required')
  const bytes = readFileSync(planPath)
  if (createHash('sha256').update(bytes).digest('hex') !== approvedSha256.toLowerCase())
    throw new Error('Video plan file changed after approval')
  const frozen = JSON.parse(bytes.toString('utf8')) as MissingVideoPlan
  if (
    frozen.projectId !== projectId ||
    !Array.isArray(frozen.requests) ||
    !Array.isArray(frozen.referenceFiles)
  )
    throw new Error('This is not an approved video plan for the selected project')
  const current = await planMissingVideos(projectId, services)
  if (current.skipped.length || current.missingFiles.length)
    throw new Error('Current video inputs have unresolved errors')
  const approved = new Map(
    frozen.requests.map((request) => [request.ownerId, hashVideoRequest(request)])
  )
  if (approved.size !== frozen.requests.length)
    throw new Error('Approved plan contains duplicate slots')
  for (const request of current.requests)
    if (approved.get(request.ownerId) !== hashVideoRequest(request))
      throw new Error(
        `Video inputs changed or were added after approval for slot ${request.ownerId}`
      )
  const referenceHashes = new Map(
    frozen.referenceFiles.map((file) => [file.revisionId, file.sha256])
  )
  for (const file of current.referenceFiles)
    if (referenceHashes.get(file.revisionId) !== file.sha256)
      throw new Error(`Reference bytes changed after approval: ${file.revisionId}`)
  for (const bound of current.costBounds)
    if (bound.conservativeUsd === null || bound.conservativeUsd > 1.5)
      throw new Error(`The reviewed $1.50 video reservation does not cover ${bound.slotId}`)
  return current
}
