/**
 * Typed, pure composition operations (spec §3.5, §6).
 *
 * Chat proposes these as validated JSON; the service applies them per target
 * document inside one transaction and records a change set. Everything here
 * is pure and deterministic: same document + same ops → same bytes, so a
 * retried change set (same op id) can be detected and never re-applied.
 *
 * Layout-only ops never touch media identities and never require generation.
 */
import { z } from 'zod'
import {
  compositionSchema,
  easingSchema,
  layerRoleSchema,
  mediaRefSchema,
  audioRoleSchema,
  type AnimationTrack,
  type CampaignComposition,
  type VisualLayer
} from './composition'
import { layerRect, resolveLayer } from './resolve'
import {
  CHARACTER_POSITIONS,
  LAYOUT_FAMILIES,
  arrangementIdSchema,
  arrangementSlots,
  characterLayer,
  characterSlot,
  contextFromDoc,
  insertBySlotOrder,
  relayoutDocument,
  slotOf,
  structuralLayer,
  SLOT_ORDER,
  type SlotId
} from './arrangements'
import type { RatioClass } from './deliverables'
import { applyDesignOps, describeDesignOp, DesignOpError, designOpSchema, type DesignOp, type DesignOpInput } from './design-ops'

/**
 * Interfaces are printed by name, never expanded: without them the IPC
 * schema's inferred type (which embeds compositionOpSchema several times)
 * exceeds what tsc will serialize (TS7056).
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface DesignOpList extends Array<DesignOp> {}
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface DesignOpInputList extends Array<DesignOpInput> {}
const designOpListSchema = z.array(designOpSchema).min(1).max(64) as unknown as z.ZodType<DesignOpList, DesignOpInputList>

export const layerMatchSchema = z
  .object({
    roles: z.array(layerRoleSchema).optional(),
    layerIds: z.array(z.string()).optional()
  })
  .refine((m) => (m.roles?.length ?? 0) + (m.layerIds?.length ?? 0) > 0, 'empty layer match')
export type LayerMatch = z.infer<typeof layerMatchSchema>

export const animationPresetSchema = z.enum([
  'flyInLeft',
  'flyInRight',
  'flyInTop',
  'flyInBottom',
  'fadeIn',
  'scaleIn',
  'fadeOut',
  // HyperFrames-derived (Apache-2.0): kinetic-beat-slam, spring-pop-entrance,
  // camera push-in / Ken Burns, cta press, fast exits.
  'slamIn',
  'popIn',
  'riseIn',
  'pushIn',
  'pressPulse',
  'slamOut',
  /** Gentle seek-safe bob loop for character overlays (from start to start + duration). */
  'idle',
  'none'
])
export type AnimationPreset = z.infer<typeof animationPresetSchema>

