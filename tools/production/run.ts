/** Headless entrypoint for the same services used by the desktop application.
 * The launcher replaces only Electron window event delivery. No provider fake,
 * alternate queue, or alternate budget is used here. */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync
} from 'node:fs'
import { resolve, sep } from 'node:path'
import { z } from 'zod'
import { bootstrapApp, type AppServices } from '../../src/main/services/bootstrap'
import { openDatabase } from '../../src/main/db/driver'
import { planMissingVoices, runMissingMonologues, runMissingNarration } from './voices'
import { runMissingSheets } from './sheets'
import { sheetStylePresetSchema } from '../../src/shared/domain/character-sheet'
import { imagePlan, runConcurrentMedia } from './media'
import { prepareFilm } from './film'
import { planMissingVideos } from './video-requests'
import { runFrozenVideos, runVideosAndSheets } from './videos'
import { repairImages } from './repair-images'
import { repairNarrations } from './repair-narrations'
import { planVideoRepairs, runVideoRepairs } from './repair-videos'
import {
  planSheetPolish,
  runSheetPolish,
  planSheetPolishCorrection,
  runSheetPolishCorrection,
  recoverSheetPolish,
  judgeSheetPolish,
  adoptSheetPolish
} from './polish-sheets'
import { productionBudgetConfigSchema } from '../../src/shared/domain/production-budget'

const repoRoot = resolve(__dirname, '../../..')
const productionRoot = resolve(repoRoot, 'projects/production-20260903')
const workspaceRoot = resolve(productionRoot, 'work')
const [action = 'inventory', ...args] = process.argv.slice(2)
const flags = new Map<string, string>()
for (let i = 0; i < args.length; i++) {
  const key = args[i]!
  if (!key.startsWith('--')) throw new Error(`Expected an option, received ${key}`)
  flags.set(key.slice(2), args[i + 1]?.startsWith('--') || !args[i + 1] ? 'true' : args[++i]!)
}
const execute = flags.get('execute') === 'true'
const required = (key: string): string => {
  const value = flags.get(key)
  if (!value || value === 'true') throw new Error(`--${key} is required`)
  return value
}
const write = (value: unknown): void => {
  const event = { at: new Date().toISOString(), action, ...(value as Record<string, unknown>) }
  const line = JSON.stringify(event)
  const budget = (event as { budget?: Record<string, unknown> }).budget
  const concise = budget
    ? {
        ...event,
        budget: {
          ...budget,
          pricingRules: Array.isArray(budget.pricingRules) ? budget.pricingRules.length : undefined,
          reservations: Array.isArray(budget.reservations) ? budget.reservations.length : undefined
        }
      }
    : event
  process.stdout.write(JSON.stringify(concise) + '\n')
  appendFileSync(resolve(productionRoot, 'run-events.jsonl'), line + '\n')
}
let services: AppServices | undefined
let projectId: string | undefined
let stopping = false
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => {
    if (stopping) return
    stopping = true
    write({ stopping: true, message: 'Waiting for accepted work to reach a safe boundary' })
  })

