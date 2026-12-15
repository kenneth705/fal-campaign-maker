import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import type { AppServices } from '../../src/main/services/bootstrap'
import type { ProductionOperation } from '../../src/shared/domain/production-operations'
import { sheetStylePresetSchema } from '../../src/shared/domain/character-sheet'
import type { SubmitGenerationRequest } from '../../src/shared/domain/jobs'
import { buildSheetPrompt, countWords } from '../../src/main/services/character-sheet-prompts'
import { deriveBillingUnits } from '../../src/main/generation/budget-adapter'

const KIND = 'production-sheet-polish'
const ADOPTION_KIND = 'production-sheet-polish-adoption'
const ENDPOINT = 'fal-ai/nano-banana-pro/edit'
const slotsSchema = z
  .object({
    layout: z.string().min(1),
    identity: z.string(),
    wardrobe: z.string(),
    views: z.string().min(1),
    style: z.string().min(1),
    light: z.string().min(1),
    negative: z.string().min(1)
  })
  .strict()
export const sheetPolishManifestSchema = z
  .object({
    projectId: z.string().uuid(),
    items: z
      .array(
        z
          .object({
            entityId: z.string().uuid(),
            sourceCandidateRevisionId: z.string().uuid(),
            approvedPortraitRevisionId: z.string().uuid(),
            critique: z.string().trim().min(1).max(1200),
            seed: z.number().int().min(0).max(2147483647)
          })
          .strict()
      )
      .min(1)
      .max(2)
  })
  .strict()
type Item = z.infer<typeof sheetPolishManifestSchema>['items'][number]
/** The queue supports append paths, not numeric bracket indices. Order defines image roles. */
export function sheetPolishUploads(
  item: Pick<Item, 'sourceCandidateRevisionId' | 'approvedPortraitRevisionId'>
): SubmitGenerationRequest['uploads'] {
  return [
    { payloadPath: 'image_urls[]', revisionId: item.sourceCandidateRevisionId },
    { payloadPath: 'image_urls[]', revisionId: item.approvedPortraitRevisionId }
  ]
}
type Hooks = {
  report: (event: Record<string, unknown>) => void
  waitForJobs: (ids: string[]) => Promise<void>
  stopping?: () => boolean
}
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
function stable(value: unknown): string {
  const order = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(order)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v)
              .filter(([, x]) => x !== undefined)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, x]) => [k, order(x)])
          )
        : v
  return JSON.stringify(order(value))
}
function mediaRevision(app: AppServices, projectId: string, revisionId: string) {
  const asset = app.media
    .listAssets(projectId)
    .find((asset) => asset.revisions.some((revision) => revision.id === revisionId))
  const revision = asset?.revisions.find((revision) => revision.id === revisionId)
  if (!asset || asset.asset.projectId !== projectId || asset.asset.kind !== 'image' || !revision)
    throw new Error(`Project image revision is missing: ${revisionId}`)
  const file = app.media.getRevisionFile(projectId, revisionId)
  if (!file.mimeType.startsWith('image/')) throw new Error('Sheet polish requires image references')
  return { asset, revision, sha256: hash(readFileSync(file.absolutePath)) }
}
function currentSheet(app: AppServices, projectId: string, item: Item) {
  const character = app.entities
    .list(projectId, 'character')
    .find(({ entity }) => entity.id === item.entityId)
  const view = character?.views.find((view) => view.label.toLowerCase() === 'character sheet')
  if (!character || !view) throw new Error(`Character sheet is missing: ${item.entityId}`)
  if (
    app.onboarding.getApprovedPortrait(projectId, item.entityId) !== item.approvedPortraitRevisionId
  )
    throw new Error(`Approved portrait changed or is unapproved: ${character.entity.name}`)
  return { character, view }
}
function budgetContext(app: AppServices, projectId: string) {
  const context = app.budget.context(projectId)
  if (!context) throw new Error('An active shared production budget is required')
  if (app.budget.getSnapshot()?.uncertainCount)
    throw new Error('Reconcile uncertain production charges first')
  return context
}

