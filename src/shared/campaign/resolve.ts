/**
 * Pure layout resolver (spec §5): composition + time → resolved pixel layers.
 *
 * The single geometry authority. The WebGPU preview/export path, the PSD
 * writer and the After Effects builder all start from `resolveFrame` /
 * `resolveLayerBase` output — never from their own reading of the document.
 *
 * Geometry contract for a resolved layer:
 * - `anchor` is the output-pixel point where the layer pivot sits.
 * - `w`/`h` are the final box size (layout size × user scale × animated scale).
 *   `h` is null for text: its height comes from the single text-layout
 *   function in the renderer (measurement needs fonts). Use `layerRect`.
 * - Rotation (degrees, clockwise) is about the anchor/pivot.
 */
import type {
  AnimatedProperty,
  AnimationTrack,
  CampaignComposition,
  DustLayer,
  Easing,
  LayerPlacement,
  MediaRef,
  ShapeFill,
  TextStyle,
  VisualLayer
} from './composition'

export interface Region {
  x: number
  y: number
  w: number
  h: number
}

export interface ResolvedBase {
  id: string
  name: string
  role: VisualLayer['role']
  group: string | undefined
  /** Index in the document stack (bottom = 0). */
  z: number
  anchor: [number, number]
  pivot: [number, number]
  w: number
  h: number | null
  rotation: number
  opacity: number
  /** Total scale multiplier applied (user × animation) — for font sizes. */
  scale: number
}

export interface ResolvedMedia extends ResolvedBase {
  kind: 'image' | 'video'
  media: MediaRef
  fit: 'contain' | 'cover'
  focal: [number, number]
  /** Source-pixel crop rectangle shown inside the box. */
  crop: Region
  /** Video only: source time at this frame. */
  mediaTime: number | null
}

export interface ResolvedText extends ResolvedBase {
  kind: 'text'
  text: string
  style: TextStyle
  fontPx: number
  lineHeightPx: number
  trackingPx: number
  /** Box width = wrap width. */
  background: { color: string; paddingX: number; paddingY: number; radius: number } | null
  stroke: { color: string; widthPx: number } | null
  shadow: { color: string; opacity: number; angle: number; distancePx: number; sizePx: number } | null
}

/** Pixels text effects reach beyond the text box (texture/capture padding). */
export function textEffectPad(layer: Pick<ResolvedText, 'stroke' | 'shadow'>): number {
  const stroke = layer.stroke?.widthPx ?? 0
  const shadow = layer.shadow ? layer.shadow.distancePx + layer.shadow.sizePx * 1.5 : 0
  return Math.ceil(stroke + shadow)
}

export interface ResolvedShape extends ResolvedBase {
  kind: 'shape'
  shape: 'rect' | 'ellipse' | 'triangle'
  fill: ShapeFill
  stroke: string | null
  strokeWidthPx: number
  cornerRadiusPx: number
}

export interface DustNode {
  /** Top-left in box-local pixels. */
  x: number
  y: number
  color: string
}

export interface ResolvedDust extends ResolvedBase {
  kind: 'dust'
  /** Grid cell size. */
  nodePx: number
  /** Drawn square size (cell minus the guide's hairline gap). */
  nodeDrawPx: number
  nodes: DustNode[]
}

export type ResolvedLayer = ResolvedMedia | ResolvedText | ResolvedShape | ResolvedDust

export interface ResolvedFrame {
  width: number
  height: number
  time: number
  background: string
  safe: Region
  layers: ResolvedLayer[]
}

// ---------------------------------------------------------------------------
// Regions and units

export function safeRegion(doc: CampaignComposition): Region {
  const { width, height, safeArea } = doc.output
  const [top, right, bottom, left] = safeArea
  const x = width * left
  const y = height * top
  return { x, y, w: Math.max(1, width * (1 - left - right)), h: Math.max(1, height * (1 - top - bottom)) }
}

