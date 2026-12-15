/**
 * Mask handle geometry + param updates (RF-EDIT W10e).
 *
 * Ported from OpenCut-classic (MIT) — apps/web/src/masks/{handle-positions,
 * builtin/box-like,geometry}.ts, pinned cf5e79e9 — onto OUR schema (absolute
 * 0..1 frame-normalized centers; masks carry the only rotation in the app).
 * Deliberate deviations: corner resize uses the center-distance ratio (the
 * W10d fontSize-scale idiom) instead of upstream's corner-anchored formula,
 * and edge deltas are projected onto the ROTATED axis (upstream applies raw
 * pointer deltas, which drifts on rotated masks). All positions are DOCUMENT
 * pixels — the overlay maps them with the W10d viewport. See
 * THIRD_PARTY_NOTICES.md.
 */
import type { Mask } from '@shared/editor/document'
import {
  boxMaskGeometry,
  freeformAnchors,
  rotatePoint,
  MIN_MASK_DIMENSION,
  type BoxMaskGeometry
} from '../preview-engine/mask-render'
import { clamp01 } from './preview-overlay-geometry'

export { boxMaskGeometry, freeformAnchors }
export type { BoxMaskGeometry }

export type BoxMask = Extract<Mask, { type: 'rectangle' | 'ellipse' }>
export type FreeformMask = Extract<Mask, { type: 'freeform' }>
export type FreeformPart = 'anchor' | 'inHandle' | 'outHandle'

/** Inverse of the renderer's freeform transform, including non-square frames. */
export function freeformLocalPoint(
  mask: FreeformMask,
  point: { x: number; y: number },
  width: number,
  height: number
): { x: number; y: number } {
  const rotated = rotatePoint(
    point.x - (mask.centerX ?? 0.5) * width,
    point.y - (mask.centerY ?? 0.5) * height,
    -((mask.rotation ?? 0) * Math.PI) / 180
  )
  return { x: rotated.x / (width * (mask.scale ?? 1)), y: rotated.y / (height * (mask.scale ?? 1)) }
}

export function movedFreeformPoint(
  mask: FreeformMask,
  index: number,
  part: FreeformPart,
  point: { x: number; y: number },
  width: number,
  height: number,
  mirror = false
): FreeformMask {
  const local = freeformLocalPoint(mask, point, width, height)
  return {
    ...mask,
    points: mask.points.map((candidate, i) => {
      if (i !== index) return candidate
      if (part === 'anchor') return { ...candidate, ...local }
      const x = local.x - candidate.x
      const y = local.y - candidate.y
      return part === 'inHandle'
        ? { ...candidate, inX: x, inY: y, ...(mirror ? { outX: -x, outY: -y } : {}) }
        : { ...candidate, outX: x, outY: y, ...(mirror ? { inX: -x, inY: -y } : {}) }
    })
  }
}

export function smoothFreeformPoint(
  mask: FreeformMask,
  index: number,
  smooth: boolean
): FreeformMask {
  const previous = mask.points[(index - 1 + mask.points.length) % mask.points.length]
  const next = mask.points[(index + 1) % mask.points.length]
  if (!previous || !next) return mask
  return {
    ...mask,
    points: mask.points.map((point, i) =>
      i !== index
        ? point
        : {
            ...point,
            inX: smooth ? (previous.x - next.x) / 6 : 0,
            inY: smooth ? (previous.y - next.y) / 6 : 0,
            outX: smooth ? (next.x - previous.x) / 6 : 0,
            outY: smooth ? (next.y - previous.y) / 6 : 0
          }
    )
  }
}

