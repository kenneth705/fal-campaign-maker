import { useEffect, useState } from 'react'
import { useEditorStore } from '../store/context'
import {
  disassembleAllInTimeline,
  scanTimelineForDisassembly,
  type TimelineDisassemblyScan
} from '../lib/insertDisassembly'

/** Rough per-clip cost: two SAM quality passes with 3 reranking candidates
 *  plus a Scribe transcription, for clips ≤30s. Shown as a ballpark only. */
const APPROX_COST_PER_CLIP_USD = 0.25

/** Batch confirm for "Disassemble all": inventories the mounted timeline,
 *  shows what a run would actually do (and roughly cost), then fans out.
 *  Placement of each result rides the normal landing hook. */
export function DisassembleAllDialog({
  onClose,
  projectId
}: {
  onClose: () => void
  projectId: string
}) {
  const store = useEditorStore()
  const [scan, setScan] = useState<TimelineDisassemblyScan | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)

  useEffect(() => {
    let cancelled = false
    void scanTimelineForDisassembly(store, projectId)
      .then((result) => {
        if (!cancelled) setScan(result)
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => {
      cancelled = true
    }
  }, [store, projectId])

  const start = async (): Promise<void> => {
    if (!scan) return
    setStarting(true)
    try {
      await disassembleAllInTimeline(store, projectId, scan)
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setStarting(false)
    }
  }

  const workCount = scan ? scan.toStart.length + scan.toPlace.length : 0

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/60"
      onPointerDown={onClose}
    >
      <div
        className="glass-panel-raised flex w-[min(24rem,90vw)] flex-col gap-3 rounded-xl p-4 text-sm"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <div className="text-base text-neutral-100">Disassemble all audio</div>
        {error ? (
          <div className="text-xs text-red-300">{error}</div>
        ) : !scan ? (
          <div className="text-xs text-neutral-400">Checking the timeline…</div>
        ) : (
          <>
            <div className="text-xs text-neutral-300">
              Every current timeline instance of each source take gets Dialogue / Music / SFX
              stems, with dialogue cut per spoken line.
            </div>
            <ul className="flex flex-col gap-1 text-xs text-neutral-400">
              <li>
                <span className="text-neutral-200">{scan.toStart.length}</span> source take
                {scan.toStart.length === 1 ? '' : 's'} to disassemble
                {scan.toStart.length > 0 ? (
                  <span className="text-neutral-500">
                    {' '}
                    (~${(scan.toStart.length * APPROX_COST_PER_CLIP_USD).toFixed(2)})
                  </span>
                ) : null}
              </li>
              {scan.toPlace.length > 0 ? (
                <li>
                  <span className="text-neutral-200">{scan.toPlace.length}</span> already
                  finished — stems will be placed now
                </li>
              ) : null}
              {scan.running > 0 ? <li>{scan.running} already running</li> : null}
              {scan.placed > 0 ? <li>{scan.placed} already disassembled and placed</li> : null}
              {scan.videoWithoutAudio > 0 ? (
                <li>{scan.videoWithoutAudio} silent source take(s) skipped</li>
              ) : null}
            </ul>
          </>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button
            className="rounded-md px-3 py-1.5 text-xs text-neutral-400 hover:bg-white/[0.06]"
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            className="glass-panel-raised rounded-md px-4 py-1.5 text-xs disabled:opacity-40"
            disabled={!scan || workCount === 0 || starting}
            title={scan && workCount === 0 ? 'Nothing left to disassemble on this timeline' : undefined}
            onClick={() => void start()}
          >
            {starting ? 'Starting…' : scan ? `Disassemble ${workCount || ''}`.trim() : 'Disassemble'}
          </button>
        </div>
      </div>
    </div>
  )
}