function frameRegion(doc: CampaignComposition): Region {
  return { x: 0, y: 0, w: doc.output.width, h: doc.output.height }
}

/** Layout unit u: short side of the region the layer is relative to. */
export function layoutUnit(region: Region): number {
  return Math.min(region.w, region.h)
}

function regionFor(doc: CampaignComposition, placement: LayerPlacement): Region {
  return placement.relativeTo === 'frame' ? frameRegion(doc) : safeRegion(doc)
}

// ---------------------------------------------------------------------------
// Easing / keyframes

/** Cubic-bezier control points; AE adapter maps these to temporal ease. */
export const EASING_BEZIER: Record<Exclude<Easing, 'spring'>, [number, number, number, number]> = {
  linear: [0, 0, 1, 1],
  easeIn: [0.42, 0, 1, 1],
  easeOut: [0, 0, 0.58, 1],
  easeInOut: [0.42, 0, 0.58, 1],
  power2Out: [0.25, 0.46, 0.45, 0.94],
  power3Out: [0.215, 0.61, 0.355, 1],
  power4Out: [0.165, 0.84, 0.44, 1],
  expoOut: [0.19, 1, 0.22, 1],
  power2In: [0.55, 0.085, 0.68, 0.53],
  power3In: [0.55, 0.055, 0.675, 0.19],
  expoIn: [0.95, 0.05, 0.795, 0.035],
  sineInOut: [0.445, 0.05, 0.55, 0.95],
  power2InOut: [0.455, 0.03, 0.515, 0.955]
}

/** Easings AE can express natively as two temporal-ease keys; others are baked. */
export const AE_NATIVE_EASINGS: ReadonlySet<Easing> = new Set(['linear', 'easeIn', 'easeOut', 'easeInOut'])

/**
 * Closed-form damped spring (HyperFrames `springEase`), normalized to the
 * segment: a pure function of progress, so it is seek-safe and deterministic.
 * dampingFraction 0.85 ≈ the iOS register (~1% overshoot, felt not seen).
 */
export function springProgress(u: number, dampingFraction = 0.85, cycles = 1.6): number {
  const w = 2 * Math.PI * cycles
  const z = dampingFraction
  const pos = (t: number): number => {
    if (z < 1) {
      const wd = w * Math.sqrt(1 - z * z)
      return 1 - Math.exp(-z * w * t) * (Math.cos(wd * t) + ((z * w) / wd) * Math.sin(wd * t))
    }
    return 1 - Math.exp(-w * t) * (1 + w * t)
  }
  const end = pos(1)
  return pos(u) + u * (1 - end)
}

function bezierAt(p1: number, p2: number, s: number): number {
  const inv = 1 - s
  return 3 * inv * inv * s * p1 + 3 * inv * s * s * p2 + s * s * s
}

export function ease(easing: Easing, u: number): number {
  const x = Math.min(1, Math.max(0, u))
  if (easing === 'linear') return x
  if (easing === 'spring') return springProgress(x)
  const [x1, y1, x2, y2] = EASING_BEZIER[easing]
  // Solve bezierX(s) = x by bisection (monotonic for these curves).
  let lo = 0
  let hi = 1
  let s = x
  for (let i = 0; i < 40; i++) {
    s = (lo + hi) / 2
    const bx = bezierAt(x1, x2, s)
    if (Math.abs(bx - x) < 1e-7) break
    if (bx < x) lo = s
    else hi = s
  }
  return bezierAt(y1, y2, s)
}

export const NEUTRAL: Record<AnimatedProperty, number> = {
  dx: 0,
  dy: 0,
  scale: 1,
  rotation: 0,
  opacity: 1
}

export function evaluateTrack(track: AnimationTrack, t: number): number {
  const keys = [...track.keys].sort((a, b) => a.t - b.t)
  const first = keys[0]!
  if (t <= first.t) return first.value
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i]!
    const b = keys[i + 1]!
    if (t < b.t) {
      const span = b.t - a.t
      const u = span <= 0 ? 1 : (t - a.t) / span
      return a.value + (b.value - a.value) * ease(a.easing, u)
    }
  }
  return keys[keys.length - 1]!.value
}

