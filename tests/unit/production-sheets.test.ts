import { describe, expect, it, vi } from 'vitest'
import { runMissingSheets } from '../../tools/production/sheets'

function fixture() {
  const build = vi.fn(async () => ({ judgeOutcome: 'judged-pass', revisionId: 'new-sheet' }))
  const list = vi.fn(() => ({
    candidates: [
      { entityId: 'one', name: 'One' },
      { entityId: 'two', name: 'Two' }
    ],
    skipped: []
  }))
  const reconcile = vi.fn(async () => 1)
  const app = {
    characterSheet: { listMissingSheets: list, buildSheet: build },
    onboarding: { getApprovedPortrait: vi.fn(() => 'approved') },
    budget: { getSnapshot: vi.fn(() => ({ committedUsd: 1 })) },
    budgetPricing: { reconcile }
  }
  return { build, list, reconcile, app: app as unknown as Parameters<typeof runMissingSheets>[0] }
}
describe('sequential missing sheet production', () => {
  it('explicitly defers billing reconciliation while retaining successful sheet results and reservations', async () => {
    const { app, build, reconcile } = fixture()
    const emit = vi.fn()
    const result = await runMissingSheets(
      app,
      'project',
      { limit: 2, execute: true, deferReconciliation: true },
      emit
    )
    expect(result.completed).toBe(2)
    expect(build).toHaveBeenCalledTimes(2)
    expect(reconcile).not.toHaveBeenCalled()
    expect(
      emit.mock.calls.filter(
        ([event]) =>
          event.reconciliationDeferred === 'explicit batch boundary; reservations retained'
      )
    ).toHaveLength(2)
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ reservationRetained: true }))
  })
  it('forwards only the explicit per-run anime preset and frozen portrait to the selected missing sheet', async () => {
    const { app, build } = fixture()
    await runMissingSheets(
      app,
      'project',
      {
        limit: 1,
        execute: true,
        entityIds: ['two'],
        stylePreset: 'anime',
        portraitRevisionIds: { two: 'reviewed-portrait' }
      },
      vi.fn()
    )
    expect(build).toHaveBeenCalledExactlyOnceWith('project', {
      entityId: 'two',
      stylePreset: 'anime',
      portraitRevisionId: 'reviewed-portrait'
    })
  })
  it('plans without calling a provider or billing API', async () => {
    const { app, build, reconcile } = fixture()
    await runMissingSheets(app, 'project', { limit: 1, execute: false }, vi.fn())
    expect(build).not.toHaveBeenCalled()
    expect(reconcile).not.toHaveBeenCalled()
  })
  it('preserves an unjudged first result and stops before the next candidate', async () => {
    const { app, build, reconcile } = fixture()
    build.mockResolvedValueOnce({ judgeOutcome: 'unjudged', revisionId: 'retained-sheet' })
    const emit = vi.fn()
    expect(await runMissingSheets(app, 'project', { limit: 2, execute: true }, emit)).toEqual({
      completed: 1,
      stoppedForReview: 'one',
      results: [
        {
          entityId: 'one',
          revisionId: 'retained-sheet',
          judgeOutcome: 'unjudged',
          requiresHumanReview: false
        }
      ]
    })
    expect(build).toHaveBeenCalledExactlyOnceWith('project', { entityId: 'one' })
    expect(reconcile).toHaveBeenCalledOnce()
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ revisionId: 'retained-sheet', stoppedForReview: true })
    )
  })
  it('rechecks missing status and retains reserves if billing reads fail', async () => {
    const { app, build, list, reconcile } = fixture()
    list
      .mockReturnValueOnce({
        candidates: [
          { entityId: 'one', name: 'One' },
          { entityId: 'two', name: 'Two' }
        ],
        skipped: []
      })
      .mockReturnValue({ candidates: [{ entityId: 'one', name: 'One' }], skipped: [] })
    reconcile.mockRejectedValueOnce(new Error('billing unavailable'))
    const emit = vi.fn()
    expect(await runMissingSheets(app, 'project', { limit: 2, execute: true }, emit)).toEqual({
      completed: 1,
      stoppedForReview: null,
      results: [
        {
          entityId: 'one',
          revisionId: 'new-sheet',
          judgeOutcome: 'judged-pass',
          requiresHumanReview: false
        }
      ]
    })
    expect(build).toHaveBeenCalledOnce()
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ reservationRetained: true }))
  })
  it('continues judged passes awaiting human review without approving them', async () => {
    const { app, build } = fixture()
    build.mockResolvedValue({
      judgeOutcome: 'judged-pass',
      revisionId: 'awaiting-review',
      requiresHumanReview: true
    } as Awaited<ReturnType<typeof build>>)
    const result = await runMissingSheets(app, 'project', { limit: 2, execute: true }, vi.fn())
    expect(build).toHaveBeenCalledTimes(2)
    expect(result.completed).toBe(2)
    expect(result.stoppedForReview).toBeNull()
    expect(result.results).toHaveLength(2)
    expect(result.results.every((item) => item.requiresHumanReview)).toBe(true)
  })
})
