/**
 * campaign-composition-v1 — the canonical editable document for one campaign
 * deliverable (spec §5). Preview, PNG/JPEG/MP4 rendering and the PSD / After
 * Effects adapters all consume this document through `resolve.ts`; nothing
 * else is a source of layout truth.
 *
 * Units
 * - Geometry is stored as normalized design intent, not pixels. `resolve.ts`
 *   maps it onto a concrete output size + safe area. The layout unit `u` is the
 *   SHORT side of the safe region, so a logo sized 0.2u stays proportionate on
 *   1080×1920 and 1200×628 alike.
 * - `transform.scale` is a pure user multiplier on top of the layout size.
 *   "10% bigger" multiplies it once; layout never writes into it, so repeated
 *   re-layout never compounds an already-scaled pixel value.
 * - Time is seconds of composition time. Media source time is separate
 *   (`mediaIn`).
 *
 * Pure module: no Node imports (CLAUDE.md hard rule).
 */
import { z } from 'zod'
import { campaignDesignSchema } from './design'

export const COMPOSITION_SCHEMA = 'campaign-composition-v1' as const

const finite = z.number().refine(Number.isFinite, 'must be finite')
const unit = finite.min(0).max(1)
const vec2 = z.tuple([finite, finite])

export const layerRoleSchema = z.enum([
  'background',
  'footage',
  'hero',
  'product',
  /** Supplied character / mascot art placed as an overlay (corner slot). */
  'character',
  'logo',
  'headline',
  'subhead',
  'body',
  'cta',
  'legal',
  'caption',
  'triangle',
  'dust',
  'ornament',
  'other'
])
export type LayerRole = z.infer<typeof layerRoleSchema>

export const mediaRefSchema = z.object({
  assetId: z.string().min(1),
  revisionId: z.string().min(1),
  /** Intrinsic pixel size of the referenced revision (needed for aspect). */
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  /** Shared-library origin when adopted from the brand library (A10). */
  libraryRevisionId: z.string().optional()
})
export type MediaRef = z.infer<typeof mediaRefSchema>

/** Where the layer's pivot lands, relative to the safe region. */
export const placementSchema = z.object({
  /** 0..1 across the safe region (0,0 = top-left, 1,1 = bottom-right). */
  anchor: vec2,
  /** Extra offset in layout units `u` (short side of the safe region). */
  offset: vec2.default([0, 0]),
  /** 0..1 within the layer's own box; the point placed at `anchor`. */
  pivot: vec2.default([0.5, 0.5]),
  /**
   * Box size. `basis` picks what `w`/`h` are fractions of:
   *   'u'      — short side of the safe region
   *   'region' — w of region width, h of region height
   *   'frame'  — full output frame (backgrounds: w=h=1 with fit 'cover')
   * Omit `h` to derive it from intrinsic media aspect (or text layout).
   */
  size: z.object({
    basis: z.enum(['u', 'region', 'frame']),
    w: finite.positive(),
    h: finite.positive().optional()
  }),
  /** Frame-relative layers ignore the safe area (full-bleed backgrounds). */
  relativeTo: z.enum(['safe', 'frame']).default('safe')
})
export type LayerPlacement = z.infer<typeof placementSchema>

export const transformSchema = z.object({
  /** User multiplier on the layout size (scoped edits multiply this). */
  scale: finite.positive().default(1),
  rotation: finite.default(0),
  opacity: unit.default(1)
})
export type LayerTransform = z.infer<typeof transformSchema>

/**
 * Easing vocabulary. The first four are the original set; the rest adapt the
 * HyperFrames / GSAP motion vocabulary (Apache-2.0, see THIRD_PARTY_NOTICES):
 * `.out` to enter, `.in` to exit, `.inOut` to move between positions, and a
 * closed-form (seek-safe) damped spring.
 */
export const easingSchema = z.enum([
  'linear',
  'easeIn',
  'easeOut',
  'easeInOut',
  'power2Out',
  'power3Out',
  'power4Out',
  'expoOut',
  'power2In',
  'power3In',
  'expoIn',
  'sineInOut',
  'power2InOut',
  'spring'
])
export type Easing = z.infer<typeof easingSchema>