/** Read-only, with no uploads or billing calls. Persist the returned plan and approve its file SHA. */
export function planSheetPolish(app: AppServices, projectId: string, raw: unknown) {
  const manifest = sheetPolishManifestSchema.parse(raw)
  if (manifest.projectId !== projectId)
    throw new Error('Sheet polish manifest belongs to another project')
  if (new Set(manifest.items.map((item) => item.entityId)).size !== manifest.items.length)
    throw new Error('Duplicate sheet polish entities')
  const budget = budgetContext(app, projectId)
  const previous = app.operations
    .list(projectId)
    .filter((op) => op.kind === KIND && op.input.campaignId === budget.campaignId)
  for (const item of manifest.items) {
    if (
      previous.some(
        (op) =>
          op.targetId === item.entityId &&
          op.input.sourceCandidateRevisionId === item.sourceCandidateRevisionId
      )
    )
      throw new Error(
        'This source sheet already has a polish intent; recover its saved job/result without resubmitting'
      )
  }
  if (previous.length + manifest.items.length > 2)
    throw new Error('At most two diagnosed sheet polish candidates are allowed in this campaign')
  const family = app.catalog
    .listFamilies()
    .find(
      (family) =>
        family.enabled &&
        family.endpoints.some(
          (endpoint) => endpoint.endpointId === ENDPOINT && endpoint.status === 'active'
        )
    )
  const endpoint = family?.endpoints.find(
    (endpoint) => endpoint.endpointId === ENDPOINT && endpoint.status === 'active'
  )
  if (!family || !endpoint)
    throw new Error('Nano Banana Pro edit is not active in an enabled catalog family')
  const targets = manifest.items.map((item) => {
    const { character, view } = currentSheet(app, projectId, item)
    if (view.activeRevisionId !== item.sourceCandidateRevisionId)
      throw new Error(`Current sheet differs from reviewed candidate: ${character.entity.name}`)
    if (app.characterSheet.isBuildActive(projectId, item.entityId))
      throw new Error('A character sheet build is already active')
    const candidate = mediaRevision(app, projectId, item.sourceCandidateRevisionId)
    const portrait = mediaRevision(app, projectId, item.approvedPortraitRevisionId)
    const source = app.media
      .listAssets(projectId)
      .flatMap((asset) => asset.revisions)
      .find(
        (revision) =>
          revision.checksum === candidate.revision.checksum &&
          revision.provenance?.kind === 'character-sheet'
      )
    if (!source?.provenance || source.provenance.sheetType !== 'production')
      throw new Error('Exact production-sheet generation provenance is required')
    const slots = slotsSchema.parse(source.provenance.slots)
    const stylePreset = sheetStylePresetSchema.parse(source.provenance.stylePreset)
    const golden = buildSheetPrompt({
      identity: slots.identity,
      wardrobe: slots.wardrobe,
      sheetType: 'production',
      stylePreset,
      portraitAnchored: true
    })
    if (stable(slots) !== stable(golden.slots))
      throw new Error(
        'Saved sheet slots differ from the current golden production contract; review explicitly before polishing'
      )
    if (countWords(golden.prompt) > 280) throw new Error('Positive sheet slots exceed 280 words')
    // The requested diagnosed critique follows the existing runner's explicit
    // addendum exception. Never truncate/re-extract unrelated identity slots.
    const prompt = `${golden.prompt}\n\nREPAIR CRITIQUE:\n${item.critique}`
    const providerInput = {
      prompt,
      image_urls: [] as string[],
      system_prompt: `Image 1 is the sheet candidate to repair. Image 2 is the approved portrait and sole visual authority for face, hair, age, proportions and visible wardrobe. Preserve image 1's successful details, but follow image 2 whenever they conflict. Do not copy the portrait background.\n\nAvoid: ${slots.negative}`,
      aspect_ratio: '16:9',
      resolution: '4K',
      output_format: 'png',
      num_images: 1,
      seed: item.seed
    }
    const pricingRule = budget.pricingRules.find((rule) => {
      if (rule.endpointId !== ENDPOINT) return false
      try {
        deriveBillingUnits(providerInput, rule)
        return true
      } catch {
        return false
      }
    })
    if (!pricingRule)
      throw new Error('No reviewed budget pricing rule covers the 4K polish request')
    const request: SubmitGenerationRequest = {
      projectId,
      ownerType: 'free',
      ownerId: null,
      mediaKind: 'image',
      familyId: family.id,
      endpointId: ENDPOINT,
      capability: endpoint.capability,
      providerInput,
      uploads: sheetPolishUploads(item),
      provenance: {
        promptLayers: [],
        effectivePrompt: prompt,
        referenceRevisionIds: [item.sourceCandidateRevisionId, item.approvedPortraitRevisionId],
        seed: item.seed,
        normalizedSettings: {
          kind: KIND,
          viewId: view.id,
          ...item,
          slots,
          sheetType: 'production',
          stylePreset,
          requiresHumanReview: true
        }
      },
      displayName: `${character.entity.name} — diagnosed sheet polish (unapproved)`,
      attachToSlot: false
    }
    return {
      ...item,
      name: character.entity.name,
      viewId: view.id,
      slots,
      stylePreset,
      sourceAssetId: candidate.revision.assetId,
      sourceSha256: candidate.sha256,
      portraitSha256: portrait.sha256,
      generationProvenanceRevisionId: source.id,
      request,
      pricingRule,
      basePositiveWords: countWords(golden.prompt),
      critiqueWords: countWords(item.critique)
    }
  })
  return { kind: KIND, projectId, campaignId: budget.campaignId, manifest, targets }
}
type Plan = ReturnType<typeof planSheetPolish>
type Target = Plan['targets'][number]
const MISSING_IMAGES_ERROR = 'image_urls: At least one image URL is required.'
const correctionManifestSchema = z
  .object({
    projectId: z.string().uuid(),
    items: z
      .array(
        z
          .object({
            operationId: z.string().uuid(),
            jobId: z.string().uuid(),
            acceptedRequestId: z.string().uuid()
          })
          .strict()
      )
      .min(1)
      .max(2)
  })
  .strict()

