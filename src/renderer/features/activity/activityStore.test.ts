import { beforeEach, describe, expect, it } from 'vitest'
import type { GenerationJob, GenerationJobState } from '@shared/domain/jobs'
import {
  MAX_ACTIVITY_ENTRIES,
  activityRows,
  mergePersistedJobs,
  batchCounts,
  cancellableJobIds,
  retryableJobIds,
  useActivityStore,
  type JobMap
} from './activityStore'

function job(
  id: string,
  state: GenerationJobState,
  createdAt = '2026-08-17T10:00:00.000Z'
): GenerationJob {
  return {
    id,
    projectId: 'p1',
    ownerType: 'clip',
    ownerId: null,
    batchId: null,
    state,
    mediaKind: 'video',
    displayName: `Job ${id}`,
    familyId: 'f1',
    endpointId: 'e1',
    capability: 'text-to-video',
    falRequestId: null,
    attempts: 0,
    progressMessage: null,
    errorMessage: null,
    orderKey: null,
    createdAt,
    updatedAt: createdAt,
    startedAt: null,
    completedAt: null,
    resultAssetId: null
  }
}

function jobMap(...jobs: GenerationJob[]): JobMap {
  return Object.fromEntries(jobs.map((j) => [j.id, j]))
}

beforeEach(() => useActivityStore.getState().clear())

describe('activityStore records', () => {
  it('keeps entries newest first and caps the list', () => {
    for (let i = 0; i < MAX_ACTIVITY_ENTRIES + 5; i += 1) {
      useActivityStore.getState().recordBatch({ title: `b${i}`, jobIds: [], projectId: 'p1' })
    }
    const { entries } = useActivityStore.getState()
    expect(entries).toHaveLength(MAX_ACTIVITY_ENTRIES)
    expect(entries[0]?.title).toBe(`b${MAX_ACTIVITY_ENTRIES + 4}`)
  })

  it('records non-job events with a default tone', () => {
    useActivityStore.getState().recordActivity({ title: 'Assembled Act II', detail: '12 clips' })
    const entry = useActivityStore.getState().entries[0]
    expect(entry).toMatchObject({ kind: 'event', title: 'Assembled Act II', tone: 'info' })
  })
})

describe('batch derivations', () => {
  const jobs = jobMap(
    job('a', 'succeeded'),
    job('b', 'failed'),
    job('c', 'running'),
    job('d', 'cancelled'),
    job('e', 'cancelling')
  )

  it('counts each terminal state and treats unseen ids as active', () => {
    expect(batchCounts(['a', 'b', 'c', 'd', 'e', 'ghost'], jobs)).toEqual({
      total: 6,
      succeeded: 1,
      failed: 1,
      cancelled: 1,
      active: 3
    })
  })

  it('offers retry for failed jobs only', () => {
    expect(retryableJobIds(['a', 'b', 'c', 'd', 'ghost'], jobs)).toEqual(['b'])
  })

  it('offers cancel for in-flight jobs but not ones already cancelling', () => {
    expect(cancellableJobIds(['a', 'b', 'c', 'd', 'e', 'ghost'], jobs)).toEqual(['c'])
  })
})

describe('activityRows', () => {
  it('renders un-batched jobs as their own rows, newest first', () => {
    const batchId = useActivityStore
      .getState()
      .recordBatch({ title: '2 videos', jobIds: ['a', 'b'], projectId: 'p1' })
    const jobs = jobMap(
      job('a', 'running', '2020-01-01T09:00:00.000Z'),
      job('b', 'queued', '2020-01-01T09:00:01.000Z'),
      job('loose', 'succeeded', '2020-01-01T08:00:00.000Z')
    )

    const rows = activityRows(useActivityStore.getState().entries, jobs)
    expect(rows.map((r) => [r.kind, r.id])).toEqual([
      ['batch', batchId],
      ['job', 'loose']
    ])
  })

  it('interleaves events and loose jobs by time', () => {
    useActivityStore.getState().recordActivity({ title: 'Timeline synced' })
    const rows = activityRows(
      useActivityStore.getState().entries,
      jobMap(job('old', 'succeeded', '2020-01-01T00:00:00.000Z'))
    )
    expect(rows.map((r) => r.kind)).toEqual(['event', 'job'])
  })
})

describe('persisted activity recovery', () => {
  it('reconstructs saved batch groups without duplicating jobs already covered by session groups', () => {
    const a = { ...job('a', 'failed'), batchId: 'saved-batch' }
    const b = { ...job('b', 'succeeded'), batchId: 'saved-batch' }
    const rows = activityRows([], jobMap(a, b, job('single', 'failed')))
    expect(rows.filter((row) => row.kind === 'batch')).toEqual([
      expect.objectContaining({
        entry: expect.objectContaining({ jobIds: ['a', 'b'], projectId: 'p1' })
      })
    ])
    expect(rows.filter((row) => row.kind === 'job').map((row) => row.id)).toEqual(['single'])
    useActivityStore
      .getState()
      .recordBatch({ title: 'My batch title', jobIds: ['a', 'b'], projectId: 'p1' })
    const current = activityRows(useActivityStore.getState().entries, jobMap(a, b))
    expect(current).toHaveLength(1)
    expect(current[0]).toMatchObject({ kind: 'batch', entry: { title: 'My batch title' } })
  })

  it('accepts authoritative terminal state with the same millisecond timestamp unless a newer event arrived', () => {
    const running = job('a', 'running')
    const cancelled = { ...running, state: 'cancelled' as const }
    const before = jobMap(running)
    expect(mergePersistedJobs('p1', [cancelled], before, before)).toEqual({ a: cancelled })
    expect(mergePersistedJobs('p1', [running], jobMap(cancelled), before)).toEqual({ a: cancelled })
  })

  it('preserves events newer than an in-flight list response and excludes another project', () => {
    const loaded = job('a', 'queued')
    const newer = { ...loaded, state: 'running' as const, updatedAt: '2026-08-17T10:00:01.000Z' }
    expect(
      mergePersistedJobs(
        'p1',
        [loaded],
        jobMap(newer, { ...job('foreign', 'failed'), projectId: 'p2' })
      )
    ).toEqual({ a: newer })
  })
})
