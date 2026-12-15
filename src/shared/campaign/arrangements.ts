/**
 * Layout arrangements — the graphic-design system for statics (and the end
 * frames / derivations of motion documents).
 *
 * A layout FAMILY is a ratio class (square, portrait, tall, landscape, banner,
 * skyscraper). An ARRANGEMENT is a named design of that family:
 *
 *   edge  — edge-anchored copy column (hero headline fitted to the column, rule
 *           above it, subhead, CTA pill), the concept graphic large and bleeding
 *           off the opposite edge as the second focal point, a gradient scrim
 *           behind the copy and an accent glow behind the graphic.
 *   split — a solid brand panel holds the copy at full contrast (bottom in
 *           upright formats, left in wide ones); imagery + concept graphic own
 *           the other side; a hairline accent rule marks the panel edge.
 *   band  — poster: oversized hero type as the dominant element sitting on a
 *           full-bleed contrast band with subhead + CTA, a giant faded "ghost"
 *           key word cropped by the frame behind everything.
 *
 * Design doctrine: HyperFrames "Visual Composition" (two focal points, hero
 * type 60–80% of width, background never empty, edge-anchored / split zones
 * instead of centred stacks, structural rules and panels) — adapted, Apache-2.0
 * (see THIRD_PARTY_NOTICES). Every text block gets a real contrast element
 * (scrim / panel / band) when imagery is behind it, logo and concept graphic
 * get reserved zones, and all copy stays inside the platform safe area.
 *
 * Geometry is computed from the output size + safe area and ESTIMATED text
 * sizes (`text-metrics.ts`), then stored as ordinary normalized placements, so
 * the resolver stays the only geometry authority and preview/PSD/AE agree.
 *
 * Pure module: no Node imports.
 */
import { z } from 'zod'
import {
  compositionSchema,
  type AnimationTrack,
  type CampaignComposition,
  type LayerPlacement,
  type MediaRef,
  type OutputSpec,
  type ShapeFill,
  type TextStyle,
  type VisualLayer,
  type DustLayer
} from './composition'
import type { RatioClass } from './deliverables'
import { layerRect, parseHexColor, resolveLayerBase, type Region } from './resolve'
import { estimateLines, estimateTextWidth, fitText, type FontRef } from './text-metrics'

// ---------------------------------------------------------------------------
// Slots and templates

export const ARRANGEMENT_IDS = ['edge', 'split', 'band'] as const
export const arrangementIdSchema = z.enum(ARRANGEMENT_IDS)
export type ArrangementId = z.infer<typeof arrangementIdSchema>

export const ARRANGEMENT_LABELS: Record<ArrangementId, string> = {
  edge: 'Edge — copy column + bleeding graphic',
  split: 'Split — brand panel + image',
  band: 'Poster — oversized type on a contrast band'
}

/** Decorative / contrast slots an arrangement adds under the copy. */
export const STRUCTURAL_SLOTS = ['glow', 'scrim', 'panel', 'ghost', 'rule'] as const
export type StructuralSlot = (typeof STRUCTURAL_SLOTS)[number]

/** Bottom → top stacking of every arrangement slot. */
export const SLOT_ORDER = [
  'background',
  'footage',
  'glow',
  'scrim',
  'panel',
  'ghost',
  'dust-a',
  'dust-b',
  'hero',
  'triangle',
  'character-bottom-left',
  'character-bottom-right',
  'character-top-left',
  'character-top-right',
  'character-center',
  'logo',
  'rule',
  'headline',
  'subhead',
  'cta',
  'legal'
] as const
export type SlotId = (typeof SLOT_ORDER)[number]

/** Overlay positions a character layer can ask for; each has its own slot. */
export const CHARACTER_POSITIONS = ['bottom-left', 'bottom-right', 'top-left', 'top-right', 'center'] as const
export type CharacterPosition = (typeof CHARACTER_POSITIONS)[number]
export const characterSlot = (position: CharacterPosition): SlotId => `character-${position}` as SlotId
export function characterPositionOf(slot: string | undefined): CharacterPosition | null {
  const m = /^character-(.+)$/.exec(slot ?? '')
  return m && (CHARACTER_POSITIONS as readonly string[]).includes(m[1]!) ? (m[1] as CharacterPosition) : null
}

export interface SlotTemplate {
  placement: LayerPlacement
  /** Text font size in u for this family (text slots only). */
  fontSize?: number
  align?: TextStyle['align']
  hug?: DustLayer['hug']
  hidden?: boolean
  /** Text: line height / tracking owned by the arrangement. */
  lineHeight?: number
  tracking?: number
  /** CTA pill geometry in u (colour stays the document's). */
  pill?: { paddingX: number; paddingY: number; radius: number }
  /** Structural shapes: geometry + fill owned by the arrangement. */
  shape?: 'rect' | 'ellipse' | 'triangle'
  fill?: ShapeFill
  cornerRadius?: number
  /** Stroke width in u (triangle). */
  strokeWidth?: number
  /** Default opacity when the layer is CREATED (existing layers keep theirs). */
  opacity?: number
  /** Ghost word text (derived from the headline). */
  text?: string
  uppercase?: boolean
}

export type SlotMap = Record<string, SlotTemplate>

const P = (
  anchor: [number, number],
  pivot: [number, number],
  size: LayerPlacement['size'],
  relativeTo: LayerPlacement['relativeTo'] = 'safe',
  offset: [number, number] = [0, 0]
): LayerPlacement => ({ anchor, pivot, size, relativeTo, offset })

const FULL_BLEED: SlotTemplate = {
  placement: P([0.5, 0.5], [0.5, 0.5], { basis: 'frame', w: 1, h: 1 }, 'frame')
}

/**
 * Legacy family templates (the original centred stack). Documents without an
 * `arrangement` keep using these, so older documents re-derive unchanged.
 */
export const LAYOUT_FAMILIES: Record<RatioClass, SlotMap> = {
  square: {
    background: FULL_BLEED,
    footage: FULL_BLEED,
    hero: { placement: P([0.5, 0.36], [0.5, 0.5], { basis: 'u', w: 0.7, h: 0.5 }) },
    triangle: { placement: P([0.5, 0.36], [0.5, 0.5], { basis: 'u', w: 0.46, h: 0.4 }) },
    logo: { placement: P([0, 0], [0, 0], { basis: 'u', w: 0.2 }) },
    headline: { placement: P([0.5, 0.8], [0.5, 1], { basis: 'region', w: 0.92 }), fontSize: 0.085, align: 'center' },
    subhead: { placement: P([0.5, 0.82], [0.5, 0], { basis: 'region', w: 0.84 }), fontSize: 0.036, align: 'center' },
    cta: { placement: P([0.5, 1], [0.5, 1], { basis: 'region', w: 0.7 }), fontSize: 0.034, align: 'center' },
    legal: { placement: P([1, 0], [1, 0], { basis: 'region', w: 0.4 }), fontSize: 0.016, align: 'right' },
    'dust-a': { placement: P([0, 1], [0, 1], { basis: 'frame', w: 0.3, h: 0.12 }, 'frame'), hug: 'left' },
    'dust-b': { placement: P([1, 0], [1, 0], { basis: 'frame', w: 0.4, h: 0.3 }, 'frame'), hug: 'right' }
  },
  portrait: {
    background: FULL_BLEED,
    footage: FULL_BLEED,
    hero: { placement: P([0.5, 0.36], [0.5, 0.5], { basis: 'u', w: 0.8, h: 0.62 }) },
    triangle: { placement: P([0.5, 0.36], [0.5, 0.5], { basis: 'u', w: 0.54, h: 0.47 }) },
    logo: { placement: P([0, 0], [0, 0], { basis: 'u', w: 0.22 }) },
    headline: { placement: P([0.5, 0.8], [0.5, 1], { basis: 'region', w: 0.92 }), fontSize: 0.092, align: 'center' },
    subhead: { placement: P([0.5, 0.82], [0.5, 0], { basis: 'region', w: 0.86 }), fontSize: 0.04, align: 'center' },
    cta: { placement: P([0.5, 1], [0.5, 1], { basis: 'region', w: 0.7 }), fontSize: 0.038, align: 'center' },
    legal: { placement: P([1, 0], [1, 0], { basis: 'region', w: 0.4 }), fontSize: 0.018, align: 'right' },
    'dust-a': { placement: P([0, 1], [0, 1], { basis: 'frame', w: 0.34, h: 0.1 }, 'frame'), hug: 'left' },
    'dust-b': { placement: P([1, 0], [1, 0], { basis: 'frame', w: 0.44, h: 0.26 }, 'frame'), hug: 'right' }
  },
  tall: {
    background: FULL_BLEED,
    footage: FULL_BLEED,
    hero: { placement: P([0.5, 0.33], [0.5, 0.5], { basis: 'u', w: 0.8, h: 0.66 }) },
    triangle: { placement: P([0.5, 0.33], [0.5, 0.5], { basis: 'u', w: 0.56, h: 0.48 }) },
    logo: { placement: P([0.5, 0], [0.5, 0], { basis: 'u', w: 0.3 }) },
    headline: { placement: P([0.5, 0.8], [0.5, 1], { basis: 'region', w: 0.94 }), fontSize: 0.11, align: 'center' },
    subhead: { placement: P([0.5, 0.82], [0.5, 0], { basis: 'region', w: 0.9 }), fontSize: 0.048, align: 'center' },
    cta: { placement: P([0.5, 1], [0.5, 1], { basis: 'region', w: 0.8 }), fontSize: 0.05, align: 'center' },
    legal: { placement: P([0.5, 1], [0.5, 0], { basis: 'region', w: 0.9 }), fontSize: 0.022, align: 'center' },
    // Side ornaments reorganize to the top and bottom edges in tall frames.
    'dust-a': { placement: P([1, 0], [1, 0], { basis: 'frame', w: 0.5, h: 0.22 }, 'frame'), hug: 'right' },
    'dust-b': { placement: P([0, 1], [0, 1], { basis: 'frame', w: 0.4, h: 0.1 }, 'frame'), hug: 'left' }
  },
  landscape: {
    background: FULL_BLEED,
    footage: FULL_BLEED,
    hero: { placement: P([0.78, 0.5], [0.5, 0.5], { basis: 'u', w: 1.0, h: 0.9 }) },
    triangle: { placement: P([0.78, 0.5], [0.5, 0.5], { basis: 'u', w: 0.8, h: 0.7 }) },
    logo: { placement: P([0, 0], [0, 0], { basis: 'u', w: 0.26 }) },
    headline: { placement: P([0, 0.62], [0, 1], { basis: 'region', w: 0.56 }), fontSize: 0.13, align: 'left' },
    subhead: { placement: P([0, 0.65], [0, 0], { basis: 'region', w: 0.52 }), fontSize: 0.055, align: 'left' },
    cta: { placement: P([0, 1], [0, 1], { basis: 'region', w: 0.5 }), fontSize: 0.055, align: 'left' },
    legal: { placement: P([1, 1], [1, 1], { basis: 'region', w: 0.3 }), fontSize: 0.026, align: 'right' },
    'dust-a': { placement: P([1, 1], [1, 1], { basis: 'frame', w: 0.3, h: 0.3 }, 'frame'), hug: 'right' },
    'dust-b': { placement: P([1, 0], [1, 0], { basis: 'frame', w: 0.3, h: 0.4 }, 'frame'), hug: 'right' }
  },
  banner: {
    background: FULL_BLEED,
    footage: FULL_BLEED,
    hero: { placement: P([0.74, 0.5], [0.5, 0.5], { basis: 'u', w: 1.6, h: 1 }), hidden: true },
    triangle: { placement: P([0.7, 0.5], [0.5, 0.5], { basis: 'u', w: 0.9, h: 0.8 }) },
    logo: { placement: P([0, 0.5], [0, 0.5], { basis: 'u', w: 1.3 }) },
    headline: { placement: P([0.42, 0.5], [0.5, 0.5], { basis: 'region', w: 0.46 }), fontSize: 0.34, align: 'center' },
    subhead: { placement: P([0.42, 0.9], [0.5, 1], { basis: 'region', w: 0.4 }), fontSize: 0.14, align: 'center', hidden: true },
    cta: { placement: P([1, 0.5], [1, 0.5], { basis: 'region', w: 0.22 }), fontSize: 0.22, align: 'right' },
    legal: { placement: P([1, 1], [1, 1], { basis: 'region', w: 0.2 }), fontSize: 0.08, align: 'right', hidden: true },
    'dust-a': { placement: P([0, 0.5], [0, 0.5], { basis: 'frame', w: 0.24, h: 1 }, 'frame'), hug: 'left' },
    'dust-b': { placement: P([1, 0.5], [1, 0.5], { basis: 'frame', w: 0.18, h: 1 }, 'frame'), hug: 'right', hidden: true }
  },
  skyscraper: {
    background: FULL_BLEED,
    footage: FULL_BLEED,
    hero: { placement: P([0.5, 0.3], [0.5, 0.5], { basis: 'u', w: 1, h: 1 }) },
    triangle: { placement: P([0.5, 0.26], [0.5, 0.5], { basis: 'u', w: 0.8, h: 0.7 }) },
    logo: { placement: P([0.5, 0], [0.5, 0], { basis: 'u', w: 0.7 }) },
    headline: { placement: P([0.5, 0.62], [0.5, 1], { basis: 'region', w: 1 }), fontSize: 0.17, align: 'center' },
    subhead: { placement: P([0.5, 0.64], [0.5, 0], { basis: 'region', w: 0.96 }), fontSize: 0.085, align: 'center' },
    cta: { placement: P([0.5, 1], [0.5, 1], { basis: 'region', w: 1 }), fontSize: 0.09, align: 'center' },
    legal: { placement: P([0.5, 1], [0.5, 0], { basis: 'region', w: 1 }), fontSize: 0.05, align: 'center', hidden: true },
    'dust-a': { placement: P([0, 0], [0, 0], { basis: 'frame', w: 1, h: 0.14 }, 'frame'), hug: 'top' },
    'dust-b': { placement: P([0, 1], [0, 1], { basis: 'frame', w: 1, h: 0.12 }, 'frame'), hug: 'bottom' }
  }
}

