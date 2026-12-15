/** AE keeps native source geometry; only the resolver decides where it lands. */
import type { AnimatedProperty, CampaignComposition, VisualLayer } from './composition'
import { aeCompSchema, type AeComp, type AeLayer } from './export-types'
import { AE_NATIVE_EASINGS, flattenFill, keyTimes, resolveLayer, resolveLayerBase, type ResolvedLayer, type ResolvedText } from './resolve'
import type { TextLayoutResult } from './text-layout'

export interface AeMappingOptions {
  compName: string
  footageIdFor: (revisionId: string) => string
  /** Measured at the static base scale, using the renderer's actual fonts. */
  textLayouts: Record<string, TextLayoutResult>
  captionLayouts?: TextLayoutResult[]
}

function backgroundRgb(hex: string): [number, number, number] {
  if (!/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(hex)) {
    throw new Error(`AE background must be an RGB hex color: ${hex}`)
  }
  const rgb = hex.length === 4 ? hex.slice(1).split('').map((c) => c + c).join('') : hex.slice(1)
  return [0, 2, 4].map((i) => parseInt(rgb.slice(i, i + 2), 16) / 255) as [number, number, number]
}

function textPayload(base: ResolvedText, layout: TextLayoutResult): NonNullable<AeLayer['text']> {
  return {
    lines: [...layout.lines],
    postscriptName: base.style.postscriptName,
    fontSizePx: base.fontPx,
    leadingPx: base.lineHeightPx,
    tracking: base.style.tracking,
    color: base.style.color,
    justification: base.style.align,
    boxWidth: base.w,
    boxHeight: layout.visualHeight,
    background: base.background ? {
      color: base.background.color,
      width: layout.visualWidth,
      height: layout.visualHeight,
      radius: base.background.radius
    } : null,
    stroke: base.stroke,
    shadow: base.shadow
  }
}

function basePayload(base: ResolvedLayer, inPoint: number, outPoint: number): AeLayer {
  return {
    id: base.id,
    name: base.name,
    kind: base.kind === 'image' ? 'still' : base.kind === 'video' ? 'footage' : base.kind,
    inPoint,
    outPoint,
    startTime: 0,
    anchorPoint: [base.pivot[0] * base.w, base.pivot[1] * (base.h ?? 0)],
    position: [...base.anchor],
    scale: [100, 100],
    rotation: base.rotation,
    opacity: base.opacity * 100,
    keys: {}
  }
}

type AeEasing = 'linear' | 'easeIn' | 'easeOut' | 'easeInOut'

function keyEasing(layer: VisualLayer, properties: AnimatedProperty[], t: number): AeEasing {
  // The payload has one spatial easing: an exact dx key takes precedence over dy.
  for (const property of properties) {
    const track = layer.tracks.filter((candidate) => candidate.property === property).at(-1)
    const key = track?.keys.find((candidate) => candidate.t === t)
    // Non-native curves are baked into sampled keys below, so they travel as linear.
    if (key) return AE_NATIVE_EASINGS.has(key.easing) ? (key.easing as AeEasing) : 'linear'
  }
  return 'linear'
}

/** Key times, plus 12 samples/s inside segments whose easing AE can't express natively (documented bake). */
function sampleTimes(layer: VisualLayer): number[] {
  const times = new Set(keyTimes(layer))
  for (const track of layer.tracks) {
    const keys = [...track.keys].sort((a, b) => a.t - b.t)
    for (let i = 0; i < keys.length - 1; i++) {
      const a = keys[i]!
      const b = keys[i + 1]!
      if (AE_NATIVE_EASINGS.has(a.easing)) continue
      const steps = Math.max(2, Math.ceil((b.t - a.t) * 12))
      for (let k = 1; k < steps; k++) times.add(Math.round((a.t + ((b.t - a.t) * k) / steps) * 1000) / 1000)
    }
  }
  return [...times].sort((a, b) => a - b)
}

function mapKeys(doc: CampaignComposition, layer: VisualLayer, z: number, base: ResolvedLayer, ae: AeLayer): void {
  const has = (property: AnimatedProperty): boolean => layer.tracks.some((track) => track.property === property)
  const samples = sampleTimes(layer).map((t) => ({ t, resolved: resolveLayer(doc, layer, z, t, true) }))
  if (has('dx') || has('dy')) {
    ae.keys.position = samples.map(({ t, resolved }) => ({
      t, value: [...resolved.anchor], easing: keyEasing(layer, ['dx', 'dy'], t)
    }))
  }
  if (has('scale')) {
    ae.keys.scale = samples.map(({ t, resolved }) => ({
      t,
      value: [ae.scale[0] * resolved.scale / base.scale, ae.scale[1] * resolved.scale / base.scale],
      easing: keyEasing(layer, ['scale'], t)
    }))
  }
  if (has('rotation')) {
    ae.keys.rotation = samples.map(({ t, resolved }) => ({
      t, value: resolved.rotation, easing: keyEasing(layer, ['rotation'], t)
    }))
  }
  if (has('opacity')) {
    ae.keys.opacity = samples.map(({ t, resolved }) => ({
      t, value: resolved.opacity * 100, easing: keyEasing(layer, ['opacity'], t)
    }))
  }
}

