// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AppServices } from '../../src/main/services/bootstrap'
import { runConcurrentMedia } from '../../tools/production/media'

const tempDirectories: string[] = []
afterEach(() => {
  for (const directory of tempDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true })
})
function legacyReview(
  items = ['repair', 'missing'].map((entityId) => ({
    entityId,
    revisionId: `approved-${entityId}`
  }))
) {
  const directory = mkdtempSync(join(tmpdir(), 'production-portrait-review-'))
  tempDirectories.push(directory)
  const file = join(directory, 'portrait.png')
  writeFileSync(file, 'local test portrait')
  const path = join(directory, 'review.json')
  writeFileSync(path, JSON.stringify({ projectId: 'project', items }))
  vi.spyOn(app.onboarding, 'getApprovedPortrait').mockReturnValue(undefined)
  app.media = { getRevisionFile: vi.fn(() => ({ absolutePath: file })) } as never
  return path
}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
let app: AppServices, trace: string[], uncertain: number, operations: Array<Record<string, unknown>>
let missing: Set<string>,
  waits: ReturnType<typeof deferred<void>>,
  builds: Map<string, ReturnType<typeof deferred<ReturnType<typeof sheetResult>>>>
const sheetResult = (entityId: string) => ({
  revisionId: `new-${entityId}`,
  judgeOutcome: 'judged-pass',
  requiresHumanReview: true
})
const options = {
  execute: true,
  familyId: 'image-family',
  imageLimit: 1,
  sheetLimit: 2,
  repairEntityIds: ['repair']
}
let report: ReturnType<typeof vi.fn>
beforeEach(() => {
  trace = []
  uncertain = 0
  operations = []
  missing = new Set(['missing'])
  waits = deferred<void>()
  builds = new Map()
  report = vi.fn()
  const characters = ['repair', 'missing'].map((id) => ({
    entity: { id, name: id, defaultViewId: `portrait-${id}` },
    views: [
      { id: `portrait-${id}`, label: 'Portrait', activeRevisionId: `approved-${id}` },
      {
        id: `sheet-${id}`,
        label: 'Character sheet',
        activeRevisionId: id === 'repair' ? 'old-repair' : null
      }
    ]
  }))
  app = {
    projectSession: {
      getOpenProjectContext: () => ({
        projectPath: '/tmp',
        db: {
          prepare: (sql: string) => ({
            all: () =>
              sql.includes('owner_type=')
                ? []
                : [{ clipId: 'image1', title: 'Image1', jobId: null, revisionId: null }],
            get: () => undefined
          })
        }
      })
    },
    entities: { list: () => characters },
    onboarding: { getApprovedPortrait: (_project: string, id: string) => `approved-${id}` },
    budget: {
      context: () => ({ campaignId: 'campaign' }),
      getSnapshot: () => ({ uncertainCount: uncertain })
    },
    budgetPricing: { reconcile: vi.fn(async () => ({})) },
    operations: {
      list: () => operations,
      start: (_project: string, input: Record<string, unknown>) => {
        const id = `op${operations.length}`
        operations.push({ id, ...input, status: 'queued' })
        return { id }
      },
      update: (_project: string, id: string, patch: Record<string, unknown>) =>
        Object.assign(
          operations.find((op) => op.id === id)!,
          patch
        )
    },
    storyboard: {
      generateImages: vi.fn((_project: string, ids: string[]) => {
        trace.push(`admit-images:${ids.join(',')}`)
        return ids.map((id) => ({ id }))
      })
    },
    characterSheet: {
      isBuildActive: () => false,
      listMissingSheets: () => ({
        candidates: [...missing].map((entityId) => ({ entityId, name: entityId })),
        skipped: []
      }),
      buildSheet: vi.fn(async (_project: string, { entityId }: { entityId: string }) => {
        trace.push(`build:${entityId}`)
        const wait = deferred<ReturnType<typeof sheetResult>>()
        builds.set(entityId, wait)
        const result = await wait.promise
        missing.delete(entityId)
        return result
      })
    }
  } as unknown as AppServices
})
const hooks = () => ({
  report,
  waitForJobs: async () => {
    trace.push('wait-images')
    await waits.promise
  }
})
async function until(predicate: () => boolean) {
  for (let i = 0; i < 30 && !predicate(); i++) await Promise.resolve()
  expect(predicate()).toBe(true)
}
it('dry plans are bounded and never admit image or sheet work', async () => {
  const result = await runConcurrentMedia(app, 'project', { ...options, execute: false }, hooks())
  expect(result.sheets.map((item) => item.kind)).toEqual(['repair', 'missing'])
  expect(trace).toEqual([])
  expect(operations).toEqual([])
})
it.each(['repair', 'missing'])(
  'filters both repair and missing candidates with an explicit allowlist: %s',
  async (entityId) => {
    const result = await runConcurrentMedia(
      app,
      'project',
      { ...options, execute: false, sheetEntityIds: [` ${entityId} `, entityId] },
      hooks()
    )
    expect(result.sheets.map((item) => item.entityId)).toEqual([entityId])
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        excludedSheetEntityIds: [entityId === 'repair' ? 'missing' : 'repair']
      })
    )
    expect(trace).toEqual([])
  }
)
it.each([['unknown'], ['repair', ''], []])(
  'rejects invalid sheet entity filters before any admission: %j',
  async (...entry) => {
    const ids = entry.flat() as string[]
    await expect(
      runConcurrentMedia(app, 'project', { ...options, sheetEntityIds: ids }, hooks())
    ).rejects.toThrow('--sheet-entities')
    expect(trace).toEqual([])
    expect(operations).toEqual([])
  }
)
it('admits legacy images only with explicit complete matching portrait review, without inventing onboarding approval', async () => {
  const portraitReviewPath = legacyReview()
  const work = runConcurrentMedia(
    app,
    'project',
    { ...options, sheetLimit: 0, repairEntityIds: [], portraitReviewPath },
    hooks()
  )
  await until(() => trace.includes('wait-images'))
  waits.resolve()
  expect((await work).failed).toBe(false)
  expect(report).toHaveBeenCalledWith(
    expect.objectContaining({
      portraitReferences: expect.arrayContaining([
        expect.objectContaining({
          entityId: 'missing',
          revisionId: 'approved-missing',
          reviewSource: portraitReviewPath
        })
      ])
    })
  )
  expect(app.onboarding.getApprovedPortrait('project', 'missing')).toBeUndefined()
})
it('refuses legacy image admission without review or with an incomplete/mismatched manifest, even for excluded sheet characters', async () => {
  vi.spyOn(app.onboarding, 'getApprovedPortrait').mockReturnValue(undefined)
  await expect(
    runConcurrentMedia(app, 'project', { ...options, sheetLimit: 0 }, hooks())
  ).rejects.toThrow('portrait')
  const incomplete = legacyReview([{ entityId: 'repair', revisionId: 'approved-repair' }])
  await expect(
    runConcurrentMedia(
      app,
      'project',
      { ...options, sheetEntityIds: ['repair'], portraitReviewPath: incomplete },
      hooks()
    )
  ).rejects.toThrow('missing character')
  const mismatch = legacyReview([
    { entityId: 'repair', revisionId: 'wrong' },
    { entityId: 'missing', revisionId: 'approved-missing' }
  ])
  await expect(
    runConcurrentMedia(app, 'project', { ...options, portraitReviewPath: mismatch }, hooks())
  ).rejects.toThrow('differs from review')
  expect(trace).toEqual([])
})
it('freezes legacy portraits and forwards anime style to repairs and missing sheets', async () => {
  const portraitReviewPath = legacyReview()
  const work = runConcurrentMedia(
    app,
    'project',
    { ...options, imageLimit: 0, portraitReviewPath, sheetStyle: 'anime' },
    hooks()
  )
  await until(() => builds.has('repair'))
  builds.get('repair')!.resolve(sheetResult('repair'))
  await until(() => builds.has('missing'))
  builds.get('missing')!.resolve(sheetResult('missing'))
  expect((await work).failed).toBe(false)
  expect(app.characterSheet.buildSheet).toHaveBeenCalledWith('project', {
    entityId: 'repair',
    portraitRevisionId: 'approved-repair',
    stylePreset: 'anime'
  })
  expect(app.characterSheet.buildSheet).toHaveBeenCalledWith('project', {
    entityId: 'missing',
    portraitRevisionId: 'approved-missing',
    stylePreset: 'anime'
  })
})
it('rejects missing portrait files and never lets an external manifest override formal approval', async () => {
  const portraitReviewPath = legacyReview()
  vi.mocked(app.media.getRevisionFile).mockReturnValue({
    absolutePath: '/nonexistent/reviewed-portrait.png'
  } as never)
  await expect(
    runConcurrentMedia(app, 'project', { ...options, portraitReviewPath }, hooks())
  ).rejects.toThrow('file is missing')
  const validReviewPath = legacyReview()
  vi.mocked(app.onboarding.getApprovedPortrait).mockReturnValue('different-formally-approved')
  await expect(
    runConcurrentMedia(app, 'project', { ...options, portraitReviewPath: validReviewPath }, hooks())
  ).rejects.toThrow('lacks matching onboarding approval')
  expect(trace).toEqual([])
  expect(operations).toEqual([])
})
it('rejects a changed portrait between combined-video preflight and sheet execution', async () => {
  await expect(
    runConcurrentMedia(
      app,
      'project',
      {
        ...options,
        expectedSheetPortraits: { repair: 'previous-approved', missing: 'approved-missing' }
      },
      hooks()
    )
  ).rejects.toThrow('differs from frozen preflight')
  expect(trace).toEqual([])
})
it('never bypasses an explicitly unapproved onboarding portrait using a valid legacy review manifest', async () => {
  const portraitReviewPath = legacyReview()
  vi.mocked(app.onboarding.getApprovedPortrait).mockReturnValue(null)
  await expect(
    runConcurrentMedia(app, 'project', { ...options, portraitReviewPath }, hooks())
  ).rejects.toThrow('lacks matching onboarding approval')
  expect(trace).toEqual([])
  expect(app.storyboard.generateImages).not.toHaveBeenCalled()
  expect(app.characterSheet.buildSheet).not.toHaveBeenCalled()
  expect(operations).toEqual([])
})
it('revalidates the frozen legacy portrait between sheet builds instead of accepting a changed default', async () => {
  const portraitReviewPath = legacyReview()
  const work = runConcurrentMedia(
    app,
    'project',
    { ...options, imageLimit: 0, portraitReviewPath, sheetStyle: 'anime' },
    hooks()
  )
  await until(() => builds.has('repair'))
  const missingCharacter = app.entities
    .list('project', 'character')
    .find(({ entity }) => entity.id === 'missing')!
  missingCharacter.views[0]!.activeRevisionId = 'new-unreviewed'
  builds.get('repair')!.resolve(sheetResult('repair'))
  const result = await work
  expect(result.failed).toBe(true)
  expect(builds.has('missing')).toBe(false)
  expect(result.lanes).toContainEqual(
    expect.objectContaining({
      lane: 'sheets',
      error: expect.stringContaining('differs from review')
    })
  )
})
it('freezes the image batch first, overlaps the lanes, and keeps sheets sequential', async () => {
  const work = runConcurrentMedia(app, 'project', options, hooks())
  await until(() => builds.has('repair'))
  expect(trace).toEqual(['admit-images:image1', 'wait-images', 'build:repair'])
  builds.get('repair')!.resolve(sheetResult('repair'))
  await until(() => builds.has('missing'))
  builds.get('missing')!.resolve(sheetResult('missing'))
  waits.resolve()
  expect((await work).failed).toBe(false)
  expect(operations[0]?.status).toBe('completed')
  expect(app.budgetPricing.reconcile).toHaveBeenCalledTimes(2)
})
it('defers only per-sheet billing reconciliation for both repair and missing lanes when explicitly requested', async () => {
  const work = runConcurrentMedia(
    app,
    'project',
    { ...options, deferReconciliation: true },
    hooks()
  )
  await until(() => builds.has('repair'))
  builds.get('repair')!.resolve(sheetResult('repair'))
  await until(() => builds.has('missing'))
  builds.get('missing')!.resolve(sheetResult('missing'))
  waits.resolve()
  expect((await work).failed).toBe(false)
  expect(operations[0]?.status).toBe('completed')
  expect(app.budgetPricing.reconcile).not.toHaveBeenCalled()
  expect(
    report.mock.calls.filter(
      ([event]) => event.reconciliationDeferred === 'explicit batch boundary; reservations retained'
    )
  ).toHaveLength(2)
  expect(report).toHaveBeenCalledWith(expect.objectContaining({ reservationRetained: true }))
})
it('a sheet failure stops additional sheet purchases but drains the image lane', async () => {
  let finished = false
  const work = runConcurrentMedia(app, 'project', options, hooks()).then((result) => {
    finished = true
    return result
  })
  await until(() => builds.has('repair'))
  builds.get('repair')!.reject(new Error('Provider submit failed'))
  await until(() => operations[0]?.status === 'failed')
  expect(finished).toBe(false)
  expect(builds.has('missing')).toBe(false)
  waits.resolve()
  const result = await work
  expect(result.failed).toBe(true)
  expect(result.lanes.map((lane) => lane.status)).toEqual(['fulfilled', 'rejected'])
})
it('an image error allows the active sheet to settle but prevents the next sheet', async () => {
  const work = runConcurrentMedia(app, 'project', options, hooks())
  await until(() => builds.has('repair'))
  waits.reject(new Error('Image job failed'))
  await Promise.resolve()
  await Promise.resolve()
  builds.get('repair')!.resolve(sheetResult('repair'))
  expect((await work).failed).toBe(true)
  expect(builds.has('missing')).toBe(false)
})
it.each([false, true])(
  'uncertain charges block both lanes before submission (defer reconciliation: %s)',
  async (deferReconciliation) => {
    uncertain = 1
    await expect(
      runConcurrentMedia(app, 'project', { ...options, deferReconciliation }, hooks())
    ).rejects.toThrow('ambiguous')
    expect(trace).toEqual([])
  }
)
it('recorded repair operations are never repurchased by rerunning the command', async () => {
  operations.push({
    id: 'old',
    kind: 'production-sheet-repair',
    targetId: 'repair',
    status: 'interrupted',
    input: { campaignId: 'campaign' }
  })
  const work = runConcurrentMedia(
    app,
    'project',
    { ...options, imageLimit: 0, sheetLimit: 1 },
    hooks()
  )
  await until(() => builds.has('missing'))
  builds.get('missing')!.resolve(sheetResult('missing'))
  expect((await work).failed).toBe(false)
  expect(builds.has('repair')).toBe(false)
})