/**
 * Animated properties are expressed as deltas/multipliers over the resolved
 * static geometry so one animation reads correctly at every output size:
 *   dx / dy     — added offset, fraction of FRAME width / height
 *   scale       — multiplier on the resolved scale
 *   rotation    — degrees added
 *   opacity     — multiplier on the resolved opacity
 */
export const animatedPropertySchema = z.enum(['dx', 'dy', 'scale', 'rotation', 'opacity'])
export type AnimatedProperty = z.infer<typeof animatedPropertySchema>

export const keyframeSchema = z.object({
  t: finite.min(0),
  value: finite,
  /** Easing of the segment LEAVING this key. */
  easing: easingSchema.default('easeOut')
})
export type Keyframe = z.infer<typeof keyframeSchema>

export const trackSchema = z.object({
  property: animatedPropertySchema,
  keys: z.array(keyframeSchema).min(1),
  /** Which preset/op wrote the track, so a later preset replaces it. */
  source: z.string().optional()
})
export type AnimationTrack = z.infer<typeof trackSchema>

export const textStyleSchema = z.object({
  fontFamily: z.string().min(1),
  /** Exact PostScript name used by PSD/AE; renderer uses family + weight. */
  postscriptName: z.string().min(1),
  fontWeight: z.number().int().min(100).max(900).default(500),
  italic: z.boolean().default(false),
  /** Font size in layout units `u`. */
  fontSize: finite.positive(),
  lineHeight: finite.positive().default(1.1),
  /** Tracking in em/1000 (Photoshop/AE tracking units). */
  tracking: finite.default(0),
  align: z.enum(['left', 'center', 'right']).default('center'),
  color: z.string().min(1),
  uppercase: z.boolean().default(false),
  /** Outline around the glyphs (outside), width in layout units `u`. */
  stroke: z.object({ color: z.string().min(1), width: finite.positive() }).optional(),
  /** Drop shadow, Photoshop semantics: light angle (deg), distance/size in `u`. */
  shadow: z
    .object({
      color: z.string().min(1),
      opacity: unit,
      angle: finite.default(120),
      distance: finite.min(0),
      size: finite.min(0)
    })
    .optional(),
  /** Optional pill/box behind the text (CTA buttons). */
  background: z
    .object({
      color: z.string().min(1),
      paddingX: finite.min(0),
      paddingY: finite.min(0),
      radius: finite.min(0)
    })
    .optional()
})
export type TextStyle = z.infer<typeof textStyleSchema>

const layerBase = {
  id: z.string().min(1),
  name: z.string().min(1),
  role: layerRoleSchema,
  /** Layout-template slot (defaults to role) — e.g. 'dust-a' / 'dust-b'. */
  slot: z.string().optional(),
  visible: z.boolean().default(true),
  locked: z.boolean().default(false),
  /** Named group for PSD folders / AE naming. Flat transforms (no nesting). */
  group: z.string().optional(),
  placement: placementSchema,
  transform: transformSchema.default({ scale: 1, rotation: 0, opacity: 1 }),
  tracks: z.array(trackSchema).default([]),
  /** Visible window in composition seconds; omitted = whole duration. */
  timing: z.object({ start: finite.min(0), end: finite.positive() }).optional(),
  /** Manual per-deliverable exception; later scoped edits report, not erase it. */
  pinned: z.boolean().default(false)
}

export const imageLayerSchema = z.object({
  ...layerBase,
  kind: z.literal('image'),
  media: mediaRefSchema,
  fit: z.enum(['contain', 'cover']).default('contain'),
  /** Crop focal point for 'cover' (0..1 of source). */
  focal: vec2.default([0.5, 0.5])
})

export const videoLayerSchema = z.object({
  ...layerBase,
  kind: z.literal('video'),
  media: mediaRefSchema,
  fit: z.enum(['contain', 'cover']).default('cover'),
  focal: vec2.default([0.5, 0.5]),
  /** Source time at composition time `timing.start` (or 0). */
  mediaIn: finite.min(0).default(0),
  mediaDuration: finite.positive(),
  /** Still used when this layer is adapted into a static deliverable. */
  poster: mediaRefSchema.optional(),
  /** Keep the clip's own audio? Default off: VO/music are separate stems. */
  useOwnAudio: z.boolean().default(false)
})

