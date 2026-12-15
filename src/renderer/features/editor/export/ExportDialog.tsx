import { X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { StreamTargetChunk } from 'mediabunny'
import { serializeEditorDocument } from '@shared/editor/document'
import { analyzeFcp7ExportSupport } from '@shared/interchange/fcp7'
import { ipc } from '../../../lib/ipc'
import { toast } from '../../../ui/kit'
import { getExportHandle, subscribeExportHandle } from '../preview-engine/export-handle'
import {
  analyzeCompositorExportSupport,
  exportCompositorScene
} from '../preview-engine/scene-exporter'
import { exportProResScene } from '../preview-engine/prores-exporter'
import { useEditor, useEditorStore } from '../store/context'

type Format = 'h264' | 'prores' | 'vp9' | 'premiere-xml'

const PRORES_PROFILE_HQ = 3

/** Export — compositor-only since RF-EDIT W12b.
 *
 *  Every video render goes through the WebGPU compositor (single render
 *  truth: identical pixels to the preview): mp4 (h264) and webm (vp9) via
 *  WebCodecs + the exportFile IPC writer, ProRes via the W12a rawvideo→ffmpeg
 *  pipe. The legacy filter-graph renderer was retired at W12b — when the
 *  compositor is unavailable (no WebGPU), video export is explicitly blocked
 *  with a loud notice (spec §12: no silent fallbacks).
 *
 *  The Premiere Pro branch skips rendering entirely: the live document goes
 *  to main, which copies the media into a chosen folder and writes FCP7 XML. */
export function ExportDialog({
  onClose,
  timelineName
}: {
  onClose: () => void
  timelineName?: string
}) {
  const doc = useEditor((state) => state.doc)
  const store = useEditorStore()
  const [format, setFormat] = useState<Format>('h264')
  const [width, setWidth] = useState(doc.settings.width)
  const [height, setHeight] = useState(doc.settings.height)
  const [fps, setFps] = useState(doc.settings.fps)
  const [allowGaps, setAllowGaps] = useState(false)
  const [progress, setProgress] = useState<number | null>(null)
  const [finalizing, setFinalizing] = useState(false)
  const finalizingRef = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const [xmlBusy, setXmlBusy] = useState(false)
  const [xmlWarnings, setXmlWarnings] = useState<string[]>([])
  const [xmlFailures, setXmlFailures] = useState<string[]>([])
  const [revealTarget, setRevealTarget] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  /** Live ProRes pipe id — Cancel must reach ffmpeg even while the commit
   *  invoke is pending (the abort signal alone can't interrupt it). */
  const pipeRef = useRef<string | null>(null)
  /** Live mp4/webm session. Finalization is atomic and cannot be cancelled. */
  const exportIdRef = useRef<string | null>(null)

  // Closing during rendering aborts encoding. Atomic file finalization keeps
  // ownership until it completes and must never be reported as cancelled.
  useEffect(
    () => () => {
      if (!abortRef.current || finalizingRef.current) return
      abortRef.current.abort()
      if (pipeRef.current)
        void ipc.renderPipeAbort({ pipeId: pipeRef.current }).catch(() => undefined)
      if (exportIdRef.current)
        void ipc.exportFileAbort({ exportId: exportIdRef.current }).catch(() => undefined)
      // The dialog is gone, so its own progress row can't say this happened.
      toast({ title: 'Export cancelled', detail: 'The dialog was closed while it was running.' })
    },
    []
  )

  const isXml = format === 'premiere-xml'
  // The compositor is the ONLY video render backend (W12b): mp4/webm through
  // WebCodecs, ProRes through the W12a rawvideo→ffmpeg pipe. No handle means
  // no WebGPU — video export is blocked, XML export still works. Subscribed,
  // not sampled: a dialog opened during engine init unblocks itself live.
  const compositorAvailable = useSyncExternalStore(
    subscribeExportHandle,
    () => getExportHandle() !== null
  )

  const xmlSupport = useMemo(() => (isXml ? analyzeFcp7ExportSupport(doc) : null), [doc, isXml])
  const support = useMemo(() => {
    if (xmlSupport) return xmlSupport
    return analyzeCompositorExportSupport(doc)
  }, [doc, xmlSupport])
  const preflightWarnings = xmlSupport?.warnings ?? []
  const placeholderIssue = support.issues.find((issue) => issue.reason.includes('Placeholder'))
  const otherIssues = support.issues.filter((issue) => !issue.reason.includes('Placeholder'))
  const blocked =
    otherIssues.length > 0 ||
    (placeholderIssue !== undefined && !allowGaps) ||
    (!isXml && !compositorAvailable)

  const startXml = async (): Promise<void> => {
    setError(null)
    setDone(null)
    setXmlWarnings([])
    setXmlFailures([])
    setRevealTarget(null)
    setXmlBusy(true)
    try {
      const result = await ipc.exportPremiereXml({
        projectId: doc.projectId,
        // The LIVE document — unsaved edits export without touching autosave.
        documentJson: serializeEditorDocument(store.getState().doc),
        ...(timelineName ? { sequenceName: timelineName } : {}),
        options: { placeholders: allowGaps ? 'skip' : 'block' }
      })
      if (result.folderPath === null) return // user cancelled the folder dialog
      setRevealTarget(result.folderPath)
      setDone(`Exported to ${result.folderPath}`)
      setXmlWarnings(result.warnings)
      setXmlFailures(
        result.failures.map(
          (f) =>
            `${f.targetRelativePath} was not copied (${f.error}) — the XML and the other files were kept; copy it in by hand or re-export.`
        )
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setXmlBusy(false)
    }
  }

  const startCompositor = async (container: 'mp4' | 'webm'): Promise<void> => {
    const handle = getExportHandle()
    if (!handle) {
      setError('GPU compositor unavailable — reopen the editor on a WebGPU-capable machine.')
      return
    }
    setError(null)
    setDone(null)
    setRevealTarget(null)
    const opened = await ipc.exportFileOpen({
      defaultName: timelineName || 'timeline',
      format: container,
      outputPath: null
    })
    if (!opened.exportId || !opened.outputPath) return // user cancelled the save dialog
    const exportId = opened.exportId
    const abort = new AbortController()
    abortRef.current = abort
    exportIdRef.current = exportId
    setProgress(0)
    const writable = new WritableStream<StreamTargetChunk>({
      write: async (chunk) => {
        await ipc.exportFileWrite({ exportId, position: chunk.position, bytes: chunk.data })
      }
    })
    try {
      await exportCompositorScene({
        document: store.getState().doc,
        width,
        height,
        fps,
        format: container,
        placeholders: allowGaps ? 'gaps' : 'block',
        handle,
        writable,
        onProgress: setProgress,
        signal: abort.signal
      })
      if (abort.signal.aborted) throw new DOMException('Export cancelled', 'AbortError')
      finalizingRef.current = true
      setFinalizing(true)
      const committed = await ipc.exportFileCommit({ exportId })
      setProgress(1)
      setRevealTarget(committed.outputPath)
      setDone(`Exported to ${committed.outputPath}`)
    } catch (err) {
      await ipc.exportFileAbort({ exportId }).catch(() => undefined)
      setProgress(null)
      // Cancellation is accepted only before file finalization starts.
      const cancelled =
        abort.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')
      if (!cancelled) setError(err instanceof Error ? err.message : String(err))
    } finally {
      abortRef.current = null
      exportIdRef.current = null
      finalizingRef.current = false
      setFinalizing(false)
    }
  }

  const startProRes = async (): Promise<void> => {
    const handle = getExportHandle()
    if (!handle) {
      setError('GPU compositor unavailable — reopen the editor on a WebGPU-capable machine.')
      return
    }
    setError(null)
    setDone(null)
    setRevealTarget(null)
    const opened = await ipc.renderPipeOpen({
      defaultName: timelineName || 'timeline',
      outputPath: null,
      video: { width, height, fps, proresProfile: PRORES_PROFILE_HQ }
    })
    if (!opened.pipeId || !opened.outputPath) return // user cancelled the save dialog
    const pipeId = opened.pipeId
    const abort = new AbortController()
    abortRef.current = abort
    pipeRef.current = pipeId
    setProgress(0)
    try {
      await exportProResScene({
        document: store.getState().doc,
        width,
        height,
        fps,
        placeholders: allowGaps ? 'gaps' : 'block',
        handle,
        pipe: {
          writeAudio: async (bytes) => void (await ipc.renderPipeWriteAudio({ pipeId, bytes })),
          start: async () => void (await ipc.renderPipeStart({ pipeId })),
          writeFrame: async (bytes) => void (await ipc.renderPipeWriteFrame({ pipeId, bytes }))
        },
        onProgress: setProgress,
        signal: abort.signal
      })
      const committed = await ipc.renderPipeCommit({ pipeId })
      setProgress(1)
      setRevealTarget(committed.outputPath)
      setDone(`Exported to ${committed.outputPath}`)
    } catch (err) {
      await ipc.renderPipeAbort({ pipeId }).catch(() => undefined)
      setProgress(null)
      // Cancel during the commit flush surfaces as the pipe's abort error, not
      // an AbortError — the signal is the source of truth for "user cancelled".
      const cancelled =
        abort.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')
      if (!cancelled) setError(err instanceof Error ? err.message : String(err))
    } finally {
      abortRef.current = null
      pipeRef.current = null
    }
  }

  const start = async (): Promise<void> => {
    if (isXml) return startXml()
    if (!compositorAvailable) {
      setError('Export requires the GPU compositor — WebGPU is unavailable on this machine.')
      return
    }
    if (format === 'prores') return startProRes()
    return startCompositor(format === 'h264' ? 'mp4' : 'webm')
  }

  const cancel = async (): Promise<void> => {
    if (!abortRef.current || finalizingRef.current) return
    abortRef.current.abort()
    // Stop encoding and release the open session; file finalization already
    // excludes this path, while the ProRes process remains cancellable.
    if (pipeRef.current)
      void ipc.renderPipeAbort({ pipeId: pipeRef.current }).catch(() => undefined)
    if (exportIdRef.current)
      void ipc.exportFileAbort({ exportId: exportIdRef.current }).catch(() => undefined)
  }

  const rendering = progress !== null && done === null

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/60"
      onPointerDown={() => {
        if (!finalizingRef.current) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Export video"
        className="glass-panel-raised flex w-[min(26rem,90vw)] flex-col gap-3 rounded-xl p-4 text-sm"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <div className="text-neutral-100">Export video</div>
          <button
            className="text-neutral-400 hover:text-white"
            disabled={finalizing}
            onClick={() => {
              if (!finalizingRef.current) onClose()
            }}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {placeholderIssue ? (
          <label className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-950/40 p-2 text-xs text-amber-200">
            <input
              type="checkbox"
              checked={allowGaps}
              onChange={(event) => setAllowGaps(event.target.checked)}
              className="mt-0.5"
            />
            <span>
              {placeholderIssue.clipIds.length} placeholder clip(s) have no video yet. Export anyway
              — they become {isXml ? 'gaps in Premiere' : 'black gaps'}.
            </span>
          </label>
        ) : null}

        {!isXml && !compositorAvailable ? (
          <div className="rounded-md border border-red-500/40 bg-red-950/40 p-2 text-xs text-red-200">
            Video export is unavailable — it requires the GPU compositor and WebGPU could not be
            initialized on this machine. Premiere Pro (XML) export still works.
          </div>
        ) : null}

        <div className="grid grid-cols-2 gap-2 text-xs">
          <label>
            <div className="text-[10px] uppercase tracking-wide text-neutral-500">Format</div>
            <select
              value={format}
              onChange={(event) => setFormat(event.target.value as Format)}
              className="mt-1 w-full rounded border border-white/[0.08] bg-white/[0.06] px-2 py-1 [&>option]:bg-neutral-900"
            >
              <option value="h264">H.264 (.mp4)</option>
              <option value="prores">ProRes (.mov)</option>
              <option value="vp9">VP9 (.webm)</option>
              <option value="premiere-xml">Premiere Pro (XML)</option>
            </select>
          </label>
          {isXml ? (
            // XML export never resamples — the document's settings ARE the
            // sequence; a folder with the XML + copied media is written.
            <div className="col-span-1 self-end pb-1 text-xs text-neutral-400">
              Sequence: {doc.settings.width}×{doc.settings.height} @ {doc.settings.fps} fps
            </div>
          ) : (
            <>
              <label>
                <div className="text-[10px] uppercase tracking-wide text-neutral-500">FPS</div>
                <input
                  type="number"
                  min={1}
                  value={fps}
                  onChange={(event) => setFps(Number(event.target.value) || fps)}
                  className="mt-1 w-full rounded border border-white/[0.08] bg-white/[0.06] px-2 py-1"
                />
              </label>
              <label>
                <div className="text-[10px] uppercase tracking-wide text-neutral-500">Width</div>
                <input
                  type="number"
                  min={16}
                  step={2}
                  value={width}
                  onChange={(event) => setWidth(Number(event.target.value) || width)}
                  className="mt-1 w-full rounded border border-white/[0.08] bg-white/[0.06] px-2 py-1"
                />
              </label>
              <label>
                <div className="text-[10px] uppercase tracking-wide text-neutral-500">Height</div>
                <input
                  type="number"
                  min={16}
                  step={2}
                  value={height}
                  onChange={(event) => setHeight(Number(event.target.value) || height)}
                  className="mt-1 w-full rounded border border-white/[0.08] bg-white/[0.06] px-2 py-1"
                />
              </label>
            </>
          )}
        </div>

        {preflightWarnings.length > 0 ? (
          <ul className="space-y-0.5 rounded-md border border-amber-500/40 bg-amber-950/40 p-2 text-xs text-amber-200">
            {preflightWarnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        ) : null}

        {rendering ? (
          <div>
            <div className="h-2 overflow-hidden rounded bg-white/[0.08]">
              <div
                className="h-full bg-indigo-400 transition-all"
                style={{ width: `${Math.round((progress ?? 0) * 100)}%` }}
              />
            </div>
            <div className="mt-1 flex items-center justify-between text-xs text-neutral-400">
              {/* The audio mixdown decodes every audible clip before the first
                  frame renders — on long films that's minutes at 0%, which
                  reads as a hang without this label. */}
              <span>
                {finalizing
                  ? 'Finalizing…'
                  : (progress ?? 0) === 0
                    ? 'Preparing audio… (long timelines take a few minutes)'
                    : `${Math.round((progress ?? 0) * 100)}%`}
              </span>
              <button
                disabled={finalizing}
                className="text-red-300 hover:text-red-200 disabled:opacity-40"
                onClick={() => void cancel()}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : xmlBusy ? (
          <div className="text-xs text-neutral-400">Copying media…</div>
        ) : (
          <button
            className="glass-panel-raised rounded-md px-4 py-2 disabled:opacity-40"
            disabled={blocked}
            title={
              blocked
                ? support.issues.map((issue) => issue.reason).join('; ') ||
                  'WebGPU unavailable — video export requires the GPU compositor'
                : undefined
            }
            onClick={() => void start()}
          >
            {isXml ? 'Export for Premiere…' : 'Export'}
          </button>
        )}
        {done ? (
          <div className="flex items-center justify-between gap-2 text-xs text-emerald-300">
            <span className="min-w-0 break-all">{done}</span>
            {revealTarget && (
              <button
                type="button"
                onClick={() => void ipc.revealPath({ path: revealTarget })}
                className="shrink-0 rounded border border-white/[0.12] px-2 py-0.5 text-neutral-300 hover:bg-white/[0.08]"
              >
                Reveal
              </button>
            )}
          </div>
        ) : null}
        {xmlWarnings.length > 0 ? (
          <ul className="space-y-0.5 text-xs text-amber-300">
            {xmlWarnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        ) : null}
        {xmlFailures.length > 0 ? (
          <ul className="space-y-0.5 text-xs text-red-400">
            {xmlFailures.map((failure) => (
              <li key={failure}>{failure}</li>
            ))}
          </ul>
        ) : null}
        {error ? <div className="text-xs text-red-400">{error}</div> : null}
      </div>
    </div>
  )
}