function indexWorkingCopies(app: AppServices): void {
  const workReal = realpathSync(workspaceRoot)
  for (const name of readdirSync(workspaceRoot)) {
    const path = resolve(workspaceRoot, name)
    if (!existsSync(resolve(path, 'project.sqlite'))) continue
    if (!realpathSync(path).startsWith(workReal + sep))
      throw new Error('Working project escaped its allowed root')
    const db = openDatabase(resolve(path, 'project.sqlite'))
    try {
      const meta = db
        .prepare('SELECT id,name,slug,created_at FROM project_meta')
        .get<{ id: string; name: string; slug: string; created_at: string }>()
      if (!meta) throw new Error(`Missing project metadata: ${name}`)
      app.db
        .prepare(
          `INSERT INTO project_index(project_id,name,slug,path,created_at) VALUES(?,?,?,?,?)
        ON CONFLICT(project_id) DO UPDATE SET path=excluded.path,name=excluded.name,slug=excluded.slug`
        )
        .run(meta.id, meta.name, meta.slug, path, meta.created_at)
    } finally {
      db.close()
    }
  }
}
function requireProductionBudget(app: AppServices, id: string): void {
  const budget = app.budget.context(id)
  if (!budget) throw new Error('Configure an explicitly enabled production budget before --execute')
  if (app.credentials.getFalKey().source === 'missing')
    throw new Error('FAL_KEY is required in the process environment')
}
async function waitForJobs(app: AppServices, id: string, jobIds: string[]): Promise<void> {
  const { db } = app.projectSession.getOpenProjectContext(id)
  let previous = ''
  while (true) {
    if (stopping) throw new Error('Stopped; durable accepted jobs can be resumed')
    const jobs = jobIds.map((jobId) =>
      db
        .prepare(
          'SELECT id,state,error_message AS error,fal_request_id AS requestId,result_asset_id AS assetId FROM generation_jobs WHERE id=?'
        )
        .get<{ id: string; state: string; error: string | null }>(jobId)
    )
    if (jobs.some((job) => !job)) throw new Error('An admitted generation job disappeared')
    const signature = JSON.stringify(jobs)
    if (signature !== previous) {
      write({ projectId: id, jobs, budget: app.budget.getSnapshot() })
      previous = signature
    }
    if (jobs.every((job) => ['succeeded', 'failed', 'cancelled'].includes(job!.state))) {
      if (jobs.some((job) => job!.state !== 'succeeded'))
        throw new Error('Some jobs failed; inspect durable jobs before retrying')
      return
    }
    await new Promise((done) => setTimeout(done, 1500))
  }
}