// Legacy (centred-stack) documents: fixed corner templates for character overlays.
for (const fam of Object.values(LAYOUT_FAMILIES)) {
  const at: Record<CharacterPosition, [number, number]> = { 'bottom-left': [0, 1], 'bottom-right': [1, 1], 'top-left': [0, 0], 'top-right': [1, 0], center: [0.5, 0.5] }
  for (const position of CHARACTER_POSITIONS) {
    fam[characterSlot(position)] = { placement: P(at[position], at[position], { basis: 'u', w: 0.28 }) }
  }
}

// ---------------------------------------------------------------------------
// Context

export interface LayoutColors {
  background: string
  text: string
  accent: string
}

export interface LayoutContext {
  output: Pick<OutputSpec, 'width' | 'height' | 'safeArea'>
  texts: { headline: string; subhead?: string; cta?: string; legal?: string }
  fonts: { headline: FontRef; body: FontRef }
  colors: LayoutColors
  /** Imagery/footage sits behind the copy (contrast element required). */
  hasImage: boolean
  /** Width / height of the first character overlay (null = none; templates assume square). */
  characterAspect?: number | null
  /** Corners the document's character overlays ask for. */
  characterPositions?: CharacterPosition[]
  /** Logo width / height (null = default lock-up aspect). */
  logoAspect: number | null
}

const DEFAULT_LOGO_ASPECT = 2.53
const HEAD_TRACKING = -22
const SUB_LH = 1.24
const CTA_LH = 1.2

function safeOf(output: LayoutContext['output']): Region {
  const [top, right, bottom, left] = output.safeArea
  return {
    x: output.width * left,
    y: output.height * top,
    w: Math.max(1, output.width * (1 - left - right)),
    h: Math.max(1, output.height * (1 - top - bottom))
  }
}

/** '#rgb' | '#rrggbb' | '#rrggbbaa' + alpha → '#rrggbbaa'. */
export function withAlphaHex(color: string, alpha: number): string {
  const c = parseHexColor(color) ?? [0, 0, 0, 1]
  const h = (n: number) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, '0')
  return `#${h(c[0])}${h(c[1])}${h(c[2])}${h(alpha * c[3] * 255)}`
}

/** The headline's key word for the ghost layer (longest word, no punctuation). */
export function ghostWord(headline: string): string {
  const words = headline
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}'-]/gu, ''))
    .filter(Boolean)
  if (words.length === 0) return ''
  return [...words].sort((a, b) => b.length - a.length)[0]!.toUpperCase()
}

// ---------------------------------------------------------------------------
// Placement helpers (pixel rects → normalized placements)

interface Box {
  x: number
  y: number
  w: number
  h: number
}

class Frame {
  readonly W: number
  readonly H: number
  readonly S: Region
  /** u of the safe region (fonts / strokes of safe-relative layers). */
  readonly u: number
  /** u of the frame (frame-relative layers). */
  readonly uF: number
  /** `u` may be pinned to another frame's (copy laid out above a reserved band keeps its size). */
  constructor(output: LayoutContext['output'], u?: number) {
    this.W = output.width
    this.H = output.height
    this.S = safeOf(output)
    this.u = u ?? Math.min(this.S.w, this.S.h)
    this.uF = Math.min(this.W, this.H)
  }

  /** Safe-relative placement: pivot point (px, py) in frame pixels. */
  safe(px: number, py: number, pivot: [number, number], wPx: number, hPx?: number): LayerPlacement {
    const S = this.S
    return {
      anchor: [(px - S.x) / S.w, (py - S.y) / S.h],
      offset: [0, 0],
      pivot,
      size: { basis: 'region', w: Math.max(1e-4, wPx / S.w), ...(hPx !== undefined ? { h: Math.max(1e-4, hPx / S.h) } : {}) },
      relativeTo: 'safe'
    }
  }

  /** Frame-relative placement of a pixel box (top-left pivot semantics via pivot). */
  frame(px: number, py: number, pivot: [number, number], wPx: number, hPx: number): LayerPlacement {
    return {
      anchor: [px / this.W, py / this.H],
      offset: [0, 0],
      pivot,
      size: { basis: 'frame', w: Math.max(1e-4, wPx / this.W), h: Math.max(1e-4, hPx / this.H) },
      relativeTo: 'frame'
    }
  }

  boxFrame(b: Box): LayerPlacement {
    return this.frame(b.x, b.y, [0, 0], b.w, b.h)
  }
}

function intersects(a: Box, b: Box, gap = 0): boolean {
  return a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap
}

// ---------------------------------------------------------------------------
// Copy stack (rule / headline / subhead / CTA), bottom-anchored

interface StackSpec {
  /** Column: x/w horizontal extent, y = highest allowed top, y + h = bottom. */
  col: Box
  align: 'left' | 'center' | 'right'
  headW: number
  headMaxPx: number
  headMinPx: number
  headLines: number
  headFill: number
  headLineHeight: number
  subPx: number
  subW: number
  ctaPx: number
  rule: boolean
  /** Put the CTA to the right of the subhead on one row (band rows). */
  ctaRow?: boolean
}

interface StackResult {
  slots: SlotMap
  /** Estimated rectangles (frame px). */
  head: Box
  sub: Box | null
  cta: Box | null
  rule: Box | null
  top: number
}

function stackCopy(f: Frame, ctx: LayoutContext, spec: StackSpec): StackResult {
  const { col } = spec
  const u = f.u
  const slots: SlotMap = {}
  const hasSub = Boolean(ctx.texts.subhead?.trim())
  const hasCta = Boolean(ctx.texts.cta?.trim())
  const ax = spec.align === 'left' ? 0 : spec.align === 'center' ? 0.5 : 1
  const xA = spec.align === 'left' ? col.x : spec.align === 'center' ? col.x + col.w / 2 : col.x + col.w

  // CTA pill
  let ctaPx = spec.ctaPx
  const padX = () => 0.9 * ctaPx
  const padY = () => 0.46 * ctaPx
  let ctaH = 0
  let ctaW = 0
  if (hasCta) {
    const room = spec.ctaRow ? col.w * 0.44 : col.w
    const est = estimateTextWidth(ctx.texts.cta!, ctx.fonts.headline, ctaPx) + 2 * padX()
    if (est > room) ctaPx = Math.max(8, (ctaPx * room) / est)
    ctaW = estimateTextWidth(ctx.texts.cta!, ctx.fonts.headline, ctaPx) + 2 * padX()
    ctaH = ctaPx * CTA_LH + 2 * padY()
  }
  // Subhead
  let subPx = spec.subPx
  const subW = spec.ctaRow && hasCta ? Math.min(spec.subW, col.w - ctaW - 0.06 * u) : spec.subW
  let subLines = hasSub ? estimateLines(ctx.texts.subhead!, ctx.fonts.body, subPx, subW).length : 0
  while (hasSub && subLines > 3 && subPx > 9) {
    subPx *= 0.9
    subLines = estimateLines(ctx.texts.subhead!, ctx.fonts.body, subPx, subW).length
  }
  const subH = subLines * subPx * SUB_LH
  const ruleH = spec.rule ? Math.max(2, 0.009 * u) : 0
  const gapR = spec.rule ? Math.max(6, 0.035 * u) : 0
  const gHS = hasSub ? Math.max(4, 0.45 * subPx) : 0
  const gSC = hasCta ? Math.max(6, 1.1 * subPx, 0.045 * u) : 0

  const lowerH = spec.ctaRow ? Math.max(subH, ctaH) + (hasSub || hasCta ? gHS + 0.3 * subPx : 0) : subH + gHS + (hasCta ? ctaH + gSC : 0)
  const headMaxH = Math.max(spec.headMinPx * spec.headLineHeight, col.h - lowerH - ruleH - gapR)
  const fit = fitText({
    text: ctx.texts.headline,
    font: ctx.fonts.headline,
    boxW: spec.headW,
    maxH: headMaxH,
    maxFontPx: spec.headMaxPx,
    minFontPx: spec.headMinPx,
    maxLines: spec.headLines,
    fill: spec.headFill,
    lineHeight: spec.headLineHeight,
    tracking: HEAD_TRACKING
  })

  const bottom = col.y + col.h
  let y = bottom
  let cta: Box | null = null
  let sub: Box | null = null
  let headBottom: number
  if (spec.ctaRow) {
    // Row: subhead left, CTA right, both bottom-aligned to the column.
    const rowH = Math.max(subH, ctaH)
    if (hasCta) {
      slots.cta = {
        placement: f.safe(col.x + col.w, bottom - rowH / 2, [1, 0.5], Math.min(col.w, ctaW + 4)),
        fontSize: ctaPx / u,
        align: 'right',
        lineHeight: CTA_LH,
        pill: { paddingX: padX() / u, paddingY: padY() / u, radius: ctaH / 2 / u }
      }
      cta = { x: col.x + col.w - ctaW, y: bottom - rowH / 2 - ctaH / 2, w: ctaW, h: ctaH }
    }
    if (hasSub) {
      slots.subhead = { placement: f.safe(col.x, bottom - rowH / 2, [0, 0.5], subW), fontSize: subPx / u, align: 'left', lineHeight: SUB_LH }
      sub = { x: col.x, y: bottom - rowH / 2 - subH / 2, w: subW, h: subH }
    }
    headBottom = bottom - rowH - (hasSub || hasCta ? gHS + 0.3 * subPx : 0)
  } else {
    if (hasCta) {
      const w = Math.min(col.w, Math.max(ctaW + 4, col.w))
      slots.cta = {
        placement: f.safe(xA, y, [ax, 1], w),
        fontSize: ctaPx / u,
        align: spec.align,
        lineHeight: CTA_LH,
        pill: { paddingX: padX() / u, paddingY: padY() / u, radius: ctaH / 2 / u }
      }
      cta = { x: spec.align === 'left' ? col.x : spec.align === 'center' ? col.x + (col.w - ctaW) / 2 : col.x + col.w - ctaW, y: y - ctaH, w: ctaW, h: ctaH }
      y -= ctaH + gSC
    }
    if (hasSub) {
      const top = y - subH
      slots.subhead = { placement: f.safe(xA, top, [ax, 0], subW), fontSize: subPx / u, align: spec.align, lineHeight: SUB_LH }
      sub = { x: spec.align === 'left' ? col.x : spec.align === 'center' ? col.x + (col.w - subW) / 2 : col.x + col.w - subW, y: top, w: subW, h: subH }
      y = top - gHS
    }
    headBottom = y
  }
  slots.headline = {
    placement: f.safe(xA, headBottom, [ax, 1], spec.headW),
    fontSize: fit.fontPx / u,
    align: spec.align,
    lineHeight: spec.headLineHeight,
    tracking: HEAD_TRACKING
  }
  const headX = spec.align === 'left' ? col.x : spec.align === 'center' ? col.x + (col.w - spec.headW) / 2 : col.x + col.w - spec.headW
  const head: Box = { x: headX, y: headBottom - fit.height, w: spec.headW, h: fit.height }
  let rule: Box | null = null
  let top = head.y
  if (spec.rule) {
    const rw = Math.max(18, 0.16 * u)
    const rx = spec.align === 'left' ? col.x : spec.align === 'center' ? col.x + (col.w - rw) / 2 : col.x + col.w - rw
    rule = { x: rx, y: head.y - gapR - ruleH, w: rw, h: ruleH }
    top = rule.y
  }
  return { slots, head, sub, cta, rule, top }
}

