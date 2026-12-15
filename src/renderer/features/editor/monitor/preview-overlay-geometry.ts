/**
 * Preview overlay geometry (RF-EDIT W10d).
 *
 * Ported from OpenCut-classic (MIT) — apps/web/src/preview/{preview-coords,
 * hit-test,element-bounds}.ts, pinned cf5e79e9 — collapsed onto OUR model:
 * the compositor canvas sits object-fit:contain in the surface div, so the
 * viewport is a contain-fit rect (same Math.min-of-ratios formula as
 * frame-builder's containTransform) instead of upstream's pan/zoom camera.
 * Our clips carry no transform (no scale/rotation; rotation exists only on
 * masks), so bounds are axis-aligned: text blocks anchor their center at the
 * clip's normalized position; video/image/placeholder layers composite as
 * full-frame plates. Their rotated hit-tests, corner/edge/rotation handle
 * math and animation resolution have no counterpart here and were dropped.
 * See THIRD_PARTY_NOTICES.md.
 */

/** Where the document frame lands inside the overlay, in overlay CSS px.
 *  `scale` converts document px → overlay px. */
export interface OverlayViewport {
  left: number
  top: number
  width: number
  height: number
  scale: number
}

/** Axis-aligned bounds in DOCUMENT pixels, centered at (cx, cy). */
export interface DocRect {
  cx: number
  cy: number
  width: number
  height: number
}

/** object-fit:contain — the same fit the canvas gets from CSS and layers get
 *  from frame-builder's containTransform. */
export function fitContain(
  docWidth: number,
  docHeight: number,
  boxWidth: number,
  boxHeight: number
): OverlayViewport {
  const scale = Math.min(boxWidth / docWidth, boxHeight / docHeight)
  const width = docWidth * scale
  const height = docHeight * scale
  return {
    left: (boxWidth - width) / 2,
    top: (boxHeight - height) / 2,
    width,
    height,
    scale
  }
}

export function overlayToDoc(
  viewport: OverlayViewport,
  x: number,
  y: number
): { x: number; y: number } {
  return {
    x: (x - viewport.left) / viewport.scale,
    y: (y - viewport.top) / viewport.scale
  }
}

export function docToOverlay(
  viewport: OverlayViewport,
  x: number,
  y: number
): { x: number; y: number } {
  return {
    x: viewport.left + x * viewport.scale,
    y: viewport.top + y * viewport.scale
  }
}

/** A text block's document-pixel bounds: measured visual size centered at the
 *  clip's normalized position (matches frame-builder's buildTextLayer). */
export function textLayerRect(
  position: { x: number; y: number },
  visualWidth: number,
  visualHeight: number,
  docWidth: number,
  docHeight: number
): DocRect {
  return {
    cx: position.x * docWidth,
    cy: position.y * docHeight,
    width: visualWidth,
    height: visualHeight
  }
}

export function pointInRect(rect: DocRect, x: number, y: number): boolean {
  return (
    Math.abs(x - rect.cx) <= rect.width / 2 && Math.abs(y - rect.cy) <= rect.height / 2
  )
}

/** Topmost hit wins: items are draw order bottom→top (plan order), so scan in
 *  reverse — upstream's getHitElements order contract. */
export function hitTestRects<T extends { rect: DocRect }>(
  items: readonly T[],
  x: number,
  y: number
): T | null {
  for (let i = items.length - 1; i >= 0; i--) {
    if (pointInRect(items[i]!.rect, x, y)) return items[i]!
  }
  return null
}

export function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

/** Move gesture: the drag delta in document px applied to the gesture-start
 *  normalized position, clamped to the schema's 0..1 unit range (the op
 *  THROWS outside it). */
export function draggedPosition(
  startPosition: { x: number; y: number },
  docDeltaX: number,
  docDeltaY: number,
  docWidth: number,
  docHeight: number
): { x: number; y: number } {
  return {
    x: clamp01(startPosition.x + docDeltaX / docWidth),
    y: clamp01(startPosition.y + docDeltaY / docHeight)
  }
}

export const MIN_FONT_SIZE = 4
export const MAX_FONT_SIZE = 1000

/** Corner scale gesture → fontSize (our only text "scale"): the ratio of the
 *  pointer's current to starting distance from the block center, applied to
 *  the gesture-start font size. Degenerate starts (pointer at center) hold. */
export function scaledFontSize(
  startFontSize: number,
  center: { x: number; y: number },
  startPointer: { x: number; y: number },
  currentPointer: { x: number; y: number }
): number {
  const startDistance = Math.hypot(startPointer.x - center.x, startPointer.y - center.y)
  if (startDistance < 1e-6) return startFontSize
  const currentDistance = Math.hypot(
    currentPointer.x - center.x,
    currentPointer.y - center.y
  )
  const next = startFontSize * (currentDistance / startDistance)
  return Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(next)))
}