/** Only the known terminal empty-image validation can get one corrected submission. */
export function planSheetPolishCorrection(app: AppServices, projectId: string, raw: unknown) {
  const manifest = correctionManifestSchema.parse(raw)
  if (manifest.projectId !== projectId)
    throw new Error('Correction manifest belongs to another project')
  if (new Set(manifest.items.map((item) => item.operationId)).size !== manifest.items.length)
    throw new Error('Duplicate correction operation')
  const context = budgetContext(app, projectId)
  const operations = app.operations.list(projectId)
  const originals = operations.filter(
    (op) => op.kind === KIND && op.input.campaignId === context.campaignId && !op.input.correctionOf
  )
  if (originals.length > 2)
    throw new Error('Original polish campaign exceeds the two-candidate cap')
  const { db } = app.projectSession.getOpenProjectContext(projectId)
  const targets = manifest.items.map((item) => {
    const operation = requirePolish(app, projectId, item.operationId)
    if (
      operation.input.campaignId !== context.campaignId ||
      operation.input.correctionOf ||
      operation.status !== 'failed' ||
      operation.error !== MISSING_IMAGES_ERROR ||
      operation.jobIds.length !== 1 ||
      operation.jobIds[0] !== item.jobId ||
      Object.keys(operation.result).length > 0
    )
      throw new Error('Correction requires the exact original failed empty-image validation intent')
    if (operations.some((op) => op.kind === KIND && op.input.correctionOf === operation.id))
      throw new Error(
        'This rejected operation already has a correction intent; recover it without resubmitting'
      )
    const job = app.generation.get(projectId, item.jobId)
    if (
      job.state !== 'failed' ||
      job.errorMessage !== MISSING_IMAGES_ERROR ||
      job.resultAssetId ||
      job.ownerType !== 'free' ||
      job.ownerId !== operation.id ||
      job.endpointId !== ENDPOINT ||
      (job.falRequestId !== null && job.falRequestId !== item.acceptedRequestId)
    )
      throw new Error('Correction requires a terminal missing-image validation job with no output')
    const reservation = app.budget
      .getSnapshot()
      ?.reservations.find(
        (reservation) =>
          reservation.requestId === item.acceptedRequestId &&
          reservation.projectId === projectId &&
          reservation.endpointId === ENDPOINT
      )
    if (!reservation)
      throw new Error('Accepted rejected request ID is not retained in the project budget ledger')
    const sent = db
      .prepare('SELECT provider_input FROM generation_jobs WHERE id = ?')
      .get<{ provider_input: string }>(job.id)
    const input = JSON.parse(sent?.provider_input ?? 'null') as Record<string, unknown> | null
    if (
      !input ||
      !Array.isArray(input.image_urls) ||
      input.image_urls.length !== 0 ||
      typeof input['image_urls[0]'] !== 'string' ||
      !input['image_urls[0]'] ||
      typeof input['image_urls[1]'] !== 'string' ||
      !input['image_urls[1]']
    )
      throw new Error('Saved provider payload does not prove the known bracket-path defect')
    const target = operationTarget(operation)
    if (
      stable(target.request.uploads) !==
      stable([
        { payloadPath: 'image_urls[0]', revisionId: target.sourceCandidateRevisionId },
        { payloadPath: 'image_urls[1]', revisionId: target.approvedPortraitRevisionId }
      ])
    )
      throw new Error('Original frozen reference paths do not match the diagnosed defect')
    const current = currentSheet(app, projectId, target)
    if (
      current.view.id !== target.viewId ||
      current.view.activeRevisionId !== target.sourceCandidateRevisionId ||
      app.characterSheet.isBuildActive(projectId, target.entityId)
    )
      throw new Error('Sheet changed or has an active build since the rejected request')
    if (
      mediaRevision(app, projectId, target.sourceCandidateRevisionId).sha256 !==
        target.sourceSha256 ||
      mediaRevision(app, projectId, target.approvedPortraitRevisionId).sha256 !==
        target.portraitSha256
    )
      throw new Error('Correction reference bytes changed')
    if (!context.pricingRules.some((rule) => stable(rule) === stable(target.pricingRule)))
      throw new Error('Reviewed pricing rule changed before correction')
    return {
      ...target,
      request: { ...target.request, uploads: sheetPolishUploads(target) },
      correctionOf: operation.id,
      rejectedJobId: job.id,
      rejectedAcceptedRequestId: item.acceptedRequestId,
      rejectedError: job.errorMessage,
      rejectedProviderInputSha256: hash(stable(input))
    }
  })
  return {
    kind: 'production-sheet-polish-correction-plan',
    projectId,
    campaignId: context.campaignId,
    manifest,
    targets
  }
}

