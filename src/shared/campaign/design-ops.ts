/**
 * Typed, validated edit operations on a campaign-design-v1 document. Chat /
 * model edits arrive as `DesignOp[]` (JSON), never as code. `applyDesignOps`
 * is pure and immutable: the input design is never mutated, and the result is
 * re-validated against `campaignDesignSchema` (so an op can never produce an
 * invalid design). Setting a value to what it already is yields an equal
 * design (idempotent); addLayer / addAudio with an existing id are errors.
 *
 * Pure module: no Node imports.
 */
import { z } from 'zod'
import {
  campaignDesignSchema,
  designAudioSchema,
  designBoxSchema,
  designFamilySchema,
  designLayerSchema,
  designSlugSchema,
  designStyleSchema,
  enterSchema,
  exitSchema,
  revisionIdSchema,
  familyFor,
  type CampaignDesign,
  type DesignFamily,
  type DesignLayer,
  type VariantLayerOverride
} from './design'

const finite = z.number().refine(Number.isFinite, 'must be finite')
const layerId = designSlugSchema

/** Explicit (default-free) partial so a patch never resets unspecified fields. */
const audioPatchSchema = z
  .object({
    role: z.enum(['vo', 'music', 'sfx']),
    revisionId: revisionIdSchema,
    start: finite.min(0).max(600),
    volume: finite.min(0).max(1.5),
    fadeIn: finite.min(0).max(30),
    fadeOut: finite.min(0).max(30),
    trimIn: finite.min(0).max(3600),
    duration: finite.gt(0).max(3600)
  })
  .partial()
  .strict()

export const designOpSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('setText'), layerId, text: z.string().max(2000) }).strict(),
  /** Merge style keys; a key set to null is removed. */
  z
    .object({
      op: z.literal('setStyle'),
      layerId,
      style: z.record(z.string(), z.unknown())
    })
    .strict(),
  /** Without `family` edits the base box; with it, that variant's override. */
  z
    .object({ op: z.literal('setBox'), layerId, box: designBoxSchema.partial(), family: designFamilySchema.optional() })
    .strict(),
  z.object({ op: z.literal('setRotation'), layerId, rotation: finite.min(-360).max(360) }).strict(),
  z.object({ op: z.literal('setVisible'), layerId, visible: z.boolean() }).strict(),
  z.object({ op: z.literal('removeLayer'), layerId }).strict(),
  z.object({ op: z.literal('addLayer'), layer: designLayerSchema }).strict(),
  z.object({ op: z.literal('replaceSrc'), layerId, revisionId: revisionIdSchema }).strict(),
  /** App-only (not offered to the chat model): swap an image layer to a video (talking character) or back. */
  z
    .object({ op: z.literal('setLayerMedia'), layerId, kind: z.enum(['image', 'video']), revisionId: revisionIdSchema, fit: z.enum(['cover', 'contain']).optional() })
    .strict(),
  z.object({ op: z.literal('setTiming'), layerId, start: finite.min(0), end: finite.min(0) }).strict(),
  /** `null` removes the enter / exit; omitted leaves it unchanged. */
  z
    .object({
      op: z.literal('setEnterExit'),
      layerId,
      enter: enterSchema.nullable().optional(),
      exit: exitSchema.nullable().optional()
    })
    .strict(),
  z
    .object({
      op: z.literal('setAudio'),
      id: designSlugSchema,
      audio: audioPatchSchema
    })
    .strict(),
  z.object({ op: z.literal('addAudio'), track: designAudioSchema }).strict(),
  z.object({ op: z.literal('removeAudio'), id: designSlugSchema }).strict(),
  z.object({ op: z.literal('setZ'), layerId, z: z.number().int().min(-1000).max(1000) }).strict(),
  /** A video clip's own sound: volume and / or mute (keys merge; null clears back to the default mix). */
  z
    .object({
      op: z.literal('setLayerSound'),
      layerId,
      sound: z.object({ volume: finite.min(0).max(1.5).nullable().optional(), muted: z.boolean().nullable().optional() }).strict()
    })
    .strict(),
  /** Provenance: the plate description a family's background now follows (chat background change). */
  z.object({ op: z.literal('setPlateBrief'), family: designFamilySchema, prompt: z.string().min(1).max(4000) }).strict()
])
export type DesignOp = z.infer<typeof designOpSchema>
export type DesignOpInput = z.input<typeof designOpSchema>