export function animatedValues(
  layer: VisualLayer,
  t: number
): Record<AnimatedProperty, number> {
  const out = { ...NEUTRAL }
  for (const track of layer.tracks) out[track.property] = evaluateTrack(track, t)
  return out
}

// ---------------------------------------------------------------------------
// Visibility

export function isVisibleAt(doc: CampaignComposition, layer: VisualLayer, t: number): boolean {
  if (!layer.visible) return false
  if (doc.output.kind === 'static' || !layer.timing) return true
  return t >= layer.timing.start && t < layer.timing.end
}

// ---------------------------------------------------------------------------
// Per-layer resolution

interface BaseGeometry {
  anchor: [number, number]
  pivot: [number, number]
  w: number
  h: number | null
  u: number
}

function intrinsicAspect(layer: VisualLayer): number | null {
  if (layer.kind === 'image' || layer.kind === 'video') return layer.media.width / layer.media.height
  if (layer.kind === 'shape' && layer.shape !== 'rect') return 1
  return null
}

function baseGeometry(doc: CampaignComposition, layer: VisualLayer): BaseGeometry {
  const p = layer.placement
  const region = regionFor(doc, p)
  const u = layoutUnit(region)
  const anchor: [number, number] = [
    region.x + p.anchor[0] * region.w + p.offset[0] * u,
    region.y + p.anchor[1] * region.h + p.offset[1] * u
  ]
  const basisW = p.size.basis === 'u' ? u : p.size.basis === 'region' ? region.w : doc.output.width
  const basisH = p.size.basis === 'u' ? u : p.size.basis === 'region' ? region.h : doc.output.height
  const w = p.size.w * basisW
  let h: number | null = p.size.h !== undefined ? p.size.h * basisH : null
  if (h === null && layer.kind !== 'text') {
    const aspect = intrinsicAspect(layer)
    h = aspect ? w / aspect : w
  }
  return { anchor, pivot: [p.pivot[0], p.pivot[1]], w, h, u }
}

function coverCrop(
  media: MediaRef,
  boxW: number,
  boxH: number,
  fit: 'contain' | 'cover',
  focal: [number, number]
): Region {
  if (fit === 'contain') return { x: 0, y: 0, w: media.width, h: media.height }
  const boxAspect = boxW / boxH
  const srcAspect = media.width / media.height
  let w = media.width
  let h = media.height
  if (srcAspect > boxAspect) w = h * boxAspect
  else h = w / boxAspect
  const x = Math.min(media.width - w, Math.max(0, focal[0] * media.width - w / 2))
  const y = Math.min(media.height - h, Math.max(0, focal[1] * media.height - h / 2))
  return { x, y, w, h }
}

/** Contain-fit media inside its box: shrink the drawn box, keep the anchor. */
function containBox(media: MediaRef, w: number, h: number): [number, number] {
  const srcAspect = media.width / media.height
  return srcAspect > w / h ? [w, w / srcAspect] : [h * srcAspect, h]
}

/**
 * Resolve one layer at time t, or at its static base when `animate` is false
 * (the base is what PSD uses and what AE keyframes are offsets from).
 */