export const textLayerSchema = z.object({
  ...layerBase,
  kind: z.literal('text'),
  text: z.string(),
  style: textStyleSchema
})

/** '#rrggbb' or '#rrggbbaa' — gradient stops need an explicit, parseable color. */
const hexColor = z.string().regex(/^#(?:[\da-f]{6}|[\da-f]{8})$/i, 'expected #rrggbb or #rrggbbaa')

export const gradientStopSchema = z.object({ at: unit, color: hexColor })
export type GradientStop = z.infer<typeof gradientStopSchema>

/**
 * Gradient fills (scrims, glows, brand panels). Coordinates are layer-local so
 * a gradient reads the same at every output size:
 *   linear — `angle` in degrees, 0 = left→right, 90 = top→bottom (screen y down);
 *            the gradient spans the box's projection on that direction.
 *   radial — `center` 0..1 of the box; `radius` scales the box's half size
 *            (1 = touches the box edges; the ellipse follows the box aspect).
 */
export const gradientFillSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('linear'),
    angle: finite,
    stops: z.array(gradientStopSchema).min(2).max(8)
  }),
  z.object({
    kind: z.literal('radial'),
    center: z.tuple([unit, unit]).default([0.5, 0.5]),
    radius: finite.positive().max(4).default(1),
    stops: z.array(gradientStopSchema).min(2).max(8)
  })
])
export type GradientFill = z.infer<typeof gradientFillSchema>
export const shapeFillSchema = z.union([z.string(), gradientFillSchema]).nullable()
export type ShapeFill = z.infer<typeof shapeFillSchema>

export const shapeLayerSchema = z.object({
  ...layerBase,
  kind: z.literal('shape'),
  shape: z.enum(['rect', 'ellipse', 'triangle']),
  fill: shapeFillSchema,
  stroke: z.string().nullable().default(null),
  /** Stroke width in layout units `u`. */
  strokeWidth: finite.min(0).default(0),
  cornerRadius: finite.min(0).default(0)
})

/**
 * fal glitch dust (brand guide p.30): square nodes of ONE consistent size per
 * composition, mostly one color with occasional secondary nodes, clustered
 * and tapering into open space. Deterministic from `seed` — never wall-clock.
 */
export const dustLayerSchema = z.object({
  ...layerBase,
  kind: z.literal('dust'),
  seed: z.number().int(),
  /** Node edge in layout units `u`. */
  nodeSize: finite.positive(),
  count: z.number().int().min(1).max(4000),
  color: z.string().min(1),
  secondaryColor: z.string().nullable().default(null),
  secondaryRatio: unit.default(0.08),
  /** Cluster falloff: 0 = uniform, 1 = tight at the box's pivot side. */
  taper: unit.default(0.7),
  /** Which box edge the cluster hugs before tapering into open space. */
  hug: z.enum(['left', 'right', 'top', 'bottom', 'center']).default('left')
})

export const visualLayerSchema = z.discriminatedUnion('kind', [
  imageLayerSchema,
  videoLayerSchema,
  textLayerSchema,
  shapeLayerSchema,
  dustLayerSchema
])
export type VisualLayer = z.infer<typeof visualLayerSchema>
export type ImageLayer = z.infer<typeof imageLayerSchema>
export type VideoLayer = z.infer<typeof videoLayerSchema>
export type TextLayer = z.infer<typeof textLayerSchema>
export type ShapeLayer = z.infer<typeof shapeLayerSchema>
export type DustLayer = z.infer<typeof dustLayerSchema>
export type LayerKind = VisualLayer['kind']

export const audioRoleSchema = z.enum(['vo', 'music', 'sfx'])
export type AudioRole = z.infer<typeof audioRoleSchema>

export const audioItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  role: audioRoleSchema,
  media: mediaRefSchema.omit({ width: true, height: true }).extend({
    durationSec: finite.positive()
  }),
  start: finite.min(0),
  mediaIn: finite.min(0).default(0),
  duration: finite.positive(),
  gainDb: finite.min(-60).max(12).default(0),
  fadeIn: finite.min(0).default(0),
  fadeOut: finite.min(0).default(0),
  muted: z.boolean().default(false)
})
export type AudioItem = z.infer<typeof audioItemSchema>

