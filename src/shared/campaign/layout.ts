/**
 * Layout families and composition builders (spec §3.4, §5).
 *
 * A layout family = design intent per ratio class: where each semantic slot
 * sits, how big it is and how type is sized. Deliverables in the same class
 * share the family but keep their own documents and overrides (A06). A family
 * has named ARRANGEMENTS (`arrangements.ts`: edge / split / band); documents
 * without one use the legacy centred-stack template.
 *
 * `buildComposition` makes a fresh document from creative content (masters).
 * `deriveFromMaster` adapts an APPROVED master to another output: content,
 * styling and user scale decisions carry over; geometry comes from the target
 * family + the master's arrangement; animation presets are regenerated for the
 * new geometry.
 */
import {
  COMPOSITION_SCHEMA,
  compositionSchema,
  type AnimationTrack,
  type AudioItem,
  type CampaignComposition,
  type CampaignCompositionInput,
  type Captions,
  type MediaRef,
  type OutputSpec,
  type TextStyle,
  type VisualLayer
} from './composition'
import type { RatioClass } from './deliverables'
import { regeneratePresetTracks } from './ops'
import {
  LAYOUT_FAMILIES,
  applySlots,
  arrangementSlots,
  captionPlacementFor,
  characterLayer,
  characterSlot,
  contextFromDoc,
  resolveArrangement,
  slotOf,
  withAlphaHex,
  type LayoutContext,
  type CharacterPosition,
  type SlotMap,
  type SlotTemplate
} from './arrangements'

export { LAYOUT_FAMILIES, characterLayer, slotOf, type SlotTemplate }

// ---------------------------------------------------------------------------
// Creative content → master composition

export interface FontChoice {
  family: string
  postscriptName: string
  weight: number
}

export interface CreativeContent {
  headline: string
  subhead?: string
  cta?: string
  legal?: string
  palette: {
    background: string
    text: string
    accent: string
    ctaText: string
    dust: string
    dustSecondary: string | null
  }
  fonts: { headline: FontChoice; body: FontChoice }
  logo?: MediaRef
  logoPosition?: 'top' | 'top-left' | 'top-right' | null
  /** Decorative slots are reserved for fal unless explicitly requested. */
  showGlow?: boolean
  showGhost?: boolean
  background?: MediaRef
  hero?: MediaRef
  footage?: { media: MediaRef; poster?: MediaRef; mediaDuration: number }
  /** Supplied character / mascot overlays, each in its own corner slot. */
  characters?: Array<{ media: MediaRef; position: CharacterPosition; name?: string }>
  triangle: boolean
  dust: boolean
  dustSeed: number
  audio?: AudioItem[]
  captions?: Captions | null
}

export interface BuildTarget {
  compositionId: string
  deliverableId: string
  ratioClass: RatioClass
  output: OutputSpec
}

export interface BuildOptions {
  /** Named arrangement (edge / split / band). Omitted = legacy centred stack. */
  arrangement?: string
}

function textLayer(
  id: string,
  role: 'headline' | 'subhead' | 'cta' | 'legal',
  name: string,
  text: string,
  font: FontChoice,
  color: string,
  tpl: SlotTemplate,
  extra: Partial<TextStyle> = {}
): VisualLayer {
  return {
    id,
    name,
    role,
    kind: 'text',
    visible: !tpl.hidden,
    locked: false,
    pinned: false,
    placement: tpl.placement,
    transform: { scale: 1, rotation: 0, opacity: 1 },
    tracks: [],
    text,
    style: {
      fontFamily: font.family,
      postscriptName: font.postscriptName,
      fontWeight: font.weight,
      italic: false,
      fontSize: tpl.fontSize ?? 0.05,
      lineHeight: role === 'headline' ? 1.04 : 1.2,
      tracking: role === 'headline' ? -10 : 0,
      align: tpl.align ?? 'center',
      color,
      uppercase: false,
      ...extra
    }
  }
}

