import { ProductionReadinessPanel } from './ProductionReadinessPanel'
import { ProductionBudgetPanel } from './ProductionBudgetPanel'
import { SheetOperationsPanel } from '../character-sheets/SheetOperationsPanel'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Inbox, Loader2 } from 'lucide-react'
import { clsx } from 'clsx'
import type { GenerationJob } from '@shared/domain/jobs'
import { useAppStore } from '../../app/store'
import { ipc } from '../../lib/ipc'
import { Badge, Button, EmptyState, Sheet, toast } from '../../ui/kit'
import { isJobActive, useQueueStore } from '../generation/queueStore'
import {
  activityRows,
  mergePersistedJobs,
  batchCounts,
  cancellableJobIds,
  retryableJobIds,
  useActivityStore,
  type ActivityBatchEntry,
  type ActivityEventEntry,
  type JobMap
} from './activityStore'

export function ActivityDrawer({ onClose }: { onClose: () => void }) {
  return (
    <Sheet title="Activity" width="lg" onClose={onClose}>
      <ActivityList />
    </Sheet>
  )
}

/** The session activity feed body — also hosted by the QueuePanel's Activity tab. */
async function refreshJobs(projectId: string): Promise<void> {
  const atRequest = useQueueStore.getState().jobs
  const { jobs } = await ipc.listGenerationJobs({ projectId })
  if (useAppStore.getState().project?.id !== projectId) return
  useQueueStore.setState((state) => ({
    projectId,
    jobs: mergePersistedJobs(projectId, jobs, state.jobs, atRequest)
  }))
}

function acceptRetriedJob(job: GenerationJob): void {
  if (useAppStore.getState().project?.id !== job.projectId) return
  useQueueStore.setState((state) => ({
    jobs: {
      ...Object.fromEntries(
        Object.entries(state.jobs).filter(([, existing]) => existing.projectId === job.projectId)
      ),
      [job.id]: job
    },
    projectId: job.projectId
  }))
}