function mapCaptions(doc: CampaignComposition, layouts: TextLayoutResult[] | undefined): AeComp['captions'] {
  const captions = doc.captions
  if (!captions) return null
  if (!layouts || layouts.length !== captions.segments.length || captions.segments.some((_, i) => !layouts[i])) {
    throw new Error('AE captions require one text layout for every caption segment')
  }
  // Same synthetic layer as resolveCaption, including sidecar-only captions in the editable handoff.
  const synthetic: VisualLayer = {
    id: 'caption', name: 'Captions', kind: 'text', role: 'caption',
    visible: true, locked: false, pinned: false, tracks: [],
    placement: captions.placement,
    transform: { scale: 1, rotation: 0, opacity: 1 },
    text: '', style: captions.style
  }
  const base = resolveLayer(doc, synthetic, doc.layers.length, 0, false) as ResolvedText
  // One Source Text layer needs a stable box tall enough for every measured segment.
  const layout: TextLayoutResult = {
    lines: [''], lineWidths: [0], blockWidth: 0, blockHeight: base.lineHeightPx,
    visualWidth: Math.max(1, ...layouts.map((item) => item.visualWidth)),
    visualHeight: Math.max(base.lineHeightPx + 2 * (base.background?.paddingY ?? 0), ...layouts.map((item) => item.visualHeight))
  }
  const layer = basePayload(base, 0, doc.output.duration)
  layer.anchorPoint = [base.pivot[0] * base.w, base.pivot[1] * layout.visualHeight]
  layer.text = textPayload(base, layout)
  const outro = doc.layers.find((item) => item.id === 'headline-outro')
  const captionEnd = outro?.timing?.start ?? doc.output.duration
  return {
    segments: captions.segments.flatMap((segment, i) => segment.start < captionEnd
      ? [{ start: segment.start, end: Math.min(segment.end, captionEnd), lines: [...layouts[i]!.lines] }]
      : []),
    layer: { ...layer, keys: {} }
  }
}

/** Convert a video document without measuring fonts, reading files, or mutating it. */
export function toAeComp(doc: CampaignComposition, opts: AeMappingOptions): AeComp {
  if (doc.output.kind !== 'video') throw new Error('After Effects handoff requires a video composition')
  const bases = new Map(resolveLayerBase(doc).map((base) => [base.id, base]))
  const layers: AeLayer[] = []
  doc.layers.forEach((layer, z) => {
    if (!layer.visible) return
    const base = bases.get(layer.id)!
    const ae = basePayload(base, layer.timing?.start ?? 0, layer.timing?.end ?? doc.output.duration)
    switch (base.kind) {
      case 'image':
      case 'video': {
        ae.footageId = opts.footageIdFor(base.media.revisionId)
        ae.anchorPoint = [base.crop.x + base.pivot[0] * base.crop.w, base.crop.y + base.pivot[1] * base.crop.h]
        const scale = base.w / base.crop.w * 100
        ae.scale = [scale, scale]
        if (base.crop.w < base.media.width || base.crop.h < base.media.height) {
          ae.mask = { left: base.crop.x, top: base.crop.y, width: base.crop.w, height: base.crop.h }
        }
        if (layer.kind === 'video') {
          ae.startTime = ae.inPoint - layer.mediaIn
          ae.outPoint = Math.min(ae.outPoint, ae.startTime + layer.mediaDuration)
        }
        break
      }
      case 'text': {
        const layout = opts.textLayouts[base.id]
        if (!layout) throw new Error(`Missing AE text layout for layer ${base.id} (${base.name})`)
        ae.anchorPoint = [base.pivot[0] * base.w, base.pivot[1] * layout.visualHeight]
        ae.text = textPayload(base, layout)
        break
      }
      case 'shape': {
        // AE shape fills are solid: a gradient travels as its stop-weighted
        // average colour/alpha and the substitution is disclosed on the layer.
        const flat = flattenFill(base.fill)
        ae.shape = {
          type: base.shape, width: base.w, height: base.h!, fill: flat.color, stroke: base.stroke,
          strokeWidth: base.strokeWidthPx, cornerRadius: base.cornerRadiusPx
        }
        if (flat.gradient) {
          ae.fidelityNote = `Gradient fill (${typeof base.fill === 'object' && base.fill ? base.fill.kind : 'gradient'}) approximated as a solid ${flat.color}; add a Gradient Fill in AE to match the preview.`
        }
        break
      }
      case 'dust': {
        const colors = [...new Set(base.nodes.map((node) => node.color))]
        // Small boxes can have no nodes; the schema still needs a palette.
        if (colors.length === 0 && layer.kind === 'dust') colors.push(layer.color)
        ae.dust = {
          width: base.w, height: base.h!, nodePx: base.nodeDrawPx, colors,
          nodes: base.nodes.map((node) => [node.x, node.y, colors.indexOf(node.color)])
        }
        break
      }
    }
    if (ae.outPoint <= ae.inPoint) throw new Error(`AE layer ${layer.id} has no playable time window`)
    mapKeys(doc, layer, z, base, ae)
    layers.push(ae)
  })
  return aeCompSchema.parse({
    name: opts.compName,
    deliverableId: doc.deliverableId,
    width: doc.output.width,
    height: doc.output.height,
    fps: doc.output.fps,
    duration: doc.output.duration,
    bgColor: backgroundRgb(doc.background),
    layers,
    audio: doc.audio.map((item) => ({
      id: item.id, name: item.name, role: item.role, footageId: opts.footageIdFor(item.media.revisionId),
      startTime: item.start - item.mediaIn, inPoint: item.start, outPoint: item.start + item.duration,
      gainDb: item.gainDb, fadeIn: item.fadeIn, fadeOut: item.fadeOut, muted: item.muted
    })),
    captions: mapCaptions(doc, opts.captionLayouts)
  })
}
