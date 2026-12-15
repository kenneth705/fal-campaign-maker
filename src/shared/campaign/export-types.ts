/**
 * Adapter payload contracts (adobe-handoff.md).
 *
 * The renderer owns pixels (WebGPU compositor captures + the single text
 * layout); main owns files. These payloads are what crosses IPC to the PSD
 * writer and the After Effects bundle builder. Pure types + Zod.
 */
import { z } from 'zod'

const bytes = z.instanceof(Uint8Array)

// ---------------------------------------------------------------------------
// Photoshop

export const psdTextSchema = z.object({
  /** Exact string, lines joined by '\r' (Photoshop paragraph breaks). */
  content: z.string(),
  lines: z.array(z.string()),
  postscriptName: z.string(),
  fontFamily: z.string(),
  fontSizePx: z.number().positive(),
  lineHeightPx: z.number().positive(),
  /** Photoshop tracking (em/1000). */
  tracking: z.number(),
  color: z.string(),
  align: z.enum(['left', 'center', 'right']),
  /** Paragraph text box in document pixels (unrotated). */
  boxLeft: z.number(),
  boxTop: z.number(),
  boxWidth: z.number().positive(),
  boxHeight: z.number().positive(),
  rotation: z.number().default(0),
  /** CTA pill drawn behind the text, emitted as its own layer by the writer. */
  hasBackground: z.boolean().default(false),
  /** Native Photoshop layer effects (editable), in document pixels. */
  stroke: z.object({ color: z.string(), widthPx: z.number().positive() }).nullable().default(null),
  shadow: z
    .object({ color: z.string(), opacity: z.number().min(0).max(1), angle: z.number(), distancePx: z.number().min(0), sizePx: z.number().min(0) })
    .nullable()
    .default(null)
})
export type PsdText = z.infer<typeof psdTextSchema>

export const psdLayerSchema = z.object({
  id: z.string(),
  name: z.string(),
  group: z.string().nullable(),
  hidden: z.boolean(),
  /** 0..1 layer opacity (pixels themselves are captured at full opacity). */
  opacity: z.number().min(0).max(1),
  /** Pixel bounds of `rgba` in document space (may extend past the canvas). */
  left: z.number().int(),
  top: z.number().int(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  /** STRAIGHT (un-premultiplied) RGBA, width*height*4. Rotation/scale baked. */
  rgba: bytes,
  /** Present for native editable text layers; `rgba` is the matching cache. */
  text: psdTextSchema.optional(),
  /** Disclosed when an element is only available as pixels. */
  rasterizedReason: z.string().optional()
})
export type PsdLayer = z.infer<typeof psdLayerSchema>

export const psdDocumentSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  background: z.string(),
  /** Flattened preview, straight RGBA width*height*4 (same compositor frame as the PNG). */
  composite: bytes,
  /** Bottom → top. */
  layers: z.array(psdLayerSchema)
})
export type PsdDocument = z.infer<typeof psdDocumentSchema>

// ---------------------------------------------------------------------------
// After Effects

export const aeEasingSchema = z.enum(['linear', 'easeIn', 'easeOut', 'easeInOut'])

const aeKey = <T extends z.ZodType>(value: T) =>
  z.object({ t: z.number().min(0), value, easing: aeEasingSchema })

const vec2 = z.tuple([z.number(), z.number()])