/** Split the nearest cubic with de Casteljau: adding a point preserves its shape. */
export function insertedFreeformPoint(
  mask: FreeformMask,
  point: { x: number; y: number },
  width: number,
  height: number,
  id: string
): FreeformMask {
  const anchors = freeformAnchors(mask, width, height)
  const count = mask.closed === false ? anchors.length - 1 : anchors.length
  if (count < 1) return mask
  const lerp = (a: { x: number; y: number }, b: { x: number; y: number }, t: number) => ({
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t
  })
  let best = { index: 0, t: 0.5, distance: Infinity }
  for (let index = 0; index < count; index += 1) {
    const a = anchors[index]!
    const b = anchors[(index + 1) % anchors.length]!
    for (let step = 1; step < 32; step += 1) {
      const t = step / 32
      const ab = lerp(a.anchor, a.outHandle, t),
        bc = lerp(a.outHandle, b.inHandle, t),
        cd = lerp(b.inHandle, b.anchor, t)
      const sample = lerp(lerp(ab, bc, t), lerp(bc, cd, t), t)
      const distance = Math.hypot(sample.x - point.x, sample.y - point.y)
      if (distance < best.distance) best = { index, t, distance }
    }
  }
  const index = best.index,
    nextIndex = (index + 1) % mask.points.length
  const a = mask.points[index]!,
    b = mask.points[nextIndex]!
  const ab = lerp(a, { x: a.x + a.outX, y: a.y + a.outY }, best.t)
  const bc = lerp({ x: a.x + a.outX, y: a.y + a.outY }, { x: b.x + b.inX, y: b.y + b.inY }, best.t)
  const cd = lerp({ x: b.x + b.inX, y: b.y + b.inY }, b, best.t)
  const left = lerp(ab, bc, best.t),
    right = lerp(bc, cd, best.t),
    mid = lerp(left, right, best.t)
  const points = mask.points.map((candidate, i) =>
    i === index
      ? { ...candidate, outX: ab.x - a.x, outY: ab.y - a.y }
      : i === nextIndex
        ? { ...candidate, inX: cd.x - b.x, inY: cd.y - b.y }
        : candidate
  )
  points.splice(index + 1, 0, {
    id,
    ...mid,
    inX: left.x - mid.x,
    inY: left.y - mid.y,
    outX: right.x - mid.x,
    outY: right.y - mid.y
  })
  return { ...mask, points }
}

export const MASK_EDGES = ['left', 'right', 'top', 'bottom'] as const
export type MaskEdge = (typeof MASK_EDGES)[number]

export const MASK_CORNERS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const
export type MaskCorner = (typeof MASK_CORNERS)[number]

/** Rotation handle stem above the top edge, in doc px (screen-constant length
 *  is the caller's business — divide by viewport scale before passing). */
export function maskHandlePoints(
  geometry: BoxMaskGeometry,
  rotationStemDocPx: number
): {
  corners: Record<MaskCorner, { x: number; y: number }>
  edges: Record<MaskEdge, { x: number; y: number }>
  rotation: { x: number; y: number }
} {
  const local: Record<MaskCorner | MaskEdge | 'rotation', { x: number; y: number }> = {
    'top-left': { x: -geometry.width / 2, y: -geometry.height / 2 },
    'top-right': { x: geometry.width / 2, y: -geometry.height / 2 },
    'bottom-left': { x: -geometry.width / 2, y: geometry.height / 2 },
    'bottom-right': { x: geometry.width / 2, y: geometry.height / 2 },
    left: { x: -geometry.width / 2, y: 0 },
    right: { x: geometry.width / 2, y: 0 },
    top: { x: 0, y: -geometry.height / 2 },
    bottom: { x: 0, y: geometry.height / 2 },
    rotation: { x: 0, y: -geometry.height / 2 - rotationStemDocPx }
  }
  const place = (key: MaskCorner | MaskEdge | 'rotation'): { x: number; y: number } => {
    const rotated = rotatePoint(local[key].x, local[key].y, geometry.rotationRad)
    return { x: geometry.cx + rotated.x, y: geometry.cy + rotated.y }
  }
  return {
    corners: {
      'top-left': place('top-left'),
      'top-right': place('top-right'),
      'bottom-left': place('bottom-left'),
      'bottom-right': place('bottom-right')
    },
    edges: {
      left: place('left'),
      right: place('right'),
      top: place('top'),
      bottom: place('bottom')
    },
    rotation: place('rotation')
  }
}

/** Point-in-shape test in doc px: inverse-rotate around the center, then the
 *  axis-aligned (rect) or normalized-radius (ellipse) test. */