async function main(): Promise<void> {
  if (
    ![
      'inventory',
      'catalog',
      'configure-budget',
      'budget',
      'reconcile-budget',
      'build-one-sheet',
      'images',
      'resume',
      'video-plan',
      'prepare-film',
      'videos',
      'videos-and-sheets',
      'sheets',
      'voice-plan',
      'monologues',
      'narrate',
      'review-sheet',
      'review-images',
      'repair-images',
      'repair-narrations',
      'video-repair-plan',
      'repair-videos',
      'sheet-polish-plan',
      'polish-sheets',
      'sheet-polish-correction-plan',
      'correct-sheet-polish',
      'recover-sheet-polish',
      'judge-sheet-polish',
      'adopt-sheet-polish',
      'concurrency',
      'media'
    ].includes(action)
  )
    throw new Error(`Unknown action: ${action}`)
  if (!existsSync(workspaceRoot)) throw new Error('Verified working copies are required')
  mkdirSync(resolve(workspaceRoot, '.fal-movie-maker'), { recursive: true })
  services = bootstrapApp({
    isPackaged: false,
    repoRoot,
    workspaceRoot,
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: () => {
        throw new Error('Key persistence disabled')
      },
      decryptString: () => {
        throw new Error('Keychain unavailable')
      }
    }
  })
  if (realpathSync(services.workspace.root) !== realpathSync(workspaceRoot))
    throw new Error('Production workspace override is not allowed')
  indexWorkingCopies(services)
  if (action === 'concurrency') {
    if (execute) services.generation.setConcurrency(Number(required('limit')))
    write({ concurrency: services.generation.getConcurrency() })
    return
  }
  if (action === 'configure-budget') {
    const config = productionBudgetConfigSchema.parse(
      JSON.parse(readFileSync(resolve(required('config')), 'utf8'))
    )
    const ids = new Set(services.projects.list().map((project) => project.id))
    if (config.projectIds.some((id) => !ids.has(id)))
      throw new Error('Budget scope contains a project outside the verified working copies')
    write({ budget: services.budget.configure(config) })
    return
  }
  if (action === 'catalog') {
    write({ families: services.catalog.listFamilies() })
    return
  }
  if (action === 'budget') {
    write({ budget: services.budget.getSnapshot() })
    return
  }
  if (action === 'reconcile-budget') {
    write({
      reconciled: await services.budgetPricing.reconcile(services.budget),
      budget: services.budget.getSnapshot()
    })
    return
  }
  if (!flags.has('project')) {
    write({
      projects: services.projects.list().map(({ id, name, path }) => ({ id, name, path })),
      budget: services.budget.getSnapshot()
    })
    return
  }
  projectId = required('project')
  if (
    !realpathSync(services.projects.getPath(projectId)).startsWith(
      realpathSync(workspaceRoot) + sep
    )
  )
    throw new Error('Project is outside verified working copies')
  services.projectSession.open(projectId)
  const { db } = services.projectSession.getOpenProjectContext(projectId)
  if (action === 'review-images') {
    const review = z
      .object({
        projectId: z.string().uuid(),
        items: z
          .array(z.object({ clipId: z.string().uuid(), revisionId: z.string().uuid() }).strict())
          .min(1)
      })
      .strict()
      .parse(JSON.parse(readFileSync(resolve(required('review-manifest')), 'utf8')))
    if (review.projectId !== projectId) throw new Error('Image review belongs to another project')
    if (new Set(review.items.map((item) => item.clipId)).size !== review.items.length)
      throw new Error('Image review contains duplicate clips')
    for (const item of review.items) {
      const current = db
        .prepare(
          `SELECT c.image_asset_revision_id AS revisionId, r.mime_type AS mimeType
        FROM storyboard_clips c JOIN storyboard_scenes s ON s.id=c.scene_id
        JOIN storyboard_acts a ON a.id=s.act_id JOIN storyboard_drafts d ON d.id=a.draft_id
        JOIN asset_revisions r ON r.id=c.image_asset_revision_id
        WHERE c.id=? AND d.project_id=? AND d.status='applied'`
        )
        .get<{ revisionId: string; mimeType: string }>(item.clipId, projectId)
      if (current?.revisionId !== item.revisionId || !current.mimeType.startsWith('image/'))
        throw new Error(`Reviewed image changed or is unavailable: ${item.clipId}`)
      if (!existsSync(services.media.getRevisionFile(projectId, item.revisionId).absolutePath))
        throw new Error(`Reviewed image file is unavailable: ${item.clipId}`)
    }
    write({ projectId, reviewedImages: review.items, execute })
    if (execute) {
      for (const item of review.items)
        services.storyboard.confirmClipMedia(projectId, item.clipId, 'image')
      write({ projectId, confirmedImages: review.items.length })
    }
    return
  }
  if (action === 'inventory') {
    write({
      projectId,
      missingImages: imagePlan(services, projectId),
      missingSheets: services.characterSheet.listMissingSheets(projectId),
      approvedPortraits: services.entities.list(projectId, 'character').map(({ entity }) => ({
        entityId: entity.id,
        name: entity.name,
        approvedPortraitRevisionId: services!.onboarding.getApprovedPortrait(projectId!, entity.id)
      })),
      queue: db.prepare('SELECT state,COUNT(*) AS count FROM generation_jobs GROUP BY state').all(),
      budget: services.budget.getSnapshot()
    })
    return
  }
  if (action === 'sheets') {
    if (execute) requireProductionBudget(services, projectId)
    const result = await runMissingSheets(
      services,
      projectId,
      {
        limit: Number(flags.get('limit') ?? 1),
        execute,
        entityIds: flags.get('entities')?.split(','),
        deferReconciliation: flags.get('defer-reconciliation') === 'true',
        stylePreset: flags.has('sheet-style')
          ? sheetStylePresetSchema.parse(flags.get('sheet-style'))
          : undefined,
        stopping: () => stopping
      },
      write
    )
    write({ projectId, result })
    if (result.stoppedForReview) process.exitCode = 1
    return
  }
  if (action === 'media') {
    if (execute) requireProductionBudget(services, projectId)
    const app = services,
      id = projectId
    const result = await runConcurrentMedia(
      app,
      id,
      {
        execute,
        familyId: required('family'),
        imageLimit: Number(flags.get('limit') ?? 1),
        sheetLimit: Number(flags.get('sheet-limit') ?? 1),
        clipIds: flags.get('clips')?.split(','),
        repairEntityIds: flags.get('repair-entities')?.split(','),
        sheetEntityIds: flags.get('sheet-entities')?.split(','),
        continueAfterSheetQualityReview:
          flags.get('continue-after-sheet-quality-review') === 'true',
        deferReconciliation: flags.get('defer-reconciliation') === 'true',
        portraitReviewPath: flags.get('portrait-review'),
        sheetStyle: flags.has('sheet-style')
          ? sheetStylePresetSchema.parse(flags.get('sheet-style'))
          : undefined
      },
      {
        report: write,
        waitForJobs: (jobIds) => waitForJobs(app, id, jobIds),
        stopping: () => stopping
      }
    )
    write({ projectId, result })
    if (result.failed) process.exitCode = 1
    return
  }
  if (action === 'review-sheet') {
    const entityId = required('entity')
    const revisionId = required('revision')
    const verdict = required('verdict')
    if (verdict !== 'approve' && verdict !== 'judge')
      throw new Error('--verdict must be approve or judge')
    write({ projectId, plan: { entityId, revisionId, verdict }, execute })
    if (!execute) return
    if (verdict === 'judge') requireProductionBudget(services, projectId)
    const result = await services.characterSheet.reviewSheet(projectId, {
      entityId,
      revisionId,
      verdict
    })
    write({ projectId, result, budget: services.budget.getSnapshot() })
    return
  }
  if (action === 'build-one-sheet') {
    const entityId = required('entity')
    const entity = db
      .prepare('SELECT id,name,default_view_id FROM entities WHERE id=? AND type=?')
      .get<{ id: string; name: string; default_view_id: string | null }>(entityId, 'character')
    if (!entity) throw new Error('Character not found in selected project')
    const approved = services.onboarding.getApprovedPortrait(projectId, entityId)
    const input = {
      entityId,
      ...(flags.has('portrait') ? { portraitRevisionId: required('portrait') } : {})
    }
    write({
      projectId,
      plan: { kind: action, name: entity.name, ...input, approvedPortraitRevisionId: approved },
      execute
    })
    if (!execute) return
    requireProductionBudget(services, projectId)
    write({
      projectId,
      result: await services.characterSheet.buildSheet(projectId, input),
      budget: services.budget.getSnapshot()
    })
    return
  }
  if (action === 'prepare-film') {
    if (!execute) {
      write({ projectId, plan: 'Sync Film and place existing monologues', execute: false })
      return
    }
    write({ projectId, result: await prepareFilm(services, projectId) })
    return
  }
  if (action === 'monologues' || action === 'narrate') {
    const limit = Number(flags.get('limit') ?? 1)
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new Error('--limit must be a positive integer')
    if (execute) requireProductionBudget(services, projectId)
    const app = services
    const id = projectId
    const hooks = {
      report: write,
      waitForJobs: (jobIds: string[]) => waitForJobs(app, id, jobIds),
      stopping: () => stopping
    }
    const result =
      action === 'monologues'
        ? await runMissingMonologues(
            app,
            id,
            { execute, limit, clipIds: flags.get('clips')?.split(',') },
            hooks
          )
        : await runMissingNarration(
            app,
            id,
            { execute, limit, actIds: flags.get('acts')?.split(',') },
            hooks
          )
    write({ projectId, result })
    return
  }
  if (action === 'voice-plan') {
    const plan = await planMissingVoices(projectId, services, {
      monologueFamilyId: flags.get('monologue-family'),
      monologueFallback: flags.get('monologue-fallback'),
      narrationFamilyId: flags.get('narration-family'),
      narrator: flags.get('narrator')
    })
    const output = resolve(productionRoot, `${projectId}-voice-plan.json`)
    writeFileSync(output, JSON.stringify(plan, null, 2) + '\n')
    write({ projectId, output, summary: plan.summary, selected: plan.selected })
    return
  }
  if (action === 'video-plan') {
    const plan = await planMissingVideos(projectId, services)
    const output = resolve(productionRoot, `${projectId}-video-plan.json`)
    writeFileSync(output, JSON.stringify(plan, null, 2) + '\n')
    write({ projectId, output, summary: plan.summary })
    return
  }
  if (action === 'videos' || action === 'videos-and-sheets') {
    if (execute) requireProductionBudget(services, projectId)
    const app = services,
      id = projectId
    const options = {
      execute,
      planPath: resolve(required('plan')),
      approvedSha256: required('approved-hash'),
      limit: Number(flags.get('limit') ?? 1),
      slotIds: flags.get('slots')?.split(',')
    }
    const hooks = {
      report: write,
      waitForJobs: (jobIds: string[]) => waitForJobs(app, id, jobIds),
      stopping: () => stopping
    }
    if (action === 'videos-and-sheets') {
      const result = await runVideosAndSheets(
        app,
        id,
        {
          ...options,
          sheetLimit: Number(flags.get('sheet-limit') ?? 1),
          repairEntityIds: flags.get('repair-entities')?.split(','),
          sheetEntityIds: flags.get('sheet-entities')?.split(','),
          continueAfterSheetQualityReview:
            flags.get('continue-after-sheet-quality-review') === 'true',
          deferReconciliation: flags.get('defer-reconciliation') === 'true',
          portraitReviewPath: flags.get('portrait-review'),
          sheetStyle: flags.has('sheet-style')
            ? sheetStylePresetSchema.parse(flags.get('sheet-style'))
            : undefined
        },
        hooks
      )
      write({ projectId, result })
      if (result.failed) process.exitCode = 1
    } else write({ projectId, result: await runFrozenVideos(app, id, options, hooks) })
    return
  }
  if (action === 'video-repair-plan') {
    const manifest = JSON.parse(readFileSync(resolve(required('review-manifest')), 'utf8'))
    const plan = await planVideoRepairs(services, projectId, manifest)
    const output = resolve(required('output'))
    writeFileSync(output, JSON.stringify(plan, null, 2) + '\n')
    write({
      projectId,
      output,
      summary: plan.summary,
      repairs: plan.targets.map((target) => ({ slotId: target.slotId, title: target.title }))
    })
    return
  }
  if (action === 'sheet-polish-plan' || action === 'sheet-polish-correction-plan') {
    const manifest = JSON.parse(readFileSync(resolve(required('review-manifest')), 'utf8'))
    const plan =
      action === 'sheet-polish-plan'
        ? planSheetPolish(services, projectId, manifest)
        : planSheetPolishCorrection(services, projectId, manifest)
    const output = resolve(required('output'))
    writeFileSync(output, JSON.stringify(plan, null, 2) + '\n')
    write({
      projectId,
      output,
      targets: plan.targets.map(
        ({ entityId, name, sourceCandidateRevisionId, basePositiveWords, critiqueWords }) => ({
          entityId,
          name,
          sourceCandidateRevisionId,
          basePositiveWords,
          critiqueWords
        })
      )
    })
    return
  }
  if (
    action === 'polish-sheets' ||
    action === 'correct-sheet-polish' ||
    action === 'recover-sheet-polish'
  ) {
    if (execute && action !== 'recover-sheet-polish') requireProductionBudget(services, projectId)
    const app = services,
      id = projectId
    const hooks = {
      report: write,
      waitForJobs: (ids: string[]) => waitForJobs(app, id, ids),
      stopping: () => stopping
    }
    const result =
      action !== 'recover-sheet-polish'
        ? await (action === 'correct-sheet-polish' ? runSheetPolishCorrection : runSheetPolish)(
            app,
            id,
            {
              execute,
              planPath: resolve(required('plan')),
              approvedSha256: required('approved-hash')
            },
            hooks
          )
        : await recoverSheetPolish(app, id, required('operation'), execute, hooks)
    write({ projectId, result })
    if ('failed' in result && result.failed) process.exitCode = 1
    return
  }
  if (action === 'judge-sheet-polish' || action === 'adopt-sheet-polish') {
    if (execute && action === 'judge-sheet-polish') requireProductionBudget(services, projectId)
    const method = action === 'judge-sheet-polish' ? judgeSheetPolish : adoptSheetPolish
    const result = await method(
      services,
      projectId,
      required('operation'),
      required('revision'),
      execute
    )
    write({ projectId, result })
    return
  }
  if (action === 'repair-videos') {
    if (execute) requireProductionBudget(services, projectId)
    const app = services,
      id = projectId
    const result = await runVideoRepairs(
      app,
      id,
      {
        execute,
        planPath: resolve(required('plan')),
        approvedSha256: required('approved-hash')
      },
      { report: write, waitForJobs: (ids) => waitForJobs(app, id, ids), stopping: () => stopping }
    )
    write({ projectId, result })
    return
  }
  if (action === 'repair-narrations') {
    if (execute) requireProductionBudget(services, projectId)
    const app = services,
      id = projectId
    const result = await repairNarrations(
      app,
      id,
      {
        execute,
        reviewManifest: resolve(required('review-manifest')),
        approvedSha256: required('approved-hash')
      },
      { report: write, waitForJobs: (ids) => waitForJobs(app, id, ids), stopping: () => stopping }
    )
    write({ projectId, result })
    return
  }
  if (action === 'repair-images') {
    if (execute) requireProductionBudget(services, projectId)
    const app = services,
      id = projectId
    const result = await repairImages(
      app,
      id,
      {
        execute,
        familyId: required('family'),
        reviewManifest: resolve(required('review-manifest'))
      },
      {
        report: write,
        waitForJobs: (jobIds) => waitForJobs(app, id, jobIds),
        stopping: () => stopping
      }
    )
    write({ projectId, result })
    return
  }
  if (action === 'images') {
    const familyId = required('family')
    const missing = imagePlan(services, projectId)
    const selectedIds = flags.get('clips')?.split(',')
    const selected = selectedIds
      ? missing.filter((item) => selectedIds.includes(item.clipId))
      : missing
    const limit = Number(flags.get('limit') ?? 1)
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new Error('--limit must be a positive integer')
    const plan = selected.slice(0, limit)
    write({ projectId, familyId, plan, execute })
    if (!execute || !plan.length) return
    requireProductionBudget(services, projectId)
    const jobs = services.storyboard.generateImages(
      projectId,
      plan.map((item) => item.clipId),
      familyId
    )
    write({ projectId, admittedJobIds: jobs.map((job) => job.id) })
    await waitForJobs(
      services,
      projectId,
      jobs.map((job) => job.id)
    )
    return
  }
  if (action === 'resume') {
    const jobs = db
      .prepare(
        "SELECT id,state,fal_request_id AS requestId FROM generation_jobs WHERE state NOT IN ('succeeded','failed','cancelled')"
      )
      .all<{ id: string; state: string; requestId: string | null }>()
    write({ projectId, plan: jobs, execute })
    if (!execute) return
    requireProductionBudget(services, projectId)
    await services.generation.recover(projectId)
    await waitForJobs(
      services,
      projectId,
      jobs.map((job) => job.id)
    )
  }
}
void main()
  .catch((error) => {
    write({ error: error instanceof Error ? error.message : String(error) })
    process.exitCode = 1
  })
  .finally(async () => {
    if (services) {
      if (projectId) {
        await services.work.drainProject(projectId)
        await services.characterSheet.drainProject(projectId)
      }
      await services.generation.shutdown()
      if (projectId) await services.work.drainProject(projectId)
      services.projectSession.close()
      services.db.close()
    }
  })
