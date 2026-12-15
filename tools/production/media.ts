import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import type { AppServices } from '../../src/main/services/bootstrap'
import {
  sheetStylePresetSchema,
  type SheetStylePreset
} from '../../src/shared/domain/character-sheet'
import { runMissingSheets } from './sheets'

export function imagePlan(app: AppServices, id: string): Array<{ clipId: string; title: string }> {
  const { db, projectPath } = app.projectSession.getOpenProjectContext(id)
  const pendingOwners = new Set(
    db
      .prepare(
        `SELECT owner_id FROM generation_jobs
    WHERE owner_type='storyboard-clip' AND media_kind='image' AND
    (state NOT IN ('succeeded','failed','cancelled') OR error_message LIKE 'Submission outcome unknown%')`
      )
      .all<{ owner_id: string }>()
      .map((row) => row.owner_id)
  )
  return db
    .prepare(
      `SELECT c.id AS clipId,c.title,c.image_job_id AS jobId,c.image_status AS imageStatus,
    COALESCE(c.confirmed_image_revision_id,c.image_asset_revision_id,s.active_asset_revision_id) AS revisionId
    FROM storyboard_clips c JOIN storyboard_scenes sc ON c.scene_id=sc.id
    JOIN storyboard_acts a ON sc.act_id=a.id JOIN storyboard_drafts d ON a.draft_id=d.id
    LEFT JOIN clip_slots s ON s.id=c.applied_slot_id WHERE d.status='applied'
    ORDER BY a.order_key,sc.order_key,c.order_key`
    )
    .all<{
      clipId: string
      title: string
      jobId: string | null
      imageStatus: string
      revisionId: string | null
    }>()
    .filter((clip) => {
      if (pendingOwners.has(clip.clipId)) return false
      if (clip.jobId) {
        const job = db
          .prepare('SELECT state,error_message FROM generation_jobs WHERE id=?')
          .get<{ state: string; error_message: string | null }>(clip.jobId)
        if (
          job &&
          (!['succeeded', 'failed', 'cancelled'].includes(job.state) ||
            /submission outcome unknown/i.test(job.error_message ?? ''))
        )
          return false
      }
      const revision = clip.revisionId
        ? db
            .prepare('SELECT relative_path,mime_type FROM asset_revisions WHERE id=?')
            .get<{ relative_path: string; mime_type: string }>(clip.revisionId)
        : undefined
      return (
        !revision ||
        !revision.mime_type.startsWith('image/') ||
        !existsSync(resolve(projectPath, revision.relative_path))
      )
    })
    .map(({ clipId, title }) => ({ clipId, title }))
}

interface MediaOptions {
  execute: boolean
  familyId: string
  imageLimit: number
  sheetLimit: number
  clipIds?: string[]
  repairEntityIds?: string[]
  sheetEntityIds?: string[]
  portraitReviewPath?: string
  sheetStyle?: SheetStylePreset
  deferReconciliation?: boolean
  continueAfterSheetQualityReview?: boolean
  /** Preflight identity fence used by the combined frozen-video runner. */
  expectedSheetPortraits?: Readonly<Record<string, string | null>>
}
interface MediaHooks {
  report: (event: Record<string, unknown>) => void
  waitForJobs: (jobIds: string[]) => Promise<void>
  stopping?: () => boolean
}
const REPAIR_KIND = 'production-sheet-repair'

/** Undefined selects all; an explicit list is an allowlist, including for repairs. */
export function validateSheetEntityIds(knownIds: readonly string[], requested?: readonly string[]) {
  if (requested === undefined) return null
  const selected = new Set(requested.map((id) => id.trim()))
  if (selected.size === 0 || selected.has(''))
    throw new Error(
      '--sheet-entities must contain a nonempty comma-separated list of character IDs'
    )
  const known = new Set(knownIds)
  const unknown = [...selected].filter((id) => !known.has(id))
  if (unknown.length)
    throw new Error(`Unknown --sheet-entities character IDs: ${unknown.join(', ')}`)
  return selected
}

