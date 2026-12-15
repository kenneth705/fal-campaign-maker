import { Pause, Play } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

/**
 * Simple single-source preview player working in SOURCE time (seconds into the
 * media file). Used by the trim/take dialog and media-browser hover previews —
 * deliberately independent from the timeline PlaybackEngine.
 */
export function SourcePlayer({
  src,
  time,
  onTimeChange,
  muted = false,
  className
}: {
  src: string
  /** Controlled source time; the player seeks when it changes externally. */
  time?: number
  onTimeChange?: (time: number) => void
  muted?: boolean
  className?: string
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [playing, setPlaying] = useState(false)

  useEffect(() => {
    const el = videoRef.current
    if (el && time !== undefined && el.paused && Math.abs(el.currentTime - time) > 0.05) {
      el.currentTime = time
    }
  }, [time])

  useEffect(() => {
    const el = videoRef.current
    if (!el || !onTimeChange) return
    const onUpdate = (): void => onTimeChange(el.currentTime)
    el.addEventListener('timeupdate', onUpdate)
    return () => el.removeEventListener('timeupdate', onUpdate)
  }, [onTimeChange])

  return (
    <div className={`relative overflow-hidden rounded-lg border border-white/[0.08] bg-black ${className ?? ''}`}>
      <video
        ref={videoRef}
        src={src}
        muted={muted}
        playsInline
        preload="auto"
        className="h-full w-full object-contain"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onClick={() => {
          const el = videoRef.current
          if (!el) return
          if (el.paused) void el.play().catch(() => undefined)
          else el.pause()
        }}
      />
      <button
        className="absolute bottom-2 left-2 rounded-full bg-black/60 p-1.5 text-white hover:bg-black/80"
        onClick={() => {
          const el = videoRef.current
          if (!el) return
          if (el.paused) void el.play().catch(() => undefined)
          else el.pause()
        }}
      >
        {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
      </button>
    </div>
  )
}