// ---------------------------------------------------------------------------
// Shared pieces

function glowFill(accent: string): ShapeFill {
  return {
    kind: 'radial',
    center: [0.5, 0.5],
    radius: 1,
    stops: [
      { at: 0, color: withAlphaHex(accent, 0.46) },
      { at: 0.42, color: withAlphaHex(accent, 0.18) },
      { at: 1, color: withAlphaHex(accent, 0) }
    ]
  }
}

/**
 * Scrim: transparent at the start of `angle`, dense bg at the end. `copyAt`
 * (0..1 along the gradient) is where the copy begins: the scrim is already
 * ~85% dense there, so type never sits on the soft part of the fade
 * (VLM QC 2026-09-30 flagged white type on the fade over bright imagery).
 */
function scrimFill(bg: string, angle: number, dense = 0.94, copyAt = 0.4): ShapeFill {
  const at = Math.min(0.9, Math.max(0.12, copyAt))
  return {
    kind: 'linear',
    angle,
    stops: [
      { at: 0, color: withAlphaHex(bg, 0) },
      { at: at * 0.55, color: withAlphaHex(bg, dense * 0.45) },
      { at, color: withAlphaHex(bg, dense * 0.86) },
      { at: Math.min(1, at + 0.12), color: withAlphaHex(bg, dense) },
      { at: 1, color: withAlphaHex(bg, dense) }
    ]
  }
}

function panelFill(bg: string): ShapeFill {
  return withAlphaHex(bg, 1).slice(0, 7)
}

function triangleTemplate(f: Frame, box: Box): SlotTemplate {
  const strokePx = Math.max(2, box.w * 0.014)
  return { placement: f.boxFrame(box), strokeWidth: strokePx / f.uF }
}

function logoBox(ctx: LayoutContext, x: number, y: number, w: number, pivot: [number, number] = [0, 0]): Box {
  const h = w / (ctx.logoAspect ?? DEFAULT_LOGO_ASPECT)
  return { x: x - pivot[0] * w, y: y - pivot[1] * h, w, h }
}

function logoTemplate(f: Frame, b: Box): SlotTemplate {
  return { placement: f.safe(b.x, b.y, [0, 0], b.w) }
}

function glowAround(f: Frame, box: Box, k = 1.7): SlotTemplate {
  const w = box.w * k
  const h = box.h * k
  return { placement: f.frame(box.x + box.w / 2, box.y + box.h * 0.58, [0.5, 0.5], w, h), shape: 'ellipse' }
}

function dust(f: Frame, b: Box, hug: DustLayer['hug']): SlotTemplate {
  return { placement: f.boxFrame(b), hug }
}

const HIDDEN_BOX = (f: Frame): LayerPlacement => f.frame(0, 0, [0, 0], Math.max(1, f.W * 0.1), Math.max(1, f.H * 0.1))

/**
 * Largest equilateral-ish triangle box (h = 0.87 w) in a zone, anchored to a
 * side, never intersecting the reserved boxes. Returns null when it can't
 * reach `minW` (the concept graphic is then hidden rather than colliding).
 */
function triangleIn(zone: Box, wantW: number, minW: number, anchor: { x: number; y: number }, reserved: Box[]): Box | null {
  let w = Math.min(wantW, zone.h / 0.87)
  for (let i = 0; i < 40 && w >= minW; i++) {
    const h = w * 0.87
    // The zone's far side may extend past the frame (bleed).
    const box = { x: zone.x + (zone.w - w) * anchor.x, y: zone.y + (zone.h - h) * anchor.y, w, h }
    if (!reserved.some((r) => intersects(box, r, 2))) return box
    w *= 0.93
  }
  return null
}

// ---------------------------------------------------------------------------
// Per-orientation parameters

interface Params {
  logoW: number
  headMax: number
  headMin: number
  sub: number
  cta: number
  headLines: number
}

/** Font sizes as fractions of the safe u; minimum pixel sizes keep tiny ads legible. */
const VERTICAL: Record<'square' | 'portrait' | 'tall' | 'skyscraper', Params> = {
  square: { logoW: 0.2, headMax: 0.2, headMin: 0.05, sub: 0.042, cta: 0.036, headLines: 3 },
  portrait: { logoW: 0.22, headMax: 0.21, headMin: 0.05, sub: 0.046, cta: 0.039, headLines: 3 },
  tall: { logoW: 0.27, headMax: 0.3, headMin: 0.06, sub: 0.054, cta: 0.047, headLines: 4 },
  skyscraper: { logoW: 0.78, headMax: 0.3, headMin: 0.1, sub: 0.1, cta: 0.088, headLines: 5 }
}
const WIDE: Params = { logoW: 0.34, headMax: 0.25, headMin: 0.07, sub: 0.068, cta: 0.06, headLines: 3 }

const minPx = (px: number, min: number) => Math.max(min, px)

type Builder = (f: Frame, ctx: LayoutContext, p: Params) => SlotMap

// ---------------------------------------------------------------------------
// Upright formats (square, portrait, tall, skyscraper, near-square landscape)

const edgeUpright: Builder = (f, ctx, p) => {
  const { S, u } = f
  const lg = logoBox(ctx, S.x, S.y, p.logoW * u)
  const storyLike = f.H > f.W * 1.5
  const colTop = Math.max(lg.y + lg.h + 0.08 * u, S.y + S.h * (storyLike ? 0.22 : 0.3))
  const stack = stackCopy(f, ctx, {
    col: { x: S.x, y: colTop, w: S.w, h: S.y + S.h - colTop },
    align: 'left',
    headW: S.w * (f.H > f.W * 1.3 ? 0.94 : 0.84),
    headMaxPx: p.headMax * u,
    headMinPx: minPx(p.headMin * u, 14),
    headLines: p.headLines,
    headFill: 0.96,
    headLineHeight: 1.02,
    subPx: minPx(p.sub * u, 10),
    subW: S.w * 0.86,
    ctaPx: minPx(p.cta * u, 10),
    rule: true
  })
  // Concept graphic: top-right, bleeding off the right edge, above the copy.
  // The zone may run above the frame top: the graphic bleeds off top + right.
  const zoneTop = -0.05 * u
  const reserved = [lg, stack.head, ...(stack.rule ? [stack.rule] : []), ...(stack.sub ? [stack.sub] : []), ...(stack.cta ? [stack.cta] : [])]
  // Stories: the graphic owns the platform-UI band under the copy, bleeding
  // off the bottom-right (decorative only there); elsewhere top-right.
  const storyZoneTop = S.y + S.h + 0.03 * u
  const tri =
    storyLike && f.H - storyZoneTop > 0.25 * f.H
      ? triangleIn({ x: S.x + S.w * 0.28, y: storyZoneTop, w: f.W - S.x - S.w * 0.28 + S.w * 0.16, h: f.H - storyZoneTop + 0.12 * u }, 1.1 * u, 0.3 * u, { x: 1, y: 0 }, reserved)
      : triangleIn({ x: lg.x + lg.w + 0.06 * u, y: zoneTop, w: f.W - (lg.x + lg.w + 0.06 * u) + S.w * 0.2, h: stack.top - 0.07 * u - zoneTop }, 1.05 * u, 0.3 * u, { x: 1, y: 1 }, reserved)
  const scrimTop = Math.max(0, stack.top - 0.18 * f.H)
  const triLow = Boolean(tri && tri.y > S.y + S.h * 0.5)
  return {
    ...stack.slots,
    logo: logoTemplate(f, lg),
    ...(tri ? { triangle: triangleTemplate(f, tri), hero: triangleTemplate(f, tri), glow: glowAround(f, tri) } : {}),
    rule: stack.rule ? { placement: f.boxFrame(stack.rule), shape: 'rect' } : { placement: HIDDEN_BOX(f), hidden: true },
    scrim: { placement: f.frame(0, scrimTop, [0, 0], f.W, f.H - scrimTop), shape: 'rect', fill: scrimFill(ctx.colors.background, 90, 0.94, (stack.top - scrimTop) / Math.max(1, f.H - scrimTop)), opacity: 0.95 },
    'dust-a': triLow
      ? dust(f, { x: f.W * 0.5, y: 0, w: f.W * 0.5, h: Math.max(8, S.y + 0.1 * u) }, 'right')
      : dust(f, { x: f.W * 0.52, y: 0, w: f.W * 0.48, h: Math.max(8, (tri ? tri.y : S.y) + (tri ? tri.h * 0.3 : 0)) }, 'right'),
    'dust-b': triLow && tri
      ? dust(f, { x: 0, y: tri.y + tri.h * 0.35, w: Math.max(8, tri.x + tri.w * 0.3), h: f.H - tri.y - tri.h * 0.35 }, 'left')
      : dust(f, { x: f.W * 0.62, y: f.H * 0.86, w: f.W * 0.38, h: f.H * 0.14 }, 'right')
  }
}