function contentContext(content: CreativeContent, output: OutputSpec): LayoutContext {
  return {
    output,
    texts: { headline: content.headline, subhead: content.subhead, cta: content.cta, legal: content.legal },
    fonts: {
      headline: { family: content.fonts.headline.family, weight: content.fonts.headline.weight },
      body: { family: content.fonts.body.family, weight: content.fonts.body.weight }
    },
    colors: { background: content.palette.background, text: content.palette.text, accent: content.palette.accent },
    hasImage: Boolean(content.background || content.footage),
    logoAspect: content.logo ? content.logo.width / content.logo.height : null,
    characterAspect: content.characters?.[0] ? content.characters[0].media.width / content.characters[0].media.height : null,
    characterPositions: (content.characters ?? []).map((c) => c.position)
  }
}

export function buildComposition(content: CreativeContent, target: BuildTarget, options: BuildOptions = {}): CampaignComposition {
  const arrangement = options.arrangement ? resolveArrangement(target.ratioClass, options.arrangement, target.output) : undefined
  const ctx = contentContext(content, target.output)
  const fam: SlotMap = arrangement ? arrangementSlots(target.ratioClass, arrangement, ctx) : LAYOUT_FAMILIES[target.ratioClass]
  const layers: VisualLayer[] = []
  const base = { visible: true, locked: false, pinned: false, transform: { scale: 1, rotation: 0, opacity: 1 }, tracks: [] as AnimationTrack[] }
  const isVideo = target.output.kind === 'video'

  if (isVideo && content.footage) {
    layers.push({
      ...base,
      id: 'footage',
      name: 'Footage',
      role: 'footage',
      kind: 'video',
      placement: fam.footage!.placement,
      media: content.footage.media,
      poster: content.footage.poster,
      fit: 'cover',
      focal: [0.5, 0.5],
      mediaIn: 0,
      mediaDuration: content.footage.mediaDuration,
      useOwnAudio: false
    })
  } else if (content.background ?? content.footage?.poster) {
    layers.push({
      ...base,
      id: 'background',
      name: 'Background',
      role: 'background',
      kind: 'image',
      placement: fam.background!.placement,
      media: (content.background ?? content.footage!.poster)!,
      fit: 'cover',
      focal: [0.5, 0.5]
    })
  }
  if (content.dust) {
    for (const [slot, seedOffset, count] of [['dust-a', 0, 34], ['dust-b', 7, 70]] as const) {
      const tpl = fam[slot]!
      layers.push({
        ...base,
        id: slot,
        name: slot === 'dust-a' ? 'Glitch dust A' : 'Glitch dust B',
        role: 'dust',
        slot,
        group: 'Brand graphics',
        kind: 'dust',
        visible: !tpl.hidden,
        placement: tpl.placement,
        seed: content.dustSeed + seedOffset,
        nodeSize: 0.014,
        count,
        color: content.palette.dust,
        secondaryColor: content.palette.dustSecondary,
        secondaryRatio: 0.08,
        taper: 0.7,
        hug: tpl.hug ?? 'left'
      })
    }
  }
  if (content.hero) {
    const tpl = fam.hero!
    layers.push({
      ...base,
      id: 'hero',
      name: 'Hero',
      role: 'hero',
      kind: 'image',
      visible: !tpl.hidden,
      placement: tpl.placement,
      media: content.hero,
      fit: 'contain',
      focal: [0.5, 0.5]
    })
  }
  if (content.triangle) {
    const tpl = fam.triangle!
    layers.push({
      ...base,
      id: 'triangle',
      name: 'Triangle',
      role: 'triangle',
      group: 'Brand graphics',
      kind: 'shape',
      visible: !tpl.hidden,
      placement: tpl.placement,
      shape: 'triangle',
      // Arrangement layouts give the concept graphic a faint accent body so it
      // reads as an object, not a wireframe (legacy stays outline-only).
      fill: arrangement
        ? { kind: 'linear', angle: 90, stops: [{ at: 0, color: withAlphaHex(content.palette.accent, 0.22) }, { at: 1, color: withAlphaHex(content.palette.accent, 0) }] }
        : null,
      stroke: content.palette.accent,
      strokeWidth: tpl.strokeWidth ?? 0.012,
      cornerRadius: 0
    })
  }
  // One character per position (a second request for the same corner is dropped, never stacked).
  const usedPositions = new Set<CharacterPosition>()
  const usedAssets = new Set([content.logo?.assetId, content.background?.assetId, content.hero?.assetId, content.footage?.media.assetId].filter((id): id is string => Boolean(id)))
  for (const character of content.characters ?? []) {
    if (usedPositions.has(character.position) || usedAssets.has(character.media.assetId)) continue
    usedPositions.add(character.position)
    usedAssets.add(character.media.assetId)
    const slot = characterSlot(character.position)
    const tpl = fam[slot]
    if (!tpl) continue
    layers.push(characterLayer(`character-${usedPositions.size}`, character.name ?? 'Character', character.media, slot, tpl))
  }
  if (content.logo) {
    const logoPlacement = structuredClone(fam.logo!.placement)
    if (content.logoPosition) {
      logoPlacement.anchor = [content.logoPosition === 'top-left' ? 0.18 : content.logoPosition === 'top-right' ? 0.82 : 0.5, 0.045]
      logoPlacement.pivot = [0.5, 0]
      logoPlacement.offset = [0, 0]
    }
    layers.push({
      ...base,
      id: 'logo',
      name: 'Logo',
      role: 'logo',
      group: content.logoPosition ? `Directed logo ${content.logoPosition}` : 'Brand',
      kind: 'image',
      visible: !fam.logo!.hidden,
      placement: logoPlacement,
      media: content.logo,
      fit: 'contain',
      focal: [0.5, 0.5]
    })
  }
  const { headline: hf, body: bf } = content.fonts
  // Text over generated imagery gets a soft legibility shadow by default
  // (Kenneth, 2026-09-29: white text competing with busy backgrounds). With an
  // arrangement the scrim/panel/band carries contrast; the shadow only lifts.
  const overImage = Boolean(content.background || content.footage)
  const legibility: Partial<TextStyle> = overImage
    ? { shadow: arrangement ? { color: '#000000', opacity: 0.55, angle: 120, distance: 0.003, size: 0.018 } : { color: '#000000', opacity: 0.65, angle: 120, distance: 0.004, size: 0.014 } }
    : {}
  layers.push(textLayer('headline', 'headline', 'Headline', content.headline, hf, content.palette.text, fam.headline!, legibility))
  if (content.subhead) {
    layers.push(textLayer('subhead', 'subhead', 'Subhead', content.subhead, bf, content.palette.text, fam.subhead!, legibility))
  }
  if (content.cta) {
    layers.push(
      textLayer('cta', 'cta', 'CTA', content.cta, hf, content.palette.ctaText, fam.cta!, {
        background: { color: content.palette.accent, paddingX: 0.03, paddingY: 0.014, radius: 0.03 }
      })
    )
  }
  if (content.legal) {
    layers.push(textLayer('legal', 'legal', 'Legal', content.legal, bf, content.palette.text, fam.legal!))
  }

  let doc: CampaignComposition = compositionSchema.parse({
    schema: COMPOSITION_SCHEMA,
    id: target.compositionId,
    deliverableId: target.deliverableId,
    layoutFamily: target.ratioClass,
    ...(arrangement ? { arrangement } : {}),
    output: target.output,
    background: content.palette.background,
    layers,
    audio: isVideo ? content.audio ?? [] : [],
    captions: isVideo ? content.captions ?? null : null
  } satisfies CampaignCompositionInput)
  if (arrangement) {
    // Arrangement-owned styling (line height, tracking, pill, strokes) + structure.
    const { layers: next } = applySlots(doc, fam, { previous: null, respectPins: false, createStructure: true, colors: ctx.colors })
    doc = compositionSchema.parse({ ...doc, layers: next.map((layer) => {
      if (layer.id === 'glow' && content.showGlow === false) return { ...layer, visible: false, group: 'Suppressed ornament' }
      if (layer.id === 'ghost' && content.showGhost === false) return { ...layer, visible: false, group: 'Suppressed ornament' }
      if (layer.id === 'logo' && content.logoPosition) return { ...layer, placement: layers.find((l) => l.id === 'logo')!.placement }
      return layer
    }) })
    const captionAt = captionPlacementFor(doc)
    if (captionAt && doc.captions) doc = compositionSchema.parse({ ...doc, captions: { ...doc.captions, placement: captionAt } })
  }
  return doc
}

