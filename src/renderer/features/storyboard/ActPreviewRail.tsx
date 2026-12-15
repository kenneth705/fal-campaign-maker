import { Fragment } from 'react'
import { AlertTriangle, Loader2, RefreshCw } from 'lucide-react'
import type { ActPlaylistEntry } from '@shared/util/act-playlist'
import { thumbUrl } from '../../lib/mediaUrl'
import { isJobActive, useQueueStore } from '../generation/queueStore'
import type { MonologueClipStatus } from './monologueStore'

// The Preview Act clip strip: one tile per playlist entry, scene dividers,
// and the per-clip Regenerate that works WHILE playback runs. Job state comes
// straight off the queue store — the same live feed the board cards use.

interface ActPreviewRailProps {
  projectId: string
  playlist: readonly ActPlaylistEntry[]
  currentClipId: string | null
  /** What the player actually has loaded per clip — drives the new-take dot. */
  loadedRevisionByClipId: ReadonlyMap<string, string | null>
  /** Clips whose media failed to play this session. */
  failedClipIds: ReadonlySet<string>
  /** Clips whose regenerate submit is still in flight (pre-enqueue). */
  submittingClipIds: ReadonlySet<string>
  /** Live inner-voice state per clip — the bottom-right VO dot. */
  voStatusByClipId?: ReadonlyMap<string, MonologueClipStatus>
  /** Transient per-tile notice, e.g. the busy-guard refusal. */
  newTakeHint?: string
  notice: { clipId: string; text: string } | null
  onSelect: (clipId: string) => void
  onRegenerate: (clipId: string) => void
}

export function ActPreviewRail({
  projectId,
  playlist,
  currentClipId,
  loadedRevisionByClipId,
  failedClipIds,
  submittingClipIds,
  voStatusByClipId,
  newTakeHint,
  notice,
  onSelect,
  onRegenerate
}: ActPreviewRailProps) {
  const jobs = useQueueStore((s) => s.jobs)
  const jobForOwner = useQueueStore((s) => s.jobForOwner)
  void jobs // re-render on job updates

  return (
    <div className="flex shrink-0 items-stretch gap-1.5 overflow-x-auto px-4 py-3">
      {playlist.map((entry, index) => {
        const job = entry.slotId ? jobForOwner(entry.slotId) : undefined
        const regenerating = isJobActive(job)
        const submitting = submittingClipIds.has(entry.clipId)
        const loaded = loadedRevisionByClipId.get(entry.clipId)
        const newTake =
          entry.videoRevisionId !== null &&
          loadedRevisionByClipId.has(entry.clipId) &&
          loaded !== entry.videoRevisionId
        const current = entry.clipId === currentClipId
        return (
          <Fragment key={entry.clipId}>
            {index > 0 && entry.sceneId !== playlist[index - 1]!.sceneId && (
              <div
                className="w-px shrink-0 self-stretch bg-white/[0.15]"
                title={entry.sceneTitle}
              />
            )}
            <div className="relative w-28 shrink-0">
              <button
                type="button"
                title={`${entry.sceneTitle} · ${entry.clipTitle || 'Untitled clip'}`}
                onClick={() => onSelect(entry.clipId)}
                className={`block w-full overflow-hidden rounded-md border transition-colors ${
                  current ? 'border-accent/80' : 'border-white/[0.08] hover:border-white/25'
                }`}
              >
                <div className="relative flex aspect-video items-center justify-center bg-black/60">
                  {entry.imageRevisionId ? (
                    <img
                      src={thumbUrl(projectId, entry.imageRevisionId)}
                      alt=""
                      draggable={false}
                      loading="lazy"
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <span className="px-1 text-center text-[9px] leading-tight text-neutral-500">
                      {entry.clipTitle || 'Untitled'}
                    </span>
                  )}
                  {(regenerating || submitting) && (
                    <div className="absolute inset-0 flex items-center justify-center bg-black/60">
                      <Loader2 size={14} className="animate-spin text-accent" aria-hidden />
                    </div>
                  )}
                  {job?.state === 'failed' && !regenerating && (
                    <span
                      title="The last generation for this clip failed"
                      className="absolute left-1 top-1 h-2 w-2 rounded-full bg-red-500"
                    />
                  )}
                  {failedClipIds.has(entry.clipId) && (
                    <AlertTriangle
                      size={11}
                      aria-hidden
                      className="absolute bottom-1 left-1 text-red-400"
                    />
                  )}
                  {newTake && (
                    <span
                      title={
                        newTakeHint ??
                        'A new take landed — it plays the next time this clip comes up'
                      }
                      className="absolute right-1 top-1 h-2 w-2 rounded-full bg-amber-400"
                    />
                  )}
                  {(() => {
                    const vo = voStatusByClipId?.get(entry.clipId)
                    if (!vo) return null
                    const dot =
                      vo.phase === 'placed'
                        ? 'bg-emerald-400'
                        : vo.phase === 'failed'
                          ? 'bg-rose-500'
                          : vo.phase === 'no-anchor' || vo.phase === 'no-film'
                            ? 'bg-amber-400'
                            : vo.phase === 'skipped'
                              ? 'bg-neutral-500'
                              : 'animate-pulse bg-sky-400'
                    const label =
                      vo.phase === 'placed'
                        ? 'Inner voice ready'
                        : vo.phase === 'failed'
                          ? 'Inner voice failed'
                          : vo.phase === 'no-anchor' || vo.phase === 'no-film'
                            ? 'Inner voice generated — previewing from the raw audio'
                            : vo.phase === 'skipped'
                              ? 'Inner voice skipped'
                              : 'Inner voice generating…'
                    return (
                      <span
                        title={vo.detail ? `${label} — ${vo.detail}` : label}
                        className={`absolute bottom-1 right-1 h-1.5 w-1.5 rounded-full ${dot}`}
                      />
                    )
                  })()}
                </div>
              </button>
              <div className="mt-0.5 flex items-center justify-between gap-1">
                <span className="font-meta text-[9px] text-neutral-600">
                  {Math.round(entry.plannedSeconds)}s
                </span>
                {entry.slotId && (
                  <button
                    type="button"
                    disabled={regenerating || submitting}
                    title={
                      regenerating
                        ? 'A generation for this clip is already running'
                        : 'Regenerate this clip — playback keeps going, the new take is picked up when it lands'
                    }
                    onClick={() => onRegenerate(entry.clipId)}
                    className="rounded p-0.5 text-neutral-500 transition-colors hover:bg-white/[0.08] hover:text-neutral-200 disabled:opacity-40"
                  >
                    <RefreshCw size={10} aria-hidden />
                  </button>
                )}
              </div>
              {notice?.clipId === entry.clipId && (
                <p className="absolute -bottom-4 left-0 right-0 truncate text-[9px] text-amber-400">
                  {notice.text}
                </p>
              )}
            </div>
          </Fragment>
        )
      })}
    </div>
  )
}