const splitUpright: Builder = (f, ctx, p) => {
  const { S, u } = f
  const tall = f.H > f.W * 1.5
  // Panel top: leave the image the upper part; stories keep copy above the UI zone.
  const panelTop0 = f.H * (tall ? 0.33 : f.H > f.W * 1.15 ? 0.5 : 0.49)
  const pad = 0.075 * u
  const colTop = Math.max(panelTop0 + pad, S.y)
  const stack = stackCopy(f, ctx, {
    col: { x: S.x, y: colTop, w: S.w, h: S.y + S.h - colTop },
    align: 'left',
    headW: S.w * 0.94,
    headMaxPx: p.headMax * u * 0.9,
    headMinPx: minPx(p.headMin * u, 14),
    headLines: p.headLines,
    headFill: 0.96,
    headLineHeight: 1.02,
    subPx: minPx(p.sub * u, 10),
    subW: S.w * 0.9,
    ctaPx: minPx(p.cta * u, 10),
    rule: false
  })
  // The panel hugs the copy: short copy gives the image more of the frame.
  const panelTop = Math.max(panelTop0, Math.min(f.H * 0.62, stack.top - pad))
  const lg = logoBox(ctx, S.x, S.y, p.logoW * u)
  const ruleH = Math.max(2, 0.008 * u)
  // Triangle stands on the panel edge, right of the logo column.
  const zone: Box = { x: S.x + S.w * 0.26, y: Math.max(0, S.y - 0.04 * u), w: S.w * 0.74 + (f.W - S.x - S.w) * 0.5, h: panelTop - ruleH - Math.max(0, S.y - 0.04 * u) }
  const tri = triangleIn(zone, 0.9 * u, 0.24 * u, { x: 0.72, y: 1 }, [lg])
  return {
    ...stack.slots,
    logo: logoTemplate(f, lg),
    ...(tri ? { triangle: triangleTemplate(f, tri), hero: triangleTemplate(f, tri), glow: glowAround(f, tri, 1.9) } : {}),
    panel: { placement: f.frame(0, panelTop, [0, 0], f.W, f.H - panelTop), shape: 'rect', fill: panelFill(ctx.colors.background) },
    rule: { placement: f.frame(0, panelTop, [0, 0.5], f.W, ruleH), shape: 'rect' },
    // A soft top scrim keeps the logo readable over imagery.
    scrim: { placement: f.frame(0, 0, [0, 0], f.W, Math.max(lg.y + lg.h + 0.2 * u, f.H * 0.22)), shape: 'rect', fill: scrimFill(ctx.colors.background, 270, 0.7), opacity: 0.85 },
    // Dust gathers on the panel edge at the left (away from the graphic) and
    // in the panel's far corner (away from the copy).
    'dust-a': dust(f, { x: 0, y: panelTop - f.H * 0.09, w: Math.max(8, (tri ? tri.x : f.W * 0.4) - 0.02 * u), h: f.H * 0.09 }, 'left'),
    'dust-b': dust(f, { x: f.W * 0.6, y: f.H - Math.max(f.H - (S.y + S.h), f.H * 0.06), w: f.W * 0.4, h: Math.max(f.H - (S.y + S.h), f.H * 0.06) }, 'right'),
    // Stories: the UI-covered lower panel carries the ghost word instead of nothing.
    ...(tall
      ? (() => {
          const word = ghostWord(ctx.texts.headline)
          const em = Math.max(1, estimateTextWidth(word, ctx.fonts.headline, 1, -30))
          const px = Math.min((f.H - (S.y + S.h)) * 0.8, (f.W * 1.15) / em)
          return {
            ghost: {
              placement: f.frame(-0.02 * f.W, S.y + S.h + (f.H - S.y - S.h) * 0.5, [0, 0.5], px * em + px, px * 1.1),
              fontSize: px / f.uF,
              align: 'left' as const,
              lineHeight: 1,
              tracking: -30,
              text: word,
              uppercase: true,
              opacity: 0.06
            }
          }
        })()
      : {})
  }
}

const bandUpright: Builder = (f, ctx, p) => {
  const { S, u } = f
  const tall = f.H > f.W * 1.5
  const lg = logoBox(ctx, S.x, S.y, p.logoW * u * 0.9)
  const pad = 0.06 * u
  // Band content: subhead + CTA (row in squarish formats, stacked in tall ones).
  const row = !tall && f.W >= 280
  const hasSub = Boolean(ctx.texts.subhead?.trim())
  const hasCta = Boolean(ctx.texts.cta?.trim())
  const subPx = minPx(p.sub * u, 10)
  const ctaPx = minPx(p.cta * u, 10)
  const subLines = hasSub ? estimateLines(ctx.texts.subhead!, ctx.fonts.body, subPx, row ? S.w * 0.52 : S.w * 0.9).length : 0
  const ctaH = hasCta ? ctaPx * CTA_LH + 0.92 * ctaPx : 0
  const bandContentH = row ? Math.max(subLines * subPx * SUB_LH, ctaH) : subLines * subPx * SUB_LH + (hasCta ? ctaH + Math.max(6, 1.1 * subPx) : 0)
  const safeBottom = S.y + S.h
  const bandTop = Math.min(safeBottom - bandContentH - pad * 1.4, f.H * (tall ? 0.5 : 0.74))
  // Content sits right under the band edge (in stories the rest of the band is
  // the platform-UI zone, which carries the ghost word instead).
  const contentBottom = tall ? Math.min(safeBottom, bandTop + pad + bandContentH + 2) : safeBottom
  const lower = stackCopy(f, { ...ctx, texts: { ...ctx.texts, headline: '' } }, {
    col: { x: S.x, y: bandTop + pad, w: S.w, h: contentBottom - bandTop - pad },
    align: 'left',
    headW: S.w,
    headMaxPx: 10,
    headMinPx: 1,
    headLines: 1,
    headFill: 1,
    headLineHeight: 1,
    subPx,
    subW: row ? S.w * 0.52 : S.w * 0.9,
    ctaPx,
    rule: false,
    ctaRow: row
  })
  // Poster headline: as large as fits between the logo line and the band.
  const headZoneTop = lg.y + lg.h + 0.05 * u
  const headBottom = bandTop - 0.035 * u
  const fit = fitText({
    text: ctx.texts.headline,
    font: ctx.fonts.headline,
    boxW: S.w,
    maxH: Math.max(20, headBottom - headZoneTop - 0.22 * u),
    maxFontPx: p.headMax * u * 1.7,
    minFontPx: minPx(p.headMin * u, 14),
    maxLines: p.headLines,
    fill: 0.98,
    lineHeight: 0.96,
    tracking: HEAD_TRACKING
  })
  const head: Box = { x: S.x, y: headBottom - fit.height, w: S.w, h: fit.height }
  const zone: Box = { x: S.x + S.w * 0.32, y: S.y - 0.03 * u, w: f.W - S.x - S.w * 0.32 + S.w * 0.18, h: head.y - 0.04 * u - (S.y - 0.03 * u) }
  const tri = triangleIn(zone, 0.8 * u, 0.2 * u, { x: 1, y: 0.5 }, [lg, head])
  const word = ghostWord(ctx.texts.headline)
  const ghostPx = Math.min(f.H * 0.42, (f.W * 1.25) / Math.max(1, estimateTextWidth(word, ctx.fonts.headline, 1, -30)))
  const ruleW = Math.max(24, 0.22 * u)
  const ruleH = Math.max(3, 0.016 * u)
  return {
    ...lower.slots,
    headline: {
      placement: f.safe(S.x, headBottom, [0, 1], S.w),
      fontSize: fit.fontPx / u,
      align: 'left',
      lineHeight: 0.96,
      tracking: HEAD_TRACKING
    },
    logo: logoTemplate(f, lg),
    ...(tri ? { triangle: triangleTemplate(f, tri), hero: triangleTemplate(f, tri) } : {}),
    glow: glowAround(f, { x: f.W * 0.35, y: head.y - f.H * 0.1, w: f.W * 0.7, h: f.H * 0.36 }, 1.3),
    panel: { placement: f.frame(0, bandTop, [0, 0], f.W, f.H - bandTop), shape: 'rect', fill: panelFill(ctx.colors.background) },
    rule: { placement: f.frame(S.x, bandTop, [0, 0.5], ruleW, ruleH), shape: 'rect' },
    // Darkens the image under the poster type so it merges into the band.
    scrim: (() => {
      const top = Math.max(0, head.y - 0.3 * f.H)
      const h = bandTop - top + 1
      return { placement: f.frame(0, top, [0, 0], f.W, h), shape: 'rect' as const, fill: scrimFill(ctx.colors.background, 90, 0.9, (head.y - top) / h), opacity: 0.95 }
    })(),
    ghost: tall
      ? (() => {
          const em = Math.max(1, estimateTextWidth(word, ctx.fonts.headline, 1, -30))
          const zoneTop = contentBottom + 0.04 * u
          const px = Math.min((f.H - zoneTop) * 0.85, (f.W * 1.15) / em)
          return {
            placement: f.frame(-0.02 * f.W, (zoneTop + f.H) / 2, [0, 0.5], px * em + px, px * 1.1),
            fontSize: px / f.uF,
            align: 'left' as const,
            lineHeight: 1,
            tracking: -30,
            text: word,
            uppercase: true,
            opacity: 0.07
          }
        })()
      : {
          placement: f.frame(f.W * 0.02, (head.y + S.y) / 2 + fit.height * 0.1, [0, 0.5], ghostPx * estimateTextWidth(word, ctx.fonts.headline, 1, -30) + ghostPx, ghostPx * 1.1),
          fontSize: ghostPx / f.uF,
          align: 'left',
          lineHeight: 1,
          tracking: -30,
          text: word,
          uppercase: true,
          opacity: 0.075
        },
    'dust-a': tall
      ? dust(f, { x: f.W * 0.55, y: f.H * 0.9, w: f.W * 0.45, h: f.H * 0.1 }, 'right')
      : { placement: HIDDEN_BOX(f), hug: 'left', hidden: true },
    'dust-b': dust(f, { x: f.W * 0.64, y: 0, w: f.W * 0.36, h: Math.max(8, Math.min(f.H * 0.12, head.y - 0.02 * u)) }, 'right')
  }
}

// ---------------------------------------------------------------------------
// Wide formats (landscape ≥ 1.45:1)

const edgeWide: Builder = (f, ctx, p) => {
  const { S, u } = f
  const lg = logoBox(ctx, S.x, S.y, p.logoW * u)
  const colW = S.w * 0.54
  const colTop = lg.y + lg.h + 0.1 * u
  const stack = stackCopy(f, ctx, {
    col: { x: S.x, y: colTop, w: colW, h: S.y + S.h - colTop },
    align: 'left',
    headW: colW,
    headMaxPx: p.headMax * u,
    headMinPx: minPx(p.headMin * u, 14),
    headLines: p.headLines,
    headFill: 0.96,
    headLineHeight: 1.02,
    subPx: minPx(p.sub * u, 10),
    subW: colW * 0.95,
    ctaPx: minPx(p.cta * u, 10),
    rule: true
  })
  const zone: Box = { x: S.x + colW + 0.08 * u, y: S.y + 0.02 * u, w: f.W - (S.x + colW + 0.08 * u) + 0.25 * u, h: f.H - S.y + 0.2 * u }
  const tri = triangleIn(zone, 1.2 * u, 0.4 * u, { x: 0.6, y: 0.5 }, [stack.head, lg])
  return {
    ...stack.slots,
    logo: logoTemplate(f, lg),
    ...(tri ? { triangle: triangleTemplate(f, tri), hero: triangleTemplate(f, tri), glow: glowAround(f, tri, 1.6) } : {}),
    rule: stack.rule ? { placement: f.boxFrame(stack.rule), shape: 'rect' } : { placement: HIDDEN_BOX(f), hidden: true },
    scrim: (() => {
      const w = Math.min(f.W, S.x + colW + 0.5 * u)
      return { placement: f.frame(0, 0, [0, 0], w, f.H), shape: 'rect' as const, fill: scrimFill(ctx.colors.background, 180, 0.94, (w - S.x - colW) / w), opacity: 0.95 }
    })(),
    'dust-a': dust(f, { x: f.W * 0.7, y: 0, w: f.W * 0.3, h: f.H * 0.3 }, 'right'),
    'dust-b': dust(f, { x: f.W * 0.5, y: f.H * 0.84, w: f.W * 0.3, h: f.H * 0.16 }, 'bottom')
  }
}