// ---------------------------------------------------------------------------
// Master → other outputs

export interface DeriveTarget extends BuildTarget {
  masterRevision: number
}

/** The template set a document's current geometry came from. */
export function templatesFor(doc: CampaignComposition, ratioClass: RatioClass, output: OutputSpec = doc.output): SlotMap {
  return doc.arrangement ? arrangementSlots(ratioClass, doc.arrangement, contextFromDoc(doc, output)) : LAYOUT_FAMILIES[ratioClass]
}

export function deriveFromMaster(master: CampaignComposition, target: DeriveTarget): CampaignComposition {
  const toStatic = target.output.kind === 'static'
  if (master.output.kind === 'static' && !toStatic) {
    throw new Error('A video deliverable must derive from the motion master, not the still master')
  }
  const masterClass = master.layoutFamily as RatioClass
  const arrangement = master.arrangement ? resolveArrangement(target.ratioClass, master.arrangement, target.output) : undefined
  const ctx = contextFromDoc(master, target.output)
  const fam: SlotMap = arrangement ? arrangementSlots(target.ratioClass, arrangement, ctx) : LAYOUT_FAMILIES[target.ratioClass]
  const previous = master.arrangement || LAYOUT_FAMILIES[masterClass] ? templatesFor(master, masterClass) : null
  const { layers: placed } = applySlots(master, fam, {
    previous,
    respectPins: false,
    createStructure: Boolean(arrangement),
    colors: ctx.colors
  })

  const layers: VisualLayer[] = []
  for (const layer of placed) {
    let next: VisualLayer = layer
    if (toStatic) {
      next = { ...next, tracks: [], timing: undefined }
      if (next.kind === 'video') {
        if (!next.poster) continue // no still available for this footage
        next = {
          id: next.id,
          name: next.name,
          role: next.role === 'footage' ? 'background' : next.role,
          slot: next.slot,
          group: next.group,
          visible: next.visible,
          locked: next.locked,
          pinned: next.pinned,
          placement: next.placement,
          transform: next.transform,
          tracks: [],
          kind: 'image',
          media: next.poster,
          fit: next.fit,
          focal: next.focal
        }
      }
    }
    layers.push(next)
  }

  const doc: CampaignComposition = compositionSchema.parse({
    schema: COMPOSITION_SCHEMA,
    id: target.compositionId,
    deliverableId: target.deliverableId,
    layoutFamily: target.ratioClass,
    ...(arrangement ? { arrangement } : {}),
    output: target.output,
    background: master.background,
    layers,
    audio: toStatic ? [] : master.audio.map((a) => ({ ...a, duration: Math.min(a.duration, target.output.duration - a.start) })).filter((a) => a.duration > 0),
    captions: toStatic ? null : master.captions,
    dependsOn: { masterDocumentId: master.id, masterRevision: target.masterRevision }
  })

  // Regenerate preset animation for the new geometry.
  if (!toStatic) {
    for (const layer of doc.layers) {
      const tracks = regeneratePresetTracks(doc, layer)
      if (tracks) layer.tracks = tracks
    }
  }
  return compositionSchema.parse(doc)
}

/**
 * Re-fit an arrangement document after its copy changed (e.g. an alternate
 * headline on a derived deliverable): same arrangement, templates recomputed
 * for the new text. Legacy documents are returned unchanged.
 */
export function refitCopy(doc: CampaignComposition, previousDoc: CampaignComposition): CampaignComposition {
  if (!doc.arrangement) return doc
  const cls = doc.layoutFamily as RatioClass
  const fam = arrangementSlots(cls, doc.arrangement, contextFromDoc(doc))
  const { layers } = applySlots(doc, fam, { previous: templatesFor(previousDoc, cls), respectPins: true, createStructure: true, colors: contextFromDoc(doc).colors })
  let next = compositionSchema.parse({ ...doc, layers })
  if (next.output.kind === 'video') {
    next = compositionSchema.parse({ ...next, layers: next.layers.map((l) => ({ ...l, tracks: regeneratePresetTracks(next, l) ?? l.tracks })) })
  }
  return next
}