export type DesignOpErrorCode = 'unknown-layer' | 'unknown-audio' | 'duplicate-id' | 'unknown-variant' | 'invalid-result'

export class DesignOpError extends Error {
  readonly code: DesignOpErrorCode
  readonly opIndex: number
  constructor(code: DesignOpErrorCode, message: string, opIndex: number) {
    super(message)
    this.name = 'DesignOpError'
    this.code = code
    this.opIndex = opIndex
  }
}

function mapLayer(design: CampaignDesign, id: string, index: number, fn: (l: DesignLayer) => DesignLayer): CampaignDesign {
  if (!design.layers.some((l) => l.id === id)) throw new DesignOpError('unknown-layer', `unknown layer ${id}`, index)
  return { ...design, layers: design.layers.map((l) => (l.id === id ? fn(l) : l)) }
}

/**
 * The variant describing the base frame itself (rebased masters and derived
 * deliverables carry a full override for their own family). Base edits are
 * mirrored into it, so what the user edits is what `resolveVariant` — and
 * every deliverable derived from this document — shows.
 */
function selfFamily(design: CampaignDesign): DesignFamily {
  return familyFor(design.base.width, design.base.height)
}

function mapOverrides(
  design: CampaignDesign,
  layerId: string,
  families: readonly DesignFamily[],
  fn: (o: VariantLayerOverride) => VariantLayerOverride
): CampaignDesign {
  let variants = design.variants
  for (const family of families) {
    const v = variants[family]
    const o = v?.layers[layerId]
    if (!v || !o) continue
    variants = { ...variants, [family]: { ...v, layers: { ...v.layers, [layerId]: fn(o) } } }
  }
  return variants === design.variants ? design : { ...design, variants }
}

const ALL_FAMILIES: readonly DesignFamily[] = ['square', 'tall', 'landscape']