const splitWide: Builder = (f, ctx, p) => {
  const { S, u } = f
  const panelW = f.W * 0.47
  const pad = 0.1 * u
  const lg = logoBox(ctx, S.x, S.y, p.logoW * u)
  const colW = panelW - S.x - pad
  const colTop = lg.y + lg.h + 0.1 * u
  const stack = stackCopy(f, ctx, {
    col: { x: S.x, y: colTop, w: colW, h: S.y + S.h - colTop },
    align: 'left',
    headW: colW,
    headMaxPx: p.headMax * u,
    headMinPx: minPx(p.headMin * u, 14),
    headLines: p.headLines,
    headFill: 0.97,
    headLineHeight: 1.02,
    subPx: minPx(p.sub * u, 10),
    subW: colW,
    ctaPx: minPx(p.cta * u, 10),
    rule: false
  })
  const ruleW = Math.max(2, 0.008 * u)
  const zone: Box = { x: panelW + 0.1 * u, y: S.y, w: f.W - panelW - 0.1 * u - S.x * 0.5, h: S.h }
  const tri = triangleIn(zone, 0.95 * u, 0.3 * u, { x: 0.5, y: 0.5 }, [])
  return {
    ...stack.slots,
    logo: logoTemplate(f, lg),
    ...(tri ? { triangle: triangleTemplate(f, tri), hero: triangleTemplate(f, tri), glow: glowAround(f, tri, 1.9) } : {}),
    panel: { placement: f.frame(0, 0, [0, 0], panelW, f.H), shape: 'rect', fill: panelFill(ctx.colors.background) },
    rule: { placement: f.frame(panelW, 0, [0.5, 0], ruleW, f.H), shape: 'rect' },
    scrim: { placement: f.frame(panelW, 0, [0, 0], f.W * 0.2, f.H), shape: 'rect', fill: scrimFill(ctx.colors.background, 180, 0.6), opacity: 0.8 },
    'dust-a': dust(f, { x: panelW, y: f.H * 0.7, w: f.W * 0.25, h: f.H * 0.3 }, 'left'),
    'dust-b': dust(f, { x: f.W * 0.72, y: 0, w: f.W * 0.28, h: f.H * 0.32 }, 'right')
  }
}

const bandWide: Builder = (f, ctx, p) => {
  const { S, u } = f
  const lg = logoBox(ctx, S.x, S.y, p.logoW * u * 0.9)
  const hasSub = Boolean(ctx.texts.subhead?.trim())
  const hasCta = Boolean(ctx.texts.cta?.trim())
  const subPx = minPx(p.sub * u, 10)
  const ctaPx = minPx(p.cta * u, 10)
  const pad = 0.07 * u
  const ctaH = hasCta ? ctaPx * CTA_LH + 0.92 * ctaPx : 0
  const subLines = hasSub ? estimateLines(ctx.texts.subhead!, ctx.fonts.body, subPx, S.w * 0.55).length : 0
  const rowH = Math.max(subLines * subPx * SUB_LH, ctaH)
  const bandTop = S.y + S.h - rowH - pad * 1.3
  const lower = stackCopy(f, { ...ctx, texts: { ...ctx.texts, headline: '' } }, {
    col: { x: S.x, y: bandTop + pad, w: S.w, h: S.y + S.h - bandTop - pad },
    align: 'left',
    headW: S.w,
    headMaxPx: 10,
    headMinPx: 1,
    headLines: 1,
    headFill: 1,
    headLineHeight: 1,
    subPx,
    subW: S.w * 0.55,
    ctaPx,
    rule: false,
    ctaRow: true
  })
  const headTopLimit = lg.y + lg.h + 0.06 * u
  const headBottom = bandTop - 0.05 * u
  const headW = S.w * 0.72
  const fit = fitText({
    text: ctx.texts.headline,
    font: ctx.fonts.headline,
    boxW: headW,
    maxH: Math.max(20, headBottom - headTopLimit),
    maxFontPx: p.headMax * u * 1.6,
    minFontPx: minPx(p.headMin * u, 14),
    maxLines: 3,
    fill: 0.98,
    lineHeight: 0.96,
    tracking: HEAD_TRACKING
  })
  const head: Box = { x: S.x, y: headBottom - fit.height, w: headW, h: fit.height }
  const zone: Box = { x: S.x + headW * 0.9, y: S.y - 0.05 * u, w: f.W - S.x - headW * 0.9 + 0.2 * u, h: bandTop - S.y + 0.02 * u }
  const tri = triangleIn(zone, 0.95 * u, 0.3 * u, { x: 0.7, y: 0.3 }, [head, lg])
  const word = ghostWord(ctx.texts.headline)
  const ghostPx = Math.min(f.H * 0.8, (f.W * 0.9) / Math.max(1, estimateTextWidth(word, ctx.fonts.headline, 1, -30)))
  const ruleW = Math.max(24, 0.26 * u)
  const ruleH = Math.max(3, 0.02 * u)
  return {
    ...lower.slots,
    headline: { placement: f.safe(S.x, headBottom, [0, 1], headW), fontSize: fit.fontPx / u, align: 'left', lineHeight: 0.96, tracking: HEAD_TRACKING },
    logo: logoTemplate(f, lg),
    ...(tri ? { triangle: triangleTemplate(f, tri), hero: triangleTemplate(f, tri), glow: glowAround(f, tri, 1.7) } : {}),
    panel: { placement: f.frame(0, bandTop, [0, 0], f.W, f.H - bandTop), shape: 'rect', fill: panelFill(ctx.colors.background) },
    rule: { placement: f.frame(S.x, bandTop, [0, 0.5], ruleW, ruleH), shape: 'rect' },
    scrim: { placement: f.frame(0, 0, [0, 0], f.W, bandTop + 1), shape: 'rect', fill: scrimFill(ctx.colors.background, 90, 0.9, head.y / Math.max(1, bandTop)), opacity: 0.95 },
    ghost: {
      placement: f.frame(f.W * 0.3, bandTop * 0.52, [0, 0.5], ghostPx * estimateTextWidth(word, ctx.fonts.headline, 1, -30) + ghostPx, ghostPx * 1.1),
      fontSize: ghostPx / f.uF,
      align: 'left',
      lineHeight: 1,
      tracking: -30,
      text: word,
      uppercase: true,
      opacity: 0.07
    },
    'dust-a': dust(f, { x: f.W * 0.72, y: bandTop - f.H * 0.14, w: f.W * 0.28, h: f.H * 0.14 }, 'bottom'),
    'dust-b': dust(f, { x: f.W * 0.75, y: 0, w: f.W * 0.25, h: f.H * 0.25 }, 'right')
  }
}

// ---------------------------------------------------------------------------
// Banners (≥ 2.6:1): one row

function bannerRow(f: Frame, ctx: LayoutContext, mode: ArrangementId): SlotMap {
  const { S, u } = f
  const hasCta = Boolean(ctx.texts.cta?.trim())
  const roomy = S.h >= 120 // 970×250-class billboards can hold a subhead
  // Logo on the left, vertically centred.
  const logoW = Math.min(S.w * (roomy ? 0.15 : 0.18), u * (roomy ? 0.36 : 0.56) * (ctx.logoAspect ?? DEFAULT_LOGO_ASPECT))
  const panelPad = mode === 'split' ? 0.4 * u : 0
  const lg = logoBox(ctx, S.x + panelPad * 0.5, S.y + S.h / 2, logoW * (mode === 'band' ? 0.8 : 1), [0, 0.5])
  // CTA on the right.
  let ctaPx = minPx(u * (roomy ? 0.17 : 0.3), 10)
  const padX = () => 0.9 * ctaPx
  const padY = () => 0.4 * ctaPx
  let ctaW = hasCta ? estimateTextWidth(ctx.texts.cta!, ctx.fonts.headline, ctaPx) + 2 * padX() : 0
  if (ctaW > S.w * 0.26) {
    ctaPx *= (S.w * 0.26) / ctaW
    ctaW = estimateTextWidth(ctx.texts.cta!, ctx.fonts.headline, ctaPx) + 2 * padX()
  }
  const ctaH = ctaPx * CTA_LH + 2 * padY()
  const panelRight = mode === 'split' ? lg.x + lg.w + panelPad * 0.5 : 0
  const headX = (mode === 'split' ? panelRight : lg.x + lg.w) + 0.35 * u
  const headW = Math.max(20, S.x + S.w - ctaW - 0.35 * u - headX)
  const subPx = minPx(u * 0.14, 10)
  const fitFor = (withSub: boolean) => {
    const subH = withSub ? subPx * SUB_LH * estimateLines(ctx.texts.subhead!, ctx.fonts.body, subPx, headW).length : 0
    const gap = withSub ? 0.08 * u : 0
    const fit = fitText({
      text: ctx.texts.headline,
      font: ctx.fonts.headline,
      boxW: headW,
      maxH: S.h - subH - gap,
      maxFontPx: u * (mode === 'band' ? 0.9 : roomy ? 0.36 : 0.62),
      minFontPx: minPx(u * 0.2, 10),
      maxLines: roomy ? 3 : 2,
      fill: 0.97,
      lineHeight: 1,
      tracking: HEAD_TRACKING
    })
    return { subH, gap, fit, fits: fit.height + gap + subH <= S.h + 0.5 }
  }
  // A long headline takes the row: the subhead drops before the type shrinks further.
  let pick = fitFor(roomy && Boolean(ctx.texts.subhead?.trim()))
  if (!pick.fits && pick.subH > 0) pick = fitFor(false)
  const hasSub = pick.subH > 0
  const { subH, gap, fit } = pick
  const blockH = fit.height + gap + subH
  const blockTop = S.y + (S.h - blockH) / 2
  const head: Box = { x: headX, y: blockTop, w: headW, h: fit.height }
  const slots: SlotMap = {
    logo: logoTemplate(f, lg),
    headline: { placement: f.safe(headX, blockTop, [0, 0], headW), fontSize: fit.fontPx / u, align: 'left', lineHeight: 1, tracking: HEAD_TRACKING },
    subhead: hasSub
      ? { placement: f.safe(headX, blockTop + fit.height + gap, [0, 0], headW), fontSize: subPx / u, align: 'left', lineHeight: SUB_LH }
      : { placement: f.safe(headX, S.y + S.h, [0, 1], headW), fontSize: subPx / u, align: 'left', hidden: true },
    ...(hasCta
      ? {
          cta: {
            placement: f.safe(S.x + S.w, S.y + S.h / 2, [1, 0.5], ctaW + 4),
            fontSize: ctaPx / u,
            align: 'right' as const,
            lineHeight: CTA_LH,
            pill: { paddingX: padX() / u, paddingY: padY() / u, radius: ctaH / 2 / u }
          }
        }
      : {}),
    legal: { placement: f.safe(S.x + S.w, S.y + S.h, [1, 1], S.w * 0.2), fontSize: 0.08, align: 'right', hidden: true }
  }
  // Triangle: big outline behind the CTA side, bleeding top and bottom.
  const triH = f.H * (mode === 'band' ? 1.5 : 1.25)
  const triW = triH / 0.87
  const triBox: Box = { x: S.x + S.w - ctaW / 2 - triW / 2 - 0.1 * u, y: f.H / 2 - triH * 0.45, w: triW, h: triH }
  const triOk = !intersects(triBox, head, 2) && !intersects(triBox, lg, 2)
  if (triOk) {
    slots.triangle = triangleTemplate(f, triBox)
    slots.glow = glowAround(f, triBox, 1.4)
  } else {
    slots.triangle = { placement: f.boxFrame(triBox), hidden: true }
    slots.glow = { placement: f.boxFrame(triBox), shape: 'ellipse', hidden: true }
  }
  slots.hero = { placement: f.boxFrame(triBox), hidden: true }
  if (mode === 'split') {
    slots.panel = { placement: f.frame(0, 0, [0, 0], panelRight, f.H), shape: 'rect', fill: panelFill(ctx.colors.background) }
    slots.rule = { placement: f.frame(panelRight, 0, [0.5, 0], Math.max(2, 0.03 * u), f.H), shape: 'rect' }
  } else {
    slots.rule = { placement: f.frame(0, f.H, [0, 1], f.W * 0.14, Math.max(2, 0.04 * u)), shape: 'rect', hidden: mode !== 'edge' }
  }
  {
    const w = Math.min(f.W, head.x + head.w + 0.3 * u)
    slots.scrim = { placement: f.frame(0, 0, [0, 0], w, f.H), shape: 'rect', fill: scrimFill(ctx.colors.background, 180, 0.92, (w - head.x - head.w) / w), opacity: 0.95 }
  }
  if (mode === 'band') {
    const word = ghostWord(ctx.texts.headline)
    const ghostPx = f.H * 1.3
    slots.ghost = {
      placement: f.frame(head.x + head.w * 0.25, f.H * 0.5, [0, 0.5], ghostPx * estimateTextWidth(word, ctx.fonts.headline, 1, -30) + ghostPx, ghostPx * 1.1),
      fontSize: ghostPx / f.uF,
      align: 'left',
      lineHeight: 1,
      tracking: -30,
      text: word,
      uppercase: true,
      opacity: 0.08
    }
  }
  slots['dust-a'] = dust(f, { x: mode === 'split' ? panelRight : 0, y: 0, w: f.W * 0.22, h: f.H }, 'left')
  slots['dust-b'] = dust(f, { x: f.W * 0.82, y: 0, w: f.W * 0.18, h: f.H }, 'right')
  if (mode !== 'edge') slots['dust-b'] = { ...slots['dust-b'], hidden: true }
  return slots
}

