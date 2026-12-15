/**
 * Pure geometry / timing / op-building for the WYSIWYG design editor.
 *
 * Coordinates: design boxes are percent of the frame (x/w of width, y/h of
 * height). The overlay works in screen px over a frame scaled by `scale`
 * (screen px = frame px × scale), so a screen delta d is d / scale frame px
 * and d / scale / frameWidth × 100 percent.
 */
import type { CampaignDesign, DesignBox, DesignLayer, DesignLayerRole } from '@shared/campaign/design'
import type { DesignOpInput } from '@shared/campaign/design-ops'

export interface Frame {
  width: number
  height: number
}

export type Handle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
export const HANDLES: readonly Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

const r2 = (n: number): number => Math.round(n * 100) / 100
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n))

/** Screen px delta → percent of frame. */
export function screenToPct(dx: number, dy: number, frame: Frame, scale: number): { dx: number; dy: number } {
  const s = scale > 0 ? scale : 1
  return { dx: (dx / s / frame.width) * 100, dy: (dy / s / frame.height) * 100 }
}

/** Percent box → screen px rect (relative to the stage's top-left). */
export function boxToScreen(box: DesignBox, frame: Frame, scale: number): { left: number; top: number; width: number; height: number } {
  return {
    left: (box.x / 100) * frame.width * scale,
    top: (box.y / 100) * frame.height * scale,
    width: (box.w / 100) * frame.width * scale,
    height: (box.h / 100) * frame.height * scale
  }
}

/** Keep a box inside the schema's limits (x/y −50…150, w/h ≤ 200, a minimum size), rounded to 0.01 %. */
export function clampBox(box: DesignBox, minPct = 1): DesignBox {
  const w = clamp(box.w, minPct, 200)
  const h = clamp(box.h, minPct, 200)
  return { x: r2(clamp(box.x, -50, 150)), y: r2(clamp(box.y, -50, 150)), w: r2(w), h: r2(h) }
}

export function moveBox(box: DesignBox, dx: number, dy: number): DesignBox {
  return { ...box, x: box.x + dx, y: box.y + dy }
}

/**
 * Resize from a handle by a percent delta. `keepAspect` (Shift, or corner
 * drags of images) keeps the box's PIXEL aspect: in percent space that is
 * w·W / (h·H). Edges opposite the handle stay put.
 */
export function resizeBox(
  box: DesignBox,
  handle: Handle,
  dx: number,
  dy: number,
  opts: { keepAspect?: boolean; frame: Frame; minPct?: number }
): DesignBox {
  const min = opts.minPct ?? 1
  let { x, y, w, h } = box
  const right = x + w
  const bottom = y + h
  if (handle.includes('e')) w = Math.max(min, w + dx)
  if (handle.includes('w')) w = Math.max(min, w - dx)
  if (handle.includes('s')) h = Math.max(min, h + dy)
  if (handle.includes('n')) h = Math.max(min, h - dy)
  if (opts.keepAspect && box.w > 0 && box.h > 0) {
    // ratio of percent units: h% = w% · (box.h / box.w)
    const ratio = box.h / box.w
    const horizontal = handle.includes('e') || handle.includes('w')
    const vertical = handle.includes('n') || handle.includes('s')
    if (horizontal && vertical) {
      // Corner: follow whichever axis moved further (in pixels).
      const wPx = (w - box.w) * opts.frame.width
      const hPx = (h - box.h) * opts.frame.height
      if (Math.abs(wPx) >= Math.abs(hPx)) h = Math.max(min, w * ratio)
      else w = Math.max(min, h / ratio)
    } else if (horizontal) {
      h = Math.max(min, w * ratio)
    } else {
      w = Math.max(min, h / ratio)
    }
    // Edge handles grow symmetrically on the other axis.
    if (!vertical) y = box.y + (box.h - h) / 2
    if (!horizontal) x = box.x + (box.w - w) / 2
  }
  if (handle.includes('w')) x = right - w
  if (handle.includes('n')) y = bottom - h
  return { x, y, w, h }
}

// ---------------------------------------------------------------------------
// Snapping

export interface Guide {
  axis: 'x' | 'y'
  /** Percent along that axis. */
  at: number
}

export interface SnapResult {
  box: DesignBox
  guides: Guide[]
}

/** Snap candidates: frame edges + center and every other layer's edges + center. */
export function snapTargets(others: readonly DesignBox[]): { x: number[]; y: number[] } {
  const x = [0, 50, 100]
  const y = [0, 50, 100]
  for (const b of others) {
    x.push(b.x, b.x + b.w / 2, b.x + b.w)
    y.push(b.y, b.y + b.h / 2, b.y + b.h)
  }
  return { x, y }
}

