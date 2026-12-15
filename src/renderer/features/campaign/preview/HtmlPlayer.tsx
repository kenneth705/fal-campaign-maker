/**
 * HyperFrames master preview: the compiled composition of one exact document
 * revision (`falmm-media://comp/...`) in a `sandbox="allow-scripts"` iframe
 * (opaque origin, its own strict CSP). The frame renders at its native size
 * and is scaled to fit with a CSS transform, so nothing in it depends on app
 * CSS. Playback, timing and audio belong to the HyperFrames runtime inside
 * the frame; the controls only post `hf-parent` control messages and mirror
 * the runtime's `state` / `timeline` reports.
 */
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { clsx } from 'clsx'
import { Pause, Play, Volume2, VolumeX } from 'lucide-react'
import type { CampaignDesign, DesignFamily } from '@shared/campaign/design'
import { compositionPreviewUrl } from '@shared/campaign/comp-url'
import { IconButton } from '../../../ui/kit'
import { FontWarning } from './FontWarning'
import {
  control,
  currentSeconds,
  initialPlayerState,
  reducePlayerMessage,
  type ControlMessage,
  type HtmlPlayerState
} from './html-player-state'

export interface HtmlPlayerProps {
  projectId: string
  documentId: string
  revision: number
  design: CampaignDesign
  mode: 'static' | 'video'
  family?: DesignFamily
  placementId?: string
  className?: string
  /** Cap the preview height like LivePlayer (default true for video). */
  capHeight?: boolean
  title?: string
}

/** Native frame size of the compiled composition (variant size when a family is given). */
export function designFrame(design: CampaignDesign, family?: DesignFamily): { width: number; height: number } {
  const v = family ? design.variants[family] : undefined
  return v ? { width: v.width, height: v.height } : { width: design.base.width, height: design.base.height }
}