const portraitReviewSchema = z
  .object({
    projectId: z.string().min(1),
    items: z.array(
      z.object({ entityId: z.string().min(1), revisionId: z.string().min(1) }).strict()
    )
  })
  .strict()

/** Explicit external review evidence for legacy projects, never onboarding approval. */
function portraitResolver(app: AppServices, projectId: string, reviewPath?: string) {
  const review = reviewPath
    ? portraitReviewSchema.parse(JSON.parse(readFileSync(resolve(reviewPath), 'utf8')))
    : null
  if (review && review.projectId !== projectId)
    throw new Error('Portrait review belongs to another project')
  const reviewed = new Map(review?.items.map((item) => [item.entityId, item.revisionId]))
  if (review && reviewed.size !== review.items.length)
    throw new Error('Portrait review contains duplicate character IDs')
  const initialCharacters = app.entities.list(projectId, 'character')
  if (review) {
    const known = new Set(initialCharacters.map(({ entity }) => entity.id))
    for (const id of reviewed.keys())
      if (!known.has(id)) throw new Error(`Unknown portrait review character: ${id}`)
  }
  const resolvePortrait = (entityId: string) => {
    const character = app.entities
      .list(projectId, 'character')
      .find(({ entity }) => entity.id === entityId)
    if (!character) throw new Error(`Portrait character not found: ${entityId}`)
    const current =
      character.views.find((view) => view.id === character.entity.defaultViewId)
        ?.activeRevisionId ?? null
    const approved = app.onboarding.getApprovedPortrait(projectId, entityId)
    if (review) {
      const reviewedRevision = reviewed.get(entityId)
      if (!reviewedRevision)
        throw new Error(`Portrait review is missing character: ${character.entity.name}`)
      if (reviewedRevision !== current)
        throw new Error(`Default portrait differs from review manifest: ${character.entity.name}`)
      const file = app.media.getRevisionFile(projectId, reviewedRevision).absolutePath
      if (!existsSync(file) || !statSync(file).isFile())
        throw new Error(`Reviewed portrait file is missing: ${character.entity.name}`)
    }
    // Undefined means legacy/no proposal. Null is an explicit unapproved or
    // revoked onboarding portrait and must never fall through to external review.
    const revisionId = approved !== undefined ? approved : (reviewed.get(entityId) ?? null)
    return {
      revisionId,
      defaultRevisionId: current,
      reviewSource: approved
        ? 'onboarding-approved'
        : review && revisionId
          ? resolve(reviewPath!)
          : null
    }
  }
  // The manifest covers every default, including excluded group references used
  // by images; selecting sheets must never hide an unchecked image reference.
  if (review) for (const { entity } of initialCharacters) resolvePortrait(entity.id)
  return resolvePortrait
}

/** One process and one session: freeze/admit still requests before allowing any
 * sheet mutation, then wait for both lanes even when one fails. No auto approval. */