// ---------------------------------------------------------------------------
// Character overlays (supplied mascot / character art in a corner slot)

/** Estimated frame rect of a slot template (text height from the shared estimate). */
function templateBox(f: Frame, tpl: SlotTemplate | undefined, opts: { text?: string; font?: FontRef; aspect?: number; pill?: boolean } = {}): Box | null {
  if (!tpl || tpl.hidden) return null
  if (opts.text !== undefined && !opts.text.trim()) return null
  const p = tpl.placement
  const region = p.relativeTo === 'frame' ? { x: 0, y: 0, w: f.W, h: f.H } : f.S
  const u = Math.min(region.w, region.h)
  const ax = region.x + p.anchor[0] * region.w + p.offset[0] * u
  const ay = region.y + p.anchor[1] * region.h + p.offset[1] * u
  const bw = p.size.basis === 'u' ? u : p.size.basis === 'region' ? region.w : f.W
  const bh = p.size.basis === 'u' ? u : p.size.basis === 'region' ? region.h : f.H
  const w = p.size.w * bw
  let h = p.size.h !== undefined ? p.size.h * bh : null
  if (h === null) {
    if (opts.text !== undefined && opts.font && tpl.fontSize) {
      const fontPx = tpl.fontSize * u
      const pad = opts.pill ? tpl.pill ?? { paddingX: 0.03, paddingY: 0.014, radius: 0 } : { paddingX: 0, paddingY: 0, radius: 0 }
      const lines = estimateLines(opts.text, opts.font, fontPx, Math.max(1, w - 2 * pad.paddingX * u), tpl.tracking ?? 0)
      h = lines.length * fontPx * (tpl.lineHeight ?? 1.1) + 2 * pad.paddingY * u
      // Reserve the text's ink width (plus pill padding), placed by its alignment — not the whole column.
      const ink = Math.min(w, Math.max(...lines.map((line) => estimateTextWidth(line, opts.font!, fontPx, tpl.tracking ?? 0))) + 2 * pad.paddingX * u + 0.01 * u)
      const left = ax - p.pivot[0] * w
      const align = tpl.align ?? 'center'
      const x = align === 'left' ? left : align === 'right' ? left + w - ink : left + (w - ink) / 2
      return { x, y: ay - p.pivot[1] * h, w: ink, h }
    } else {
      h = w / (opts.aspect ?? 1)
    }
  }
  return { x: ax - p.pivot[0] * w, y: ay - p.pivot[1] * h, w, h }
}

/** Copy + logo rectangles a character must never touch. */
function reservedBoxes(f: Frame, ctx: LayoutContext, map: SlotMap): Box[] {
  return [
    templateBox(f, map.logo, { aspect: ctx.logoAspect ?? DEFAULT_LOGO_ASPECT }),
    templateBox(f, map.headline, { text: ctx.texts.headline, font: ctx.fonts.headline }),
    templateBox(f, map.subhead, { text: ctx.texts.subhead ?? '', font: ctx.fonts.body }),
    templateBox(f, map.cta, { text: ctx.texts.cta ?? '', font: ctx.fonts.headline, pill: true }),
    templateBox(f, map.legal, { text: ctx.texts.legal ?? '', font: ctx.fonts.body }),
    templateBox(f, map.rule)
  ].filter((b): b is Box => b !== null)
}

/** Hard margin a character keeps from the frame edge (fraction of the frame's short side). */
export const CHARACTER_EDGE_MARGIN = 0.035
/** Smallest a character is scaled to before it is relocated (fraction of the frame's short side). */
export const CHARACTER_MIN_SIZE = 0.18

/**
 * One template per character position. Characters are imagery, not copy: they
 * may sit inside the platform's text-safe insets (Stories UI bands), keeping
 * only a small hard margin from the frame edge and clearing the copy, CTA and
 * logo. Each starts in its requested corner at a format-appropriate size and
 * SHRINKS (down to CHARACTER_MIN_SIZE) before it ever moves; a bottom corner
 * then tries the other bottom corner, a top corner the other top corner. It is
 * never parked next to the logo — a position that cannot fit is hidden (QC /
 * chat report it) rather than relocated beside the logo or onto the copy.
 */
function characterTemplates(f: Frame, ctx: LayoutContext, map: SlotMap): SlotMap {
  const { u } = f
  const short = Math.min(f.W, f.H)
  const m = CHARACTER_EDGE_MARGIN * short
  const aspect = Math.min(3, Math.max(0.25, ctx.characterAspect ?? 1))
  const aspectRatio = f.W / f.H
  const k = aspectRatio >= 2.6 ? 0.9 : aspectRatio >= 1.45 ? 0.44 : aspectRatio < 0.42 ? 0.5 : aspectRatio < 0.7 ? 0.34 : 0.36
  const copy = reservedBoxes(f, ctx, { ...map, logo: { ...(map.logo ?? { placement: HIDDEN_BOX(f) }), hidden: true } })
  const logo = templateBox(f, map.logo, { aspect: ctx.logoAspect ?? DEFAULT_LOGO_ASPECT })
  const gap = 0.02 * u
  // "Never next to the logo": a wide berth, not just non-overlap.
  const logoGap = 0.08 * short
  const clear = (box: Box) => !copy.some((r) => intersects(box, r, gap)) && !(logo && intersects(box, logo, logoGap))
  const area = { x: m, y: m, w: f.W - 2 * m, h: f.H - 2 * m }
  const cornerBox = (cx: number, cy: number, h: number): Box => {
    let w = h * aspect
    if (w > area.w * 0.46) {
      w = area.w * 0.46
      h = w / aspect
    }
    if (h > area.h * 0.92) {
      h = area.h * 0.92
      w = h * aspect
    }
    return { x: area.x + (area.w - w) * cx, y: area.y + (area.h - h) * cy, w, h }
  }
  const corner: Record<CharacterPosition, [number, number]> = { 'bottom-left': [0, 1], 'bottom-right': [1, 1], 'top-left': [0, 0], 'top-right': [1, 0], center: [0.5, 0.5] }
  const alternate: Record<CharacterPosition, CharacterPosition | null> = { 'bottom-left': 'bottom-right', 'bottom-right': 'bottom-left', 'top-left': 'top-right', 'top-right': 'top-left', center: null }
  const out: SlotMap = {}
  for (const position of CHARACTER_POSITIONS) {
    let found: Box | null = null
    for (const at of [position, alternate[position]]) {
      if (!at || found) continue
      const [cx, cy] = corner[at]
      // Shrink in place first: full size → the minimum, in small steps.
      const maxH = k * u
      const minH = Math.min(maxH, CHARACTER_MIN_SIZE * short)
      for (let h = maxH; h >= minH - 0.5; h -= Math.max(1, (maxH - minH) / 8)) {
        const box = cornerBox(cx, cy, h)
        if (clear(box)) {
          found = box
          break
        }
        if (maxH - minH < 1) break
      }
    }
    out[characterSlot(position)] = found ? { placement: f.boxFrame(found) } : { placement: HIDDEN_BOX(f), hidden: true }
  }
  return out
}

// ---------------------------------------------------------------------------
// Public API

/** Arrangements that don't read in a format fall back to one that does. */
export function resolveArrangement(ratioClass: RatioClass, requested: string | undefined, output: LayoutContext['output']): ArrangementId {
  const parsed = arrangementIdSchema.safeParse(requested)
  const id: ArrangementId = parsed.success ? parsed.data : 'edge'
  // Tiny leaderboards (320×50) have no room for a split panel.
  if (ratioClass === 'banner' && id === 'split' && output.height < 70) return 'edge'
  return id
}

/** Deterministic default for new masters: concept keywords, else a stable hash. */
export function pickArrangement(seed: { id: string; hints?: string }): ArrangementId {
  const hints = (seed.hints ?? '').toLowerCase()
  if (/\b(poster|oversized|typograph|type-led|bold type|huge type|big type|wordmark)\b/.test(hints)) return 'band'
  if (/\b(split|panel|half|side[- ]by[- ]side|two[- ]zone|block)\b/.test(hints)) return 'split'
  if (/\b(edge|corner|bleed|asymmetric|off-centre|off-center)\b/.test(hints)) return 'edge'
  let h = 2166136261
  for (let i = 0; i < seed.id.length; i++) h = Math.imul(h ^ seed.id.charCodeAt(i), 16777619) >>> 0
  return ARRANGEMENT_IDS[h % ARRANGEMENT_IDS.length]!
}

function hiddenDefaults(f: Frame): SlotMap {
  const hidden = { placement: HIDDEN_BOX(f), hidden: true }
  return {
    background: FULL_BLEED,
    footage: FULL_BLEED,
    glow: { ...hidden, shape: 'ellipse' },
    scrim: { ...hidden, shape: 'rect' },
    panel: { ...hidden, shape: 'rect' },
    ghost: { ...hidden, fontSize: 0.1, text: '', opacity: 0.07 },
    rule: { ...hidden, shape: 'rect' },
    hero: hidden,
    triangle: hidden,
    legal: { placement: f.safe(f.S.x + f.S.w, f.S.y, [1, 0], f.S.w * 0.4), fontSize: 0.016, align: 'right' },
    'dust-a': { ...hidden, hug: 'left' },
    'dust-b': { ...hidden, hug: 'right' },
    subhead: { ...hidden, fontSize: 0.04 },
    cta: { ...hidden, fontSize: 0.04 }
  }
}