export function resolveLayer(
  doc: CampaignComposition,
  layer: VisualLayer,
  z: number,
  t: number,
  animate = true
): ResolvedLayer {
  const g = baseGeometry(doc, layer)
  const anim = animate ? animatedValues(layer, t) : NEUTRAL
  const scale = layer.transform.scale * anim.scale
  const anchor: [number, number] = [
    g.anchor[0] + anim.dx * doc.output.width,
    g.anchor[1] + anim.dy * doc.output.height
  ]
  let w = g.w * scale
  let h = g.h === null ? null : g.h * scale
  const base = {
    id: layer.id,
    name: layer.name,
    role: layer.role,
    group: layer.group,
    z,
    anchor,
    pivot: g.pivot,
    rotation: layer.transform.rotation + anim.rotation,
    opacity: Math.min(1, Math.max(0, layer.transform.opacity * anim.opacity)),
    scale
  }
  switch (layer.kind) {
    case 'image':
    case 'video': {
      if (layer.fit === 'contain' && h !== null) [w, h] = containBox(layer.media, w, h)
      const boxH = h ?? w
      const mediaTime =
        layer.kind === 'video'
          ? Math.min(
              layer.mediaDuration,
              Math.max(0, layer.mediaIn + (t - (layer.timing?.start ?? 0)))
            )
          : null
      return {
        ...base,
        w,
        h: boxH,
        kind: layer.kind,
        media: layer.media,
        fit: layer.fit,
        focal: [layer.focal[0], layer.focal[1]],
        crop: coverCrop(layer.media, w, boxH, layer.fit, [layer.focal[0], layer.focal[1]]),
        mediaTime
      }
    }
    case 'text': {
      const fontPx = layer.style.fontSize * g.u * scale
      const bg = layer.style.background
      return {
        ...base,
        w,
        h,
        kind: 'text',
        text: layer.style.uppercase ? layer.text.toUpperCase() : layer.text,
        style: layer.style,
        fontPx,
        lineHeightPx: fontPx * layer.style.lineHeight,
        trackingPx: (layer.style.tracking / 1000) * fontPx,
        background: bg
          ? {
              color: bg.color,
              paddingX: bg.paddingX * g.u * scale,
              paddingY: bg.paddingY * g.u * scale,
              radius: bg.radius * g.u * scale
            }
          : null,
        stroke: layer.style.stroke ? { color: layer.style.stroke.color, widthPx: layer.style.stroke.width * g.u * scale } : null,
        shadow: layer.style.shadow
          ? {
              color: layer.style.shadow.color,
              opacity: layer.style.shadow.opacity,
              angle: layer.style.shadow.angle,
              distancePx: layer.style.shadow.distance * g.u * scale,
              sizePx: layer.style.shadow.size * g.u * scale
            }
          : null
      }
    }
    case 'shape':
      return {
        ...base,
        w,
        h: h ?? w,
        kind: 'shape',
        shape: layer.shape,
        fill: layer.fill,
        stroke: layer.stroke,
        strokeWidthPx: layer.strokeWidth * g.u * scale,
        cornerRadiusPx: layer.cornerRadius * g.u * scale
      }
    case 'dust': {
      const boxH = h ?? w
      const nodePx = Math.max(1, layer.nodeSize * g.u * scale)
      return {
        ...base,
        w,
        h: boxH,
        kind: 'dust',
        nodePx,
        nodeDrawPx: Math.max(1, nodePx * 0.84),
        nodes: dustNodes(layer, w, boxH, nodePx)
      }
    }
  }
}

export function resolveFrame(doc: CampaignComposition, t: number): ResolvedFrame {
  const time = doc.output.kind === 'static' ? 0 : Math.min(Math.max(0, t), doc.output.duration)
  const layers: ResolvedLayer[] = []
  doc.layers.forEach((layer, z) => {
    if (isVisibleAt(doc, layer, time)) layers.push(resolveLayer(doc, layer, z, time))
  })
  const caption = resolveCaption(doc, time)
  if (caption) layers.push(caption)
  return {
    width: doc.output.width,
    height: doc.output.height,
    time,
    background: doc.background,
    safe: safeRegion(doc),
    layers
  }
}

/** Static base of every layer (no animation, all layers regardless of timing). */
export function resolveLayerBase(doc: CampaignComposition): ResolvedLayer[] {
  return doc.layers.filter((l) => l.visible).map((layer, z) => resolveLayer(doc, layer, z, 0, false))
}

