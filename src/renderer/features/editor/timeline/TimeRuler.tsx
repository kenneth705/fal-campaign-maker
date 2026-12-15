import { useMemo } from 'react'

function niceStep(pxPerSecond: number): number {
  // Aim for a tick roughly every 80px.
  const target = 80 / pxPerSecond
  const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]
  return steps.find((step) => step >= target) ?? 600
}

export function formatTimecode(seconds: number, fps: number): string {
  const whole = Math.floor(seconds)
  const frames = Math.round((seconds - whole) * fps)
  const mm = Math.floor(whole / 60)
  const ss = whole % 60
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(frames).padStart(2, '0')}`
}

export function TimeRuler({
  durationSeconds,
  pxPerSecond,
  fps,
  onScrub
}: {
  durationSeconds: number
  pxPerSecond: number
  fps: number
  onScrub: (event: React.PointerEvent<HTMLDivElement>) => void
}) {
  const ticks = useMemo(() => {
    const step = niceStep(pxPerSecond)
    const count = Math.ceil(durationSeconds / step) + 1
    return Array.from({ length: count }, (_, index) => index * step)
  }, [durationSeconds, pxPerSecond])

  return (
    <div
      className="relative h-6 cursor-ew-resize border-b border-white/[0.08] bg-white/[0.02]"
      style={{ width: durationSeconds * pxPerSecond }}
      onPointerDown={onScrub}
    >
      {ticks.map((time) => (
        <div key={time} className="absolute top-0 h-full" style={{ left: time * pxPerSecond }}>
          <div className="h-2 w-px bg-white/25" />
          <div className="mt-0.5 -translate-x-1/2 text-[10px] tabular-nums text-neutral-500">
            {formatTimecode(time, fps)}
          </div>
        </div>
      ))}
    </div>
  )
}