export const compositionOpSchema = z.discriminatedUnion('op', [
  /**
   * HyperFrames design documents (`doc.design`, campaign-design-v1): one
   * batch of typed design ops (WYSIWYG editor commit / chat designOps),
   * applied atomically by `applyDesignOps`. Skipped on legacy documents.
   * `lenient` (chat edits across several masters): an op naming a layer,
   * audio track or variant this document lacks is skipped (recorded), not
   * fatal — the still has no captions/timeline, the motion master no static-only layers.
   */
  z.object({
    op: z.literal('design'),
    ops: designOpListSchema,
    lenient: z.boolean().optional(),
    /** Only these documents (by composition id); others skip the op silently. */
    documentIds: z.array(z.string().min(1)).max(64).optional()
  }),
  z.object({ op: z.literal('scale'), match: layerMatchSchema, factor: z.number().positive().max(10) }),
  z.object({
    op: z.literal('move'),
    match: layerMatchSchema,
    /** Offset delta in layout units u. */
    dx: z.number().min(-2).max(2),
    dy: z.number().min(-2).max(2)
  }),
  z.object({
    op: z.literal('setAnchor'),
    match: layerMatchSchema,
    anchor: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)])
  }),
  z.object({ op: z.literal('setText'), match: layerMatchSchema, text: z.string() }),
  z.object({ op: z.literal('setFont'), match: layerMatchSchema, family: z.string().trim().min(1), postscriptName: z.string().optional(), fontWeight: z.number().optional() }),
  z.object({ op: z.literal('setCaptionFont'), family: z.string().trim().min(1), postscriptName: z.string().optional(), fontWeight: z.number().optional() }),
  z.object({
    op: z.literal('textStyle'),
    match: layerMatchSchema,
    color: z.string().optional(),
    fontSizeFactor: z.number().positive().max(5).optional(),
    align: z.enum(['left', 'center', 'right']).optional(),
    uppercase: z.boolean().optional(),
    tracking: z.number().optional(),
    /** null removes the effect. Widths/distances in layout units u. */
    stroke: z.object({ color: z.string(), width: z.number().positive().max(0.05) }).nullable().optional(),
    shadow: z
      .object({
        color: z.string(),
        opacity: z.number().min(0).max(1),
        angle: z.number().default(120),
        distance: z.number().min(0).max(0.1),
        size: z.number().min(0).max(0.1)
      })
      .nullable()
      .optional()
  }),
  z.object({ op: z.literal('setColor'), match: layerMatchSchema, color: z.string() }),
  z.object({ op: z.literal('setOpacity'), match: layerMatchSchema, opacity: z.number().min(0).max(1) }),
  z.object({ op: z.literal('setVisible'), match: layerMatchSchema, visible: z.boolean() }),
  z.object({ op: z.literal('setRotation'), match: layerMatchSchema, degrees: z.number().min(-360).max(360) }),
  z.object({
    op: z.literal('animate'),
    match: layerMatchSchema,
    preset: animationPresetSchema,
    start: z.number().min(0).default(0),
    duration: z.number().positive().max(10).default(0.8),
    easing: easingSchema.default('easeOut')
  }),
  z.object({ op: z.literal('replaceMedia'), match: layerMatchSchema, media: mediaRefSchema }),
  z.object({ op: z.literal('setBackground'), color: z.string() }),
  z.object({ op: z.literal('setAudioGain'), role: audioRoleSchema, gainDb: z.number().min(-60).max(12) }),
  z.object({ op: z.literal('setAudioMuted'), role: audioRoleSchema, muted: z.boolean() }),
  z.object({
    op: z.literal('replaceAudio'),
    role: audioRoleSchema,
    media: z.object({ assetId: z.string().min(1), revisionId: z.string().min(1), durationSec: z.number().positive() })
  }),
  z.object({ op: z.literal('setCaptionsBurnIn'), burnIn: z.boolean() }),
  z.object({
    op: z.literal('setCaptionSegments'),
    /** Timings from transcription of `sourceAudioRevisionId` (never uniform). */
    segments: z.array(z.object({ start: z.number().min(0), end: z.number().positive(), text: z.string().min(1) })),
    sourceAudioRevisionId: z.string().min(1)
  }),
  z.object({ op: z.literal('setPinned'), match: layerMatchSchema, pinned: z.boolean() }),
  /** Re-lay out with a named arrangement (edge / split / band); content kept, pinned layers untouched. */
  z.object({ op: z.literal('setArrangement'), arrangement: arrangementIdSchema }),
  /**
   * Legibility scrim strength 0..1 behind the copy. 'headline'/'copy' adjust
   * the gradient scrim (creating it if missing); 'copy' and 'all' also set the
   * brand panel/band; 'all' additionally stretches the scrim over the frame.
   */
  z.object({ op: z.literal('setScrim'), target: z.enum(['headline', 'copy', 'all']), strength: z.number().min(0).max(1) }),
  /**
   * Place a supplied character / mascot image in a corner slot (replaces the
   * media of a character already in that slot). Video: optional motion.
   */
  z.object({
    op: z.literal('addOverlay'),
    media: mediaRefSchema,
    position: z.enum(CHARACTER_POSITIONS).default('bottom-left'),
    motion: z.enum(['idle', 'pop', 'none']).default('pop'),
    name: z.string().min(1).optional()
  }),
  /** Box behind text (u units); null removes it. */
  z.object({
    op: z.literal('textBox'),
    match: layerMatchSchema,
    background: z
      .object({
        color: z.string().min(1),
        paddingX: z.number().min(0).max(0.2),
        paddingY: z.number().min(0).max(0.2),
        radius: z.number().min(0).max(0.2)
      })
      .nullable()
  })
])
export type CompositionOp = z.infer<typeof compositionOpSchema>
export type CompositionOpInput = z.input<typeof compositionOpSchema>