export function resolveCaption(doc: CampaignComposition, t: number): ResolvedText | null {
  const captions = doc.captions
  if (!captions || !captions.burnIn || doc.output.kind !== 'video') return null
  // The montage end card occupies the caption band. Keep cue data for SRT/AE,
  // but omit the burned-in pill while its headline is on screen.
  const outro = doc.layers.find((layer) => layer.id === 'headline-outro')
  if (outro?.timing && t >= outro.timing.start && t < outro.timing.end) return null
  const segment = captions.segments.find((s) => t >= s.start && t < s.end)
  if (!segment) return null
  const synthetic: VisualLayer = {
    id: 'caption',
    name: 'Caption',
    role: 'caption',
    kind: 'text',
    visible: true,
    locked: false,
    pinned: false,
    placement: captions.placement,
    transform: { scale: 1, rotation: 0, opacity: 1 },
    tracks: [],
    text: segment.text,
    style: captions.style
  }
  return resolveLayer(doc, synthetic, doc.layers.length, t) as ResolvedText
}

// ---------------------------------------------------------------------------
// Geometry helpers shared by renderer and adapters

/** Unrotated top-left rectangle, given the text's measured height if needed. */
export function layerRect(layer: ResolvedLayer, measuredH?: number): Region {
  const h = layer.h ?? measuredH ?? 0
  return {
    x: layer.anchor[0] - layer.pivot[0] * layer.w,
    y: layer.anchor[1] - layer.pivot[1] * h,
    w: layer.w,
    h
  }
}

/** Quad center after rotating the box about its pivot (compositor wants center). */
export function rotatedCenter(layer: ResolvedLayer, measuredH?: number): [number, number] {
  const h = layer.h ?? measuredH ?? 0
  const ox = (0.5 - layer.pivot[0]) * layer.w
  const oy = (0.5 - layer.pivot[1]) * h
  const r = (layer.rotation * Math.PI) / 180
  return [
    layer.anchor[0] + ox * Math.cos(r) - oy * Math.sin(r),
    layer.anchor[1] + ox * Math.sin(r) + oy * Math.cos(r)
  ]
}

/** Keyframe times of a layer (all tracks) — AE export samples the base at these. */
export function keyTimes(layer: VisualLayer): number[] {
  const times = new Set<number>()
  for (const track of layer.tracks) for (const key of track.keys) times.add(key.t)
  return [...times].sort((a, b) => a - b)
}

// ---------------------------------------------------------------------------
// Deterministic glitch dust

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Brand-guide glitch dust (p.30): square nodes on a grid with a hairline gap,
 * one main blocky cluster at the `hug` edge, then progressively smaller
 * clusters and single stragglers spreading into open space. Mostly one color,
 * a few secondary nodes. Fully determined by the seed and box — never time.
 */
