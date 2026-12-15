import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Check, ChevronDown, Clapperboard, RefreshCw } from 'lucide-react'
import type { ProjectSnapshot } from '@shared/domain/hierarchy'
import { Button, Popover } from '../../ui/kit'
import { useProjectStore } from '../project/projectStore'
import { useQueueStore } from '../generation/queueStore'
import { previewFilmSync, type FilmSyncPreview } from './assembleToEditorV2'

/** One applied act as the chip needs it: the PROJECT act id (behindActIds
 *  speaks that space) plus the live slot ids the sync scopes on. */
export interface SyncActScope {
  actId: string
  title: string
  slotIds: string[]
}

export interface SyncChipProps {
  projectId: string
  /** Applied acts in board order. */
  acts: SyncActScope[]
  busy: boolean
  onSyncAll: () => void
  onSyncAct: (act: SyncActScope) => void
  onOpenEditor: () => void
  /** Bump after a sync completes so the chip re-checks immediately. */
  refreshKey: number
}

const PREVIEW_DEBOUNCE_MS = 500

/** The label is pure so it can be pinned by tests. */
export function syncChipLabel(preview: FilmSyncPreview): { text: string; behind: boolean } {
  if (preview.inSync) return { text: 'Timeline in sync', behind: false }
  const total = preview.inserted + preview.replaced + preview.placeholders
  if (!preview.hasFilmTimeline) {
    return {
      text: total > 0 ? `Timeline not built — ${total} clip${total === 1 ? '' : 's'}` : 'Timeline not built',
      behind: true
    }
  }
  if (total === 0) return { text: 'Timeline out of date', behind: true }
  return { text: `Timeline: ${total} clip${total === 1 ? '' : 's'} behind`, behind: true }
}

/**
 * The Storyboard's persistent staleness chip: a dry-run of the assembly engine
 * against the Film timeline, recomputed (debounced) on board mutations and job
 * completions. Its popover is THE sync entry point — whole film or one act —
 * replacing the scattered "re-assemble to update" notice fragments.
 */
export function SyncChip({
  projectId,
  acts,
  busy,
  onSyncAll,
  onSyncAct,
  onOpenEditor,
  refreshKey
}: SyncChipProps) {
  const snapshot = useProjectStore((s) => s.snapshot)
  // Take landings mutate the timeline's inputs without a board edit — count
  // settled jobs so the chip re-checks when a generation finishes.
  const settledJobs = useQueueStore(
    (s) => Object.values(s.jobs).filter((j) => j.state === 'succeeded').length
  )
  const [preview, setPreview] = useState<FilmSyncPreview | null>(null)
  const [checkFailed, setCheckFailed] = useState(false)
  const [rechecking, setRechecking] = useState(false)
  const [retryTick, setRetryTick] = useState(0)
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const runRef = useRef(0)

  useEffect(() => {
    if (!snapshot || busy) return
    const run = ++runRef.current
    const timer = window.setTimeout(() => {
      void computePreview(projectId, snapshot).then((result) => {
        if (runRef.current !== run) return
        setRechecking(false)
        // A failed dry-run must NOT leave the previous verdict standing — a
        // stale "in sync" hides the only sync entry point there is.
        setCheckFailed(result === null)
        setPreview(result)
      })
    }, PREVIEW_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [projectId, snapshot, settledJobs, refreshKey, busy, retryTick])

  const behindActs = useMemo(() => {
    if (!preview) return []
    if (!preview.hasFilmTimeline) return []
    return acts.filter((act) => preview.behindActIds.includes(act.actId))
  }, [preview, acts])

  if (checkFailed) {
    return (
      <Button
        size="sm"
        variant="outline"
        busy={rechecking}
        icon={<AlertTriangle size={13} className="text-amber-400" aria-hidden />}
        title="The comparison against the Film timeline could not be computed — click to check again"
        onClick={() => {
          setRechecking(true)
          setRetryTick((t) => t + 1)
        }}
        className="border-amber-500/40"
      >
        Sync check failed — retry
      </Button>
    )
  }

  if (!preview) return null
  const label = syncChipLabel(preview)

  return (
    <>
      <Button
        size="sm"
        variant="outline"
        busy={busy}
        icon={
          label.behind ? (
            <RefreshCw size={13} className="text-accent" aria-hidden />
          ) : (
            <Check size={13} className="text-emerald-400" aria-hidden />
          )
        }
        title="How the editor's Film timeline compares to the board — sync all of it, or one act"
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
        className={label.behind ? 'border-accent/40' : undefined}
      >
        {label.text}
        <ChevronDown size={12} className="text-neutral-500" aria-hidden />
      </Button>
      {anchor && (
        <Popover anchorEl={anchor} onClose={() => setAnchor(null)} role="menu" autoFocus>
          <div className="flex min-w-52 flex-col py-0.5">
            {label.behind && (
              <MenuItem
                onClick={() => {
                  setAnchor(null)
                  onSyncAll()
                }}
              >
                <RefreshCw size={13} aria-hidden />
                {preview.hasFilmTimeline ? 'Sync all' : 'Build the Film timeline'}
              </MenuItem>
            )}
            {behindActs.map((act) => (
              <MenuItem
                key={act.actId}
                onClick={() => {
                  setAnchor(null)
                  onSyncAct(act)
                }}
              >
                <RefreshCw size={13} aria-hidden />
                Sync {act.title}
              </MenuItem>
            ))}
            <MenuItem
              onClick={() => {
                setAnchor(null)
                onOpenEditor()
              }}
            >
              <Clapperboard size={13} aria-hidden />
              Open editor
            </MenuItem>
          </div>
        </Popover>
      )}
    </>
  )
}

async function computePreview(
  projectId: string,
  snapshot: ProjectSnapshot
): Promise<FilmSyncPreview | null> {
  try {
    return await previewFilmSync({ projectId, snapshot })
  } catch {
    // A failed dry-run must never break the board — null makes the chip say so
    // and offer a retry, instead of freezing the last verdict.
    return null
  }
}

function MenuItem({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className="flex items-center gap-2 rounded px-2.5 py-1.5 text-left text-xs text-neutral-200 hover:bg-white/[0.08]"
    >
      {children}
    </button>
  )
}