function applyOne(design: CampaignDesign, op: DesignOp, index: number): CampaignDesign {
  switch (op.op) {
    case 'setText':
      return mapLayer(design, op.layerId, index, (l) => ({ ...l, text: op.text }))
    case 'setStyle': {
      const next = mapLayer(design, op.layerId, index, (l) => {
        const style: Record<string, unknown> = { ...l.style }
        for (const [k, v] of Object.entries(op.style)) {
          if (v === null) delete style[k]
          else style[k] = v
        }
        return { ...l, style: designStyleSchema.parse(style) }
      })
      if (!('fontSize' in op.style)) return next
      const size = op.style['fontSize']
      const self = selfFamily(design)
      const layer = design.layers.find((l) => l.id === op.layerId)!
      const before = design.variants[self]?.layers[op.layerId]?.fontSize ?? layer.style.fontSize
      const own = mapOverrides(next, op.layerId, [self], (o) => {
        if (o.fontSize === undefined) return o
        const rest = { ...o }
        delete rest.fontSize
        return typeof size === 'number' ? { ...rest, fontSize: size } : rest
      })
      // "Bigger" is relative: the other families' own sizes scale by the same factor.
      if (typeof size !== 'number' || before === undefined || before <= 0 || size === before) return own
      const ratio = size / before
      return mapOverrides(own, op.layerId, ALL_FAMILIES.filter((f) => f !== self), (o) =>
        o.fontSize === undefined ? o : { ...o, fontSize: Math.min(60, Math.max(0.1, Math.round(o.fontSize * ratio * 100) / 100)) }
      )
    }
    case 'setBox': {
      const self = selfFamily(design)
      if (!op.family || (op.family === self && !design.variants[self])) {
        const based = mapLayer(design, op.layerId, index, (l) => ({ ...l, box: { ...l.box, ...op.box } }))
        return mapOverrides(based, op.layerId, [self], (o) => (o.box ? { ...o, box: { ...o.box, ...op.box } } : o))
      }
      if (op.family === self) design = mapLayer(design, op.layerId, index, (l) => ({ ...l, box: { ...l.box, ...op.box } }))
      if (!design.layers.some((l) => l.id === op.layerId)) {
        throw new DesignOpError('unknown-layer', `unknown layer ${op.layerId}`, index)
      }
      const variant = design.variants[op.family]
      if (!variant) throw new DesignOpError('unknown-variant', `no ${op.family} variant`, index)
      const prev = variant.layers[op.layerId] ?? {}
      return {
        ...design,
        variants: {
          ...design.variants,
          [op.family]: {
            ...variant,
            layers: { ...variant.layers, [op.layerId]: { ...prev, box: { ...prev.box, ...op.box } } }
          }
        }
      }
    }
    case 'setRotation':
      return mapOverrides(
        mapLayer(design, op.layerId, index, (l) => ({ ...l, rotation: op.rotation })),
        op.layerId,
        [selfFamily(design)],
        (o) => (o.rotation === undefined ? o : { ...o, rotation: op.rotation })
      )
    case 'setVisible':
      // Showing / hiding is layer-wide: every family's explicit override follows.
      return mapOverrides(
        mapLayer(design, op.layerId, index, (l) => ({ ...l, visible: op.visible })),
        op.layerId,
        ALL_FAMILIES,
        (o) => (o.visible === undefined ? o : { ...o, visible: op.visible })
      )
    case 'removeLayer': {
      if (!design.layers.some((l) => l.id === op.layerId)) {
        throw new DesignOpError('unknown-layer', `unknown layer ${op.layerId}`, index)
      }
      const variants = Object.fromEntries(
        Object.entries(design.variants).map(([family, v]) => {
          if (!v) return [family, v]
          return [family, { ...v, layers: Object.fromEntries(Object.entries(v.layers).filter(([id]) => id !== op.layerId)) }]
        })
      ) as CampaignDesign['variants']
      return { ...design, layers: design.layers.filter((l) => l.id !== op.layerId), variants }
    }
    case 'addLayer':
      if ([...design.layers, ...design.audio].some((l) => l.id === op.layer.id)) {
        throw new DesignOpError('duplicate-id', `id ${op.layer.id} already exists`, index)
      }
      return { ...design, layers: [...design.layers, op.layer] }
    case 'replaceSrc':
      return mapLayer(design, op.layerId, index, (l) => {
        if (!l.src) throw new DesignOpError('invalid-result', `${l.kind} layer ${l.id} has no media src`, index)
        return { ...l, src: { revisionId: op.revisionId, ...(l.src.slot ? { slot: l.src.slot } : {}) } }
      })
    case 'setLayerMedia':
      return mapLayer(design, op.layerId, index, (l) => {
        if (l.kind !== 'image' && l.kind !== 'video') throw new DesignOpError('invalid-result', `${l.kind} layer ${l.id} cannot hold media`, index)
        const next = { ...l, kind: op.kind, src: { revisionId: op.revisionId, ...(l.src?.slot ? { slot: l.src.slot } : {}) }, fit: op.fit ?? l.fit }
        // A performing video replaces the still's idle bob.
        if (op.kind === 'video' && next.motion?.loop) {
          const motion = { ...next.motion }
          delete motion.loop
          next.motion = motion
        }
        return next
      })
    case 'setPlateBrief': {
      const has = design.plateBriefs.some((p) => p.family === op.family)
      const aspect = op.family === 'square' ? '1:1' : op.family === 'tall' ? '9:16' : '16:9'
      return {
        ...design,
        plateBriefs: has
          ? design.plateBriefs.map((p) => (p.family === op.family ? { ...p, prompt: op.prompt } : p))
          : [...design.plateBriefs, { id: `plate-${op.family}`, family: op.family, prompt: op.prompt, copyZones: [], aspect }]
      }
    }
    case 'setTiming':
      return mapLayer(design, op.layerId, index, (l) => ({
        ...l,
        motion: { ...(l.motion ?? {}), start: op.start, end: op.end }
      }))
    case 'setEnterExit':
      return mapLayer(design, op.layerId, index, (l) => {
        const motion = { ...(l.motion ?? { start: 0, end: design.duration }) }
        if (op.enter === null) delete motion.enter
        else if (op.enter !== undefined) motion.enter = op.enter
        if (op.exit === null) delete motion.exit
        else if (op.exit !== undefined) motion.exit = op.exit
        return { ...l, motion }
      })
    case 'setAudio':
      if (!design.audio.some((a) => a.id === op.id)) throw new DesignOpError('unknown-audio', `unknown audio ${op.id}`, index)
      return { ...design, audio: design.audio.map((a) => (a.id === op.id ? { ...a, ...op.audio } : a)) }
    case 'addAudio':
      if ([...design.layers, ...design.audio].some((l) => l.id === op.track.id)) {
        throw new DesignOpError('duplicate-id', `id ${op.track.id} already exists`, index)
      }
      return { ...design, audio: [...design.audio, op.track] }
    case 'removeAudio':
      if (!design.audio.some((a) => a.id === op.id)) throw new DesignOpError('unknown-audio', `unknown audio ${op.id}`, index)
      return { ...design, audio: design.audio.filter((a) => a.id !== op.id) }
    case 'setZ':
      return mapLayer(design, op.layerId, index, (l) => ({ ...l, z: op.z }))
    case 'setLayerSound':
      return mapLayer(design, op.layerId, index, (l) => {
        if (l.kind !== 'video') throw new DesignOpError('invalid-result', `${l.kind} layer ${l.id} has no sound`, index)
        const sound: { volume?: number; muted?: boolean } = { ...(l.sound ?? {}) }
        for (const k of ['volume', 'muted'] as const) {
          const v = op.sound[k]
          if (v === null) delete sound[k]
          else if (v !== undefined) (sound as Record<string, unknown>)[k] = v
        }
        const next = { ...l, sound }
        if (!Object.keys(sound).length) delete (next as { sound?: unknown }).sound
        return next
      })
  }
}