export function ActivityList() {
  const entries = useActivityStore((s) => s.entries)
  const jobs = useQueueStore((s) => s.jobs)
  // Retry/cancel only reach the OPEN project's session, so another project's
  // batches must not offer buttons that can only throw.
  const openProjectId = useAppStore((s) => s.project?.id ?? null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    let active = true
    setLoadError(null)
    setLoading(!!openProjectId)
    if (!openProjectId) return
    void refreshJobs(openProjectId)
      .catch((error: unknown) => {
        if (active) setLoadError(error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [openProjectId, refresh])
  const currentJobs = useMemo(
    () =>
      Object.fromEntries(Object.entries(jobs).filter(([, job]) => job.projectId === openProjectId)),
    [jobs, openProjectId]
  )
  const rows = useMemo(
    () =>
      activityRows(
        entries.filter((e) => e.kind !== 'batch' || e.projectId === openProjectId),
        currentJobs
      ),
    [entries, currentJobs, openProjectId]
  )

  return (
    <>
      {openProjectId && <ProductionReadinessPanel key={openProjectId} projectId={openProjectId} />}
      <ProductionBudgetPanel />
      {loading && <p className="text-xs text-neutral-400">Loading saved jobs…</p>}
      {loadError && (
        <div role="alert" className="text-xs text-amber-300">
          Saved jobs could not be loaded: {loadError}{' '}
          <Button size="sm" onClick={() => setRefresh((value) => value + 1)}>
            Reload jobs
          </Button>
        </div>
      )}
      {openProjectId && <SheetOperationsPanel projectId={openProjectId} />}
      {rows.length === 0 ? (
        <EmptyState
          icon={<Inbox size={22} aria-hidden />}
          title="Nothing yet"
          description="Saved generation jobs and production history appear here. Timeline events from this session are also shown."
        />
      ) : (
        <ul className="flex flex-col gap-2">
          {rows.map((row) => (
            <li key={row.id}>
              {row.kind === 'batch' ? (
                <BatchRow entry={row.entry} jobs={currentJobs} />
              ) : row.kind === 'event' ? (
                <EventRow entry={row.entry} />
              ) : (
                <div className="glass-panel px-3 py-2.5">
                  <JobLine job={row.job} />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

function BatchRow({ entry, jobs }: { entry: ActivityBatchEntry; jobs: JobMap }) {
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState<'retry' | 'cancel' | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const working = useRef(false)
  const counts = batchCounts(entry.jobIds, jobs)
  const failed = retryableJobIds(entry.jobIds, jobs)
  const cancellable = cancellableJobIds(entry.jobIds, jobs)
  const Chevron = expanded ? ChevronDown : ChevronRight

  const run = async (mode: 'retry' | 'cancel', ids: string[]) => {
    if (working.current || useAppStore.getState().project?.id !== entry.projectId) return
    working.current = true
    setBusy(mode)
    setActionError(null)
    const failures: string[] = []
    for (const jobId of ids) {
      try {
        if (useAppStore.getState().project?.id !== entry.projectId) break
        if (mode === 'retry') acceptRetriedJob((await ipc.retryGeneration({ jobId })).job)
        else await ipc.cancelGeneration({ jobId })
      } catch (err) {
        failures.push((err as Error).message)
      }
    }
    try {
      await refreshJobs(entry.projectId)
    } catch (error) {
      failures.push((error as Error).message)
    }
    working.current = false
    setBusy(null)
    if (failures.length > 0) {
      setActionError(failures.join(' · '))
      toast({
        title: `${failures.length} of ${ids.length} job(s) could not be ${mode === 'retry' ? 'retried' : 'cancelled'}`,
        detail: failures[0],
        tone: 'error'
      })
    }
  }

  return (
    <div className="glass-panel px-3 py-2.5">
      {actionError && (
        <p role="alert" className="mb-2 text-xs text-red-300">
          {actionError}
        </p>
      )}
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          <Chevron size={13} className="shrink-0 text-neutral-500" aria-hidden />
          <span className="truncate text-sm">{entry.title}</span>
        </button>
        <span className="shrink-0 font-meta text-[11px] text-neutral-600">
          {formatClock(entry.createdAt)}
        </span>
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-[1.15rem]">
        {counts.active > 0 && (
          <Badge tone="accent" dot>
            {counts.active} running
          </Badge>
        )}
        {counts.succeeded > 0 && <Badge dot>{counts.succeeded} done</Badge>}
        {counts.failed > 0 && (
          <Badge tone="warning" dot>
            {counts.failed} failed
          </Badge>
        )}
        {counts.cancelled > 0 && <Badge dot>{counts.cancelled} cancelled</Badge>}

        {failed.length > 0 && (
          <Button
            size="sm"
            className="ml-auto"
            busy={busy === 'retry'}
            disabled={busy !== null}
            onClick={() => void run('retry', failed)}
          >
            Retry failed ({failed.length})
          </Button>
        )}
        {cancellable.length > 0 && (
          <Button
            size="sm"
            variant="ghost"
            className={clsx(failed.length === 0 && 'ml-auto')}
            busy={busy === 'cancel'}
            disabled={busy !== null}
            onClick={() => void run('cancel', cancellable)}
          >
            Cancel queued ({cancellable.length})
          </Button>
        )}
      </div>

      {expanded && (
        <ul className="mt-2 flex flex-col gap-1 border-t border-white/[0.06] pl-[1.15rem] pt-2">
          {entry.jobIds.map((jobId) => {
            const job = jobs[jobId]
            return (
              <li key={jobId}>
                {job ? (
                  <JobLine job={job} compact />
                ) : (
                  <p className="text-xs text-neutral-500">Submitting…</p>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

function EventRow({ entry }: { entry: ActivityEventEntry }) {
  return (
    <div className="glass-panel px-3 py-2.5">
      <div className="flex items-center gap-2">
        <span
          className={clsx('h-1.5 w-1.5 shrink-0 rounded-full', EVENT_DOT[entry.tone])}
          aria-hidden
        />
        <span className="min-w-0 flex-1 truncate text-sm">{entry.title}</span>
        <span className="shrink-0 font-meta text-[11px] text-neutral-600">
          {formatClock(entry.createdAt)}
        </span>
      </div>
      {entry.detail && <p className="mt-1 pl-[0.9rem] text-xs text-neutral-500">{entry.detail}</p>}
    </div>
  )
}

function JobLine({ job, compact = false }: { job: GenerationJob; compact?: boolean }) {
  const [busy, setBusy] = useState<'retry' | 'cancel' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const working = useRef(false)
  const run = async (mode: 'retry' | 'cancel') => {
    if (working.current || useAppStore.getState().project?.id !== job.projectId) return
    working.current = true
    setBusy(mode)
    setError(null)
    try {
      if (mode === 'retry') acceptRetriedJob((await ipc.retryGeneration({ jobId: job.id })).job)
      else await ipc.cancelGeneration({ jobId: job.id })
      await refreshJobs(job.projectId)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      working.current = false
      setBusy(null)
    }
  }
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2 text-xs">
        {isJobActive(job) && (
          <Loader2 size={11} className="shrink-0 animate-spin text-accent" aria-hidden />
        )}
        <span className={clsx('min-w-0 flex-1 truncate', compact ? 'text-neutral-400' : 'text-sm')}>
          {job.displayName || `${job.mediaKind} generation`}
        </span>
        <span
          className={clsx(
            'shrink-0 font-meta text-[11px]',
            job.state === 'failed' ? 'text-red-400' : 'text-neutral-500'
          )}
        >
          {job.state}
        </span>
        {job.state === 'failed' && (
          <Button
            size="sm"
            disabled={busy !== null}
            busy={busy === 'retry'}
            onClick={() => void run('retry')}
          >
            Retry
          </Button>
        )}
        {isJobActive(job) && job.state !== 'cancelling' && (
          <Button
            size="sm"
            disabled={busy !== null}
            busy={busy === 'cancel'}
            onClick={() => void run('cancel')}
          >
            Cancel
          </Button>
        )}
        {!compact && (
          <span className="shrink-0 font-meta text-[11px] text-neutral-600">
            {formatClock(Date.parse(job.createdAt))}
          </span>
        )}
      </div>
      {(error || job.errorMessage) && (
        <p role={error ? 'alert' : undefined} className="text-xs text-red-300">
          {error ?? job.errorMessage}
        </p>
      )}
      {!error && !job.errorMessage && job.progressMessage && (
        <p className="text-xs text-neutral-500">{job.progressMessage}</p>
      )}
    </div>
  )
}

const EVENT_DOT: Record<ActivityEventEntry['tone'], string> = {
  info: 'bg-neutral-500',
  success: 'bg-emerald-400',
  warning: 'bg-amber-400',
  error: 'bg-red-400'
}

function formatClock(ms: number): string {
  if (!Number.isFinite(ms)) return ''
  return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}
