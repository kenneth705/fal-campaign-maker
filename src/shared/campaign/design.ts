/**
 * campaign-design-v1 — declarative master design compiled to a HyperFrames
 * composition by `design-compile.ts`.
 *
 * The model (Opus) writes THIS JSON, never HTML/CSS/JS (CLAUDE.md: no
 * model-produced code execution). Every string that reaches CSS is matched
 * against a whitelist grammar here; the compiler only ever emits validated
 * numbers, enum-mapped strings and escaped text.
 *
 * Units
 * - `box` is percent of the frame: x/w of width, y/h of height. The base box
 *   is the SETTLED state (the static ad, and the video after entrances).
 * - fontSize / padding / borderRadius are percent of the frame's min side
 *   (they compile to `cqmin`, with `container-type: size` on the root).
 * - Time is composition seconds, absolute (motion.start/end, enter.at,
 *   exit.at, keyframes[].t, audio.start).
 * - Keyframe x/y are offsets in percent of frame width/height from the base
 *   box; scale is a multiplier; rotation is added degrees; opacity multiplies
 *   the base opacity.
 *
 * Stored as the optional `design` field of campaign-composition-v1 (with
 * `layers: []`), so revisions / change sets / undo / approval are unchanged.
 *
 * Pure module: no Node imports.
 */
import { z } from 'zod'

export const DESIGN_FORMAT = 'campaign-design-v1' as const

// ---------------------------------------------------------------------------
// Primitives

const finite = z.number().refine(Number.isFinite, 'must be finite')
const seconds = finite.min(0).max(600)

/** Layer / audio / brief ids: lower-case slug, safe as a DOM id fragment. */
export const designSlugSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,47}$/, 'id must be a lower-case slug (a-z, 0-9, -)')

/** Revision ids only — media is never referenced by URL. */
export const revisionIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/, 'revisionId must be [A-Za-z0-9_-]')

/** Substrings that never belong in a design string, whatever the field. */
const FORBIDDEN = /url\(|@|expression|javascript:|;|<|>|\\|\/\*|\*\/|[{}]|!important/i

const safe = (re: RegExp, label: string) =>
  z
    .string()
    .max(400)
    .refine((s) => !FORBIDDEN.test(s), `${label} contains a forbidden token`)
    .refine((s) => re.test(s.trim()), `${label} is not in the allowed form`)

const NUM = String.raw`-?(?:\d+(?:\.\d+)?|\.\d+)`
const PCT = String.raw`(?:\d+(?:\.\d+)?|\.\d+)%?`
const HEX = String.raw`#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})`
const FUNC = String.raw`(?:rgba?|hsla?)\(\s*${NUM}(?:deg)?%?\s*(?:,\s*|\s+)${PCT}\s*(?:,\s*|\s+)${PCT}\s*(?:(?:,|\/)\s*${PCT}\s*)?\)`
const NAMED = String.raw`transparent|white|black|currentColor`
const COLOR = String.raw`(?:${HEX}|${FUNC}|${NAMED})`
const COLOR_RE = new RegExp(`^${COLOR}$`)
const STOP = String.raw`${COLOR}(?:\s+${NUM}%)?`
const GRADIENT_RE = new RegExp(
  String.raw`^linear-gradient\(\s*(?:${NUM}deg\s*,\s*)?${STOP}(?:\s*,\s*${STOP}){1,7}\s*\)$`
)
const LEN = String.raw`${NUM}(?:px|em|cqmin)?`
const SHADOW = String.raw`(?:inset\s+)?${LEN}\s+${LEN}(?:\s+${LEN}){0,2}\s+${COLOR}`
const SHADOW_RE = new RegExp(String.raw`^${SHADOW}(?:\s*,\s*${SHADOW}){0,2}$`)
const POS = String.raw`(?:${NUM}%|left|center|right|top|bottom)`
const OBJECT_POSITION_RE = new RegExp(String.raw`^${POS}(?:\s+${POS})?$`)

export const designColorSchema = safe(COLOR_RE, 'color')
export const designBackgroundSchema = z.union([designColorSchema, safe(GRADIENT_RE, 'background')])

export const GENERIC_FONT_FAMILIES = ['sans-serif', 'serif', 'monospace', 'system-ui', 'cursive'] as const
export const fontFamilyNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/, 'font family must be letters, digits, space, _ or -')

// ---------------------------------------------------------------------------
// Fonts

export const designFontSchema = z.union([
  z
    .object({
      family: fontFamilyNameSchema,
      revisionId: revisionIdSchema,
      weight: z.number().int().min(100).max(900).optional(),
      style: z.enum(['normal', 'italic']).optional()
    })
    .strict(),
  z.object({ family: fontFamilyNameSchema, system: z.literal(true) }).strict()
])
export type DesignFont = z.infer<typeof designFontSchema>

