/**
 * Live preview of a video deliverable, redrawn per animation frame into a
 * player-owned canvas (copied in-task from the shared compositor). Stems play through HTMLAudioElements
 * slaved to the same clock. Unmounting detaches the canvas; thumbnails keep
 * using in-task capture.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Pause, Play } from 'lucide-react'
import { IconButton } from '../../../ui/kit'
import { useCampaignRenderer } from './RendererProvider'
import { thumbnailTime, type FetchedDocument } from './thumbnail-service'
import { AudioSync } from './audio-sync'
import { FontWarning } from './FontWarning'
import { errorText } from '../lib/errors'
import { ensureFontsFor } from '../render/campaign-fonts'

export interface LivePlayerProps {
  projectId: string
  documentId: string
  revision: number
  width: number
  height: number
}

function formatTime(t: number): string {
  const s = Math.max(0, t)
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`
}

export function LivePlayer({ projectId, documentId, revision, width, height }: LivePlayerProps) {
  const status = useCampaignRenderer()
  const ownRef = useRef<HTMLCanvasElement>(null)
  const [fetched, setFetched] = useState<FetchedDocument | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [missingFonts, setMissingFonts] = useState<string[]>([])
  const timeRef = useRef(0)
  const showingPosterRef = useRef(false)
  const drawing = useRef(false)
  const queuedTime = useRef<number | null>(null)
  const playingRef = useRef(false)
  useEffect(() => {
    playingRef.current = playing
  }, [playing])

  const ready = status.kind === 'ready' ? status : null
  const duration = fetched?.doc.output.duration ?? 0

  useEffect(() => {
    if (!ready) return
    let live = true
    setFetched(null)
    setError(null)
    ready.thumbnails.getDocument(documentId, revision).then(
      (doc) => {
        if (!live) return
        const posterTime = thumbnailTime(doc.doc)
        timeRef.current = posterTime
        showingPosterRef.current = true
        setTime(posterTime)
        setFetched(doc)
      },
      (e: unknown) => live && setError(errorText(e))
    )
    return () => {
      live = false
    }
  }, [ready, documentId, revision])

  // The compositor canvas is shared with thumbnails and agent renders (other
  // documents, other sizes). The player therefore copies each of its frames
  // into its OWN canvas inside the render task — nothing else can overwrite it.
  const draw = useCallback(
    (t: number) => {
      if (!ready || !fetched) return
      if (drawing.current) {
        queuedTime.current = t
        return
      }
      drawing.current = true
      ensureFontsFor(fetched.doc)
        .then((missing) => {
          setMissingFonts((prev) =>
            prev.length === missing.length && prev.every((f, i) => f === missing[i]) ? prev : missing
          )
          return ready.renderer.renderForEncode(fetched.doc, t, async (source) => {
            const own = ownRef.current
            if (!own) return
            if (own.width !== fetched.doc.output.width || own.height !== fetched.doc.output.height) {
              own.width = fetched.doc.output.width
              own.height = fetched.doc.output.height
            }
            own.getContext('2d')?.drawImage(source, 0, 0, own.width, own.height)
          })
        })
        .catch((e: unknown) => setError(errorText(e)))
        .finally(() => {
          drawing.current = false
          const next = queuedTime.current
          queuedTime.current = null
          if (next !== null) draw(next)
        })
    },
    [ready, fetched]
  )

  // First frame.
  useEffect(() => {
    if (!ready || !fetched) return
    draw(timeRef.current)
  }, [ready, fetched, draw])

  // Playback clock + audio.
  useEffect(() => {
    if (!playing || !fetched) return
    const audio = new AudioSync(projectId, fetched.doc.audio)
    const startWall = performance.now()
    const startT = timeRef.current >= duration ? 0 : timeRef.current
    let raf = 0
    const tick = () => {
      let t = startT + (performance.now() - startWall) / 1000
      const done = t >= duration
      if (done) t = duration
      timeRef.current = t
      setTime(t)
      draw(t)
      audio.sync(t, !done)
      if (done) {
        setPlaying(false)
        return
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(raf)
      audio.dispose()
    }
  }, [playing, fetched, duration, projectId, draw])

  const scrub = (t: number) => {
    showingPosterRef.current = false
    timeRef.current = t
    setTime(t)
    if (!playing) draw(t)
  }

  const togglePlayback = () => {
    if (!playing && showingPosterRef.current) {
      showingPosterRef.current = false
      timeRef.current = 0
      setTime(0)
    }
    setPlaying((p) => !p)
  }

  if (status.kind === 'unavailable') {
    return <p className="text-xs text-neutral-400">Preview unavailable: {status.reason}</p>
  }

  return (
    <div className="flex flex-col gap-2">
      <div
        className="relative mx-auto w-full max-h-[60vh] overflow-hidden rounded-md bg-black"
        style={{ aspectRatio: `${width} / ${height}`, maxWidth: `calc(60vh * ${width / height})` }}
      >
        <canvas ref={ownRef} className="absolute inset-0 block h-full w-full object-contain" />
        {!fetched && !error && <div className="absolute inset-0 animate-pulse bg-white/[0.05]" />}
        {error && (
          <p className="absolute inset-0 flex items-center justify-center p-3 text-center text-xs text-neutral-400">
            Preview unavailable: {error}
          </p>
        )}
        {missingFonts.length > 0 && (
          <FontWarning families={missingFonts} className="absolute bottom-2 left-2" />
        )}
      </div>
      <div className="flex items-center gap-2">
        <IconButton
          label={playing ? 'Pause' : 'Play'}
          size="sm"
          variant="outline"
          disabled={!fetched || duration <= 0}
          icon={playing ? <Pause size={13} aria-hidden /> : <Play size={13} aria-hidden />}
          onClick={togglePlayback}
        />
        <input
          type="range"
          min={0}
          max={Math.max(duration, 0.01)}
          step={0.01}
          value={time}
          disabled={!fetched}
          onChange={(e) => scrub(Number(e.target.value))}
          aria-label="Playback position"
          className="flex-1 accent-[rgb(var(--accent))]"
        />
        <span className="font-meta w-24 text-right text-[11px] tabular-nums text-neutral-400">
          {formatTime(time)} / {formatTime(duration)}
        </span>
      </div>
    </div>
  )
}