/**
 * Every slot of one arrangement for one output. Always returns a template for
 * each slot in SLOT_ORDER (hidden where the arrangement doesn't use it), so
 * derivation and re-layout never leave a layer on a stale placement.
 */
function buildMap(ratioClass: RatioClass, id: ArrangementId, f: Frame, ctx: LayoutContext): SlotMap {
  const aspect = f.W / f.H
  if (ratioClass === 'banner' || aspect >= 2.6) return bannerRow(f, ctx, id)
  if (aspect >= 1.45) return (id === 'edge' ? edgeWide : id === 'split' ? splitWide : bandWide)(f, ctx, WIDE)
  const key = ratioClass === 'skyscraper' || aspect < 0.42 ? 'skyscraper' : ratioClass === 'tall' || aspect < 0.7 ? 'tall' : ratioClass === 'portrait' || aspect < 0.9 ? 'portrait' : 'square'
  return (id === 'edge' ? edgeUpright : id === 'split' ? splitUpright : bandUpright)(f, ctx, VERTICAL[key])
}

/** Re-express a template laid out against safe region `from` in terms of safe region `to` (same frame). */
function rebaseSafe(tpl: SlotTemplate, from: Region, to: Region, uFrom: number, uTo: number): SlotTemplate {
  const p = tpl.placement
  if (p.relativeTo === 'frame') return tpl
  const k = uFrom / uTo
  const px = from.x + p.anchor[0] * from.w + p.offset[0] * uFrom
  const py = from.y + p.anchor[1] * from.h + p.offset[1] * uFrom
  const size = p.size.basis === 'region'
    ? { basis: 'region' as const, w: (p.size.w * from.w) / to.w, ...(p.size.h !== undefined ? { h: (p.size.h * from.h) / to.h } : {}) }
    : p.size.basis === 'u'
      ? { basis: 'u' as const, w: p.size.w * k, ...(p.size.h !== undefined ? { h: p.size.h * k } : {}) }
      : p.size
  return {
    ...tpl,
    placement: { ...p, anchor: [(px - to.x) / to.w, (py - to.y) / to.h], offset: [0, 0], size },
    ...(tpl.fontSize !== undefined ? { fontSize: tpl.fontSize * k } : {}),
    ...(tpl.pill ? { pill: { paddingX: tpl.pill.paddingX * k, paddingY: tpl.pill.paddingY * k, radius: tpl.pill.radius * k } } : {})
  }
}

/**
 * Every slot of one arrangement for one output. Always returns a template for
 * each slot in SLOT_ORDER (hidden where the arrangement doesn't use it), so
 * derivation and re-layout never leave a layer on a stale placement.
 *
 * A character asked for in a BOTTOM corner owns that corner: when the copy
 * stack would fill it, the copy is laid out above a reserved band instead
 * (the user's art direction outranks the default copy position).
 */
export function arrangementSlots(ratioClass: RatioClass, arrangement: string, ctx: LayoutContext): SlotMap {
  const f = new Frame(ctx.output)
  const id = resolveArrangement(ratioClass, arrangement, ctx.output)
  const finish = (map: SlotMap): SlotMap => {
    const merged: SlotMap = { ...hiddenDefaults(f), ...map }
    const out: SlotMap = { ...merged, ...characterTemplates(f, ctx, merged) }
    // Scrims only earn their place over imagery.
    if (!ctx.hasImage && out.scrim && !out.scrim.hidden) out.scrim = { ...out.scrim, hidden: true }
    return out
  }
  const out = finish(buildMap(ratioClass, id, f, ctx))
  const bottom = (ctx.characterPositions ?? []).filter((p) => p === 'bottom-left' || p === 'bottom-right')
  const aspect = f.W / f.H
  if (!bottom.length || ratioClass === 'banner' || aspect >= 2.6 || aspect < 0.42) return out
  // Is the requested bottom corner already the character's (bottom edge within a small margin)?
  const inCorner = (map: SlotMap) => bottom.every((position) => {
    const b = templateBox(f, map[characterSlot(position)], { aspect: ctx.characterAspect ?? 1 })
    if (!b || f.S.y + f.S.h - (b.y + b.h) > 0.06 * f.u) return false
    return position === 'bottom-left' ? b.x - f.S.x < 0.06 * f.u : f.S.x + f.S.w - (b.x + b.w) < 0.06 * f.u
  })
  if (inCorner(out)) return out
  // Reserve a band at the bottom of the safe area for the character and lay the copy out above it.
  // Just enough room for a slightly-above-minimum character; it may also use the inset zone below the safe area.
  const short = Math.min(f.W, f.H)
  const insetBelow = Math.max(0, f.H - (f.S.y + f.S.h) - CHARACTER_EDGE_MARGIN * short)
  const band = Math.min(f.S.h * 0.4, Math.max(0, CHARACTER_MIN_SIZE * short * 1.25 + 0.03 * f.u - insetBelow))
  if (band <= 0) return out
  const [top, right, bottomInset, left] = ctx.output.safeArea
  const lifted = new Frame({ ...ctx.output, safeArea: [top, right, Math.min(0.6, bottomInset + band / f.H), left] }, f.u)
  const raw = buildMap(ratioClass, id, lifted, { ...ctx, output: { ...ctx.output, safeArea: [top, right, Math.min(0.6, bottomInset + band / f.H), left] } })
  const rebased: SlotMap = Object.fromEntries(Object.entries(raw).map(([slot, tpl]) => [slot, rebaseSafe(tpl, lifted.S, f.S, lifted.u, f.u)]))
  const liftedOut = finish(rebased)
  // Only when the headline still reads big (≥ 60% of its normal size).
  const headSize = (map: SlotMap) => (map.headline && !map.headline.hidden ? map.headline.fontSize ?? 0 : 0)
  // …and the lifted copy still clears the logo and stays inside the safe area.
  const clean = (map: SlotMap) => {
    const logo = templateBox(f, map.logo, { aspect: ctx.logoAspect ?? DEFAULT_LOGO_ASPECT })
    const copy = reservedBoxes(f, ctx, { ...map, logo: { ...map.logo!, hidden: true } })
    return copy.every((b) => b.y >= f.S.y - 1 && (!logo || !intersects(b, logo, 0.01 * f.u)))
  }
  return inCorner(liftedOut) && headSize(liftedOut) >= headSize(out) * 0.6 && clean(liftedOut) ? liftedOut : out
}

// ---------------------------------------------------------------------------
// Documents → context, and applying templates

function textOf(doc: CampaignComposition, role: string): VisualLayer | undefined {
  return doc.layers.find((l) => l.kind === 'text' && l.role === role && (l.slot ?? l.role) === role)
}

export function colorsFromDoc(doc: CampaignComposition): LayoutColors {
  const cta = textOf(doc, 'cta')
  const tri = doc.layers.find((l) => l.kind === 'shape' && l.role === 'triangle')
  const head = textOf(doc, 'headline')
  const accent =
    (cta?.kind === 'text' ? cta.style.background?.color : undefined) ??
    (tri?.kind === 'shape' ? tri.stroke ?? undefined : undefined) ??
    '#8B5CF6'
  return {
    background: doc.background,
    text: head?.kind === 'text' ? head.style.color : '#FFFFFF',
    accent
  }
}

export function contextFromDoc(doc: CampaignComposition, output: LayoutContext['output'] = doc.output): LayoutContext {
  const text = (role: string) => {
    const l = textOf(doc, role)
    return l?.kind === 'text' ? l.text : undefined
  }
  const font = (role: string, fallback: FontRef): FontRef => {
    const l = textOf(doc, role)
    return l?.kind === 'text' ? { family: l.style.fontFamily, weight: l.style.fontWeight } : fallback
  }
  const headFont = font('headline', { family: 'Inter', weight: 500 })
  const logo = doc.layers.find((l) => l.role === 'logo' && (l.kind === 'image' || l.kind === 'video'))
  const character = doc.layers.find((l) => l.role === 'character' && (l.kind === 'image' || l.kind === 'video'))
  return {
    output,
    texts: { headline: text('headline') ?? '', subhead: text('subhead'), cta: text('cta'), legal: text('legal') },
    fonts: { headline: headFont, body: font('subhead', headFont) },
    colors: colorsFromDoc(doc),
    hasImage: doc.layers.some((l) => (l.kind === 'image' || l.kind === 'video') && (l.role === 'background' || l.role === 'footage')),
    logoAspect: logo && (logo.kind === 'image' || logo.kind === 'video') ? logo.media.width / logo.media.height : null,
    characterAspect: character && (character.kind === 'image' || character.kind === 'video') ? character.media.width / character.media.height : null,
    characterPositions: doc.layers.filter((l) => l.role === 'character' && l.visible !== false).map((l) => characterPositionOf(l.slot)).filter((p): p is CharacterPosition => p !== null)
  }
}

export function slotOf(layer: Pick<VisualLayer, 'slot' | 'role'>): string {
  return layer.slot ?? layer.role
}

/** A character / mascot overlay layer on its corner slot (shared by buildComposition + the addOverlay op). */
export function characterLayer(id: string, name: string, media: MediaRef, slot: string, tpl: SlotTemplate): VisualLayer {
  return {
    id,
    name,
    role: 'character',
    slot,
    group: 'Characters',
    kind: 'image',
    visible: !tpl.hidden,
    locked: false,
    pinned: false,
    placement: structuredClone(tpl.placement),
    transform: { scale: 1, rotation: 0, opacity: 1 },
    tracks: [],
    media,
    fit: 'contain',
    focal: [0.5, 0.5]
  }
}

/** Create the structural layer for a slot (scrim / panel / rule / glow / ghost). */
export function structuralLayer(slot: StructuralSlot, tpl: SlotTemplate, colors: LayoutColors, headlineFont?: FontRef & { postscriptName?: string }): VisualLayer {
  const base = {
    id: slot,
    slot,
    visible: !tpl.hidden,
    locked: false,
    pinned: false,
    placement: structuredClone(tpl.placement),
    transform: { scale: 1, rotation: 0, opacity: tpl.opacity ?? 1 },
    tracks: [] as AnimationTrack[],
    group: 'Design'
  }
  if (slot === 'ghost') {
    return {
      ...base,
      name: 'Ghost word',
      role: 'ornament',
      kind: 'text',
      text: tpl.text ?? '',
      style: {
        fontFamily: headlineFont?.family ?? 'Inter',
        postscriptName: headlineFont?.postscriptName ?? 'Inter-Bold',
        fontWeight: headlineFont?.weight ?? 600,
        italic: false,
        fontSize: tpl.fontSize ?? 0.3,
        lineHeight: tpl.lineHeight ?? 1,
        tracking: tpl.tracking ?? -30,
        align: tpl.align ?? 'left',
        color: colors.text,
        uppercase: tpl.uppercase ?? true
      }
    }
  }
  const names: Record<Exclude<StructuralSlot, 'ghost'>, string> = { glow: 'Accent glow', scrim: 'Legibility scrim', panel: 'Brand panel', rule: 'Accent rule' }
  return {
    ...base,
    name: names[slot],
    role: 'ornament',
    kind: 'shape',
    shape: tpl.shape ?? 'rect',
    fill: tpl.fill ?? (slot === 'glow' ? glowFill(colors.accent) : slot === 'rule' ? colors.accent : slot === 'panel' ? panelFill(colors.background) : scrimFill(colors.background, 90)),
    stroke: null,
    strokeWidth: 0,
    cornerRadius: tpl.cornerRadius ?? 0
  }
}