// ---------------------------------------------------------------------------
// Geometry + style

export const designBoxSchema = z
  .object({
    x: finite.min(-50).max(150),
    y: finite.min(-50).max(150),
    w: finite.gt(0).max(200),
    h: finite.gt(0).max(200)
  })
  .strict()
export type DesignBox = z.infer<typeof designBoxSchema>

const paddingSchema = z.union([
  finite.min(0).max(50),
  z.tuple([finite.min(0).max(50), finite.min(0).max(50)]),
  z.tuple([finite.min(0).max(50), finite.min(0).max(50), finite.min(0).max(50), finite.min(0).max(50)])
])

export const designStyleSchema = z
  .object({
    fontFamily: fontFamilyNameSchema.optional(),
    fontWeight: z.number().int().min(100).max(900).optional(),
    /** % of frame min side → cqmin. */
    fontSize: finite.gt(0).max(60).optional(),
    lineHeight: finite.min(0.5).max(3).optional(),
    /** em. */
    letterSpacing: finite.min(-0.5).max(1).optional(),
    textTransform: z.enum(['none', 'uppercase', 'lowercase', 'capitalize']).optional(),
    textAlign: z.enum(['left', 'center', 'right']).optional(),
    verticalAlign: z.enum(['top', 'middle', 'bottom']).optional(),
    color: designColorSchema.optional(),
    background: designBackgroundSchema.optional(),
    /** % of frame min side → cqmin (a large value makes a pill). */
    borderRadius: finite.min(0).max(100).optional(),
    /** % of frame min side → cqmin; one value, [v, h] or [t, r, b, l]. */
    padding: paddingSchema.optional(),
    textShadow: safe(SHADOW_RE, 'textShadow').optional(),
    boxShadow: safe(SHADOW_RE, 'boxShadow').optional(),
    mixBlendMode: z
      .enum([
        'normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge', 'color-burn',
        'soft-light', 'hard-light', 'difference', 'exclusion', 'luminosity'
      ])
      .optional(),
    objectPosition: safe(OBJECT_POSITION_RE, 'objectPosition').optional()
  })
  .strict()
export type DesignStyle = z.infer<typeof designStyleSchema>

// ---------------------------------------------------------------------------
// Motion

export const DESIGN_EASES = ['linear', 'in', 'out', 'in-out', 'expo-out', 'back-out', 'elastic-out', 'circ-out'] as const
export const designEaseSchema = z.enum(DESIGN_EASES)
export type DesignEase = z.infer<typeof designEaseSchema>

export const ENTER_PRESETS = [
  'fade', 'rise', 'slide-left', 'slide-right', 'slide-up', 'scale-in', 'pop', 'wipe', 'blur-in', 'type-on', 'none'
] as const
export const EXIT_PRESETS = [
  'fade', 'sink', 'slide-left', 'slide-right', 'slide-down', 'scale-out', 'pop-out', 'wipe', 'blur-out', 'none'
] as const

export const enterSchema = z
  .object({
    preset: z.enum(ENTER_PRESETS),
    at: seconds,
    dur: finite.gt(0).max(30),
    ease: designEaseSchema.default('out')
  })
  .strict()
export const exitSchema = z
  .object({
    preset: z.enum(EXIT_PRESETS),
    at: seconds,
    dur: finite.gt(0).max(30),
    ease: designEaseSchema.default('in')
  })
  .strict()
export type DesignEnter = z.infer<typeof enterSchema>
export type DesignExit = z.infer<typeof exitSchema>

export const keyframeSchema = z
  .object({
    t: seconds,
    x: finite.min(-200).max(200).optional(),
    y: finite.min(-200).max(200).optional(),
    scale: finite.min(0).max(10).optional(),
    rotation: finite.min(-720).max(720).optional(),
    opacity: finite.min(0).max(1).optional(),
    ease: designEaseSchema.optional()
  })
  .strict()
export type DesignKeyframe = z.infer<typeof keyframeSchema>

export const layerMotionSchema = z
  .object({
    start: seconds,
    end: seconds,
    enter: enterSchema.optional(),
    exit: exitSchema.optional(),
    keyframes: z.array(keyframeSchema).max(32).optional(),
    loop: z.enum(['none', 'pulse', 'float']).optional()
  })
  .strict()
  .superRefine((m, ctx) => {
    if (m.end <= m.start) ctx.addIssue({ code: 'custom', message: 'motion.end must be after motion.start' })
    if (m.keyframes) {
      for (let i = 1; i < m.keyframes.length; i += 1) {
        if (m.keyframes[i]!.t < m.keyframes[i - 1]!.t) {
          ctx.addIssue({ code: 'custom', message: 'keyframes must be sorted by t' })
          break
        }
      }
    }
  })