export async function runSheetPolishCorrection(
  app: AppServices,
  projectId: string,
  options: { planPath: string; approvedSha256: string; execute: boolean },
  hooks: Hooks
) {
  const bytes = readFileSync(options.planPath)
  if (
    !/^[a-f0-9]{64}$/i.test(options.approvedSha256) ||
    hash(bytes) !== options.approvedSha256.toLowerCase()
  )
    throw new Error('Correction plan file differs from the reviewed SHA-256')
  const frozen = JSON.parse(bytes.toString('utf8')) as ReturnType<typeof planSheetPolishCorrection>
  if (frozen.kind !== 'production-sheet-polish-correction-plan' || frozen.projectId !== projectId)
    throw new Error('Not a sheet polish correction plan for this project')
  const current = planSheetPolishCorrection(app, projectId, frozen.manifest)
  if (stable(frozen) !== stable(current))
    throw new Error('Correction evidence changed after review')
  hooks.report({
    projectId,
    kind: current.kind,
    targets: current.targets,
    execute: options.execute
  })
  if (!options.execute) return { results: [], failed: false }
  return admitPolish(
    app,
    projectId,
    current.targets,
    current.campaignId,
    options.approvedSha256,
    hooks,
    current.targets.map(
      ({
        correctionOf,
        rejectedJobId,
        rejectedAcceptedRequestId,
        rejectedError,
        rejectedProviderInputSha256
      }) => ({
        correctionOf,
        rejectedJobId,
        rejectedAcceptedRequestId,
        rejectedError,
        rejectedProviderInputSha256
      })
    )
  )
}
function requirePolish(app: AppServices, projectId: string, operationId: string) {
  const operation = app.operations
    .list(projectId)
    .find((op) => op.id === operationId && op.kind === KIND)
  if (!operation || operation.projectId !== projectId)
    throw new Error('Sheet polish operation was not found in this project')
  return operation
}
function operationTarget(operation: ProductionOperation): Target {
  const target = operation.input.target as Target | undefined
  if (!target || target.entityId !== operation.targetId)
    throw new Error('Sheet polish operation has invalid frozen target evidence')
  return target
}
async function finishPolish(
  app: AppServices,
  projectId: string,
  operations: ProductionOperation[],
  hooks: Hooks
) {
  let waitError: unknown
  try {
    await hooks.waitForJobs(operations.flatMap((op) => op.jobIds))
  } catch (error) {
    waitError = error
  }
  const results = operations.map((operation) => {
    if (operation.jobIds.length !== 1)
      throw new Error('Sheet polish intent has no unique durable job; inspect it before recovery')
    const job = app.generation.get(projectId, operation.jobIds[0]!)
    if (!job || job.ownerType !== 'free' || job.ownerId !== operation.id)
      throw new Error('Polish job ownership does not match its operation')
    const hasBaseline =
      operation.status === 'completed' ||
      ['revisionId', 'assetId', 'jobId', 'resultSha256', 'resultChecksum'].some(
        (key) => operation.result[key] !== undefined
      )
    if (hasBaseline && (job.state !== 'succeeded' || operation.result.jobId !== job.id))
      throw new Error('Saved polish completion job changed; recovery cannot replace it')
    if (job.state !== 'succeeded' || !job.resultAssetId) {
      const error = job.errorMessage ?? String(waitError ?? `Polish job remains ${job.state}`)
      app.operations.update(projectId, operation.id, {
        status: ['failed', 'cancelled'].includes(job.state) ? 'failed' : 'interrupted',
        error
      })
      return { operationId: operation.id, status: job.state, error }
    }
    const asset = app.media
      .listAssets(projectId)
      .find((asset) => asset.asset.id === job.resultAssetId)
    if (!asset) throw new Error('Successful polish job has no saved image asset')
    const originalResultId =
      typeof operation.result.revisionId === 'string'
        ? operation.result.revisionId
        : asset.revisions.find((revision) => revision.version === 1)?.id
    if (!originalResultId) throw new Error('Generated polish asset has no original result revision')
    const result = mediaRevision(app, projectId, originalResultId)
    if (
      result.asset.asset.id !== job.resultAssetId ||
      (hasBaseline &&
        (operation.result.revisionId !== result.revision.id ||
          operation.result.assetId !== result.asset.asset.id ||
          operation.result.jobId !== job.id ||
          operation.result.resultSha256 !== result.sha256 ||
          operation.result.resultChecksum !== result.revision.checksum))
    )
      throw new Error('Saved polish completion evidence changed; recovery cannot replace it')
    const saved = {
      ...operation.result,
      revisionId: result.revision.id,
      assetId: result.asset.asset.id,
      resultSha256: result.sha256,
      resultChecksum: result.revision.checksum,
      requiresHumanReview: true,
      approved: false,
      jobId: job.id
    }
    app.operations.update(projectId, operation.id, {
      status: 'completed',
      result: saved,
      error: null
    })
    hooks.report({
      projectId,
      operationId: operation.id,
      result: saved,
      currentSheetPreserved: true
    })
    return { operationId: operation.id, status: 'completed', ...saved }
  })
  return { results, failed: results.some((result) => result.status !== 'completed') }
}