export function dustNodes(layer: DustLayer, w: number, h: number, nodePx: number): DustNode[] {
  const rand = mulberry32(layer.seed)
  const cols = Math.max(1, Math.floor(w / nodePx))
  const rows = Math.max(1, Math.floor(h / nodePx))
  const taken = new Set<number>()
  const nodes: DustNode[] = []
  const add = (col: number, row: number): boolean => {
    if (col < 0 || row < 0 || col >= cols || row >= rows) return false
    const key = row * cols + col
    if (taken.has(key)) return false
    taken.add(key)
    const secondary = layer.secondaryColor !== null && rand() < layer.secondaryRatio
    nodes.push({ x: col * nodePx, y: row * nodePx, color: secondary ? layer.secondaryColor! : layer.color })
    return true
  }
  // Blocky clump: a random walk that prefers horizontal/vertical runs.
  const clump = (cx: number, cy: number, size: number): void => {
    let col = Math.round(cx * (cols - 1))
    let row = Math.round(cy * (rows - 1))
    let placed = 0
    for (let step = 0; step < size * 6 && placed < size; step++) {
      if (add(col, row)) placed++
      const r = rand()
      if (r < 0.34) col += rand() < 0.5 ? 1 : -1
      else if (r < 0.62) row += rand() < 0.5 ? 1 : -1
      else if (r < 0.7) {
        col += Math.round((rand() - 0.5) * 4)
        row += Math.round((rand() - 0.5) * 3)
      }
      col = Math.max(0, Math.min(cols - 1, col))
      row = Math.max(0, Math.min(rows - 1, row))
    }
  }
  const budget = layer.count
  const main = Math.max(4, Math.round(budget * 0.34))
  // Main cluster near the hug edge, then smaller clusters farther away.
  const [mx, my] = hugPoint(layer.hug, 0.08 + rand() * 0.1, 0.2 + rand() * 0.6)
  clump(mx, my, main)
  let remaining = budget - nodes.length
  let k = 1
  while (remaining > 0 && k < 40) {
    const reach = Math.min(1, 0.12 + k * (0.1 + (1 - layer.taper) * 0.08))
    const [x, y] = hugPoint(layer.hug, Math.min(0.97, reach * (0.7 + rand() * 0.3)), rand())
    const size = rand() < 0.3 ? 1 : Math.max(1, Math.round(main * Math.pow(0.55, k) * (0.6 + rand())))
    clump(x, y, Math.min(size, remaining))
    remaining = budget - nodes.length
    k++
  }
  return nodes
}

function hugPoint(hug: DustLayer['hug'], a: number, b: number): [number, number] {
  switch (hug) {
    case 'left':
      return [a, b]
    case 'right':
      return [1 - a, b]
    case 'top':
      return [b, a]
    case 'bottom':
      return [b, 1 - a]
    case 'center':
      return [0.5 + (b - 0.5) * a, 0.5 + (rand2(a, b) - 0.5) * a]
  }
}

function rand2(a: number, b: number): number {
  const x = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453
  return x - Math.floor(x)
}

// ---------------------------------------------------------------------------
// Fills

/** Parse '#rgb' / '#rrggbb' / '#rrggbbaa' → [r, g, b, a] (0..255, a 0..1). */
export function parseHexColor(color: string): [number, number, number, number] | null {
  const m = /^#([\da-f]{3}|[\da-f]{6}|[\da-f]{8})$/i.exec(color.trim())
  if (!m) return null
  let h = m[1]!
  if (h.length === 3) h = h.split('').map((c) => c + c).join('')
  const n = (i: number) => parseInt(h.slice(i, i + 2), 16)
  return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1]
}

const hex2 = (n: number) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, '0')

/**
 * A single solid colour standing in for a fill where the target can't draw a
 * gradient (After Effects shape fills): the stop-weighted average colour with
 * its average alpha, as '#rrggbbaa'. `gradient` says a substitution happened.
 */
export function flattenFill(fill: ShapeFill): { color: string | null; gradient: boolean } {
  if (fill === null || typeof fill === 'string') return { color: fill, gradient: false }
  const stops = [...fill.stops].sort((a, b) => a.at - b.at)
  let r = 0
  let g = 0
  let b = 0
  let a = 0
  let total = 0
  // Each stop owns half of the span to its neighbours (ends extend to 0 / 1).
  stops.forEach((stop, i) => {
    const prev = i === 0 ? 0 : (stop.at + stops[i - 1]!.at) / 2
    const next = i === stops.length - 1 ? 1 : (stop.at + stops[i + 1]!.at) / 2
    const w = Math.max(0, next - prev)
    const c = parseHexColor(stop.color) ?? [0, 0, 0, 1]
    // Alpha-weighted colour so a transparent stop doesn't drag the hue to black.
    r += c[0] * c[3] * w
    g += c[1] * c[3] * w
    b += c[2] * c[3] * w
    a += c[3] * w
    total += w
  })
  if (total <= 0 || a <= 0) return { color: '#00000000', gradient: true }
  return { color: `#${hex2(r / a)}${hex2(g / a)}${hex2(b / a)}${hex2((a / total) * 255)}`, gradient: true }
}