export type LayerMotion = z.infer<typeof layerMotionSchema>

// ---------------------------------------------------------------------------
// Layers

export const DESIGN_FAMILIES = ['square', 'tall', 'landscape'] as const
export const designFamilySchema = z.enum(DESIGN_FAMILIES)
export type DesignFamily = z.infer<typeof designFamilySchema>

export const designLayerRoleSchema = z.enum([
  'headline', 'subhead', 'cta', 'logo', 'character', 'plate', 'footage', 'shape', 'image', 'caption', 'badge', 'other'
])
export type DesignLayerRole = z.infer<typeof designLayerRoleSchema>

/**
 * Media reference. `pending: true` is a placeholder while a plate / media slot
 * is still generating (revisionId may be absent then); `slot` ties it to a
 * `plateBriefs` / `mediaSlots` id.
 */
export const designSrcSchema = z
  .object({
    revisionId: revisionIdSchema.optional(),
    pending: z.boolean().optional(),
    slot: designSlugSchema.optional()
  })
  .strict()
  .refine((s) => s.revisionId !== undefined || s.pending === true, 'src needs a revisionId unless pending')
export type DesignSrc = z.infer<typeof designSrcSchema>

export const designLayerSchema = z
  .object({
    id: designSlugSchema,
    role: designLayerRoleSchema,
    kind: z.enum(['text', 'image', 'video', 'shape']),
    z: z.number().int().min(-1000).max(1000),
    box: designBoxSchema,
    rotation: finite.min(-360).max(360).default(0),
    opacity: finite.min(0).max(1).default(1),
    visible: z.boolean().default(true),
    text: z.string().max(2000).optional(),
    src: designSrcSchema.optional(),
    fit: z.enum(['cover', 'contain']).default('cover'),
    style: designStyleSchema.default({}),
    motion: layerMotionSchema.optional(),
    /**
     * A video layer's own sound (footage / gameplay clips). Absent = the
     * default mix (footage plays its audio at CLIP_SOUND_DEFAULT, ducked
     * under the voiceover); character / overlay clips are always silent
     * (their voice, if any, is the VO track).
     */
    sound: z.object({ volume: finite.min(0).max(1.5).optional(), muted: z.boolean().optional() }).strict().optional(),
    /** Families (square / tall / landscape) or placement ids that omit this layer. */
    hiddenPlacements: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)).max(32).optional()
  })
  .strict()
  .superRefine((l, ctx) => {
    if (l.kind === 'text' && l.text === undefined) ctx.addIssue({ code: 'custom', message: `text layer ${l.id} has no text` })
    if (l.kind !== 'text' && l.text !== undefined) ctx.addIssue({ code: 'custom', message: `${l.kind} layer ${l.id} cannot have text` })
    if ((l.kind === 'image' || l.kind === 'video') && !l.src) ctx.addIssue({ code: 'custom', message: `${l.kind} layer ${l.id} needs src` })
    if ((l.kind === 'text' || l.kind === 'shape') && l.src) ctx.addIssue({ code: 'custom', message: `${l.kind} layer ${l.id} cannot have src` })
  })
export type DesignLayer = z.infer<typeof designLayerSchema>
export type DesignLayerInput = z.input<typeof designLayerSchema>

// ---------------------------------------------------------------------------
// Audio, variants, briefs

export const designAudioSchema = z
  .object({
    id: designSlugSchema,
    role: z.enum(['vo', 'music', 'sfx']),
    revisionId: revisionIdSchema,
    start: seconds.default(0),
    volume: finite.min(0).max(1.5).default(1),
    fadeIn: finite.min(0).max(30).default(0),
    fadeOut: finite.min(0).max(30).default(0),
    /** Seconds into the source file. */
    trimIn: finite.min(0).max(3600).optional(),
    /** Seconds of source played from trimIn (known media length; footage ducking window). */
    duration: finite.gt(0).max(3600).optional()
  })
  .strict()
export type DesignAudio = z.infer<typeof designAudioSchema>
export type DesignAudioInput = z.input<typeof designAudioSchema>

const frameSize = { width: z.number().int().min(16).max(8192), height: z.number().int().min(16).max(8192) }

export const variantLayerOverrideSchema = z
  .object({
    box: designBoxSchema.partial().optional(),
    fontSize: finite.gt(0).max(60).optional(),
    visible: z.boolean().optional(),
    rotation: finite.min(-360).max(360).optional()
  })
  .strict()
export type VariantLayerOverride = z.infer<typeof variantLayerOverrideSchema>

