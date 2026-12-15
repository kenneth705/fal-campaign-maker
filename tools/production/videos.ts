import type { AppServices } from '../../src/main/services/bootstrap'
import type { SubmitGenerationRequest } from '../../src/shared/domain/jobs'
import { validateFrozenVideoPlan } from './video-requests'
import { runConcurrentMedia, validateSheetEntityIds } from './media'
import type { SheetStylePreset } from '../../src/shared/domain/character-sheet'

interface VideoOptions {
  execute: boolean
  planPath: string
  approvedSha256: string
  limit: number
  slotIds?: string[]
}
interface VideoHooks {
  report: (event: Record<string, unknown>) => void
  waitForJobs: (jobIds: string[]) => Promise<void>
  stopping?: () => boolean
}

async function prepareVideos(
  app: AppServices,
  projectId: string,
  options: VideoOptions,
  hooks: VideoHooks
) {
  if (!Number.isSafeInteger(options.limit) || options.limit < 1)
    throw new Error('--limit must be a positive integer')
  const verified = await validateFrozenVideoPlan(
    projectId,
    app,
    options.planPath,
    options.approvedSha256
  )
  const requests = verified.requests
    .filter(
      (request) =>
        !options.slotIds || (request.ownerId !== null && options.slotIds.includes(request.ownerId))
    )
    .slice(0, options.limit)
  hooks.report({
    projectId,
    verifiedPlan: options.planPath,
    plan: requests.map((request) => ({ slotId: request.ownerId, endpointId: request.endpointId })),
    execute: options.execute
  })
  return requests
}

function admitVideos(
  app: AppServices,
  projectId: string,
  requests: SubmitGenerationRequest[],
  hooks: VideoHooks
) {
  if (!app.budget.context(projectId))
    throw new Error('An active shared production budget is required')
  if (app.budget.getSnapshot()?.uncertainCount)
    throw new Error('Reconcile ambiguous production charges before admitting videos')
  if (hooks.stopping?.()) throw new Error('Stopped before video admission')
  // Queue insertion is synchronous: immutable approved inputs are durable before
  // the caller starts a sheet build that could change a character view.
  const jobs = requests.length ? app.generation.submitBatch(requests) : []
  const jobIds = jobs.map((job) => job.id)
  hooks.report({ projectId, lane: 'videos', admittedJobIds: jobIds })
  return jobIds
}

export async function runFrozenVideos(
  app: AppServices,
  projectId: string,
  options: VideoOptions,
  hooks: VideoHooks
) {
  const requests = await prepareVideos(app, projectId, options, hooks)
  if (!options.execute) return { jobIds: [], requests }
  const jobIds = admitVideos(app, projectId, requests, hooks)
  if (jobIds.length) await hooks.waitForJobs(jobIds)
  return { jobIds }
}

/** One checked frozen video batch, overlapped with the existing sequential sheet
 * lane. Both settle before returning, including partial failures. */
export async function runVideosAndSheets(
  app: AppServices,
  projectId: string,
  options: VideoOptions & {
    sheetLimit: number
    repairEntityIds?: string[]
    sheetEntityIds?: string[]
    portraitReviewPath?: string
    sheetStyle?: SheetStylePreset
    deferReconciliation?: boolean
    continueAfterSheetQualityReview?: boolean
  },
  hooks: VideoHooks
) {
  if (!Number.isSafeInteger(options.sheetLimit) || options.sheetLimit < 0)
    throw new Error('--sheet-limit must be a nonnegative integer')
  const requests = await prepareVideos(app, projectId, options, hooks)
  // Even a disabled sheet lane must reject a mistyped explicit allowlist before
  // admitting videos. The regular sheet preflight handles enabled lanes.
  if (options.sheetLimit === 0 && options.sheetEntityIds !== undefined) {
    validateSheetEntityIds(
      app.entities.list(projectId, 'character').map(({ entity }) => entity.id),
      options.sheetEntityIds
    )
  }
  const sheetOptions = {
    execute: options.execute,
    familyId: '',
    imageLimit: 0,
    sheetLimit: options.sheetLimit,
    repairEntityIds: options.repairEntityIds,
    sheetEntityIds: options.sheetEntityIds,
    portraitReviewPath: options.portraitReviewPath,
    sheetStyle: options.sheetStyle,
    deferReconciliation: options.deferReconciliation,
    continueAfterSheetQualityReview: options.continueAfterSheetQualityReview
  }
  // Validate repair IDs and sheet eligibility before either paid lane starts.
  const sheetPlan =
    options.sheetLimit > 0
      ? await runConcurrentMedia(
          app,
          projectId,
          { ...sheetOptions, execute: false },
          {
            ...hooks,
            report: (event) => hooks.report({ ...event, validationOnly: options.execute })
          }
        )
      : null
  if (!options.execute)
    return { requests, sheets: sheetPlan?.sheets ?? [], lanes: [], failed: false }
  // Synchronous insertion must finish before starting any sheet work. If it
  // throws, the runner's existing shutdown drain still owns any accepted jobs.
  const jobIds = admitVideos(app, projectId, requests, hooks)
  let videoFailure = false
  const videoLane = (async () => {
    if (jobIds.length) await hooks.waitForJobs(jobIds)
    return { jobIds }
  })().catch((error) => {
    videoFailure = true
    throw error
  })
  const sheetLane =
    options.sheetLimit > 0
      ? runConcurrentMedia(
          app,
          projectId,
          {
            ...sheetOptions,
            expectedSheetPortraits: Object.fromEntries(
              (sheetPlan?.sheets ?? []).map((candidate) => [
                candidate.entityId,
                candidate.portraitRevisionId
              ])
            )
          },
          {
            ...hooks,
            stopping: () => videoFailure || !!hooks.stopping?.()
          }
        )
      : Promise.resolve({ failed: false })
  const settled = await Promise.allSettled([videoLane, sheetLane])
  const lanes = settled.map((result, index) =>
    result.status === 'fulfilled'
      ? { lane: index === 0 ? 'videos' : 'sheets', status: result.status, result: result.value }
      : {
          lane: index === 0 ? 'videos' : 'sheets',
          status: result.status,
          error: result.reason instanceof Error ? result.reason.message : String(result.reason)
        }
  )
  const failed = settled.some(
    (result) => result.status === 'rejected' || ('failed' in result.value && result.value.failed)
  )
  hooks.report({
    projectId,
    kind: 'videos-and-sheets-complete',
    lanes,
    failed,
    budget: app.budget.getSnapshot()
  })
  return { lanes, failed }
}
