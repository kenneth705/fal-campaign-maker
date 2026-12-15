import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type { EditorClip } from '@shared/editor/document'
import { clipDuration } from '@shared/editor/query'
import { getWaveformSummary } from './provider'
import {
  buildClipSampleBuckets,
  sampleSourceWaveformSummary,
  type SourceWaveformSummary
} from './summary'

const BAR_STEP_PX = 3
const BAR_WIDTH_PX = 2
/** Never back a canvas wider than this — the visible window is what we draw. */
const MAX_CANVAS_PX = 2400

/**
 * Viewport-windowed waveform for an audio clip (RF-EDIT W3). The canvas covers
 * only the visible intersection of the clip and the scroll viewport and is
 * redrawn on scroll/zoom/trim — long clips at deep zoom never allocate huge
 * backing stores. Windowing pattern adapted from OpenCut-classic
 * `timeline/components/audio-waveform.tsx` (MIT — see THIRD_PARTY_NOTICES.md).
 */
export const AudioWaveform = memo(function AudioWaveform({
  clip,
  projectId,
  pxPerSecond,
  scrollRef
}: {
  clip: Extract<EditorClip, { kind: 'audio' }>
  projectId: string
  pxPerSecond: number
  scrollRef: React.RefObject<HTMLDivElement | null>
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [summary, setSummary] = useState<SourceWaveformSummary | null>(null)

  useEffect(() => {
    let disposed = false
    void getWaveformSummary(projectId, clip.source.revisionId).then((result) => {
      if (!disposed) setSummary(result)
    })
    return () => {
      disposed = true
    }
  }, [projectId, clip.source.revisionId])

  const draw = useCallback(() => {
    const canvas = canvasRef.current
    const container = scrollRef.current
    if (!canvas || !container || !summary) return

    const clipLeftPx = clip.timelineStart * pxPerSecond
    const clipWidthPx = clipDuration(clip) * pxPerSecond
    const visStartPx = Math.max(0, container.scrollLeft - clipLeftPx)
    const visEndPx = Math.min(
      clipWidthPx,
      container.scrollLeft + container.clientWidth - clipLeftPx
    )
    const widthPx = Math.min(MAX_CANVAS_PX, Math.ceil(visEndPx - visStartPx))
    if (widthPx <= 0) {
      canvas.style.display = 'none'
      return
    }
    canvas.style.display = ''
    canvas.style.left = `${visStartPx}px`

    const heightPx = canvas.parentElement?.clientHeight ?? 24
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    if (canvas.width !== widthPx * dpr || canvas.height !== heightPx * dpr) {
      canvas.width = widthPx * dpr
      canvas.height = heightPx * dpr
      canvas.style.width = `${widthPx}px`
      canvas.style.height = `${heightPx}px`
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, widthPx, heightPx)

    const barCount = Math.ceil(widthPx / BAR_STEP_PX)
    const amplitudes = sampleSourceWaveformSummary(
      summary,
      buildClipSampleBuckets({
        barCount,
        barStartSeconds: visStartPx / pxPerSecond,
        barStepSeconds: BAR_STEP_PX / pxPerSecond,
        sourceIn: clip.sourceIn,
        speed: clip.speed,
        sampleRate: summary.sampleRate,
        maxSampleExclusive: summary.totalSamples
      })
    )
    ctx.fillStyle = clip.muted ? 'rgba(163,163,163,0.35)' : 'rgba(110,231,183,0.55)'
    for (let i = 0; i < amplitudes.length; i++) {
      const amplitude = amplitudes[i] ?? 0
      const barHeight = Math.max(1, amplitude * heightPx)
      ctx.fillRect(i * BAR_STEP_PX, heightPx - barHeight, BAR_WIDTH_PX, barHeight)
    }
  }, [clip, pxPerSecond, scrollRef, summary])

  // Redraw on scroll (rAF-throttled) and whenever geometry/summary changes.
  useEffect(() => {
    draw()
    const container = scrollRef.current
    if (!container) return
    let raf: number | null = null
    const onScroll = (): void => {
      if (raf !== null) return
      raf = requestAnimationFrame(() => {
        raf = null
        draw()
      })
    }
    container.addEventListener('scroll', onScroll)
    return () => {
      container.removeEventListener('scroll', onScroll)
      if (raf !== null) cancelAnimationFrame(raf)
    }
  }, [draw, scrollRef])

  if (!summary) return null
  return (
    <canvas
      ref={canvasRef}
      className="pointer-events-none absolute bottom-0 top-0"
      aria-hidden
    />
  )
})