export const designVariantSchema = z
  .object({ ...frameSize, layers: z.record(designSlugSchema, variantLayerOverrideSchema).default({}) })
  .strict()
export type DesignVariant = z.infer<typeof designVariantSchema>

export const plateBriefSchema = z
  .object({
    id: designSlugSchema,
    family: designFamilySchema,
    prompt: z.string().min(1).max(4000),
    /** Areas the plate must keep calm for copy, in frame percent. */
    copyZones: z.array(designBoxSchema).max(8).default([]),
    aspect: z.string().regex(/^\d{1,5}:\d{1,5}$/, 'aspect like 16:9')
  })
  .strict()
export type PlateBrief = z.infer<typeof plateBriefSchema>

// ---------------------------------------------------------------------------
// Design

export const campaignDesignSchema = z
  .object({
    format: z.literal(DESIGN_FORMAT),
    /** The visual argument, e.g. "product-as-hero split proof". */
    mechanism: z.string().min(1).max(200),
    seed: z.number().int().min(0).max(2 ** 31 - 1),
    fps: z.number().int().min(1).max(120).default(30),
    /** Video length in seconds; the static uses the settled state. */
    duration: finite.gt(0).max(600),
    background: z.object({ color: designColorSchema }).strict(),
    base: z.object(frameSize).strict(),
    fonts: z.array(designFontSchema).max(16).default([]),
    layers: z.array(designLayerSchema).max(64),
    audio: z.array(designAudioSchema).max(16).default([]),
    variants: z
      .object({
        square: designVariantSchema.optional(),
        tall: designVariantSchema.optional(),
        landscape: designVariantSchema.optional()
      })
      .strict()
      .default({}),
    plateBriefs: z.array(plateBriefSchema).max(16).default([]),
    /** Slot id → filled revisionId (null while generating). */
    mediaSlots: z.record(designSlugSchema, revisionIdSchema.nullable()).default({})
  })
  .strict()
  .superRefine((d, ctx) => {
    const ids = new Set<string>()
    for (const item of [...d.layers, ...d.audio]) {
      if (ids.has(item.id)) ctx.addIssue({ code: 'custom', message: `duplicate id ${item.id}` })
      ids.add(item.id)
    }
    const families = new Set<string>([...GENERIC_FONT_FAMILIES, ...d.fonts.map((f) => f.family)])
    for (const layer of d.layers) {
      const family = layer.style.fontFamily
      if (family && !families.has(family)) {
        ctx.addIssue({ code: 'custom', message: `layer ${layer.id} uses undeclared font ${family}` })
      }
    }
    const layerIds = new Set(d.layers.map((l) => l.id))
    for (const [family, variant] of Object.entries(d.variants)) {
      for (const id of Object.keys(variant?.layers ?? {})) {
        if (!layerIds.has(id)) ctx.addIssue({ code: 'custom', message: `variant ${family} overrides unknown layer ${id}` })
      }
    }
  })
export type CampaignDesign = z.infer<typeof campaignDesignSchema>
export type CampaignDesignInput = z.input<typeof campaignDesignSchema>

export function parseDesign(value: unknown): CampaignDesign {
  return campaignDesignSchema.parse(value)
}

// ---------------------------------------------------------------------------
// Variants

/** Aspect → design family (4:5 counts as square). */
export function familyFor(width: number, height: number): DesignFamily {
  const r = width / height
  if (r < 0.8) return 'tall'
  if (r <= 1.25) return 'square'
  return 'landscape'
}

/**
 * Flatten one family's variant onto the base design: frame size becomes the
 * variant's, per-layer overrides are merged, layers hidden for that family
 * (or `placementId`) are made invisible, and `variants` is emptied. Without a
 * variant for `family` the base layout is returned (hidden-placement rules
 * still apply).
 */
export function resolveVariant(design: CampaignDesign, family: DesignFamily, placementId?: string): CampaignDesign {
  const variant = design.variants[family]
  const layers = design.layers.map((layer) => {
    const o = variant?.layers[layer.id]
    const hidden = layer.hiddenPlacements?.some((p) => p === family || p === placementId) ?? false
    const next: DesignLayer = {
      ...layer,
      box: o?.box ? { ...layer.box, ...o.box } : layer.box,
      rotation: o?.rotation ?? layer.rotation,
      visible: hidden ? false : (o?.visible ?? layer.visible),
      style: o?.fontSize !== undefined ? { ...layer.style, fontSize: o.fontSize } : layer.style
    }
    return next
  })
  return campaignDesignSchema.parse({
    ...design,
    base: variant ? { width: variant.width, height: variant.height } : design.base,
    layers,
    variants: {}
  })
}