function formatTime(t: number): string {
  const s = Math.max(0, t)
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`
}

type Action = { kind: 'message'; data: unknown } | { kind: 'reset'; state: HtmlPlayerState }

function reducer(state: HtmlPlayerState, action: Action): HtmlPlayerState {
  return action.kind === 'reset' ? action.state : reducePlayerMessage(state, action.data)
}

export function HtmlPlayer({
  projectId,
  documentId,
  revision,
  design,
  mode,
  family,
  placementId,
  className,
  capHeight,
  title
}: HtmlPlayerProps) {
  const { width, height } = designFrame(design, family)
  const video = mode === 'video'
  const src = compositionPreviewUrl({ projectId, documentId, revision, mode, family, placementId })
  const frameRef = useRef<HTMLIFrameElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(0)
  const [state, dispatch] = useReducer(reducer, undefined, () =>
    initialPlayerState(design.fps, video ? design.duration : 0)
  )
  const [scrubbing, setScrubbing] = useState<number | null>(null)

  // New revision / mode → a fresh frame (the iframe is keyed by src) and fresh state.
  useEffect(() => {
    dispatch({ kind: 'reset', state: initialPlayerState(design.fps, video ? design.duration : 0) })
  }, [src, design.fps, design.duration, video])

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const win = frameRef.current?.contentWindow
      if (!win || event.source !== win) return
      dispatch({ kind: 'message', data: event.data })
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])

  useLayoutEffect(() => {
    const box = boxRef.current
    if (!box) return
    const measure = () => setScale(box.clientWidth / width)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(box)
    return () => ro.disconnect()
  }, [width])

  const post = useCallback((msg: ControlMessage) => {
    frameRef.current?.contentWindow?.postMessage(msg, '*')
  }, [])

  const duration = state.durationSeconds
  const now = scrubbing ?? currentSeconds(state)
  const atEnd = duration > 0 && now >= duration - 1 / Math.max(1, state.fps)

  // Before the first play a video shows its settled end card, not t = 0 (many
  // designs open on black / a wipe, which reads as a broken preview). Play
  // then starts from the top.
  const poster = useRef<'pending' | 'shown' | 'played'>('pending')
  useEffect(() => {
    poster.current = 'pending'
  }, [src])
  useEffect(() => {
    if (!video || !state.ready || poster.current !== 'pending' || state.isPlaying || duration <= 0) return
    poster.current = 'shown'
    post(control.seek(Math.max(0, duration - 0.5)))
  }, [video, state.ready, state.isPlaying, duration, post])

  // The runtime parks at exactly t = duration when playback finishes, where
  // every clip window (end-exclusive) — including the root's — is over, so the
  // frame went black. Hold the end card: park one frame earlier instead.
  const lastFrame = Math.max(0, duration - 1 / Math.max(1, state.fps))
  useEffect(() => {
    if (!video || state.isPlaying || duration <= 0 || scrubbing !== null) return
    if (currentSeconds(state) >= duration - 0.5 / Math.max(1, state.fps)) post(control.seek(lastFrame))
  }, [video, state, duration, scrubbing, lastFrame, post])

  const toggle = () => {
    if (state.isPlaying) {
      post(control.pause())
      return
    }
    if (atEnd || poster.current === 'shown') post(control.seek(0))
    poster.current = 'played'
    post(control.play())
  }

  const capped = capHeight ?? video
  return (
    <div className={clsx('flex flex-col gap-2', className)}>
      <div
        ref={boxRef}
        className="relative mx-auto w-full overflow-hidden rounded-md bg-black"
        style={{
          aspectRatio: `${width} / ${height}`,
          ...(capped ? { maxHeight: '60vh', maxWidth: `calc(60vh * ${width / height})` } : {})
        }}
        data-testid="html-player"
        data-document-id={documentId}
        data-revision={revision}
        data-mode={mode}
      >
        <iframe
          key={src}
          ref={frameRef}
          src={src}
          title={title ?? (video ? 'Motion preview' : 'Still preview')}
          sandbox="allow-scripts"
          // Never focusable/clickable: tiles and cards around it stay the click target.
          tabIndex={-1}
          className="pointer-events-none absolute left-0 top-0 block border-0"
          style={{
            width,
            height,
            transform: `scale(${scale})`,
            transformOrigin: '0 0',
            visibility: scale > 0 ? 'visible' : 'hidden'
          }}
        />
        {!state.ready && <div className="absolute inset-0 animate-pulse bg-white/[0.05]" aria-hidden />}
        {state.failedFonts.length > 0 && (
          <FontWarning families={state.failedFonts} className="absolute bottom-2 left-2" />
        )}
        {video && state.autoplayBlocked && (
          <p className="absolute right-2 top-2 rounded-full bg-black/70 px-2 py-0.5 text-[10px] text-amber-200">
            Sound was blocked by the system — press play again
          </p>
        )}
      </div>
      {video && (
        <div className="flex items-center gap-2">
          <IconButton
            label={state.isPlaying ? 'Pause' : 'Play'}
            size="sm"
            variant="outline"
            disabled={!state.ready || duration <= 0}
            icon={state.isPlaying ? <Pause size={13} aria-hidden /> : <Play size={13} aria-hidden />}
            onClick={toggle}
          />
          <input
            type="range"
            min={0}
            max={Math.max(duration, 0.01)}
            step={1 / Math.max(1, state.fps)}
            value={Math.min(now, duration)}
            disabled={!state.ready}
            onChange={(e) => {
              const t = Number(e.target.value)
              poster.current = 'played'
              setScrubbing(t)
              post(control.seek(t))
            }}
            onPointerUp={() => setScrubbing(null)}
            onKeyUp={() => setScrubbing(null)}
            onBlur={() => setScrubbing(null)}
            aria-label="Playback position"
            className="flex-1 accent-[rgb(var(--accent))]"
          />
          <span className="font-meta shrink-0 whitespace-nowrap text-right text-[11px] tabular-nums text-neutral-400">
            {formatTime(now)} / {formatTime(duration)}
          </span>
          <IconButton
            label={state.muted ? 'Unmute' : 'Mute'}
            size="sm"
            variant="ghost"
            disabled={!state.ready}
            icon={state.muted ? <VolumeX size={13} aria-hidden /> : <Volume2 size={13} aria-hidden />}
            onClick={() => post(control.muted(!state.muted))}
          />
        </div>
      )}
    </div>
  )
}