export async function runSheetPolish(
  app: AppServices,
  projectId: string,
  options: { planPath: string; approvedSha256: string; execute: boolean },
  hooks: Hooks
) {
  const bytes = readFileSync(options.planPath)
  if (
    !/^[a-f0-9]{64}$/i.test(options.approvedSha256) ||
    hash(bytes) !== options.approvedSha256.toLowerCase()
  )
    throw new Error('Sheet polish plan file differs from the reviewed SHA-256')
  const frozen = JSON.parse(bytes.toString('utf8')) as Plan
  if (frozen.kind !== KIND || frozen.projectId !== projectId)
    throw new Error('Not a sheet polish plan for this project')
  const current = planSheetPolish(app, projectId, frozen.manifest)
  if (stable(current) !== stable(frozen))
    throw new Error('Sheet polish state, references or request changed after review')
  hooks.report({
    projectId,
    kind: 'sheet-polish-plan',
    targets: current.targets,
    execute: options.execute
  })
  if (!options.execute) return { results: [], failed: false }
  return admitPolish(
    app,
    projectId,
    current.targets,
    current.campaignId,
    options.approvedSha256,
    hooks
  )
}

function admitPolish(
  app: AppServices,
  projectId: string,
  targets: Target[],
  campaignId: string,
  approvedSha256: string,
  hooks: Hooks,
  linkedEvidence: Record<string, unknown>[] = []
) {
  if (hooks.stopping?.()) throw new Error('Stopped before sheet polish admission')
  const { db } = app.projectSession.getOpenProjectContext(projectId)
  // One synchronous transaction closes intent→job-ID crash gaps before workers
  // can upload/submit. Queue ownership is free so no entity-view auto-activation runs.
  const ids = db.transaction(() =>
    targets.map((target, index) => {
      const operation = app.operations.start(projectId, {
        kind: KIND,
        targetId: target.entityId,
        input: {
          ...linkedEvidence[index],
          campaignId,
          sourceCandidateRevisionId: target.sourceCandidateRevisionId,
          approvedSha256: approvedSha256.toLowerCase(),
          target
        }
      })
      const job = app.generation.submit({
        ...target.request,
        ownerId: operation.id,
        provenance: {
          ...target.request.provenance,
          normalizedSettings: {
            ...target.request.provenance.normalizedSettings,
            polishOperationId: operation.id
          }
        }
      })
      app.operations.update(projectId, operation.id, { status: 'running', jobIds: [job.id] })
      return operation.id
    })
  )
  hooks.report({ projectId, kind: 'sheet-polish-admitted', operationIds: ids })
  return finishPolish(
    app,
    projectId,
    ids.map((id) => requirePolish(app, projectId, id)),
    hooks
  )
}