/** Ops that only make sense on motion documents. */
const MOTION_OPS = new Set<CompositionOp['op']>([
  'animate',
  'replaceAudio',
  'setAudioGain',
  'setAudioMuted',
  'setCaptionsBurnIn',
  'setCaptionSegments',
  'setCaptionFont'
])

export function opNeedsMotion(op: CompositionOp): boolean {
  return MOTION_OPS.has(op.op)
}

export interface OpChange {
  layerId: string | null
  description: string
}

export interface OpSkip {
  layerId: string | null
  reason: string
}

export interface ApplyResult {
  doc: CampaignComposition
  changes: OpChange[]
  skipped: OpSkip[]
  changed: boolean
}

export interface ApplyOptions {
  /** Batch edits leave manually pinned layers alone and report them. */
  respectPins: boolean
}

export function matchLayers(doc: CampaignComposition, match: LayerMatch): VisualLayer[] {
  const ids = new Set(match.layerIds ?? [])
  const roles = new Set(match.roles ?? [])
  return doc.layers.filter((l) => ids.has(l.id) || roles.has(l.role))
}

const round = (n: number): number => Math.round(n * 1e6) / 1e6

export function applyOps(
  input: CampaignComposition,
  ops: CompositionOp[],
  options: ApplyOptions = { respectPins: false }
): ApplyResult {
  // Work on a deep copy; never mutate the stored revision.
  const doc: CampaignComposition = structuredClone(input)
  const changes: OpChange[] = []
  const skipped: OpSkip[] = []

  for (const op of ops) {
    if (opNeedsMotion(op) && doc.output.kind !== 'video') {
      skipped.push({ layerId: null, reason: `${op.op} skipped: static deliverable has no timeline` })
      continue
    }
    if (op.op === 'design') {
      if (!doc.design) {
        skipped.push({ layerId: null, reason: 'design edits apply only to HyperFrames design documents' })
        continue
      }
      if (op.documentIds && !op.documentIds.includes(doc.id)) continue
      if (op.lenient) {
        for (const designOp of op.ops) {
          try {
            doc.design = applyDesignOps(doc.design, [designOp])
            changes.push({ layerId: 'layerId' in designOp ? designOp.layerId : null, description: describeDesignOp(designOp) })
          } catch (error) {
            if (!(error instanceof DesignOpError) || !['unknown-layer', 'unknown-audio', 'unknown-variant'].includes(error.code)) throw error
            skipped.push({ layerId: 'layerId' in designOp ? designOp.layerId : null, reason: `${describeDesignOp(designOp)} skipped: ${error.message}` })
          }
        }
        continue
      }
      // Throws DesignOpError (unknown layer, invalid result…): the whole change set fails.
      doc.design = applyDesignOps(doc.design, op.ops)
      for (const designOp of op.ops) changes.push({ layerId: 'layerId' in designOp ? designOp.layerId : null, description: describeDesignOp(designOp) })
      continue
    }
    if (op.op === 'setArrangement') {
      const before = doc.arrangement
      const result = relayoutDocument(doc, op.arrangement, { respectPins: options.respectPins, regenerate: regeneratePresetTracks })
      Object.assign(doc, result.doc)
      for (const id of result.skipped) skipped.push({ layerId: id, reason: `${id} is pinned to a manual override` })
      changes.push({ layerId: null, description: `arrangement ${before ?? 'classic'} → ${result.doc.arrangement}` })
      continue
    }
    if (op.op === 'setScrim') {
      applyScrim(doc, op, options, changes, skipped)
      continue
    }
    if (op.op === 'addOverlay') {
      applyAddOverlay(doc, op, options, changes, skipped)
      continue
    }
    if (op.op === 'setBackground') {
      doc.background = op.color
      changes.push({ layerId: null, description: `background → ${op.color}` })
      continue
    }
    if (op.op === 'setAudioGain' || op.op === 'setAudioMuted') {
      const items = doc.audio.filter((a) => a.role === op.role)
      if (items.length === 0) skipped.push({ layerId: null, reason: `no ${op.role} audio` })
      for (const item of items) {
        if (op.op === 'setAudioGain') item.gainDb = op.gainDb
        else item.muted = op.muted
        changes.push({ layerId: item.id, description: `${op.role} ${op.op === 'setAudioGain' ? `gain ${op.gainDb} dB` : op.muted ? 'muted' : 'unmuted'}` })
      }
      continue
    }
    if (op.op === 'replaceAudio') {
      const items = doc.audio.filter((a) => a.role === op.role)
      if (items.length === 0) skipped.push({ layerId: null, reason: `no ${op.role} audio to replace` })
      for (const item of items) {
        item.media = { ...op.media }
        // Never truncate new speech: the item plays the new take in full.
        item.duration = Math.max(0.1, Math.min(op.media.durationSec - item.mediaIn, doc.output.duration - item.start))
        changes.push({ layerId: item.id, description: `${op.role} → new take ${op.media.revisionId.slice(0, 8)}` })
      }
      continue
    }
    if (op.op === 'setCaptionSegments') {
      if (!doc.captions) {
        skipped.push({ layerId: null, reason: 'no caption layer to retime' })
        continue
      }
      doc.captions.segments = op.segments.map((x) => ({ ...x, end: Math.min(x.end, doc.output.duration) })).filter((x) => x.end > x.start)
      doc.captions.sourceAudioRevisionId = op.sourceAudioRevisionId
      changes.push({ layerId: null, description: `captions retimed to take ${op.sourceAudioRevisionId.slice(0, 8)}` })
      continue
    }
    if (op.op === 'setCaptionsBurnIn') {
      if (!doc.captions) {
        skipped.push({ layerId: null, reason: 'no captions yet' })
        continue
      }
      doc.captions.burnIn = op.burnIn
      changes.push({ layerId: null, description: `captions ${op.burnIn ? 'burned in' : 'sidecar only'}` })
      continue
    }
    if (op.op === 'setCaptionFont') {
      if (!doc.captions) { skipped.push({ layerId: null, reason: 'no captions yet' }); continue }
      doc.captions.style.fontFamily = op.family
      if (op.postscriptName) doc.captions.style.postscriptName = op.postscriptName
      if (op.fontWeight !== undefined) doc.captions.style.fontWeight = op.fontWeight
      changes.push({ layerId: null, description: `caption font → ${op.family}` })
      continue
    }

    const layers = matchLayers(doc, op.match)
    if (layers.length === 0) {
      skipped.push({ layerId: null, reason: `${op.op}: no matching layer` })
      continue
    }
    for (const layer of layers) {
      if (options.respectPins && layer.pinned && op.op !== 'setPinned') {
        skipped.push({ layerId: layer.id, reason: `${layer.name} is pinned to a manual override` })
        continue
      }
      const description = applyLayerOp(doc, layer, op)
      if (description === null) {
        skipped.push({ layerId: layer.id, reason: `${op.op} does not apply to ${layer.kind} layer ${layer.name}` })
      } else {
        changes.push({ layerId: layer.id, description })
      }
    }
  }

  const validated = compositionSchema.parse(doc)
  return {
    doc: validated,
    changes,
    skipped,
    changed: JSON.stringify(validated) !== JSON.stringify(input)
  }
}

