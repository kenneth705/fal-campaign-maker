import { Pause, Play, SkipBack, SkipForward } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useEditor } from '../store/context'
import type { TransportEngine } from '../playback/transport'
import {
  compositorFailureReason,
  useCompositorSupport
} from '../preview-engine/compositorSupport'
import { formatTimecode } from '../timeline/TimeRuler'
import { PreviewInteractionOverlay } from './PreviewInteractionOverlay'

/** Preview monitor (WP-E3): the engine renders into the surface div; the
 *  timecode and play state subscribe imperatively — no per-frame React. */
export function PreviewPanel({ engine }: { engine: TransportEngine }) {
  const fps = useEditor((state) => state.doc.settings.fps)
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const timecodeRef = useRef<HTMLDivElement | null>(null)
  const [playing, setPlaying] = useState(false)
  // W12b: WebGPU is missing or its init failed. There is no fallback engine
  // any more — the preview is explicitly unavailable, loud by design
  // (spec §12), with the transport disabled so nothing pretends to play.
  const support = useCompositorSupport()
  const unsupported = support === 'failed'

  useEffect(() => {
    const surface = surfaceRef.current
    if (!surface) return
    engine.attach(surface)
    return () => engine.detach()
  }, [engine])

  useEffect(
    () =>
      engine.subscribeTime((time, isPlaying) => {
        if (timecodeRef.current) timecodeRef.current.textContent = formatTimecode(time, fps)
        setPlaying(isPlaying)
      }),
    [engine, fps]
  )

  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-2 p-3">
      <div
        ref={surfaceRef}
        className="relative aspect-video max-h-[calc(100%-3rem)] w-full overflow-hidden rounded-lg border border-white/[0.08] bg-black"
      >
        {/* W10d: React only ever reconciles these children — the engine's
            canvas and slate are appended imperatively and left alone. */}
        {unsupported ? (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-black/85 p-6 text-center">
            <div className="text-sm font-medium text-red-300">Preview unavailable — WebGPU is required</div>
            <div className="max-w-md text-xs text-neutral-400">
              {compositorFailureReason() ?? 'The GPU compositor failed to initialize.'}
            </div>
            <div className="max-w-md text-xs text-neutral-500">
              Editing still works; playback and export need a WebGPU-capable GPU. Restart the
              app to retry.
            </div>
          </div>
        ) : (
          <PreviewInteractionOverlay engine={engine} />
        )}
      </div>
      <div className="flex items-center gap-3">
        <button
          className="text-neutral-400 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
          disabled={unsupported}
          onClick={() => engine.stepFrames(-1)}
          title="Previous frame (←)"
        >
          <SkipBack className="h-4 w-4" />
        </button>
        <button
          className="glass-panel-raised rounded-full p-2 hover:bg-white/[0.1] disabled:cursor-not-allowed disabled:opacity-40"
          disabled={unsupported}
          onClick={() => engine.togglePlay()}
          title="Play/Pause (Space)"
        >
          {playing ? <Pause className="h-5 w-5" /> : <Play className="h-5 w-5" />}
        </button>
        <button
          className="text-neutral-400 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
          disabled={unsupported}
          onClick={() => engine.stepFrames(1)}
          title="Next frame (→)"
        >
          <SkipForward className="h-4 w-4" />
        </button>
        <div ref={timecodeRef} className="ml-2 font-mono text-xs tabular-nums text-neutral-400">
          00:00.00
        </div>
      </div>
    </div>
  )
}