export const captionSegmentSchema = z.object({
  start: finite.min(0),
  end: finite.positive(),
  text: z.string().min(1)
})
export type CaptionSegment = z.infer<typeof captionSegmentSchema>

export const captionsSchema = z.object({
  /** Timings from transcription of the approved VO revision, never uniform. */
  segments: z.array(captionSegmentSchema),
  sourceAudioRevisionId: z.string().nullable(),
  burnIn: z.boolean().default(true),
  style: textStyleSchema,
  /** Normalized placement of the caption band. */
  placement: placementSchema
})
export type Captions = z.infer<typeof captionsSchema>

export const outputSpecSchema = z.object({
  kind: z.enum(['static', 'video']),
  width: z.number().int().min(16).max(8192),
  height: z.number().int().min(16).max(8192),
  fps: z.number().int().min(1).max(120).default(30),
  /** Seconds; statics use 0. */
  duration: finite.min(0).default(0),
  /** Safe-area insets as fractions of the frame (top, right, bottom, left). */
  safeArea: z.tuple([unit, unit, unit, unit]).default([0.05, 0.05, 0.05, 0.05])
})
export type OutputSpec = z.infer<typeof outputSpecSchema>

export const compositionSchema = z
  .object({
    schema: z.literal(COMPOSITION_SCHEMA),
    id: z.string().min(1),
    deliverableId: z.string().min(1),
    layoutFamily: z.string().min(1),
    /**
     * Named arrangement of the layout family (`arrangements.ts`: edge / split /
     * band). Optional so documents written before arrangements existed still
     * parse; absent = the legacy centred-stack family template.
     */
    arrangement: z.string().min(1).optional(),
    output: outputSpecSchema,
    background: z.string().default('#000000'),
    /** Bottom → top. */
    layers: z.array(visualLayerSchema),
    audio: z.array(audioItemSchema).default([]),
    captions: captionsSchema.nullable().default(null),
    /** Upstream revisions this document was derived from (stale detection). */
    dependsOn: z
      .object({
        masterDocumentId: z.string().nullable(),
        masterRevision: z.number().int().nullable()
      })
      .default({ masterDocumentId: null, masterRevision: null }),
    /**
     * campaign-design-v1 master design (HyperFrames route, `design.ts`). When
     * present it is the source of truth and `layers` is empty; the document
     * still carries revisions / change sets / approval unchanged.
     */
    design: campaignDesignSchema.optional()
  })
  .superRefine((doc, ctx) => {
    const ids = new Set<string>()
    for (const layer of [...doc.layers, ...doc.audio]) {
      if (ids.has(layer.id)) {
        ctx.addIssue({ code: 'custom', message: `duplicate layer id ${layer.id}` })
      }
      ids.add(layer.id)
    }
    if (doc.output.kind === 'static') {
      for (const layer of doc.layers) {
        if (layer.tracks.length > 0) {
          ctx.addIssue({ code: 'custom', message: `static layer ${layer.id} has animation` })
        }
        if (layer.kind === 'video') {
          ctx.addIssue({ code: 'custom', message: `static document has video layer ${layer.id}` })
        }
      }
      if (doc.audio.length > 0) {
        ctx.addIssue({ code: 'custom', message: 'static document has audio' })
      }
    } else if (doc.output.duration <= 0) {
      ctx.addIssue({ code: 'custom', message: 'video document needs a positive duration' })
    }
  })
export type CampaignComposition = z.infer<typeof compositionSchema>
export type CampaignCompositionInput = z.input<typeof compositionSchema>

export function parseComposition(value: unknown): CampaignComposition {
  return compositionSchema.parse(value)
}

/** Stable JSON (sorted keys) for content hashing / byte-identity checks. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value))
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key]
      if (v !== undefined) out[key] = sortKeys(v)
    }
    return out
  }
  return value
}

/** FNV-1a 64-bit hex over canonical JSON — pure, deterministic. */
export function contentHash(value: unknown): string {
  const text = canonicalJson(value)
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}
