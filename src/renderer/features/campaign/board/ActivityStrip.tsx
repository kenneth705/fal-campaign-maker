import { useMemo, useState } from 'react'
import { clsx } from 'clsx'
import { ChevronDown, ChevronUp, Loader2, RotateCcw, X } from 'lucide-react'
import { Button } from '../../../ui/kit'
import { useCampaignStore } from '../campaignStore'
import { isJobActive, isJobFailed, jobStateLabel } from '../lib/jobs'

const EMPTY: never[] = []

export function ActivityStrip() {
  const jobs = useCampaignStore((s) => s.state?.jobs ?? EMPTY)
  const cancelJob = useCampaignStore((s) => s.cancelJob)
  const retryJob = useCampaignStore((s) => s.retryJob)
  const [expanded, setExpanded] = useState(false)

  const sorted = useMemo(
    () => [...jobs].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [jobs]
  )
  const active = sorted.filter(isJobActive).length
  const failed = sorted.filter(isJobFailed).length
  if (sorted.length === 0) return null

  const visible = expanded
    ? sorted
    : sorted.filter((j) => isJobActive(j) || isJobFailed(j)).slice(0, 3)

  return (
    <section
      aria-label="Activity"
      className="shrink-0 border-t border-white/[0.06] bg-surface/40 px-4 py-2"
    >
      <div className="flex items-center gap-2 text-xs text-neutral-400">
        <span className="font-medium text-neutral-300">Activity</span>
        {active > 0 && (
          <span className="flex items-center gap-1 text-purple-200">
            <Loader2 size={11} className="animate-spin" aria-hidden />
            {active} working
          </span>
        )}
        {failed > 0 && <span className="text-amber-300">{failed} need attention</span>}
        {active === 0 && failed === 0 && <span>All done</span>}
        <button
          type="button"
          onClick={() => setExpanded((e) => !e)}
          className="ml-auto flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-white/[0.06] hover:text-white"
          aria-expanded={expanded}
        >
          {expanded ? 'Show less' : `Show all (${sorted.length})`}
          {expanded ? <ChevronDown size={12} aria-hidden /> : <ChevronUp size={12} aria-hidden />}
        </button>
      </div>
      {visible.length > 0 && (
        <ul className={clsx('mt-1.5 flex flex-col gap-1', expanded && 'max-h-48 overflow-y-auto')}>
          {visible.map((job) => (
            <li key={job.id} className="flex items-center gap-2 text-xs">
              {isJobActive(job) ? (
                <Loader2 size={11} className="shrink-0 animate-spin text-neutral-400" aria-hidden />
              ) : (
                <span
                  className={clsx(
                    'h-1.5 w-1.5 shrink-0 rounded-full',
                    isJobFailed(job) ? 'bg-amber-400' : 'bg-neutral-500'
                  )}
                  aria-hidden
                />
              )}
              <span className="min-w-0 truncate text-neutral-200">{job.displayName}</span>
              <span className="shrink-0 text-neutral-500">{jobStateLabel(job.state)}</span>
              {job.error && (
                <span className="min-w-0 truncate text-amber-300" title={job.error}>
                  {job.error}
                </span>
              )}
              <span className="ml-auto flex shrink-0 gap-1">
                {isJobActive(job) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<X size={11} aria-hidden />}
                    onClick={() => void cancelJob(job.id)}
                  >
                    Stop
                  </Button>
                )}
                {isJobFailed(job) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<RotateCcw size={11} aria-hidden />}
                    onClick={() => void retryJob(job.id)}
                  >
                    Retry
                  </Button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