function applyLayerOp(doc: CampaignComposition, layer: VisualLayer, op: CompositionOp): string | null {
  switch (op.op) {
    case 'scale':
      layer.transform.scale = round(layer.transform.scale * op.factor)
      return `${layer.name} scale ×${op.factor} (now ${layer.transform.scale})`
    case 'move':
      layer.placement.offset = [
        round(layer.placement.offset[0] + op.dx),
        round(layer.placement.offset[1] + op.dy)
      ]
      return `${layer.name} moved`
    case 'setAnchor':
      layer.placement.anchor = [op.anchor[0], op.anchor[1]]
      layer.placement.offset = [0, 0]
      return `${layer.name} repositioned`
    case 'setText':
      if (layer.kind !== 'text') return null
      layer.text = op.text
      return `${layer.name} text → "${op.text}"`
    case 'setFont':
      if (layer.kind !== 'text') return null
      layer.style.fontFamily = op.family
      if (op.postscriptName) layer.style.postscriptName = op.postscriptName
      if (op.fontWeight !== undefined) layer.style.fontWeight = op.fontWeight
      return `${layer.name} font → ${op.family}`
    case 'textStyle': {
      if (layer.kind !== 'text') return null
      if (op.color !== undefined) layer.style.color = op.color
      if (op.fontSizeFactor !== undefined) layer.style.fontSize = round(layer.style.fontSize * op.fontSizeFactor)
      if (op.align !== undefined) layer.style.align = op.align
      if (op.uppercase !== undefined) layer.style.uppercase = op.uppercase
      if (op.tracking !== undefined) layer.style.tracking = op.tracking
      if (op.stroke !== undefined) {
        if (op.stroke === null) delete layer.style.stroke
        else layer.style.stroke = op.stroke
      }
      if (op.shadow !== undefined) {
        if (op.shadow === null) delete layer.style.shadow
        else layer.style.shadow = op.shadow
      }
      const effects = [op.stroke !== undefined && (op.stroke ? 'stroke' : 'no stroke'), op.shadow !== undefined && (op.shadow ? 'drop shadow' : 'no shadow')].filter(Boolean)
      return `${layer.name} text style updated${effects.length ? ` (${effects.join(', ')})` : ''}`
    }
    case 'setColor':
      if (layer.kind === 'text') layer.style.color = op.color
      else if (layer.kind === 'shape') layer.fill = op.color
      else if (layer.kind === 'dust') layer.color = op.color
      else return null
      return `${layer.name} color → ${op.color}`
    case 'setOpacity':
      layer.transform.opacity = op.opacity
      return `${layer.name} opacity ${Math.round(op.opacity * 100)}%`
    case 'setVisible':
      layer.visible = op.visible
      return `${layer.name} ${op.visible ? 'shown' : 'hidden'}`
    case 'setRotation':
      layer.transform.rotation = op.degrees
      return `${layer.name} rotation ${op.degrees}°`
    case 'animate':
      layer.tracks = [
        ...layer.tracks.filter((t) => !t.source?.startsWith('preset:')),
        ...presetTracks(doc, layer, op.preset, op.start, op.duration, op.easing)
      ]
      return op.preset === 'none' ? `${layer.name} animation removed` : `${layer.name} ${op.preset} at ${op.start}s for ${op.duration}s`
    case 'replaceMedia':
      if (layer.kind !== 'image' && layer.kind !== 'video') return null
      layer.media = op.media
      return `${layer.name} media → ${op.media.revisionId}`
    case 'setPinned':
      layer.pinned = op.pinned
      return `${layer.name} ${op.pinned ? 'pinned' : 'unpinned'}`
    case 'textBox':
      if (layer.kind !== 'text') return null
      if (op.background === null) {
        delete layer.style.background
        return `${layer.name} text box removed`
      }
      layer.style.background = { ...op.background }
      return `${layer.name} text box ${op.background.color}`
    case 'design':
    case 'setArrangement':
    case 'addOverlay':
    case 'setScrim':
    case 'setBackground':
    case 'setAudioGain':
    case 'setAudioMuted':
    case 'replaceAudio':
    case 'setCaptionsBurnIn':
    case 'setCaptionSegments':
    case 'setCaptionFont':
      return null
  }
}