export async function runConcurrentMedia(
  app: AppServices,
  projectId: string,
  options: MediaOptions,
  hooks: MediaHooks
) {
  for (const [name, limit] of [
    ['image', options.imageLimit],
    ['sheet', options.sheetLimit]
  ] as const)
    if (!Number.isSafeInteger(limit) || limit < 0)
      throw new Error(`${name} limit must be a nonnegative integer`)
  if (options.imageLimit + options.sheetLimit === 0)
    throw new Error('At least one media limit must be positive')
  const characters = app.entities.list(projectId, 'character')
  const sheetStyle =
    options.sheetStyle === undefined ? undefined : sheetStylePresetSchema.parse(options.sheetStyle)
  const resolvePortrait = portraitResolver(app, projectId, options.portraitReviewPath)
  const byId = new Map(characters.map((entry) => [entry.entity.id, entry]))
  const selectedSheetIds = validateSheetEntityIds([...byId.keys()], options.sheetEntityIds)
  const repairs = [...new Set(options.repairEntityIds ?? [])]
  for (const entityId of repairs) {
    const character = byId.get(entityId)
    if (!character) throw new Error(`Repair character not found: ${entityId}`)
    if (
      !character.views.some(
        (view) => view.label.toLowerCase() === 'character sheet' && view.activeRevisionId
      )
    )
      throw new Error(`Repair requires an existing character sheet: ${character.entity.name}`)
  }
  const budget = app.budget.context(projectId)
  const campaignId = budget?.campaignId ?? null
  const operations = app.operations.list(projectId)
  const blockedReason = (entityId: string): string | null => {
    const oldRepair = operations.find(
      (op) =>
        op.kind === REPAIR_KIND && op.targetId === entityId && op.input.campaignId === campaignId
    )
    if (oldRepair)
      return `Repair already recorded (${oldRepair.status}); inspect its durable result before another purchase`
    const active = operations.find(
      (op) =>
        op.kind === 'character-sheet' &&
        op.targetId === entityId &&
        (['queued', 'running', 'interrupted'].includes(op.status) ||
          (op.status === 'failed' && op.jobIds.length > 0))
    )
    return active ? `Existing ${active.status} character-sheet operation requires recovery` : null
  }
  const missing = app.characterSheet.listMissingSheets(projectId)
  const allSheetCandidates = [
    ...repairs.map((entityId) => ({ entityId, kind: 'repair' as const })),
    ...missing.candidates
      .filter((candidate) => !repairs.includes(candidate.entityId))
      .map((candidate) => ({ entityId: candidate.entityId, kind: 'missing' as const }))
  ]
  const excludedSheetEntityIds = allSheetCandidates
    .filter((candidate) => selectedSheetIds && !selectedSheetIds.has(candidate.entityId))
    .map((candidate) => candidate.entityId)
  const sheetPlan = allSheetCandidates
    .filter((candidate) => !selectedSheetIds || selectedSheetIds.has(candidate.entityId))
    .map((candidate) => {
      const character = byId.get(candidate.entityId)!
      const sheet = character.views.find((view) => view.label.toLowerCase() === 'character sheet')
      const portrait = resolvePortrait(candidate.entityId)
      return {
        ...candidate,
        name: character.entity.name,
        priorSheetRevisionId: sheet?.activeRevisionId ?? null,
        portraitRevisionId: portrait.revisionId,
        portraitReviewSource: portrait.reviewSource,
        sheetStyle: sheetStyle ?? null,
        blockedReason: blockedReason(candidate.entityId)
      }
    })
  const sheets = sheetPlan
    .filter((candidate) => !candidate.blockedReason)
    .slice(0, options.sheetLimit)
  if (options.expectedSheetPortraits) {
    for (const candidate of sheets) {
      if (options.expectedSheetPortraits[candidate.entityId] !== candidate.portraitRevisionId)
        throw new Error(`Sheet portrait differs from frozen preflight: ${candidate.name}`)
    }
  }
  const images = imagePlan(app, projectId)
    .filter((clip) => !options.clipIds || options.clipIds.includes(clip.clipId))
    .slice(0, options.imageLimit)
  hooks.report({
    projectId,
    execute: options.execute,
    kind: 'media-plan',
    images,
    sheets,
    sheetEntityIds: selectedSheetIds ? [...selectedSheetIds] : null,
    excludedSheetEntityIds,
    portraitReviewPath: options.portraitReviewPath ? resolve(options.portraitReviewPath) : null,
    portraitReferences: characters.map(({ entity }) => ({
      entityId: entity.id,
      ...resolvePortrait(entity.id)
    })),
    skippedSheets: sheetPlan.filter((candidate) => candidate.blockedReason),
    ineligibleSheets: missing.skipped.filter(
      (candidate) => !selectedSheetIds || selectedSheetIds.has(candidate.entityId)
    )
  })
  if (!options.execute) return { images, sheets, lanes: [], failed: false }
  if (!budget) throw new Error('An active shared production budget is required')
  if (app.budget.getSnapshot()?.uncertainCount)
    throw new Error('Reconcile ambiguous production charges before admitting more media')
  if (hooks.stopping?.()) throw new Error('Stopped before media admission')
  // Image tags use default views. Check those defaults still represent approved
  // portraits; generated sheets must not silently become a new identity source.
  if (images.length)
    for (const { entity } of characters) {
      const portrait = resolvePortrait(entity.id)
      if (!portrait.revisionId || portrait.defaultRevisionId !== portrait.revisionId)
        throw new Error(
          `Default portrait lacks matching onboarding approval or explicit portrait review: ${entity.name}`
        )
    }
  let imageFailure = false
  const imageLane = (async () => {
    try {
      // This method prepares and queues the full batch synchronously. Its stored
      // upload revision IDs therefore cannot change when a sheet completes.
      const jobs = images.length
        ? app.storyboard.generateImages(
            projectId,
            images.map((clip) => clip.clipId),
            options.familyId
          )
        : []
      const jobIds = jobs.map((job) => job.id)
      hooks.report({ projectId, lane: 'images', admittedJobIds: jobIds })
      if (jobIds.length) await hooks.waitForJobs(jobIds)
      return { jobIds }
    } catch (error) {
      imageFailure = true
      throw error
    }
  })()
  const sheetReviewPending: Array<{
    entityId: string
    revisionId: string
    judgeOutcome: 'all-attempts-failed'
  }> = []
  const sheetResults: Array<{
    entityId: string
    kind: string
    revisionId: string
    judgeOutcome: string | null
  }> = []
  const sheetLane = (async () => {
    const results = sheetResults
    const visited = new Set<string>()
    for (const candidate of sheets) {
      if (visited.has(candidate.entityId)) continue
      visited.add(candidate.entityId)
      if (hooks.stopping?.() || imageFailure)
        throw new Error('Stopped before next sheet after interruption or image-lane failure')
      // Refresh operation/portrait/view guards after every await.
      if (app.characterSheet.isBuildActive(projectId, candidate.entityId))
        throw new Error('A character sheet is already in flight')
      const currentPortrait = resolvePortrait(candidate.entityId)
      if (
        !candidate.portraitRevisionId ||
        currentPortrait.revisionId !== candidate.portraitRevisionId
      )
        throw new Error(
          `Reviewed portrait is missing or changed before sheet admission: ${candidate.name}`
        )
      if (candidate.kind === 'missing') {
        const result = await runMissingSheets(
          app,
          projectId,
          {
            limit: 1,
            execute: true,
            entityIds: [candidate.entityId],
            stylePreset: sheetStyle,
            deferReconciliation: options.deferReconciliation,
            portraitRevisionIds: { [candidate.entityId]: candidate.portraitRevisionId },
            stopping: () => !!hooks.stopping?.() || imageFailure
          },
          (event) => hooks.report({ ...event, lane: 'sheets' })
        )
        for (const row of result.results) results.push({ ...row, kind: 'missing' })
        if (app.budget.getSnapshot()?.uncertainCount)
          throw new Error('Stopped sheet admission while a production charge is ambiguous')
        if (result.stoppedForReview) {
          const row = result.results.length === 1 ? result.results[0] : undefined
          if (
            options.continueAfterSheetQualityReview &&
            result.stoppedForReview === candidate.entityId &&
            row?.entityId === candidate.entityId &&
            row.judgeOutcome === 'all-attempts-failed' &&
            row.revisionId.trim().length > 0
          ) {
            const evidence = {
              entityId: candidate.entityId,
              revisionId: row.revisionId,
              judgeOutcome: 'all-attempts-failed' as const
            }
            sheetReviewPending.push(evidence)
            hooks.report({
              projectId,
              lane: 'sheets',
              ...evidence,
              retainedForReview: true,
              approved: false,
              continuationPolicy:
                'explicit missing-sheet quality review; next distinct prevalidated character only'
            })
            continue
          }
          return { results, stoppedForReview: result.stoppedForReview }
        }
      } else {
        const current = app.entities
          .list(projectId, 'character')
          .find((entry) => entry.entity.id === candidate.entityId)
        const revision = current?.views.find(
          (view) => view.label.toLowerCase() === 'character sheet'
        )?.activeRevisionId
        if (revision !== candidate.priorSheetRevisionId)
          throw new Error(`Sheet changed before explicit repair: ${candidate.name}`)
        if (
          app.operations
            .list(projectId)
            .some(
              (op) =>
                op.kind === REPAIR_KIND &&
                op.targetId === candidate.entityId &&
                op.input.campaignId === campaignId
            )
        )
          throw new Error('The requested repair was already admitted')
        const operation = app.operations.start(projectId, {
          kind: REPAIR_KIND,
          targetId: candidate.entityId,
          input: { campaignId, ...candidate }
        })
        try {
          app.operations.update(projectId, operation.id, { status: 'running' })
          const result = await app.characterSheet.buildSheet(projectId, {
            entityId: candidate.entityId,
            portraitRevisionId: candidate.portraitRevisionId ?? undefined,
            ...(sheetStyle ? { stylePreset: sheetStyle } : {})
          })
          app.operations.update(projectId, operation.id, {
            status: 'completed',
            result: { ...result }
          })
          hooks.report({
            projectId,
            lane: 'sheets',
            entityId: candidate.entityId,
            result,
            budget: app.budget.getSnapshot()
          })
          results.push({
            entityId: candidate.entityId,
            kind: 'repair',
            revisionId: result.revisionId,
            judgeOutcome: result.judgeOutcome
          })
          if (options.deferReconciliation) {
            hooks.report({
              projectId,
              lane: 'sheets',
              entityId: candidate.entityId,
              reconciliationDeferred: 'explicit batch boundary; reservations retained',
              reservationRetained: true
            })
          } else
            try {
              hooks.report({
                projectId,
                lane: 'sheets',
                reconciled: await app.budgetPricing.reconcile(app.budget),
                budget: app.budget.getSnapshot()
              })
            } catch (error) {
              hooks.report({
                projectId,
                lane: 'sheets',
                reconciliationDeferred: String(error),
                reservationRetained: true
              })
            }
          if (result.judgeOutcome !== 'judged-pass')
            return { results, stoppedForReview: candidate.entityId }
        } catch (error) {
          app.operations.update(projectId, operation.id, {
            status: 'failed',
            error: error instanceof Error ? error.message : String(error)
          })
          throw error
        }
      }
    }
    return { results, stoppedForReview: null }
  })()
  const settled = await Promise.allSettled([imageLane, sheetLane])
  const lanes = settled.map((result, index) =>
    result.status === 'fulfilled'
      ? { lane: index === 0 ? 'images' : 'sheets', status: result.status, result: result.value }
      : {
          lane: index === 0 ? 'images' : 'sheets',
          status: result.status,
          error: result.reason instanceof Error ? result.reason.message : String(result.reason)
        }
  )
  const failed = settled.some(
    (result) =>
      result.status === 'rejected' ||
      ('stoppedForReview' in result.value && !!result.value.stoppedForReview)
  )
  hooks.report({
    projectId,
    kind: 'media-complete',
    sheetReviewPending,
    sheetResults,
    requiresSheetReview: sheetReviewPending.length > 0,
    lanes,
    failed,
    budget: app.budget.getSnapshot()
  })
  return {
    images,
    sheets,
    lanes,
    failed,
    sheetReviewPending,
    sheetResults,
    requiresSheetReview: sheetReviewPending.length > 0
  }
}
