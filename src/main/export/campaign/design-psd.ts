/**
 * PSD mapping for HyperFrames design statics (plan 2026-10-01 §8). Pure (no
 * Electron): the capture window supplies decoded RGBA frames and live text
 * metrics; this turns them into the existing `PsdDocument` contract for
 * `writeCampaignPsd`.
 *
 * Layer structure (bottom → top, exact DOM/z order):
 *   Plate          every layer below the first "separable" one (text, logo,
 *                  character, badge, cta, image) captured together, text hidden
 *   …separable     raster layers recovered by difference matting (captured
 *                  isolated over black and over white), text layers as native
 *                  editable Photoshop text with the matte as their pixel cache,
 *                  a text background (pill) as its own raster layer below it.
 */
import type { PsdDocument, PsdLayer } from '@shared/campaign/export-types'
import type { CaptureLayout, CapturedTextLayer } from './html-capture'

export interface Rgba {
  width: number
  height: number
  /** Straight RGBA, width*height*4. */
  data: Uint8Array<ArrayBuffer>
}

const SEPARABLE_ROLES = new Set(['logo', 'character', 'badge', 'cta', 'image', 'headline', 'subhead', 'caption'])

export interface PsdPlan {
  /** Layer ids hidden in the plate capture. */
  plateHide: string[]
  /** Layers captured isolated (black + white matte). */
  isolate: Array<{ id: string; part?: 'text' | 'background' }>
}

export function planDesignPsd(layout: Pick<CaptureLayout, 'layers' | 'texts'>): PsdPlan {
  const textIds = new Set(layout.texts.map((t) => t.id))
  const first = layout.layers.findIndex((l) => l.kind === 'text' || SEPARABLE_ROLES.has(l.role))
  if (first < 0) return { plateHide: [], isolate: [] }
  const above = layout.layers.slice(first)
  const isolate: PsdPlan['isolate'] = []
  for (const l of above) {
    if (textIds.has(l.id)) {
      const t = layout.texts.find((x) => x.id === l.id)!
      if (t.hasBackground) isolate.push({ id: l.id, part: 'background' })
      isolate.push({ id: l.id, part: 'text' })
    } else {
      isolate.push({ id: l.id })
    }
  }
  return { plateHide: above.map((l) => l.id), isolate }
}

/**
 * Recover straight RGBA from the same layer rendered over black and over
 * white: alpha = 1 − (white − black), colour = black / alpha. Cropped to the
 * non-transparent bounds; null when nothing is visible.
 */
export function differenceMatte(black: Rgba, white: Rgba): { left: number; top: number; width: number; height: number; rgba: Uint8Array<ArrayBuffer> } | null {
  if (black.width !== white.width || black.height !== white.height) throw new Error('matte frames differ in size')
  const { width, height } = black
  const alpha = new Uint8Array(width * height)
  let minX = width, minY = height, maxX = -1, maxY = -1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      const d = (white.data[i]! - black.data[i]! + white.data[i + 1]! - black.data[i + 1]! + white.data[i + 2]! - black.data[i + 2]!) / 3
      const a = Math.max(0, Math.min(255, Math.round(255 - d)))
      // Ignore sub-3 noise from compression / AA differences.
      if (a <= 2) continue
      alpha[y * width + x] = a
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
    }
  }
  if (maxX < 0) return null
  const w = maxX - minX + 1
  const h = maxY - minY + 1
  const rgba = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sx = minX + x
      const sy = minY + y
      const a = alpha[sy * width + sx]!
      if (!a) continue
      const si = (sy * width + sx) * 4
      const di = (y * w + x) * 4
      const k = 255 / a
      rgba[di] = Math.min(255, Math.round(black.data[si]! * k))
      rgba[di + 1] = Math.min(255, Math.round(black.data[si + 1]! * k))
      rgba[di + 2] = Math.min(255, Math.round(black.data[si + 2]! * k))
      rgba[di + 3] = a
    }
  }
  return { left: minX, top: minY, width: w, height: h, rgba }
}