/**
 * setScrim: legibility contrast behind the copy. Creating the scrim when it's
 * missing is part of the typed op (a new layer, same undo path as any edit).
 */
function applyScrim(
  doc: CampaignComposition,
  op: Extract<CompositionOp, { op: 'setScrim' }>,
  options: ApplyOptions,
  changes: OpChange[],
  skipped: OpSkip[]
): void {
  const strength = round(op.strength)
  let scrim = doc.layers.find((l) => slotOf(l) === 'scrim')
  if (!scrim) {
    const cls = doc.layoutFamily as RatioClass
    const ctx = { ...contextFromDoc(doc), hasImage: true }
    const tpl = arrangementSlots(cls, doc.arrangement ?? 'edge', ctx).scrim!
    const layer = structuralLayer('scrim', { ...tpl, hidden: false }, ctx.colors)
    // Directly above the imagery, under everything else.
    const rank = (l: VisualLayer) => SLOT_ORDER.indexOf(slotOf(l) as SlotId)
    const scrimRank = SLOT_ORDER.indexOf('scrim')
    let at = 0
    doc.layers.forEach((l, i) => {
      const r = rank(l)
      if (r >= 0 && r < scrimRank) at = i + 1
    })
    doc.layers.splice(at, 0, layer)
    scrim = doc.layers[at]!
    changes.push({ layerId: scrim.id, description: 'legibility scrim added' })
  }
  if (options.respectPins && scrim.pinned) {
    skipped.push({ layerId: scrim.id, reason: `${scrim.name} is pinned to a manual override` })
  } else {
    scrim.transform.opacity = strength
    scrim.visible = strength > 0
    if (op.target === 'all') {
      scrim.placement = { anchor: [0.5, 0.5], offset: [0, 0], pivot: [0.5, 0.5], size: { basis: 'frame', w: 1, h: 1 }, relativeTo: 'frame' }
    }
    changes.push({ layerId: scrim.id, description: `scrim ${Math.round(strength * 100)}%${op.target === 'all' ? ' over the whole frame' : ''}` })
  }
  if (op.target !== 'headline') {
    for (const panel of doc.layers.filter((l) => slotOf(l) === 'panel' && l.visible)) {
      if (options.respectPins && panel.pinned) {
        skipped.push({ layerId: panel.id, reason: `${panel.name} is pinned to a manual override` })
        continue
      }
      // Never thinner than 60%: the panel IS the contrast element for its copy.
      panel.transform.opacity = round(Math.max(0.6, strength))
      changes.push({ layerId: panel.id, description: `${panel.name} ${Math.round(panel.transform.opacity * 100)}%` })
    }
  }
}