function nearest(values: number[], targets: number[], threshold: number): { delta: number; at: number } | null {
  let best: { delta: number; at: number } | null = null
  for (const v of values) {
    for (const t of targets) {
      const d = t - v
      if (Math.abs(d) <= threshold && (!best || Math.abs(d) < Math.abs(best.delta))) best = { delta: d, at: t }
    }
  }
  return best
}

/**
 * Snap a moved / resized box. Move: left / center / right (top / middle /
 * bottom) may snap. Resize: only the edges the handle drags. `threshold` is
 * percent per axis (callers pass ~6 screen px converted).
 */
export function snapBox(
  box: DesignBox,
  targets: { x: number[]; y: number[] },
  threshold: { x: number; y: number },
  handle: Handle | null
): SnapResult {
  const guides: Guide[] = []
  let { x, y, w, h } = box
  if (handle === null) {
    const sx = nearest([x, x + w / 2, x + w], targets.x, threshold.x)
    if (sx) {
      x += sx.delta
      guides.push({ axis: 'x', at: sx.at })
    }
    const sy = nearest([y, y + h / 2, y + h], targets.y, threshold.y)
    if (sy) {
      y += sy.delta
      guides.push({ axis: 'y', at: sy.at })
    }
    return { box: { x, y, w, h }, guides }
  }
  if (handle.includes('e')) {
    const s = nearest([x + w], targets.x, threshold.x)
    if (s) {
      w += s.delta
      guides.push({ axis: 'x', at: s.at })
    }
  } else if (handle.includes('w')) {
    const s = nearest([x], targets.x, threshold.x)
    if (s) {
      x += s.delta
      w -= s.delta
      guides.push({ axis: 'x', at: s.at })
    }
  }
  if (handle.includes('s')) {
    const s = nearest([y + h], targets.y, threshold.y)
    if (s) {
      h += s.delta
      guides.push({ axis: 'y', at: s.at })
    }
  } else if (handle.includes('n')) {
    const s = nearest([y], targets.y, threshold.y)
    if (s) {
      y += s.delta
      h -= s.delta
      guides.push({ axis: 'y', at: s.at })
    }
  }
  return { box: { x, y, w, h }, guides }
}

/** Arrow-key nudge: 1 frame px, 10 with Shift. */
export function nudgeBox(box: DesignBox, key: string, shift: boolean, frame: Frame): DesignBox | null {
  const step = shift ? 10 : 1
  const dx = (step / frame.width) * 100
  const dy = (step / frame.height) * 100
  switch (key) {
    case 'ArrowLeft':
      return { ...box, x: box.x - dx }
    case 'ArrowRight':
      return { ...box, x: box.x + dx }
    case 'ArrowUp':
      return { ...box, y: box.y - dy }
    case 'ArrowDown':
      return { ...box, y: box.y + dy }
    default:
      return null
  }
}

export function sameBox(a: DesignBox, b: DesignBox): boolean {
  return r2(a.x) === r2(b.x) && r2(a.y) === r2(b.y) && r2(a.w) === r2(b.w) && r2(a.h) === r2(b.h)
}

// ---------------------------------------------------------------------------
// Type size: design fontSize is % of the frame's min side (cqmin)

export function fontSizeToPx(fontSize: number, frame: Frame): number {
  return Math.round((fontSize / 100) * Math.min(frame.width, frame.height))
}

export function pxToFontSize(px: number, frame: Frame): number {
  return clamp(Math.round((px / Math.min(frame.width, frame.height)) * 100 * 100) / 100, 0.1, 60)
}

// ---------------------------------------------------------------------------
// Layers: order, names, hit-testing

/** Render order, bottom → top (the compiler's sort: z, then array order). */
export function renderOrder(layers: readonly DesignLayer[]): DesignLayer[] {
  return layers
    .map((layer, order) => ({ layer, order }))
    .sort((a, b) => a.layer.z - b.layer.z || a.order - b.order)
    .map(({ layer }) => layer)
}

const ROLE_LABEL: Record<DesignLayerRole, string> = {
  headline: 'Headline',
  subhead: 'Subhead',
  cta: 'Button',
  logo: 'Logo',
  character: 'Character',
  plate: 'Background',
  footage: 'Video',
  shape: 'Shape',
  image: 'Image',
  caption: 'Caption',
  badge: 'Badge',
  other: 'Layer'
}