export function pointInBoxMask(
  geometry: BoxMaskGeometry,
  ellipse: boolean,
  x: number,
  y: number
): boolean {
  const local = rotatePoint(x - geometry.cx, y - geometry.cy, -geometry.rotationRad)
  if (ellipse) {
    const nx = local.x / (geometry.width / 2)
    const ny = local.y / (geometry.height / 2)
    return nx * nx + ny * ny <= 1
  }
  return Math.abs(local.x) <= geometry.width / 2 && Math.abs(local.y) <= geometry.height / 2
}

/** Move: drag delta in doc px onto the gesture-start center (all mask kinds). */
export function movedMaskCenter(
  startMask: Mask,
  docDeltaX: number,
  docDeltaY: number,
  docWidth: number,
  docHeight: number
): { centerX: number; centerY: number } {
  return {
    centerX: clamp01((startMask.centerX ?? 0.5) + docDeltaX / docWidth),
    centerY: clamp01((startMask.centerY ?? 0.5) + docDeltaY / docHeight)
  }
}

const clampDimension = (value: number): number => Math.min(1, Math.max(MIN_MASK_DIMENSION, value))

/** Corner: proportional resize by the pointer's center-distance ratio. */
export function cornerResizedBox(
  startMask: BoxMask,
  center: { x: number; y: number },
  startPointer: { x: number; y: number },
  currentPointer: { x: number; y: number }
): { width: number; height: number } {
  const startDistance = Math.hypot(startPointer.x - center.x, startPointer.y - center.y)
  if (startDistance < 1e-6) return { width: startMask.width, height: startMask.height }
  const ratio = Math.hypot(currentPointer.x - center.x, currentPointer.y - center.y) / startDistance
  return {
    width: clampDimension(startMask.width * ratio),
    height: clampDimension(startMask.height * ratio)
  }
}

/** Edge: pointer delta projected onto the rotated axis; both sides grow around
 *  the fixed center (upstream's ×2 convention). */
export function edgeResizedBox(
  startMask: BoxMask,
  edge: MaskEdge,
  docDeltaX: number,
  docDeltaY: number,
  docWidth: number,
  docHeight: number
): { width: number } | { height: number } {
  const rotationRad = ((startMask.rotation ?? 0) * Math.PI) / 180
  const local = rotatePoint(docDeltaX, docDeltaY, -rotationRad)
  if (edge === 'left' || edge === 'right') {
    const sign = edge === 'right' ? 1 : -1
    return { width: clampDimension(startMask.width + (sign * local.x * 2) / docWidth) }
  }
  const sign = edge === 'bottom' ? 1 : -1
  return { height: clampDimension(startMask.height + (sign * local.y * 2) / docHeight) }
}

/** Rotation: the pointer's angle delta around the center, normalized 0..360. */
export function rotatedMask(
  startRotation: number,
  center: { x: number; y: number },
  startPointer: { x: number; y: number },
  currentPointer: { x: number; y: number }
): { rotation: number } {
  const startAngle = Math.atan2(startPointer.y - center.y, startPointer.x - center.x)
  const currentAngle = Math.atan2(currentPointer.y - center.y, currentPointer.x - center.x)
  const next = (startRotation + ((currentAngle - startAngle) * 180) / Math.PI) % 360
  return { rotation: next < 0 ? next + 360 : next }
}

/** SVG path (doc px) for a freeform mask's outline. */
export function freeformSvgPath(
  mask: Extract<Mask, { type: 'freeform' }>,
  docWidth: number,
  docHeight: number
): string {
  const anchors = freeformAnchors(mask, docWidth, docHeight)
  if (anchors.length === 0) return ''
  const parts = [`M ${anchors[0]!.anchor.x} ${anchors[0]!.anchor.y}`]
  for (let index = 1; index < anchors.length; index++) {
    const previous = anchors[index - 1]!
    const current = anchors[index]!
    parts.push(
      `C ${previous.outHandle.x} ${previous.outHandle.y} ${current.inHandle.x} ${current.inHandle.y} ${current.anchor.x} ${current.anchor.y}`
    )
  }
  if ((mask.closed ?? true) && anchors.length > 1) {
    const last = anchors[anchors.length - 1]!
    const first = anchors[0]!
    parts.push(
      `C ${last.outHandle.x} ${last.outHandle.y} ${first.inHandle.x} ${first.inHandle.y} ${first.anchor.x} ${first.anchor.y}`,
      'Z'
    )
  }
  return parts.join(' ')
}
