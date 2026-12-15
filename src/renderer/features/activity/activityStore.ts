import { create } from 'zustand'
import type { GenerationJob } from '@shared/domain/jobs'
import type { ToastTone } from '../../ui/kit'
import { isJobActive } from '../generation/queueStore'

// What the app has been doing this session. Job STATE is never duplicated here —
// it lives in queueStore and is joined at render time. This store only remembers
// the groupings (a submit that queued 12 videos is one row, not twelve) and the
// non-job events later phases record. Persisted queue batch ids reconstruct groups after restart.

export const MAX_ACTIVITY_ENTRIES = 50

export interface ActivityBatchEntry {
  kind: 'batch'
  id: string
  title: string
  jobIds: string[]
  projectId: string
  createdAt: number
}

export interface ActivityEventEntry {
  kind: 'event'
  id: string
  title: string
  detail?: string
  tone: ToastTone
  createdAt: number
}

export type ActivityEntry = ActivityBatchEntry | ActivityEventEntry

interface ActivityState {
  entries: ActivityEntry[]
  recordBatch: (input: { title: string; jobIds: string[]; projectId: string }) => string
  recordActivity: (input: { title: string; detail?: string; tone?: ToastTone }) => string
  clear: () => void
}

let nextId = 0

export const useActivityStore = create<ActivityState>((set) => ({
  entries: [],

  recordBatch: ({ title, jobIds, projectId }) => {
    const entry: ActivityBatchEntry = {
      kind: 'batch',
      id: `activity-${++nextId}`,
      title,
      jobIds,
      projectId,
      createdAt: Date.now()
    }
    set((s) => ({ entries: [entry, ...s.entries].slice(0, MAX_ACTIVITY_ENTRIES) }))
    return entry.id
  },

  recordActivity: ({ title, detail, tone }) => {
    const entry: ActivityEventEntry = {
      kind: 'event',
      id: `activity-${++nextId}`,
      title,
      detail,
      tone: tone ?? 'info',
      createdAt: Date.now()
    }
    set((s) => ({ entries: [entry, ...s.entries].slice(0, MAX_ACTIVITY_ENTRIES) }))
    return entry.id
  },

  clear: () => set({ entries: [] })
}))

/** Callable outside React, like `toast` — producers are mid-async-flow. */
export function recordBatch(input: { title: string; jobIds: string[]; projectId: string }): string {
  return useActivityStore.getState().recordBatch(input)
}

export function recordActivity(input: {
  title: string
  detail?: string
  tone?: ToastTone
}): string {
  return useActivityStore.getState().recordActivity(input)
}

export type JobMap = Record<string, GenerationJob>

export interface BatchCounts {
  total: number
  active: number
  succeeded: number
  failed: number
  cancelled: number
}

/**
 * A submitted id the queue store has not reported yet counts as active — it was
 * accepted, so it is by definition not finished.
 */
export function batchCounts(jobIds: string[], jobs: JobMap): BatchCounts {
  const counts: BatchCounts = {
    total: jobIds.length,
    active: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0
  }
  for (const id of jobIds) {
    const job = jobs[id]
    if (!job) counts.active += 1
    else if (job.state === 'succeeded') counts.succeeded += 1
    else if (job.state === 'failed') counts.failed += 1
    else if (job.state === 'cancelled') counts.cancelled += 1
    else counts.active += 1
  }
  return counts
}

/** Only `failed` — the queue also retries `cancelled`, but that is not a repair. */
export function retryableJobIds(jobIds: string[], jobs: JobMap): string[] {
  return jobIds.filter((id) => jobs[id]?.state === 'failed')
}

/** Everything still in flight except jobs already being cancelled. */
export function cancellableJobIds(jobIds: string[], jobs: JobMap): string[] {
  return jobIds.filter((id) => {
    const job = jobs[id]
    return Boolean(job) && isJobActive(job) && job?.state !== 'cancelling'
  })
}

export type ActivityRow =
  | { kind: 'batch'; id: string; at: number; entry: ActivityBatchEntry }
  | { kind: 'event'; id: string; at: number; entry: ActivityEventEntry }
  | { kind: 'job'; id: string; at: number; job: GenerationJob }

/** Batches, events, and every job that belongs to no batch — newest first. */
export function activityRows(entries: ActivityEntry[], jobs: JobMap): ActivityRow[] {
  const batched = new Set(entries.flatMap((e) => (e.kind === 'batch' ? e.jobIds : [])))
  const rows: ActivityRow[] = entries.map((entry) =>
    entry.kind === 'batch'
      ? { kind: 'batch', id: entry.id, at: entry.createdAt, entry }
      : { kind: 'event', id: entry.id, at: entry.createdAt, entry }
  )
  const persistedBatches = new Map<string, GenerationJob[]>()
  for (const job of Object.values(jobs)) {
    if (batched.has(job.id)) continue
    if (job.batchId) {
      const key = `${job.projectId}:${job.batchId}`
      persistedBatches.set(key, [...(persistedBatches.get(key) ?? []), job])
    } else rows.push({ kind: 'job', id: job.id, at: Date.parse(job.createdAt), job })
  }
  for (const [key, batch] of persistedBatches) {
    const at = Math.max(...batch.map((job) => Date.parse(job.createdAt)))
    const mediaKinds = new Set(batch.map((job) => job.mediaKind))
    const kind = mediaKinds.size === 1 ? batch[0]!.mediaKind : 'media'
    const entry: ActivityBatchEntry = {
      kind: 'batch',
      id: `persisted-batch:${key}`,
      title: `${batch.length} ${kind} job${batch.length === 1 ? '' : 's'} · saved batch`,
      projectId: batch[0]!.projectId,
      jobIds: batch.map((job) => job.id),
      createdAt: at
    }
    rows.push({ kind: 'batch', id: entry.id, at, entry })
  }
  return rows.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))
}

/** A list response can race a newer event; it must not regress that job or mix projects. */
export function mergePersistedJobs(
  projectId: string,
  loaded: GenerationJob[],
  live: JobMap,
  atRequest?: JobMap
): JobMap {
  const merged = Object.fromEntries(
    loaded.filter((job) => job.projectId === projectId).map((job) => [job.id, job])
  )
  for (const job of Object.values(live)) {
    if (job.projectId !== projectId) continue
    if (atRequest?.[job.id] === job && merged[job.id]) continue
    if (!merged[job.id] || job.updatedAt >= merged[job.id]!.updatedAt) merged[job.id] = job
  }
  return merged
}