/** Reconcile an already admitted job with its operation, without another submit. */
export async function recoverSheetPolish(
  app: AppServices,
  projectId: string,
  operationId: string,
  execute: boolean,
  hooks: Hooks
) {
  const operation = requirePolish(app, projectId, operationId)
  if (!execute) return { operation }
  return finishPolish(app, projectId, [operation], hooks)
}

function completedResult(
  app: AppServices,
  projectId: string,
  operationId: string,
  revisionId: string
) {
  const operation = requirePolish(app, projectId, operationId)
  if (operation.status !== 'completed' || operation.result.revisionId !== revisionId)
    throw new Error('Review must name the exact completed polish result')
  const target = operationTarget(operation)
  const result = mediaRevision(app, projectId, revisionId)
  if (operation.jobIds.length !== 1)
    throw new Error('Completed polish must reference exactly one job')
  const job = app.generation.get(projectId, operation.jobIds[0]!)
  if (
    job.state !== 'succeeded' ||
    job.ownerType !== 'free' ||
    job.ownerId !== operation.id ||
    job.resultAssetId !== result.asset.asset.id
  )
    throw new Error('Completed polish result does not belong to its successful queue job')
  if (
    result.sha256 !== operation.result.resultSha256 ||
    result.revision.checksum !== operation.result.resultChecksum
  )
    throw new Error('Completed polish result bytes changed')
  const portrait = mediaRevision(app, projectId, target.approvedPortraitRevisionId)
  if (portrait.sha256 !== target.portraitSha256) throw new Error('Approved portrait bytes changed')
  const current = currentSheet(app, projectId, target)
  if (current.view.id !== target.viewId) throw new Error('Character sheet view changed')
  return { operation, target, result, ...current }
}

/** Optional, explicit paid judge of the free candidate. Never adopts it. */
export async function judgeSheetPolish(
  app: AppServices,
  projectId: string,
  operationId: string,
  revisionId: string,
  execute: boolean
) {
  const { operation, target } = completedResult(app, projectId, operationId, revisionId)
  if (!execute) return { operationId, revisionId, execute: false }
  budgetContext(app, projectId)
  const judgement = await app.imageJudge.judgeImage(projectId, {
    candidateRevisionId: revisionId,
    rubricKind: 'character-turnaround',
    brief: `The approved portrait is the sole visual authority for face, hair, age, proportions and visible wardrobe. Exact layout: ${[target.slots.layout, target.slots.views, target.slots.style, target.slots.light].join('. ')}\nDiagnosed repair to verify: ${target.critique}`,
    referenceRevisionIds: [target.approvedPortraitRevisionId],
    referenceRoles: { [target.approvedPortraitRevisionId]: 'approved portrait' }
  })
  app.operations.update(projectId, operation.id, { result: { ...operation.result, judgement } })
  return { operationId, revisionId, judgement }
}

/** Explicit human-approved adoption. A saved lineage baseline/checksum recovers
 * an interrupted copy without adding a second revision. No paid judge is implied. */