export const aeLayerSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(['footage', 'still', 'text', 'shape', 'dust']),
  /** footage/still: key into `AeBundle.footage`. */
  footageId: z.string().optional(),
  inPoint: z.number().min(0),
  outPoint: z.number().positive(),
  /** Comp time at which footage source time 0 plays (= timing.start - mediaIn). */
  startTime: z.number().default(0),
  /** AE transform, in AE's own conventions (px, %, degrees, 0..100). */
  anchorPoint: vec2,
  position: vec2,
  scale: vec2,
  rotation: z.number(),
  opacity: z.number().min(0).max(100),
  keys: z
    .object({
      position: z.array(aeKey(vec2)).optional(),
      scale: z.array(aeKey(vec2)).optional(),
      rotation: z.array(aeKey(z.number())).optional(),
      opacity: z.array(aeKey(z.number())).optional()
    })
    .default({}),
  /** Disclosed approximation (e.g. a gradient fill sent as a solid); written to the AE layer comment. */
  fidelityNote: z.string().optional(),
  /** Rectangular mask in layer space when a cover-fit box is smaller than the frame. */
  mask: z.object({ left: z.number(), top: z.number(), width: z.number(), height: z.number() }).optional(),
  text: z
    .object({
      lines: z.array(z.string()),
      postscriptName: z.string(),
      fontSizePx: z.number().positive(),
      leadingPx: z.number().positive(),
      tracking: z.number(),
      color: z.string(),
      justification: z.enum(['left', 'center', 'right']),
      /** Paragraph box size (AE box text) in px. */
      boxWidth: z.number().positive(),
      boxHeight: z.number().positive(),
      background: z
        .object({ color: z.string(), width: z.number(), height: z.number(), radius: z.number() })
        .nullable()
        .default(null),
      stroke: z.object({ color: z.string(), widthPx: z.number().positive() }).nullable().default(null),
      shadow: z
        .object({ color: z.string(), opacity: z.number().min(0).max(1), angle: z.number(), distancePx: z.number().min(0), sizePx: z.number().min(0) })
        .nullable()
        .default(null)
    })
    .optional(),
  shape: z
    .object({
      type: z.enum(['rect', 'ellipse', 'triangle']),
      width: z.number().positive(),
      height: z.number().positive(),
      fill: z.string().nullable(),
      stroke: z.string().nullable(),
      strokeWidth: z.number().min(0),
      cornerRadius: z.number().min(0)
    })
    .optional(),
  dust: z
    .object({
      width: z.number().positive(),
      height: z.number().positive(),
      nodePx: z.number().positive(),
      colors: z.array(z.string()).min(1),
      /** [x, y, colorIndex] top-left in layer space. */
      nodes: z.array(z.tuple([z.number(), z.number(), z.number().int()]))
    })
    .optional()
})
export type AeLayer = z.infer<typeof aeLayerSchema>

export const aeAudioSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.enum(['vo', 'music', 'sfx']),
  footageId: z.string(),
  startTime: z.number(),
  inPoint: z.number().min(0),
  outPoint: z.number().positive(),
  gainDb: z.number(),
  fadeIn: z.number().min(0),
  fadeOut: z.number().min(0),
  muted: z.boolean()
})
export type AeAudio = z.infer<typeof aeAudioSchema>

export const aeCompSchema = z.object({
  name: z.string(),
  deliverableId: z.string(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: z.number().positive(),
  duration: z.number().positive(),
  /** [r, g, b] 0..1 */
  bgColor: z.tuple([z.number(), z.number(), z.number()]),
  /** Bottom → top. */
  layers: z.array(aeLayerSchema),
  audio: z.array(aeAudioSchema),
  captions: z
    .object({
      segments: z.array(z.object({ start: z.number(), end: z.number(), lines: z.array(z.string()) })),
      layer: aeLayerSchema.omit({ keys: true }).extend({ keys: z.object({}).default({}) })
    })
    .nullable()
})
export type AeComp = z.infer<typeof aeCompSchema>

export const aeBundleSchema = z.object({
  campaignName: z.string(),
  bundleName: z.string(),
  /** Relative to the bundle root, forward slashes. */
  footage: z.array(
    z.object({ id: z.string(), relPath: z.string(), kind: z.enum(['video', 'image', 'audio']) })
  ),
  fonts: z.array(z.object({ postscriptName: z.string(), family: z.string() })),
  comps: z.array(aeCompSchema)
})
export type AeBundle = z.infer<typeof aeBundleSchema>