/**
 * Apply ops in order. Ops are parsed first (raw JSON from the model is fine);
 * throws `DesignOpError` (unknown layer / audio / variant, duplicate id, or a
 * result that fails `campaignDesignSchema`) and leaves the input untouched.
 */
export function applyDesignOps(design: CampaignDesign, ops: readonly DesignOpInput[]): CampaignDesign {
  let next = design
  ops.forEach((raw, index) => {
    const op = designOpSchema.parse(raw)
    try {
      next = applyOne(next, op, index)
    } catch (err) {
      if (err instanceof DesignOpError) throw err
      throw new DesignOpError('invalid-result', `op ${index} (${op.op}): ${(err as Error).message}`, index)
    }
  })
  const parsed = campaignDesignSchema.safeParse(next)
  if (!parsed.success) {
    throw new DesignOpError('invalid-result', `ops produce an invalid design: ${parsed.error.message}`, ops.length - 1)
  }
  return parsed.data
}

/** Short human description of one op (change-set summary, chat, undo labels). */
export function describeDesignOp(op: DesignOp): string {
  switch (op.op) {
    case 'setText':
      return `${op.layerId} text → “${op.text.length > 40 ? `${op.text.slice(0, 39)}…` : op.text}”`
    case 'setStyle':
      return `${op.layerId} style ${Object.keys(op.style).join(', ')}`
    case 'setBox':
      return `${op.layerId} ${op.box.w !== undefined || op.box.h !== undefined ? 'resized' : 'moved'}${op.family ? ` (${op.family})` : ''}`
    case 'setRotation':
      return `${op.layerId} rotation ${op.rotation}°`
    case 'setVisible':
      return `${op.layerId} ${op.visible ? 'shown' : 'hidden'}`
    case 'removeLayer':
      return `${op.layerId} removed`
    case 'addLayer':
      return `${op.layer.id} added (${op.layer.kind})`
    case 'replaceSrc':
      return `${op.layerId} media replaced`
    case 'setLayerMedia':
      return `${op.layerId} is now ${op.kind === 'video' ? 'a video' : 'an image'}`
    case 'setPlateBrief':
      return `${op.family} plate brief updated`
    case 'setTiming':
      return `${op.layerId} on screen ${op.start.toFixed(1)}–${op.end.toFixed(1)} s`
    case 'setEnterExit':
      return `${op.layerId} animation ${op.enter ? `in ${op.enter.preset}` : ''}${op.enter && op.exit ? ', ' : ''}${op.exit ? `out ${op.exit.preset}` : ''}`.trim()
    case 'setAudio':
      return `${op.id} audio ${Object.keys(op.audio).join(', ')}`
    case 'addAudio':
      return `${op.track.id} ${op.track.role} added`
    case 'removeAudio':
      return `${op.id} audio removed`
    case 'setZ':
      return `${op.layerId} stacking ${op.z}`
    case 'setLayerSound':
      return `${op.layerId} sound ${op.sound.muted === true ? 'muted' : op.sound.muted === false ? 'unmuted' : ''}${op.sound.volume != null ? ` ${Math.round(op.sound.volume * 100)}%` : ''}`.trim()
  }
}
