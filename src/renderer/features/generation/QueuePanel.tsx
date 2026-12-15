import { useEffect, useMemo, useState } from 'react'
import { clsx } from 'clsx'
import { AudioLines, Film, GripVertical, Image as ImageIcon, Inbox, Loader2, X } from 'lucide-react'
import type { GenerationJob } from '@shared/domain/jobs'
import { useAppStore } from '../../app/store'
import { ipc } from '../../lib/ipc'
import { ConfirmDialog } from '../../ui/Dialog'
import { EmptyState, Sheet, toast } from '../../ui/kit'
import { ActivityList } from '../activity/ActivityDrawer'
import { useQueueStore } from './queueStore'

// The queue chip's destination: a live per-job view of pending work (drag the
// waiting jobs to reorder, X to cancel) plus the session Activity feed as a
// second tab. Fed by queueStore (generationEvent push) — the main process
// emits the updated job on every transition and on reorder, so no polling.

const KIND_ICON = { image: ImageIcon, video: Film, audio: AudioLines } as const

/** Waiting = still reorderable ('draft' and not yet picked). Everything else
 *  non-terminal is in flight and immovable. */
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])

export function QueuePanel({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<'queue' | 'activity'>('queue')
  const jobs = useQueueStore((s) => s.jobs)
  const loadForProject = useQueueStore((s) => s.loadForProject)
  const projectId = useAppStore((s) => s.project?.id ?? null)
  const [confirmCancel, setConfirmCancel] = useState<GenerationJob | null>(null)
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<{ id: string; side: 'before' | 'after' } | null>(
    null
  )

  // Fresh truth on open — events keep it live afterwards.
  useEffect(() => {
    if (projectId) void loadForProject(projectId)
  }, [projectId, loadForProject])

  const { processing, waiting } = useMemo(() => {
    const rows = Object.values(jobs)
      .filter((job) => (!projectId || job.projectId === projectId) && !TERMINAL.has(job.state))
      .sort(
        (a, b) =>
          (a.orderKey ?? '').localeCompare(b.orderKey ?? '') ||
          a.createdAt.localeCompare(b.createdAt)
      )
    return {
      processing: rows.filter((job) => job.state !== 'draft'),
      waiting: rows.filter((job) => job.state === 'draft')
    }
  }, [jobs, projectId])

  const reorder = async (jobId: string, targetJobId: string, side: 'before' | 'after') => {
    if (jobId === targetJobId) return
    try {
      await ipc.reorderGenerationJob({ jobId, targetJobId, side })
    } catch (err) {
      // The scheduler may have picked the job mid-drag — re-sync, never silent.
      toast({ title: 'Could not reorder', detail: (err as Error).message, tone: 'warning' })
      if (projectId) void loadForProject(projectId)
    }
  }

  const cancel = async (job: GenerationJob) => {
    try {
      await ipc.cancelGeneration({ jobId: job.id })
    } catch (err) {
      toast({ title: 'Cancel failed', detail: (err as Error).message, tone: 'error' })
    }
  }

  return (
    <Sheet title="Generation queue" width="lg" onClose={onClose}>
      <div className="mb-3 flex overflow-hidden rounded-md border border-white/[0.08]">
        {(
          [
            ['queue', 'Queue'],
            ['activity', 'Activity']
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            className={clsx(
              'flex-1 px-3 py-1.5 text-xs transition-colors',
              tab === key ? 'bg-white/[0.12] text-white' : 'text-neutral-400 hover:bg-white/[0.06]'
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'activity' ? (
        <ActivityList />
      ) : processing.length === 0 && waiting.length === 0 ? (
        <EmptyState
          icon={<Inbox size={22} aria-hidden />}
          title="Queue is empty"
          description="Pending and running generations show up here — drag the waiting ones to reorder."
        />
      ) : (
        <div className="flex flex-col gap-4">
          {processing.length > 0 && (
            <section>
              <h3 className="mb-1.5 font-meta text-[10px] uppercase tracking-wide text-neutral-500">
                Processing
              </h3>
              <ul className="flex flex-col gap-1.5">
                {processing.map((job) => (
                  <li key={job.id}>
                    <JobRow job={job} onCancel={() => setConfirmCancel(job)} />
                  </li>
                ))}
              </ul>
            </section>
          )}
          {waiting.length > 0 && (
            <section>
              <h3 className="mb-1.5 font-meta text-[10px] uppercase tracking-wide text-neutral-500">
                Queued — drag to reorder
              </h3>
              <ul className="flex flex-col gap-1.5">
                {waiting.map((job) => (
                  <li
                    key={job.id}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = 'move'
                      e.dataTransfer.setData('text/plain', job.id)
                      setDragId(job.id)
                    }}
                    onDragEnd={() => {
                      setDragId(null)
                      setDropTarget(null)
                    }}
                    onDragOver={(e) => {
                      if (!dragId || dragId === job.id) return
                      e.preventDefault()
                      const rect = e.currentTarget.getBoundingClientRect()
                      const side = e.clientY - rect.top < rect.height / 2 ? 'before' : 'after'
                      setDropTarget({ id: job.id, side })
                    }}
                    onDragLeave={() =>
                      setDropTarget((t) => (t?.id === job.id ? null : t))
                    }
                    onDrop={(e) => {
                      e.preventDefault()
                      const target = dropTarget
                      setDropTarget(null)
                      if (dragId && target?.id === job.id) {
                        void reorder(dragId, job.id, target.side)
                      }
                      setDragId(null)
                    }}
                    className={clsx(
                      'rounded-md',
                      dropTarget?.id === job.id &&
                        dropTarget.side === 'before' &&
                        '[box-shadow:0_-2px_0_0_rgb(138_84_235)]',
                      dropTarget?.id === job.id &&
                        dropTarget.side === 'after' &&
                        '[box-shadow:0_2px_0_0_rgb(138_84_235)]'
                    )}
                  >
                    <JobRow job={job} draggable onCancel={() => setConfirmCancel(job)} />
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}

      {confirmCancel && (
        <ConfirmDialog
          title="Cancel this generation?"
          body={`"${confirmCancel.displayName || `${confirmCancel.mediaKind} generation`}" will be cancelled${
            confirmCancel.state === 'draft' ? ' before it starts' : ' — in-flight work is abandoned'
          }.`}
          confirmLabel="Cancel it"
          cancelLabel="Keep it"
          danger
          onConfirm={() => {
            const job = confirmCancel
            setConfirmCancel(null)
            void cancel(job)
          }}
          onCancel={() => setConfirmCancel(null)}
        />
      )}
    </Sheet>
  )
}

function JobRow({
  job,
  draggable = false,
  onCancel
}: {
  job: GenerationJob
  draggable?: boolean
  onCancel: () => void
}) {
  const Icon = KIND_ICON[job.mediaKind]
  const inFlight = job.state !== 'draft'
  return (
    <div
      className={clsx(
        'glass-panel flex items-center gap-2 px-3 py-2',
        draggable && 'cursor-grab active:cursor-grabbing'
      )}
    >
      {draggable && <GripVertical size={12} className="shrink-0 text-neutral-600" aria-hidden />}
      {inFlight && job.state !== 'cancelling' ? (
        <Loader2 size={12} className="shrink-0 animate-spin text-accent" aria-hidden />
      ) : (
        <Icon size={12} className="shrink-0 text-neutral-500" aria-hidden />
      )}
      <span className="min-w-0 flex-1 truncate text-xs text-neutral-200">
        {job.displayName || `${job.mediaKind} generation`}
      </span>
      <span
        className="shrink-0 font-meta text-[10px] text-neutral-500"
        title={job.progressMessage ?? undefined}
      >
        {job.state === 'draft' ? 'queued' : job.state}
      </span>
      {job.state !== 'cancelling' && (
        <button
          type="button"
          aria-label="Cancel this generation"
          title="Cancel this generation"
          onClick={onCancel}
          className="shrink-0 rounded p-1 text-neutral-500 transition-colors hover:bg-red-500/20 hover:text-red-400"
        >
          <X size={13} aria-hidden />
        </button>
      )}
    </div>
  )
}