function twoMissingOptions(continueAfterSheetQualityReview = true) {
  missing = new Set(['missing', 'repair'])
  const character = app.entities
    .list('project', 'character')
    .find(({ entity }) => entity.id === 'repair')!
  character.views.find((view) => view.label === 'Character sheet')!.activeRevisionId = null
  return { ...options, imageLimit: 0, repairEntityIds: [], continueAfterSheetQualityReview }
}
it.each([false, true])('judged quality failure continuation is explicit: %s', async (enabled) => {
  const work = runConcurrentMedia(app, 'project', twoMissingOptions(enabled), hooks())
  await until(() => builds.has('missing'))
  builds.get('missing')!.resolve({ ...sheetResult('missing'), judgeOutcome: 'all-attempts-failed' })
  if (enabled) {
    await until(() => builds.has('repair'))
    builds.get('repair')!.resolve(sheetResult('repair'))
  }
  const result = await work
  expect(app.characterSheet.buildSheet).toHaveBeenCalledTimes(enabled ? 2 : 1)
  expect(result.failed).toBe(!enabled)
  expect(result.sheetResults).toHaveLength(enabled ? 2 : 1)
  expect(result.sheetResults[0]).toMatchObject({
    entityId: 'missing',
    revisionId: 'new-missing',
    judgeOutcome: 'all-attempts-failed'
  })
  expect(result.requiresSheetReview).toBe(enabled)
  if (enabled)
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        entityId: 'missing',
        revisionId: 'new-missing',
        retainedForReview: true,
        approved: false
      })
    )
})
it.each(['unjudged', 'unknown', 'empty-revision', 'provider-error', 'uncertain', 'portrait-drift'])(
  'continuation still stops on %s',
  async (mode) => {
    const work = runConcurrentMedia(app, 'project', twoMissingOptions(), hooks())
    await until(() => builds.has('missing'))
    if (mode === 'uncertain') uncertain = 1
    if (mode === 'portrait-drift')
      app.onboarding.getApprovedPortrait = (_project, id) =>
        id === 'repair' ? 'changed-portrait' : `approved-${id}`
    if (mode === 'provider-error') builds.get('missing')!.reject(new Error('Provider failure'))
    else
      builds.get('missing')!.resolve({
        ...sheetResult('missing'),
        revisionId: mode === 'empty-revision' ? '  ' : 'new-missing',
        judgeOutcome: ['unjudged', 'unknown'].includes(mode) ? mode : 'all-attempts-failed'
      })
    const result = await work
    expect(result.failed).toBe(true)
    expect(app.characterSheet.buildSheet).toHaveBeenCalledTimes(1)
    if (mode === 'uncertain') expect(result.sheetResults).toHaveLength(1)
  }
)
it('the option does not change explicit repair stopping behavior', async () => {
  const work = runConcurrentMedia(
    app,
    'project',
    { ...options, imageLimit: 0, continueAfterSheetQualityReview: true },
    hooks()
  )
  await until(() => builds.has('repair'))
  builds.get('repair')!.resolve({ ...sheetResult('repair'), judgeOutcome: 'all-attempts-failed' })
  const result = await work
  expect(result.failed).toBe(true)
  expect(builds.has('missing')).toBe(false)
  expect(result.sheetReviewPending).toEqual([])
})
it('never repeats a missing character even when preflight lists that character twice', async () => {
  const selected = { ...twoMissingOptions(), sheetLimit: 3 }
  app.characterSheet.listMissingSheets = (() => ({
    candidates: ['missing', 'missing', 'repair'].map((entityId) => ({ entityId, name: entityId })),
    skipped: []
  })) as unknown as AppServices['characterSheet']['listMissingSheets']
  const work = runConcurrentMedia(app, 'project', selected, hooks())
  await until(() => builds.has('missing'))
  builds.get('missing')!.resolve({ ...sheetResult('missing'), judgeOutcome: 'all-attempts-failed' })
  await until(() => builds.has('repair'))
  builds.get('repair')!.resolve(sheetResult('repair'))
  expect((await work).sheetResults).toHaveLength(2)
  expect(app.characterSheet.buildSheet).toHaveBeenCalledTimes(2)
})
