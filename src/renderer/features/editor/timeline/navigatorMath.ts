/**
 * Navigator bar math (RF-EDIT W13) — pure, unit-tested.
 *
 * The bar maps the full timeline content onto a fixed-width strip; the thumb is
 * the visible window. Dragging the thumb pans (writes DOM scrollLeft — the DOM
 * stays the authority on scroll position, W1 discipline). Dragging an end
 * handle zooms while the OPPOSITE window edge stays visually fixed; the actual
 * zoom is applied through zoomControl's anchored zoom, this module only decides
 * the target pxPerSecond and the anchor time.
 */

/** The thumb never shrinks below this, or it becomes ungrabbable. */
export const MIN_THUMB_PX = 24

export interface NavigatorLayout {
  /** Timeline content width at the current zoom, px. */
  contentWidth: number
  /** Scroll viewport width, px. */
  viewportWidth: number
  /** Current DOM scrollLeft, px. */
  scrollLeft: number
  /** Rendered width of the navigator bar, px. */
  barWidth: number
}

export interface ThumbGeometry {
  left: number
  width: number
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value))

/** Thumb rect in bar px. Content that fits entirely ⇒ a full-width thumb. */
export function thumbGeometry(layout: NavigatorLayout): ThumbGeometry {
  const { contentWidth, viewportWidth, scrollLeft, barWidth } = layout
  if (barWidth <= 0) return { left: 0, width: 0 }
  if (contentWidth <= viewportWidth) return { left: 0, width: barWidth }
  const width = clamp((viewportWidth / contentWidth) * barWidth, Math.min(MIN_THUMB_PX, barWidth), barWidth)
  const travel = barWidth - width
  const maxScroll = contentWidth - viewportWidth
  const left = maxScroll > 0 ? clamp((scrollLeft / maxScroll) * travel, 0, travel) : 0
  return { left, width }
}

/** Thumb left edge (bar px) → DOM scrollLeft. Inverse of thumbGeometry. */
export function scrollLeftForThumb(layout: NavigatorLayout, thumbLeft: number): number {
  const { contentWidth, viewportWidth } = layout
  if (contentWidth <= viewportWidth) return 0
  const { width } = thumbGeometry(layout)
  const travel = layout.barWidth - width
  if (travel <= 0) return 0
  const maxScroll = contentWidth - viewportWidth
  return clamp(thumbLeft / travel, 0, 1) * maxScroll
}

/** scrollLeft that centers the window on a bar-px click (track jump). */
export function scrollLeftForBarClick(layout: NavigatorLayout, barX: number): number {
  const { contentWidth, viewportWidth, barWidth } = layout
  if (contentWidth <= viewportWidth || barWidth <= 0) return 0
  const contentX = clamp(barX / barWidth, 0, 1) * contentWidth
  return clamp(contentX - viewportWidth / 2, 0, contentWidth - viewportWidth)
}

export interface HandleDragArgs {
  edge: 'start' | 'end'
  /** Pointer movement since drag start, bar px (signed). */
  barDeltaPx: number
  /** Visible window AT DRAG START, seconds (UNCLAMPED — see visibleWindow). */
  window0: { t0: number; t1: number }
  /** RENDERED thumb width at drag start, px — the drag's distance scale. */
  thumbWidth0: number
  /** Full content duration, seconds (bounds the end edge). */
  contentDuration: number
  viewportWidth: number
  minPxPerSecond: number
  maxPxPerSecond: number
}

export interface HandleDragResult {
  pxPerSecond: number
  /** The window edge that must stay visually fixed (zoomControl anchorTime). */
  anchorTime: number
}

/**
 * End-handle drag → target zoom + anchor. Always computed from the DRAG-START
 * window plus the total pointer delta (never incrementally) so the gesture has
 * no drift, and every clamp bound CONTAINS the drag-start edge so a zero delta
 * is always the identity (no zoom jump on grab — even when the content fits
 * the viewport, where the window extends past the content).
 *
 * The px→seconds scale is span0/thumbWidth0 — pointer movement relative to the
 * RENDERED thumb. In the normal regime this equals contentDuration/barWidth;
 * when the thumb is MIN_THUMB_PX-clamped or full-width it stays proportional
 * to what's actually on screen instead of going numb or hypersensitive.
 */
export function handleDragZoom(args: HandleDragArgs): HandleDragResult {
  const {
    edge,
    barDeltaPx,
    window0,
    thumbWidth0,
    contentDuration,
    viewportWidth,
    minPxPerSecond,
    maxPxPerSecond
  } = args
  const span0 = Math.max(window0.t1 - window0.t0, 1e-6)
  const deltaTime = thumbWidth0 > 0 ? (barDeltaPx / thumbWidth0) * span0 : 0
  const minSpan = viewportWidth / maxPxPerSecond
  const maxSpan = viewportWidth / minPxPerSecond

  let t0 = window0.t0
  let t1 = window0.t1
  if (edge === 'start') {
    t0 = clamp(window0.t0 + deltaTime, Math.max(0, t1 - maxSpan), t1 - minSpan)
  } else {
    // Upper bound contains window0.t1 (fits-content windows already extend
    // past the content) so grabbing the handle never re-zooms by itself.
    const upper = Math.min(t0 + maxSpan, Math.max(contentDuration, window0.t1))
    t1 = clamp(window0.t1 + deltaTime, t0 + minSpan, upper)
  }
  const span = Math.max(t1 - t0, 1e-6)
  const pxPerSecond = clamp(viewportWidth / span, minPxPerSecond, maxPxPerSecond)
  return { pxPerSecond, anchorTime: edge === 'start' ? window0.t1 : window0.t0 }
}

/** The visible window in seconds — deliberately NOT clamped to the content:
 *  when the content fits the viewport the window extends past it, and
 *  handleDragZoom relies on that so a zero-delta drag preserves the zoom. */
export function visibleWindow(
  layout: Pick<NavigatorLayout, 'scrollLeft' | 'viewportWidth'>,
  pxPerSecond: number
): { t0: number; t1: number } {
  const t0 = Math.max(0, layout.scrollLeft / pxPerSecond)
  return { t0, t1: t0 + layout.viewportWidth / pxPerSecond }
}