/** Motion for a character overlay: spring pop entrance then idle bob, or idle only. */
export function overlayMotionTracks(doc: CampaignComposition, layer: VisualLayer, motion: 'idle' | 'pop' | 'none', start = 0.35): AnimationTrack[] {
  if (doc.output.kind !== 'video' || motion === 'none') return []
  const D = doc.output.duration
  if (motion === 'idle') return presetTracks(doc, layer, 'idle', 0, Math.max(0.5, D), 'sineInOut')
  const pop = presetTracks(doc, layer, 'popIn', start, 0.7, 'spring')
  const idleStart = round(start + 0.8)
  return D - idleStart > 0.8 ? [...pop, ...presetTracks(doc, layer, 'idle', idleStart, round(D - idleStart), 'sineInOut')] : pop
}

function applyAddOverlay(
  doc: CampaignComposition,
  op: Extract<CompositionOp, { op: 'addOverlay' }>,
  options: ApplyOptions,
  changes: OpChange[],
  skipped: OpSkip[]
): void {
  if (doc.layers.some((l) => (l.kind === 'image' || l.kind === 'video') && l.media.assetId === op.media.assetId && l.role !== 'character')) {
    skipped.push({ layerId: null, reason: 'addOverlay: this asset is already used in another layer' })
    return
  }
  const slot = characterSlot(op.position)
  const cls = doc.layoutFamily as RatioClass
  const base = contextFromDoc(doc)
  const ctx = { ...base, characterAspect: op.media.width / op.media.height, characterPositions: [...new Set([...(base.characterPositions ?? []), op.position])] }
  const slots = doc.arrangement ? arrangementSlots(cls, doc.arrangement, ctx) : LAYOUT_FAMILIES[cls]
  const tpl = slots?.[slot]
  if (!tpl) {
    skipped.push({ layerId: null, reason: `addOverlay: no ${op.position} slot in this layout` })
    return
  }
  let layer = doc.layers.find((l) => l.role === 'character' && slotOf(l) === slot)
  if (layer && options.respectPins && layer.pinned) {
    skipped.push({ layerId: layer.id, reason: `${layer.name} is pinned to a manual override` })
    return
  }
  if (layer && layer.kind === 'image') {
    layer.media = { ...op.media }
    layer.placement = structuredClone(tpl.placement)
    layer.visible = !tpl.hidden
    if (op.name) layer.name = op.name
  } else {
    let n = 1
    while (doc.layers.some((l) => l.id === `character-${n}`)) n++
    layer = characterLayer(`character-${n}`, op.name ?? 'Character', { ...op.media }, slot, tpl)
    doc.layers = insertBySlotOrder(doc.layers, layer)
  }
  // A bottom-corner character can move the copy up (arrangement rule): re-lay out the document.
  if (doc.arrangement && !tpl.hidden) {
    const result = relayoutDocument(doc, doc.arrangement, { respectPins: options.respectPins, regenerate: regeneratePresetTracks })
    Object.assign(doc, result.doc)
    layer = doc.layers.find((l) => l.id === layer!.id)!
  }
  if (doc.output.kind === 'video') layer.tracks = overlayMotionTracks(doc, layer, op.motion)
  if (tpl.hidden) skipped.push({ layerId: layer.id, reason: `${layer.name}: no room in the ${op.position} corner without covering the copy — hidden on this format` })
  else changes.push({ layerId: layer.id, description: `${layer.name} placed ${op.position}${doc.output.kind === 'video' && op.motion !== 'none' ? ` (${op.motion === 'pop' ? 'pops in, then idles' : 'idle motion'})` : ''}` })
}