export async function adoptSheetPolish(
  app: AppServices,
  projectId: string,
  operationId: string,
  revisionId: string,
  execute: boolean
) {
  const { target, result, view } = completedResult(app, projectId, operationId, revisionId)
  const prior = mediaRevision(app, projectId, target.sourceCandidateRevisionId)
  if (prior.sha256 !== target.sourceSha256) throw new Error('Prior sheet bytes changed')
  const existing = app.operations
    .list(projectId)
    .find((op) => op.kind === ADOPTION_KIND && op.targetId === operationId)
  if (
    existing &&
    (existing.input.resultRevisionId !== revisionId ||
      existing.input.priorRevisionId !== target.sourceCandidateRevisionId ||
      existing.input.portraitRevisionId !== target.approvedPortraitRevisionId)
  )
    throw new Error('Existing adoption intent does not match this reviewed result')
  const mapped = existing?.result.adoptedRevisionId
  const baseline = existing?.input.baselineRevisionIds as string[] | undefined
  const recovered = baseline
    ? prior.asset.revisions.filter(
        (candidate) =>
          !baseline.includes(candidate.id) && candidate.checksum === result.revision.checksum
      )
    : []
  if (recovered.length > 1)
    throw new Error('Multiple new matching revisions require manual adoption recovery')
  const adoptedId = typeof mapped === 'string' ? mapped : recovered[0]?.id
  if (
    view.activeRevisionId !== target.sourceCandidateRevisionId &&
    view.activeRevisionId !== adoptedId
  )
    throw new Error('Current sheet changed since polish review; nothing was adopted')
  if (adoptedId) {
    const adopted = mediaRevision(app, projectId, adoptedId)
    if (adopted.revision.assetId !== prior.revision.assetId || adopted.sha256 !== result.sha256)
      throw new Error('Saved adoption mapping does not match the result and sheet lineage')
  }
  if (!execute)
    return {
      operationId,
      revisionId,
      priorRevisionId: target.sourceCandidateRevisionId,
      recoveredAdoptedRevisionId: adoptedId ?? null
    }
  const intentId =
    existing?.id ??
    app.operations.start(projectId, {
      kind: ADOPTION_KIND,
      targetId: operationId,
      input: {
        resultRevisionId: revisionId,
        priorRevisionId: target.sourceCandidateRevisionId,
        portraitRevisionId: target.approvedPortraitRevisionId,
        viewId: target.viewId,
        baselineRevisionIds: prior.asset.revisions.map((candidate) => candidate.id)
      }
    }).id
  let landedId = adoptedId
  if (!landedId) {
    app.operations.update(projectId, intentId, { status: 'running' })
    const landed = await app.entities.adoptViewImageFromMedia(
      projectId,
      target.viewId,
      revisionId,
      {
        activate: false
      }
    )
    landedId = landed.revision.id
  }
  app.operations.update(projectId, intentId, {
    result: { adoptedRevisionId: landedId, resultRevisionId: revisionId }
  })
  const landed = mediaRevision(app, projectId, landedId)
  if (landed.revision.assetId !== prior.revision.assetId || landed.sha256 !== result.sha256)
    throw new Error('Copied sheet differs from the reviewed result; left unactivated')
  const current = currentSheet(app, projectId, target).view
  if (
    current.activeRevisionId !== target.sourceCandidateRevisionId &&
    current.activeRevisionId !== landedId
  )
    throw new Error('Sheet changed during adoption; preserved for manual review')
  if (current.activeRevisionId !== landedId)
    app.entities.setViewActiveRevision(projectId, target.viewId, landedId)
  const approved = app.operations
    .list(projectId)
    .some(
      (op) =>
        op.kind === 'character-sheet-review' &&
        op.targetId === target.entityId &&
        op.result.revisionId === landedId &&
        op.result.approved === true
    )
  if (!approved)
    await app.characterSheet.reviewSheet(projectId, {
      entityId: target.entityId,
      revisionId: landedId,
      verdict: 'approve'
    })
  app.operations.update(projectId, intentId, {
    status: 'completed',
    result: { adoptedRevisionId: landedId, resultRevisionId: revisionId, approved: true },
    error: null
  })
  return { operationId, adoptionOperationId: intentId, adoptedRevisionId: landedId, approved: true }
}