function structuralFill(slot: StructuralSlot, tpl: SlotTemplate, colors: LayoutColors): ShapeFill | undefined {
  if (slot === 'glow') return tpl.fill ?? glowFill(colors.accent)
  if (slot === 'rule') return tpl.fill ?? colors.accent
  return tpl.fill
}

export function insertBySlotOrder(layers: VisualLayer[], layer: VisualLayer): VisualLayer[] {
  const rank = (l: VisualLayer) => SLOT_ORDER.indexOf(slotOf(l) as SlotId)
  const mine = rank(layer)
  let at = 0
  layers.forEach((l, i) => {
    const r = rank(l)
    if (r >= 0 && r <= mine) at = i + 1
  })
  const out = [...layers]
  out.splice(at, 0, layer)
  return out
}

export interface ApplySlotsOptions {
  /** Font-size ratio source: the templates the layer's current size came from. */
  previous: SlotMap | null
  respectPins: boolean
  /** Add missing structural layers (arrangement documents). */
  createStructure: boolean
  colors: LayoutColors
}

/**
 * Put every templated layer on its slot template. Content (text, media,
 * colours, user scale/opacity) is kept; a user font-size decision survives as
 * a ratio over the previous template. Pinned layers are left alone when
 * `respectPins`. Returns the new layers and the ids that were skipped.
 */
export function applySlots(doc: CampaignComposition, slots: SlotMap, options: ApplySlotsOptions): { layers: VisualLayer[]; skipped: string[] } {
  const skipped: string[] = []
  let layers: VisualLayer[] = doc.layers.map((layer) => {
    const slot = slotOf(layer)
    const tpl = slots[slot]
    if (!tpl) return layer
    if (options.respectPins && layer.pinned) {
      skipped.push(layer.id)
      return layer
    }
    const next: VisualLayer = structuredClone(layer)
    next.placement = structuredClone(tpl.placement)
    if (slot === 'logo' && next.group?.startsWith('Directed logo ')) next.placement = structuredClone(layer.placement)
    const structural = (STRUCTURAL_SLOTS as readonly string[]).includes(slot)
    // Hide what this arrangement doesn't use; re-show structure it uses and
    // anything only the PREVIOUS template had hidden (never a user's hide).
    if (tpl.hidden || next.group === 'Suppressed ornament') next.visible = false
    else if (structural || options.previous?.[slot]?.hidden) next.visible = true
    if (next.kind === 'text') {
      if (tpl.fontSize !== undefined) {
        const prev = options.previous?.[slot]?.fontSize
        let factor = prev ? layer.kind === 'text' ? layer.style.fontSize / prev : 1 : 1
        if (!Number.isFinite(factor) || Math.abs(factor - 1) < 0.002) factor = 1
        next.style.fontSize = Math.round(tpl.fontSize * factor * 1e6) / 1e6
      }
      if (tpl.align) next.style.align = tpl.align
      if (tpl.lineHeight !== undefined) next.style.lineHeight = tpl.lineHeight
      if (tpl.tracking !== undefined) next.style.tracking = tpl.tracking
      if (tpl.pill && next.style.background) next.style.background = { ...next.style.background, ...tpl.pill }
      if (slot === 'ghost' && tpl.text !== undefined) next.text = tpl.text
    }
    if (next.kind === 'shape') {
      if (structural) {
        const fill = structuralFill(slot as StructuralSlot, tpl, options.colors)
        if (fill !== undefined) next.fill = fill
        if (tpl.shape) next.shape = tpl.shape
      }
      if (tpl.strokeWidth !== undefined && next.role === 'triangle') next.strokeWidth = Math.round(tpl.strokeWidth * 1e6) / 1e6
    }
    if (next.kind === 'dust' && tpl.hug) next.hug = tpl.hug
    return next
  })
  if (options.createStructure) {
    const head = layers.find((l) => l.kind === 'text' && l.role === 'headline')
    const headFont = head?.kind === 'text' ? { family: head.style.fontFamily, weight: head.style.fontWeight, postscriptName: head.style.postscriptName } : undefined
    for (const slot of STRUCTURAL_SLOTS) {
      if (layers.some((l) => slotOf(l) === slot)) continue
      const tpl = slots[slot]
      if (!tpl) continue
      layers = insertBySlotOrder(layers, structuralLayer(slot, tpl, options.colors, headFont))
    }
  }
  return { layers, skipped }
}

/** Estimated frame rect of a visible layer (text height from the shared estimate). */
function estimatedRect(doc: CampaignComposition, id: string): Region | null {
  const base = resolveLayerBase(doc).find((l) => l.id === id)
  const layer = doc.layers.find((l) => l.id === id)
  if (!base || !layer || !layer.visible) return null
  if (base.kind === 'text' && layer.kind === 'text') {
    const padX = base.background?.paddingX ?? 0
    const padY = base.background?.paddingY ?? 0
    const n = estimateLines(base.text, { family: layer.style.fontFamily, weight: layer.style.fontWeight }, base.fontPx, Math.max(1, base.w - 2 * padX), layer.style.tracking).length
    return layerRect(base, n * base.lineHeightPx + 2 * padY)
  }
  return layerRect(base)
}

/**
 * Burned-in caption band for an arrangement video: the first zone whose
 * two-line caption box stays clear of the copy and the logo (above the copy
 * column, then the image side, then the frame top). Null = keep the legacy
 * placement (legacy documents, or nothing fits).
 */
export function captionPlacementFor(doc: CampaignComposition): LayerPlacement | null {
  if (!doc.arrangement || !doc.captions || doc.output.kind !== 'video') return null
  // Captions avoid character overlays too — unless that leaves no room; then a
  // caption pill over the character beats one over the copy.
  return captionPlacementAvoiding(doc, true) ?? captionPlacementAvoiding(doc, false)
}

function captionPlacementAvoiding(doc: CampaignComposition, avoidCharacters: boolean): LayerPlacement | null {
  if (!doc.captions) return null
  const S = safeOf(doc.output)
  const u = Math.min(S.w, S.h)
  const style = doc.captions.style
  const capH = 2 * style.fontSize * u * style.lineHeight + 2 * (style.background?.paddingY ?? 0) * u
  const copy = ['headline', 'subhead', 'cta', 'legal', 'rule'].map((id) => estimatedRect(doc, id)).filter((r): r is Region => r !== null)
  const logo = estimatedRect(doc, 'logo')
  const characters = avoidCharacters ? doc.layers.filter((l) => l.role === 'character').map((l) => estimatedRect(doc, l.id)).filter((r): r is Region => r !== null) : []
  // Kinetic beats (montage) are reserved too, so a caption never clips a beat word.
  const beats = doc.layers.filter((l) => l.slot === 'beat').map((l) => estimatedRect(doc, l.id)).filter((r): r is Region => r !== null)
  const reserved = [...(logo ? [...copy, logo] : copy), ...characters, ...beats]
  const copyTop = Math.min(...copy.map((r) => r.y), S.y + S.h)
  const gap = 0.035 * u
  const candidates: Array<{ cx: number; bottom: number; w: number }> = [
    { cx: S.x + S.w / 2, bottom: copyTop - gap, w: S.w * 0.9 },
    { cx: S.x + S.w * 0.75, bottom: S.y + S.h, w: S.w * 0.46 },
    { cx: S.x + S.w * 0.75, bottom: copyTop - gap, w: S.w * 0.46 },
    { cx: S.x + S.w / 2, bottom: (logo ? logo.y + logo.h : S.y) + gap + capH, w: S.w * 0.9 },
    // Below the copy column (copy pushed up by a character, or a short copy stack).
    { cx: S.x + S.w / 2, bottom: Math.max(...copy.map((r) => r.y + r.h), S.y) + gap + capH, w: S.w * 0.9 },
    { cx: S.x + S.w * 0.72, bottom: Math.max(...copy.map((r) => r.y + r.h), S.y) + gap + capH, w: S.w * 0.5 }
  ]
  for (const c of candidates) {
    const box: Region = { x: c.cx - c.w / 2, y: c.bottom - capH, w: c.w, h: capH }
    if (box.y < S.y - 1 || box.y + box.h > S.y + S.h + 1) continue
    if (reserved.some((r) => intersects(box, r, gap * 0.5))) continue
    return { anchor: [(c.cx - S.x) / S.w, (c.bottom - S.y) / S.h], offset: [0, 0], pivot: [0.5, 1], size: { basis: 'region', w: c.w / S.w }, relativeTo: 'safe' }
  }
  // Last resort: the free spot nearest the lower middle of the safe area.
  let best: { cx: number; bottom: number; w: number; d: number } | null = null
  for (const wf of [0.9, 0.62, 0.46]) {
    const w = S.w * wf
    for (let cx = S.x + w / 2; cx <= S.x + S.w - w / 2 + 0.5; cx += Math.max(4, (S.w - w) / 12)) {
      for (let bottom = S.y + capH; bottom <= S.y + S.h + 0.5; bottom += Math.max(4, S.h / 40)) {
        const box: Region = { x: cx - w / 2, y: bottom - capH, w, h: capH }
        if (reserved.some((r) => intersects(box, r, gap * 0.5))) continue
        const d = Math.hypot((cx - (S.x + S.w / 2)) / S.w, (bottom - (S.y + S.h * 0.75)) / S.h) + (0.9 - wf) * 0.3
        if (!best || d < best.d) best = { cx, bottom, w, d }
      }
    }
  }
  if (best) return { anchor: [(best.cx - S.x) / S.w, (best.bottom - S.y) / S.h], offset: [0, 0], pivot: [0.5, 1], size: { basis: 'region', w: best.w / S.w }, relativeTo: 'safe' }
  return null
}

export interface RelayoutResult {
  doc: CampaignComposition
  skipped: string[]
}

/**
 * Re-lay out a document with a named arrangement (setArrangement op): slot
 * placements + structure from the family templates, user content preserved.
 * `regenerate` rebuilds preset animation for the new geometry (injected so
 * this module stays independent of ops.ts).
 */
export function relayoutDocument(
  doc: CampaignComposition,
  arrangement: string,
  options: { respectPins: boolean; regenerate?: (doc: CampaignComposition, layer: VisualLayer) => AnimationTrack[] | null }
): RelayoutResult {
  const cls = doc.layoutFamily as RatioClass
  const ctx = contextFromDoc(doc)
  const id = resolveArrangement(cls, arrangement, doc.output)
  const slots = arrangementSlots(cls, id, ctx)
  const previous = doc.arrangement ? arrangementSlots(cls, doc.arrangement, ctx) : LAYOUT_FAMILIES[cls] ?? null
  const { layers, skipped } = applySlots(doc, slots, { previous, respectPins: options.respectPins, createStructure: true, colors: ctx.colors })
  let next = compositionSchema.parse({ ...doc, arrangement: id, layers })
  const captionAt = captionPlacementFor(next)
  if (captionAt && next.captions) next = compositionSchema.parse({ ...next, captions: { ...next.captions, placement: captionAt } })
  if (options.regenerate && next.output.kind === 'video') {
    const regenerated = next.layers.map((layer) => {
      const tracks = options.regenerate!(next, layer)
      return tracks ? { ...layer, tracks } : layer
    })
    next = compositionSchema.parse({ ...next, layers: regenerated })
  }
  return { doc: next, skipped }
}
