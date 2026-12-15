// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest'
import type { AppServices } from '../../src/main/services/bootstrap'
import { runFrozenVideos, runVideosAndSheets } from '../../tools/production/videos'
import { validateFrozenVideoPlan } from '../../tools/production/video-requests'
import { runConcurrentMedia } from '../../tools/production/media'
vi.mock('../../tools/production/video-requests', () => ({ validateFrozenVideoPlan: vi.fn() }))
vi.mock('../../tools/production/media', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tools/production/media')>()),
  runConcurrentMedia: vi.fn()
}))
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
const options = {
  execute: true,
  planPath: '/reviewed/plan.json',
  approvedSha256: 'a'.repeat(64),
  limit: 1,
  sheetLimit: 2,
  repairEntityIds: ['repair']
}
let app: AppServices, trace: string[], uncertain: number
let videos: ReturnType<typeof deferred<void>>,
  sheets: ReturnType<typeof deferred<{ failed: boolean }>>
let hooks: { report: ReturnType<typeof vi.fn>; waitForJobs: ReturnType<typeof vi.fn> }
beforeEach(() => {
  vi.clearAllMocks()
  trace = []
  uncertain = 0
  videos = deferred()
  sheets = deferred()
  app = {
    entities: { list: () => [{ entity: { id: 'repair' } }, { entity: { id: 'missing' } }] },
    budget: {
      context: () => ({ campaignId: 'campaign' }),
      getSnapshot: () => ({ uncertainCount: uncertain })
    },
    generation: {
      submitBatch: vi.fn((requests: Array<{ ownerId: string }>) => {
        trace.push('admit-videos')
        return requests.map((request) => ({ id: request.ownerId }))
      })
    }
  } as unknown as AppServices
  vi.mocked(validateFrozenVideoPlan).mockImplementation(async () => {
    trace.push('validate')
    return {
      requests: [
        { ownerId: 'slot3', endpointId: 'verified' },
        { ownerId: 'slot1', endpointId: 'verified' },
        { ownerId: 'slot2', endpointId: 'verified' }
      ]
    } as never
  })
  vi.mocked(runConcurrentMedia).mockImplementation(async (_app, _id, input) => {
    expect(input.imageLimit).toBe(0)
    if (!input.execute) {
      trace.push('preflight-sheets')
      return {
        sheets: [{ entityId: 'repair', portraitRevisionId: 'frozen-portrait' }],
        failed: false
      } as never
    }
    trace.push('start-sheets')
    return (await sheets.promise) as never
  })
  hooks = {
    report: vi.fn(),
    waitForJobs: vi.fn(async () => {
      trace.push('wait-videos')
      await videos.promise
    })
  }
})
async function until(check: () => boolean) {
  for (let i = 0; i < 30 && !check(); i++) await Promise.resolve()
  expect(check()).toBe(true)
}
it('dry plans validate the supplied approval and bounded subset without admissions', async () => {
  const result = await runVideosAndSheets(
    app,
    'project',
    {
      ...options,
      execute: false,
      slotIds: ['slot2', 'slot3'],
      sheetEntityIds: ['repair'],
      portraitReviewPath: '/reviewed/portraits.json',
      deferReconciliation: true,
      continueAfterSheetQualityReview: true,
      sheetStyle: 'anime'
    },
    hooks
  )
  expect(validateFrozenVideoPlan).toHaveBeenCalledExactlyOnceWith(
    'project',
    app,
    options.planPath,
    options.approvedSha256
  )
  expect(result.requests?.map((request) => request.ownerId)).toEqual(['slot3'])
  expect(app.generation.submitBatch).not.toHaveBeenCalled()
  expect(runConcurrentMedia).toHaveBeenCalledExactlyOnceWith(
    app,
    'project',
    expect.objectContaining({
      execute: false,
      imageLimit: 0,
      sheetLimit: 2,
      repairEntityIds: ['repair'],
      sheetEntityIds: ['repair'],
      portraitReviewPath: '/reviewed/portraits.json',
      deferReconciliation: true,
      continueAfterSheetQualityReview: true,
      sheetStyle: 'anime'
    }),
    expect.any(Object)
  )
})
it('validates an explicit sheet filter even when the sheet lane is disabled', async () => {
  await expect(
    runVideosAndSheets(
      app,
      'project',
      { ...options, sheetLimit: 0, sheetEntityIds: ['unknown'] },
      hooks
    )
  ).rejects.toThrow('Unknown --sheet-entities')
  expect(app.generation.submitBatch).not.toHaveBeenCalled()
})
it('rejects a stale frozen plan before any sheet work or video admission', async () => {
  vi.mocked(validateFrozenVideoPlan).mockRejectedValueOnce(new Error('Reference bytes changed'))
  await expect(runVideosAndSheets(app, 'project', options, hooks)).rejects.toThrow(
    'Reference bytes changed'
  )
  expect(app.generation.submitBatch).not.toHaveBeenCalled()
  expect(runConcurrentMedia).not.toHaveBeenCalled()
})
it('preflights invalid repairs before paying for videos', async () => {
  vi.mocked(runConcurrentMedia).mockRejectedValueOnce(new Error('Repair character not found'))
  await expect(runVideosAndSheets(app, 'project', options, hooks)).rejects.toThrow(
    'Repair character not found'
  )
  expect(app.generation.submitBatch).not.toHaveBeenCalled()
})
it('adopts approved video inputs before starting sheets and waits for both lanes', async () => {
  let done = false
  const work = runVideosAndSheets(
    app,
    'project',
    {
      ...options,
      sheetEntityIds: ['repair'],
      portraitReviewPath: '/reviewed/portraits.json',
      deferReconciliation: true,
      continueAfterSheetQualityReview: true,
      sheetStyle: 'anime'
    },
    hooks
  ).then((result) => {
    done = true
    return result
  })
  await until(() => trace.includes('start-sheets'))
  expect(trace).toEqual([
    'validate',
    'preflight-sheets',
    'admit-videos',
    'wait-videos',
    'start-sheets'
  ])
  expect(vi.mocked(runConcurrentMedia).mock.calls[1]?.[2]).toMatchObject({
    sheetEntityIds: ['repair'],
    portraitReviewPath: '/reviewed/portraits.json',
    deferReconciliation: true,
    continueAfterSheetQualityReview: true,
    sheetStyle: 'anime',
    expectedSheetPortraits: { repair: 'frozen-portrait' }
  })
  expect(
    vi.mocked(app.generation.submitBatch).mock.calls[0]?.[0].map((request) => request.ownerId)
  ).toEqual(['slot3'])
  sheets.resolve({ failed: false })
  await Promise.resolve()
  expect(done).toBe(false)
  videos.resolve()
  expect((await work).failed).toBe(false)
})
it('drains videos after sheet failure and exposes the failed lane', async () => {
  let done = false
  const work = runVideosAndSheets(app, 'project', options, hooks).then((result) => {
    done = true
    return result
  })
  await until(() => trace.includes('start-sheets'))
  sheets.reject(new Error('Sheet failed'))
  await Promise.resolve()
  expect(done).toBe(false)
  videos.resolve()
  const result = await work
  expect(result.failed).toBe(true)
  expect(result.lanes.map((lane) => lane.status)).toEqual(['fulfilled', 'rejected'])
})
it('signals a video failure to sequential sheets but lets their active work settle', async () => {
  const work = runVideosAndSheets(app, 'project', options, hooks)
  await until(() => trace.includes('start-sheets'))
  videos.reject(new Error('Video failed'))
  const sheetHooks = vi.mocked(runConcurrentMedia).mock.calls[1]![3]
  await until(() => !!sheetHooks.stopping?.())
  sheets.resolve({ failed: false })
  expect((await work).failed).toBe(true)
})
it('blocks uncertain charges and synchronous admission errors before the sheet lane', async () => {
  uncertain = 1
  await expect(runVideosAndSheets(app, 'project', options, hooks)).rejects.toThrow('ambiguous')
  expect(app.generation.submitBatch).not.toHaveBeenCalled()
  expect(trace).not.toContain('start-sheets')
  uncertain = 0
  vi.mocked(app.generation.submitBatch).mockImplementationOnce(() => {
    throw new Error('Queue rejected input')
  })
  await expect(runVideosAndSheets(app, 'project', options, hooks)).rejects.toThrow(
    'Queue rejected input'
  )
  expect(trace).not.toContain('start-sheets')
})
it('keeps standalone videos on the same validated admission path', async () => {
  const work = runFrozenVideos(
    app,
    'project',
    { ...options, limit: 2, slotIds: ['slot1', 'slot2'] },
    hooks
  )
  await until(() => trace.includes('wait-videos'))
  videos.resolve()
  await work
  expect(
    vi.mocked(app.generation.submitBatch).mock.calls[0]?.[0].map((request) => request.ownerId)
  ).toEqual(['slot1', 'slot2'])
  expect(runConcurrentMedia).not.toHaveBeenCalled()
})