/** Friendly names by role ("Image 2" when a role repeats). */
export function layerNames(layers: readonly DesignLayer[]): Record<string, string> {
  const counts = new Map<string, number>()
  for (const l of layers) counts.set(l.role, (counts.get(l.role) ?? 0) + 1)
  const seen = new Map<string, number>()
  const out: Record<string, string> = {}
  for (const l of layers) {
    const base =
      l.role === 'shape' && l.box.w >= 99 && l.box.h >= 30
        ? 'Shade'
        : l.role === 'other'
          ? { text: 'Text', image: 'Image', video: 'Video', shape: 'Shape' }[l.kind]
          : ROLE_LABEL[l.role]
    const n = (seen.get(l.role) ?? 0) + 1
    seen.set(l.role, n)
    out[l.id] = (counts.get(l.role) ?? 0) > 1 ? `${base} ${n}` : base
  }
  return out
}

/**
 * Topmost visible layer under a frame-percent point. `hidden` lists layers
 * not on screen at the current time (bridge report) — they never catch clicks.
 */
export function hitTest(
  layers: readonly DesignLayer[],
  point: { x: number; y: number },
  hidden: ReadonlySet<string> = new Set()
): string | null {
  const order = renderOrder(layers).reverse()
  for (const l of order) {
    if (!l.visible || hidden.has(l.id)) continue
    const b = l.box
    if (point.x >= b.x && point.x <= b.x + b.w && point.y >= b.y && point.y <= b.y + b.h) return l.id
  }
  return null
}

/** Ops that move a layer one step up / down the stack (renumbers z when needed). */
export function reorderOps(layers: readonly DesignLayer[], layerId: string, direction: 'forward' | 'backward'): DesignOpInput[] {
  const order = renderOrder(layers)
  const i = order.findIndex((l) => l.id === layerId)
  const j = direction === 'forward' ? i + 1 : i - 1
  if (i < 0 || j < 0 || j >= order.length) return []
  const next = [...order]
  ;[next[i], next[j]] = [next[j]!, next[i]!]
  // Strictly increasing z in the new order, keeping existing values where possible.
  const ops: DesignOpInput[] = []
  let prev = -Infinity
  next.forEach((l) => {
    const z = l.z > prev ? l.z : prev + 1
    if (z !== l.z) ops.push({ op: 'setZ', layerId: l.id, z: Math.min(1000, z) })
    prev = z
  })
  // The swapped pair must actually change order even when their z was equal.
  if (ops.length === 0) {
    const a = next[i]!
    const b = next[j]!
    ops.push({ op: 'setZ', layerId: a.id, z: b.z }, { op: 'setZ', layerId: b.id, z: a.z })
  }
  return ops
}

export function uniqueLayerId(base: string, design: CampaignDesign): string {
  const taken = new Set([...design.layers.map((l) => l.id), ...design.audio.map((a) => a.id)])
  const slug = base.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^[^a-z]+/, '').slice(0, 40) || 'layer'
  if (!taken.has(slug)) return slug
  for (let n = 2; n < 1000; n += 1) {
    const id = `${slug}-${n}`
    if (!taken.has(id)) return id
  }
  return `${slug}-${Date.now().toString(36)}`.slice(0, 48)
}

/** A new image layer centred on the frame, sized to the asset's aspect, on top. */
export function newImageLayer(
  design: CampaignDesign,
  asset: { revisionId: string; name: string; width: number | null; height: number | null },
  role: DesignLayerRole = 'image'
): DesignLayer {
  const frame = design.base
  const aspect = asset.width && asset.height ? asset.width / asset.height : 1
  // ~40 % of the frame's shorter side, in pixels.
  const side = Math.min(frame.width, frame.height) * 0.4
  const wPx = aspect >= 1 ? side : side * aspect
  const hPx = aspect >= 1 ? side / aspect : side
  const w = (wPx / frame.width) * 100
  const h = (hPx / frame.height) * 100
  const top = Math.max(0, ...design.layers.map((l) => l.z))
  return {
    id: uniqueLayerId(role === 'logo' ? 'logo' : 'image', design),
    role,
    kind: 'image',
    z: Math.min(1000, top + 1),
    box: clampBox({ x: 50 - w / 2, y: 50 - h / 2, w, h }),
    rotation: 0,
    opacity: 1,
    visible: true,
    src: { revisionId: asset.revisionId },
    fit: 'contain',
    style: {},
    motion: { start: 0, end: design.duration, enter: { preset: 'fade', at: 0, dur: 0.5, ease: 'out' } }
  }
}

