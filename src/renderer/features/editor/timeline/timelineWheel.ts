// Wheel routing for the timeline scroll container.
//
// MUST be registered as a native listener with { passive: false }: React 17+
// attaches root-delegated wheel listeners as passive, so preventDefault inside
// a React onWheel prop is silently ignored — the browser's native scroll runs
// alongside ours (shift+wheel double-pans on a real mouse, where Chromium
// pre-swaps the deltas into deltaX).

export interface WheelZoomApi {
  xToTime: (x: number) => number
  zoomBy: (factor: number, anchorTime: number) => void
}

export function handleTimelineWheel(
  event: Pick<
    WheelEvent,
    'shiftKey' | 'metaKey' | 'ctrlKey' | 'deltaX' | 'deltaY' | 'clientX' | 'preventDefault'
  >,
  container: Pick<HTMLElement, 'scrollLeft' | 'getBoundingClientRect'>,
  zoom: WheelZoomApi
): void {
  // Shift+wheel = horizontal pan (mouse users have no trackpad swipe).
  // Chromium may pre-swap the deltas for shift+wheel — take whichever axis
  // carries the motion.
  if (event.shiftKey && !event.metaKey && !event.ctrlKey) {
    event.preventDefault()
    container.scrollLeft += event.deltaX !== 0 ? event.deltaX : event.deltaY
    return
  }
  if (!event.metaKey && !event.ctrlKey) return
  event.preventDefault()
  const rect = container.getBoundingClientRect()
  const anchorTime = zoom.xToTime(event.clientX - rect.left + container.scrollLeft)
  zoom.zoomBy(event.deltaY < 0 ? 1.15 : 1 / 1.15, anchorTime)
}