/** `rgb(…)` / `rgba(…)` / hex → `#rrggbb` (alpha dropped). */
export function cssColorToHex(value: string, fallback = '#000000'): string {
  const v = value.trim()
  if (/^#[\da-f]{6}$/i.test(v)) return v.toLowerCase()
  if (/^#[\da-f]{3}$/i.test(v)) return `#${[...v.slice(1)].map((c) => c + c).join('')}`.toLowerCase()
  if (/^#[\da-f]{8}$/i.test(v)) return v.slice(0, 7).toLowerCase()
  const m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(v)
  if (!m) return fallback
  const hex = (n: string) => Math.max(0, Math.min(255, Math.round(Number(n)))).toString(16).padStart(2, '0')
  return `#${hex(m[1]!)}${hex(m[2]!)}${hex(m[3]!)}`
}

const LAYER_NAMES: Record<string, string> = {
  headline: 'Headline',
  subhead: 'Subhead',
  cta: 'CTA',
  logo: 'Logo',
  character: 'Character',
  badge: 'Badge',
  caption: 'Caption',
  plate: 'Plate',
  image: 'Image',
  shape: 'Shape'
}

function layerName(id: string, role: string, used: Map<string, number>): string {
  const base = LAYER_NAMES[role] ?? id
  const n = (used.get(base) ?? 0) + 1
  used.set(base, n)
  return n === 1 ? base : `${base} ${n}`
}

function groupFor(role: string, kind: string): string | null {
  if (kind === 'text') return 'Copy'
  if (role === 'logo') return 'Brand'
  return null
}

export interface BuildDesignPsdInput {
  width: number
  height: number
  /** Solid background colour for the bottom layer (hex). */
  background: string
  composite: Rgba
  plate: Rgba
  layout: CaptureLayout
  layers: Array<{ id: string; part?: 'text' | 'background'; black: Rgba; white: Rgba }>
  /** PostScript name for a computed family + weight. */
  postscriptFor: (family: string, weight: number) => string
}

export function buildDesignPsd(input: BuildDesignPsdInput): { psd: PsdDocument; notes: string[] } {
  const notes: string[] = []
  const used = new Map<string, number>()
  const names = new Map<string, string>()
  const info = new Map(input.layout.layers.map((l) => [l.id, l]))
  const texts = new Map(input.layout.texts.map((t) => [t.id, t]))
  const out: PsdLayer[] = [
    {
      id: 'plate',
      name: 'Plate',
      group: null,
      hidden: false,
      opacity: 1,
      left: 0,
      top: 0,
      width: input.plate.width,
      height: input.plate.height,
      rgba: input.plate.data,
      rasterizedReason: 'Background plate (generated imagery and the layers below the copy) as one image'
    }
  ]
  for (const cap of input.layers) {
    const l = info.get(cap.id)
    if (!l) continue
    const matte = differenceMatte(cap.black, cap.white)
    if (!matte) {
      notes.push(`${cap.id}: nothing visible inside the frame, omitted from PSD`)
      continue
    }
    if (l.blend && l.blend !== 'normal') notes.push(`${cap.id}: blend mode ${l.blend} flattened to normal in the PSD`)
    const t: CapturedTextLayer | undefined = texts.get(cap.id)
    // One name per design layer (a CTA's pill is "<name> button").
    let base = names.get(cap.id)
    if (!base) {
      base = layerName(cap.id, l.role, used)
      names.set(cap.id, base)
    }
    if (t && cap.part === 'text') {
      const lines = t.lines.length ? t.lines : ['']
      out.push({
        id: cap.id,
        name: base,
        group: groupFor(l.role, 'text'),
        hidden: false,
        opacity: 1,
        ...matte,
        text: {
          content: lines.join('\r'),
          lines,
          postscriptName: input.postscriptFor(t.fontFamily, t.fontWeight),
          fontFamily: t.fontFamily,
          fontSizePx: Math.max(1, t.fontSizePx),
          lineHeightPx: Math.max(1, t.lineHeightPx),
          tracking: Math.round((t.letterSpacingPx / Math.max(1, t.fontSizePx)) * 1000),
          color: cssColorToHex(t.color, '#ffffff'),
          align: t.align,
          boxLeft: t.box.x,
          boxTop: t.box.y,
          // Photoshop wraps a little earlier than Chromium: give the box slack.
          boxWidth: Math.max(1, t.box.w * 1.04),
          boxHeight: Math.max(1, Math.max(t.box.h, lines.length * t.lineHeightPx) + t.lineHeightPx * 0.3),
          rotation: t.rotation,
          hasBackground: t.hasBackground,
          stroke: null,
          shadow: null
        }
      })
      continue
    }
    const name = cap.part === 'background' ? `${base} button` : base
    out.push({
      id: cap.part === 'background' ? `${cap.id}-bg` : cap.id,
      name,
      group: groupFor(l.role, cap.part === 'background' ? 'text' : l.kind),
      hidden: false,
      opacity: 1,
      ...matte,
      ...(cap.part === 'background'
        ? { rasterizedReason: 'Button shape rendered as pixels' }
        : l.kind === 'shape'
          ? { rasterizedReason: 'Shape rendered as pixels' }
          : {})
    })
  }
  return {
    psd: { width: input.width, height: input.height, background: input.background, composite: input.composite.data, layers: out },
    notes
  }
}