// ---------------------------------------------------------------------------
// Timing (motion masters)

export const MIN_CLIP = 0.2

export function layerWindow(layer: DesignLayer, duration: number): { start: number; end: number } {
  const start = clamp(layer.motion?.start ?? 0, 0, duration)
  const end = clamp(layer.motion?.end ?? duration, 0, duration)
  return { start, end: Math.max(end, start) }
}

/** When the layer has finished entering (its settled look). */
export function settledAt(layer: DesignLayer, duration: number): number {
  const w = layerWindow(layer, duration)
  const e = layer.motion?.enter
  const t = e && e.preset !== 'none' ? Math.max(w.start, e.at) + e.dur : w.start
  return clamp(t, w.start, w.end)
}

/** Settled (entered, not yet exiting) at time t. */
export function settledVisible(layer: DesignLayer, t: number, duration: number): boolean {
  if (!layer.visible) return false
  const w = layerWindow(layer, duration)
  const x = layer.motion?.exit
  const exitAt = x && x.preset !== 'none' ? Math.min(w.end, x.at) : w.end
  return t >= settledAt(layer, duration) - 1e-6 && t < exitAt
}

/**
 * The best moment to edit a motion master: the time where the most layers
 * are settled on screen (earliest such, at 0.1 s resolution).
 */
export function bestEditTime(design: CampaignDesign): number {
  const d = design.duration
  let best = 0
  let bestCount = -1
  for (let t = 0; t < d; t += 0.1) {
    const at = Math.round(t * 10) / 10
    const n = design.layers.filter((l) => settledVisible(l, at, d)).length
    if (n > bestCount) {
      bestCount = n
      best = at
    }
  }
  return best
}

export type TimingDrag = 'move' | 'start' | 'end'

/** Drag a layer's on-screen window by dt seconds. */
export function dragWindow(
  win: { start: number; end: number },
  mode: TimingDrag,
  dt: number,
  duration: number,
  snap: (t: number) => number = (t) => t
): { start: number; end: number } {
  if (mode === 'move') {
    const len = win.end - win.start
    const start = clamp(snap(win.start + dt), 0, Math.max(0, duration - len))
    return { start: r2(start), end: r2(start + len) }
  }
  if (mode === 'start') {
    return { start: r2(clamp(snap(win.start + dt), 0, win.end - MIN_CLIP)), end: win.end }
  }
  return { start: win.start, end: r2(clamp(snap(win.end + dt), win.start + MIN_CLIP, duration)) }
}

/**
 * Ops for a new window: setTiming, plus setEnterExit so the entrance keeps its
 * offset from the start and the exit its offset from the end (otherwise an
 * earlier start would leave the entrance at its old time).
 */
export function timingOps(layer: DesignLayer, next: { start: number; end: number }, duration: number): DesignOpInput[] {
  const prev = layerWindow(layer, duration)
  const ops: DesignOpInput[] = [{ op: 'setTiming', layerId: layer.id, start: next.start, end: next.end }]
  const enter = layer.motion?.enter
  const exit = layer.motion?.exit
  const patch: { enter?: NonNullable<DesignLayer['motion']>['enter']; exit?: NonNullable<DesignLayer['motion']>['exit'] } = {}
  if (enter) {
    const at = r2(clamp(enter.at + (next.start - prev.start), next.start, next.end))
    if (at !== enter.at) patch.enter = { ...enter, at, dur: Math.min(enter.dur, Math.max(0.05, next.end - at)) }
  }
  if (exit) {
    const at = r2(clamp(exit.at + (next.end - prev.end), next.start, next.end))
    if (at !== exit.at) patch.exit = { ...exit, at, dur: Math.min(exit.dur, Math.max(0.05, next.end - at)) }
  }
  if (patch.enter || patch.exit) ops.push({ op: 'setEnterExit', layerId: layer.id, ...patch })
  return ops
}

/** Snap a time to other edges within `threshold` seconds, else to 0.1 s. */
export function timeSnapper(edges: readonly number[], threshold: number): (t: number) => number {
  return (t) => {
    // Another edge within reach wins; otherwise round to a tenth.
    let best: number | null = null
    for (const e of edges) {
      const d = Math.abs(e - t)
      if (d <= threshold && (best === null || d < Math.abs(best - t))) best = e
    }
    return best ?? Math.round(t * 10) / 10
  }
}