/** Parse the preset params encoded by `presetTracks` into the track source. */
export function parsePresetSource(source: string | undefined) {
  if (!source?.startsWith('preset:')) return null
  const [, preset, start, duration, easing] = source.split(':')
  const p = animationPresetSchema.safeParse(preset)
  const e = easingSchema.safeParse(easing)
  if (!p.success || !e.success) return null
  return { preset: p.data, start: Number(start), duration: Number(duration), easing: e.data }
}

/** Preset animation rebuilt for a document's current geometry (null = no presets). */
export function regeneratePresetTracks(doc: CampaignComposition, layer: VisualLayer): AnimationTrack[] | null {
  const presets = layer.tracks.map((t) => parsePresetSource(t.source)).filter((p) => p !== null)
  if (presets.length === 0) return null
  const unique = new Map(presets.map((p) => [p.preset, p]))
  return [
    ...layer.tracks.filter((t) => !t.source?.startsWith('preset:')),
    ...[...unique.values()].flatMap((p) => presetTracks(doc, layer, p.preset, p.start, p.duration, p.easing))
  ]
}

/**
 * Preset → keyframe tracks. Fly-ins start fully outside the frame based on the
 * layer's resolved base rectangle at THIS output size, so the same preset
 * reads correctly on 9:16 and 16:9.
 */
export function presetTracks(
  doc: CampaignComposition,
  layer: VisualLayer,
  preset: AnimationPreset,
  start: number,
  duration: number,
  easing: z.infer<typeof easingSchema>
): AnimationTrack[] {
  if (preset === 'none') return []
  const end = round(start + duration)
  // Encodes the preset parameters so a re-layout can regenerate the keys.
  const source = `preset:${preset}:${start}:${duration}:${easing}`
  const base = resolveLayer(doc, layer, 0, 0, false)
  const rect = layerRect(base, base.h ?? base.w * 0.25)
  const W = doc.output.width
  const H = doc.output.height
  const margin = 0.02
  const track = (property: AnimationTrack['property'], from: number, to: number, ease: z.infer<typeof easingSchema> = easing): AnimationTrack => ({
    property,
    source,
    keys: [
      { t: round(start), value: round(from), easing: ease },
      { t: end, value: round(to), easing: 'linear' }
    ]
  })
  switch (preset) {
    case 'flyInLeft':
      return [track('dx', -(rect.x + rect.w) / W - margin, 0)]
    case 'flyInRight':
      return [track('dx', (W - rect.x) / W + margin, 0)]
    case 'flyInTop':
      return [track('dy', -(rect.y + rect.h) / H - margin, 0)]
    case 'flyInBottom':
      return [track('dy', (H - rect.y) / H + margin, 0)]
    case 'fadeIn':
      return [track('opacity', 0, 1)]
    case 'fadeOut':
      return [track('opacity', 1, 0)]
    case 'scaleIn':
      return [track('scale', 0.6, 1), track('opacity', 0, 1)]
    // Percussive hit: oversized → rest on an aggressive deceleration; opacity lands fast.
    case 'slamIn':
      return [
        track('scale', 1.45, 1, easing === 'easeOut' ? 'expoOut' : easing),
        { property: 'opacity', source, keys: [{ t: round(start), value: 0, easing: 'power2Out' }, { t: round(start + Math.min(0.12, duration / 3)), value: 1, easing: 'linear' }] }
      ]
    // Smooth arrival from small on the baked spring (no bouncy overshoot by default).
    case 'popIn':
      return [track('scale', 0.2, 1, 'spring'), track('opacity', 0, 1, 'power2Out')]
    // Small rise + fade: a different entrance axis for staggered beats.
    case 'riseIn':
      return [track('dy', 0.035, 0, easing === 'easeOut' ? 'power3Out' : easing), track('opacity', 0, 1, 'power2Out')]
    // Camera push-in on footage/backgrounds: slow, contemplative, whole window.
    case 'pushIn':
      return [track('scale', 1, 1.08, 'sineInOut')]
    // CTA press: compress and release (the cta-morph-press payoff beat).
    case 'pressPulse': {
      const mid = round(start + duration * 0.35)
      return [
        {
          property: 'scale',
          source,
          keys: [
            { t: round(start), value: 1, easing: 'power2In' },
            { t: mid, value: 0.9, easing: 'spring' },
            { t: end, value: 1, easing: 'linear' }
          ]
        }
      ]
    }
    // Exits are faster than entrances and accelerate away (.in).
    case 'slamOut':
      return [track('scale', 1, 0.85, 'power3In'), track('opacity', 1, 0, 'power2In')]
    // Idle loop: a small vertical bob (≈0.6% of the frame height), 1.6 s period,
    // explicit keys so it is seek-safe and bakes 1:1 into After Effects.
    case 'idle': {
      const amp = 0.006
      const half = 0.8
      const keys: AnimationTrack['keys'] = []
      for (let t = start, i = 0; t < end - 1e-6 && keys.length < 120; t += half, i++) {
        keys.push({ t: round(t), value: i % 2 === 0 ? 0 : -amp, easing: 'sineInOut' })
      }
      keys.push({ t: end, value: keys.length % 2 === 0 ? 0 : -amp, easing: 'linear' })
      return [{ property: 'dy', source, keys }]
    }
  }
}
